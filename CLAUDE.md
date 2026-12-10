# CLAUDE.md — Canonical Backend (`AdvDiamondMining` / `theaumengine`)

This repository (`github.com/kprum1/theaumengine`, Firebase project `theaumengine` / `938002241793`) is the **single source of truth** for backend Cloud Functions, Firestore Security Rules & Indexes, data-mining/GIS backfill scripts, and the **cloud-portable AWS REST / PostgreSQL runtime** shared by **Click Contacts** and **The AUM Engine**.

---

## 1. Critical Isolation & Security Guardrails (READ FIRST)

| Area | Path | Rule |
| :--- | :--- | :--- |
| **The AUM Engine Frontend** | `index.html`, `js/*`, `css/*` | **NEVER MODIFY** for Click Contacts tasks! `https://theaumengine.web.app` must remain frozen (`e2e816d`) for Financial Advisor pilots. |
| **Click Contacts Frontend** | Sibling repo `/Users/kosalprum/Documents/ClickContacts` | Edit Click Contacts UI only in `ClickContacts/`, never here. |
| **Canonical Backend** | `functions/`, `firestore.rules`, `firestore.indexes.json`, `scripts/` | **ALL** backend deployments happen from this repo only. |
| **Secrets** | `functions/.env`, `scripts/serviceAccountKey.json`, `scripts/config/apollo.json`, `scripts/config/proxycurl.json` | **NEVER** print, log, or commit. (Note: the 9 tracked JSON filter configs under `scripts/config/` are non-secret search filters.) |

### Deploy Commands (Always Non-Interactive)
```bash
cd /Users/kosalprum/Documents/AdvDiamondMining

# Deploy Cloud Functions (25 Node.js 22 v2 functions, us-central1)
npx -y firebase-tools@latest deploy --only functions --project theaumengine --non-interactive

# Deploy Firestore security rules & indexes
npx -y firebase-tools@latest deploy --only firestore:rules,firestore:indexes --project theaumengine --non-interactive
```

---

## 2. Backend Architecture Map

### Core Cloud Functions (`functions/`)
- `functions/index.js` — 25 Firebase v2 Cloud Functions (`onLeadIngested`, `processRoutingQueue`, `runGovernance`, `alfredIngest`, `sendDailyDigest`, `processDailyDigestBatch`, `getLeadsByIds`, `searchMasterLeads`, `createCheckoutSession`, `createBillingPortalSession`, `stripeWebhook`, `getAdminDashboardData`, `savePilotEconomics`, `syncWholesalerPipeline`, `enrichLeadOnDemand`, `saveCrmIntegrations`, `getCrmIntegrationStatus`, `syncLeadToCRM`, `extractDealFromNotes`, `generateLocalAdCopy`, `getPropertyStreetView`, `exportAdsConversions`, `pushClickContractsHandoff`, `getIntegrationReadiness`, `clickContractsWebhook`).
- `functions/enrichment.js` — Waterfall contact + property enrichment (Apollo → PDL → Skip-Trace + BatchData → RealEstateAPI → RentCast property specs).
- `functions/crm.js` — `clickcontacts.lead.v1` canonical payload + 8 CRM API adapters (`followupboss`, `hubspot`, `salesforce`, `gohighlevel`, `kvcore`, `lofty`, `pipedrive`, `webhook`) with SSRF protection.
- `functions/google_stack.js` — Gemini deal extraction, Gemini local ad copy, Google Street View proxy, Google Ads Data Manager CSV + direct OAuth2 `events:ingest` upload.
- `functions/click_contracts.js` — Bidirectional HMAC-SHA256 webhook verification (inbound) & signed push (outbound with SSRF guard).
- `functions/digest.js` — Daily digest email templating (Click Contacts vs. AUM Engine brand resolution).

