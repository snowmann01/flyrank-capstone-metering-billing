# BUILDLOG: AI usage log

Honesty is graded, perfection is not. This log says exactly what AI did and what I (the intern) did.

## Tools used
* **Claude (Anthropic)** in the claude.ai chat.

## What the AI did
* Wrote the first complete version of the project from the capstone brief: schema/migration, repositories, services
  (metering, pricing, billing, usage report), HTTP layer, reconcile job, Dockerfile/compose, tests, README, design doc and this file.
* Ran the code and the 38 tests in its own sandbox against a real PostgreSQL 16 database, and produced the transcripts in `EVIDENCE.md`.

## Where the AI was wrong or I had to correct it (found while testing)
1. **Replay body was not byte-identical.** The first version stored the saved response in a `JSONB` column, which re-orders keys,
   so the retry returned the same data in a different key order. Fixed by switching the column to `JSON` (keeps the original text);
   verified the two bodies are now identical.
2. **dotenv v18 printed a log line on every start.** Silenced with `quiet: true`.
3. **Express 5 differences.** `req.body` can be `undefined` when no body is sent, so the validation treats `undefined` as `{}`.
4. A test assertion for the forged webhook was too weak (`n >= 0`) and was replaced with a real check that a rejected event is not recorded.

## Things the AI could NOT verify (I must check these myself)
* `docker compose up --build` (the sandbox had no Docker). The Dockerfile and compose file mirror the setup I already ran in an earlier assignment.
* The real Stripe test-mode flow (Checkout with card 4242..., `stripe listen`). Webhook logic is tested with correctly signed synthetic events.

