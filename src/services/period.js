// Billing months are calendar months in UTC.
const periodOf = (date) => date.toISOString().slice(0, 7);

const nextPeriodStart = (date) =>
  new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1));

module.exports = { periodOf, nextPeriodStart };