### Cloud-Agnostic Service & Repository Layer (`functions/lib/`)
- `functions/lib/service_handlers.js` — Pure runtime-agnostic handlers shared identically by Firebase Cloud Functions and the portable AWS HTTP/Lambda runtime.
- `functions/lib/firestore_repository.js` & `functions/lib/postgres_repository.js` — Full parity repository interface (`getLeadsForCaller`, `searchMasterLeads`, `getMasterLead`, `patchMasterLead`, `loadUserCrmSecrets`, `saveUserCrmSecrets`, `getClickAnalytics`, `applyClickContractsWebhook`, `getAdvisorPoolDoc`, `upsertAdvisorBilling`, `updateBillingByStripeIds`, `listAssignments`, `createAssignment`, `updateAssignment`, `getWorkspace`, `saveWorkspaceDoc`, `getAdvisorSettings`, `saveAdvisorSettings`, `listOutreachOutcomes`, `createOutreachOutcome`, `logAudit`, `logFunnelEvent`).
- `functions/lib/property_specs.js` — Canonical **27 Real Estate Property Spec fields**, normalization, Hennepin/Carver GIS extractors, and emoji signal merging.
- `functions/lib/billing.js` — Stripe Checkout (auto recurring vs. one-time), full subscription webhook lifecycle, and Billing Portal (works with both `repo` and direct Firestore `db`).
- `functions/lib/secrets_crypto.js` — AES-256-GCM envelope encryption for CRM secrets with per-UID AAD binding (`CRM_ENCRYPTION_KEY`).
- `functions/lib/routing_sharding.js` — Geographic `serviceStates` sharding (`array-contains-any` / Postgres GIN overlap).
- `functions/lib/digest_dispatcher.js` — Digest batch fan-out (`cloud_tasks`, AWS `sqs` with SigV4, or bounded `inline`) + HMAC worker auth.
- `functions/lib/env_config.js` — Placeholder-safe secret checks, custom-domain (`clickcontacts.com`) allowlists, and zero-secret readiness reporting.

### Portable AWS / Docker / PostgreSQL Stack (`functions/portable/`)
- `functions/portable/http_app.js` — Zero-dependency REST router implementing all `/v1/*` routes (Leads, Search, Enrich, Assignments, Workspace, Settings, Outcomes, Billing Checkout/Portal, Stripe/Click Contracts Webhooks, CRM, Google Stack, Admin Readiness).
- `functions/portable/auth_verifier.js` — RS256/ES256 JWKS JWT verifier (AWS Cognito / Auth0 / Firebase) with `exp`, `nbf`, `kid` disambiguation, and JWKS refresh.
- `functions/portable/schema.sql` — PostgreSQL 16 schema with all 27 Property Specs columns, billing/pending tables, workspace docs, settings, outcomes, and GIN/B-Tree indexes.
- `functions/portable/server.js` — Standalone Node.js 22 HTTP server with graceful `SIGTERM`/`SIGINT` + `pgPool.end()` shutdown.
- `functions/portable/lambda.js` — AWS Lambda Function URL / API Gateway HTTP API v2 adapter.
- `functions/portable/Dockerfile` & `functions/portable/docker-compose.yml` — Non-root Alpine container + local Postgres 16 stack.
- `functions/portable/openapi.yaml` — OpenAPI 3.1.0 API specification.
- `functions/portable/AWS_MIGRATION_RUNBOOK.md` — Step-by-step AWS migration runbook.

### Data & Operations Scripts (`scripts/`)
- `scripts/check_launch_readiness.js` — Zero-secret env readiness check (`--live-probe` for live key health checks).
- `scripts/export_firestore_to_postgres.js` — Idempotent Firestore → PostgreSQL migration tool (`--dry-run`, `--sql-out=...`, `--apply`).
- `scripts/backfill_gis_property_details.js` — Free Hennepin County GIS property specs backfill (`7,756` leads enriched at `$0`).
- `scripts/backfill_carver_gis_property_details.js` — Free Carver County GIS property specs backfill.
- `scripts/backfill_advisor_shards.js` — Backfills `serviceStates` on `advisor_pool`.

---

## 3. Testing & Verification

Always run the full verification suite before committing or deploying:

```bash
cd /Users/kosalprum/Documents/AdvDiamondMining/functions
npm test
```

This runs syntax checks across all 20 backend JS files plus 8 automated test suites in `scripts/tests/`:
1. `verify_all.js`
2. `verify_google_and_qa.js`
3. `verify_scale_crm_portable.js`
4. `verify_sprint2_scale.js`
5. `verify_integrations_wiring.js`
6. `verify_property_specs.js`
7. `verify_security_hardening.js`
8. `verify_aws_parity.js`

Read-only launch readiness check (never prints secret values):
```bash
cd /Users/kosalprum/Documents/AdvDiamondMining
node scripts/check_launch_readiness.js
```
