// Returns true if this event id is new (and records it), false if we already processed it.
async function markProcessed(db, eventId, type) {
  const { rowCount } = await db.query(
    "INSERT INTO stripe_events (id, type) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING",
    [eventId, type]
  );
  return rowCount > 0;
}

module.exports = { markProcessed };
