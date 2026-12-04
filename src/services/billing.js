const { HttpError } = require("../errors");
const tenantsRepo = require("../repositories/tenants");
const subscriptionsRepo = require("../repositories/subscriptions");
const stripeEventsRepo = require("../repositories/stripeEvents");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Stripe subscription status -> our plan + subscription status. null = leave things as they are.
function mapStripeStatus(status) {
  switch (status) {
    case "active":
    case "trialing":
      return { planId: "pro", status: "active" };
    case "past_due":
    case "unpaid":
      return { planId: "pro", status: "past_due" };
    case "canceled":
    case "incomplete_expired":
      return { planId: "free", status: "canceled" };
    default:
      return null; // incomplete, paused, ...
  }
}

function createBillingService({ pool, stripe, config }) {
  const stripeConfigured = Boolean(config.stripe.secretKey && config.stripe.proPriceId);

  // ---------- Checkout (test mode) ----------
  async function createCheckoutSession(tenant) {
    if (!stripeConfigured) {
      throw new HttpError(
        503,
        "Stripe is not configured (set STRIPE_SECRET_KEY and STRIPE_PRO_PRICE_ID)",
        "stripe_not_configured"
      );
    }
    if (tenant.plan_id === "pro" && tenant.subscription_status === "active") {
      throw new HttpError(409, "This tenant is already on the Pro plan", "already_subscribed");
    }

    try {
      const session = await stripe.checkout.sessions.create({
        mode: "subscription",
        line_items: [{ price: config.stripe.proPriceId, quantity: 1 }],
        success_url: config.stripe.successUrl,
        cancel_url: config.stripe.cancelUrl,
        // How the webhook finds the tenant again:
        client_reference_id: tenant.id,
        metadata: { tenant_id: tenant.id },
        subscription_data: { metadata: { tenant_id: tenant.id } },
      });
      return { checkout_url: session.url, session_id: session.id };
    } catch (err) {
      console.error("Stripe checkout failed:", err.message);
      throw new HttpError(502, "Could not create a Stripe Checkout session", "stripe_error");
    }
  }

  // ---------- Webhooks ----------
  async function handleWebhook(rawBody, signature) {
    if (!config.stripe.webhookSecret) {
      throw new HttpError(503, "Stripe webhook secret is not configured", "stripe_not_configured");
    }

    // 1) Verify the signature BEFORE trusting a single byte of the payload
    let event;
    try {
      event = stripe.webhooks.constructEvent(rawBody, signature, config.stripe.webhookSecret);
    } catch (err) {
      throw new HttpError(400, "Invalid webhook signature", "invalid_signature");
    }

    // 2) Deduplicate + apply in ONE transaction: if applying fails, the "seen" mark rolls back too,
    //    so Stripe's retry gets processed properly.
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const isNew = await stripeEventsRepo.markProcessed(client, event.id, event.type);
      if (!isNew) {
        await client.query("COMMIT");
        return "duplicate";
      }
      const result = await applyEvent(client, event);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async function resolveTenantId(db, { metadataTenantId, subscriptionId }) {
    if (metadataTenantId && UUID.test(metadataTenantId) && (await tenantsRepo.exists(db, metadataTenantId))) {
      return metadataTenantId;
    }
    if (subscriptionId) {
      return subscriptionsRepo.findTenantIdByStripeSubscription(db, subscriptionId);
    }
    return null;
  }

  async function applyState(db, { tenantId, customerId, subscriptionId, stripeStatus, eventCreated }) {
    const mapped = mapStripeStatus(stripeStatus);
    if (!mapped) return "ignored";

    const applied = await subscriptionsRepo.upsertFromStripe(db, {
      tenantId,
      customerId,
      subscriptionId,
      status: mapped.status,
      eventCreated,
    });
    if (!applied) return "ignored_stale"; // an older event arriving late

    await tenantsRepo.setPlan(db, tenantId, mapped.planId);
    return "processed";
  }

  async function applyEvent(db, event) {
    const obj = event.data.object;

    switch (event.type) {
      case "checkout.session.completed": {
        if (obj.mode !== "subscription") return "ignored";
        const tenantId = await resolveTenantId(db, {
          metadataTenantId: obj.client_reference_id || (obj.metadata && obj.metadata.tenant_id),
        });
        if (!tenantId) return "ignored_unknown_tenant";
        return applyState(db, {
          tenantId,
          customerId: obj.customer,
          subscriptionId: obj.subscription,
          stripeStatus: "active",
          eventCreated: event.created,
        });
      }

      case "customer.subscription.updated":
      case "customer.subscription.deleted": {
        const tenantId = await resolveTenantId(db, {
          metadataTenantId: obj.metadata && obj.metadata.tenant_id,
          subscriptionId: obj.id,
        });
        if (!tenantId) return "ignored_unknown_tenant";
        return applyState(db, {
          tenantId,
          customerId: obj.customer,
          subscriptionId: obj.id,
          stripeStatus: event.type === "customer.subscription.deleted" ? "canceled" : obj.status,
          eventCreated: event.created,
        });
      }

      default:
        return "ignored";
    }
  }

  return { createCheckoutSession, handleWebhook, mapStripeStatus };
}

module.exports = { createBillingService, mapStripeStatus };
