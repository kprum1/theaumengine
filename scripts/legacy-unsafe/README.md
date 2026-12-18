# legacy-unsafe

One-off scripts from earlier phases of the project. They were moved here on 2026-12-17 so nobody runs them by accident.

**Why:** each one uses the production service account (`scripts/serviceAccountKey.json`) and writes to live Firestore or Firebase Auth immediately, with no `--dry-run` / `--apply` flag. Several delete or overwrite data (`purge_*`, `remove_test_advisor`, `fix_owneruid`, `requeue_failed`, `schema_init`) or set a fixed password (`reset_operator_password`, `provision_*`, `seed_demo_account`).

**They will not run from this folder as-is.** They load `./serviceAccountKey.json` and sibling modules relative to `scripts/`, so a run fails fast. That is intentional.

**If you really need one:**
1. Read it end to end and confirm what it touches.
2. Add a `--dry-run` default and an explicit `--apply` flag (see `scripts/provision_move_buyers_beta.js` for the pattern).
3. Run the dry run first, then move the script back to `scripts/` in the same commit that adds the guard.

**Not moved (still in `scripts/`):** pipeline modules that other scripts import (`lead_ingest_agent.js`, `approve_and_ingest.js`, `identity_resolution_agent.js`, `migrate_masterleads.js`, `trigger_routing.js`, `write_pipeline_meta.js`, `provision_pilot_advisors.js`, `niche_breakdown.js`). They also write without a guard and need a separate review.
