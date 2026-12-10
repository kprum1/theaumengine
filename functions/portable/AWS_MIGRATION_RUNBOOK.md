# Click Contacts — AWS Migration Runbook

**Target Architecture:** AWS (ECS Fargate / App Runner / Lambda + RDS PostgreSQL 16 + Amazon Cognito + SQS + CloudFront/S3 + Secrets Manager)  
**Source Architecture:** Firebase (`theaumengine` project: Firestore + Cloud Functions v2 + Firebase Auth + Firebase Hosting)  
**API Contract:** [`openapi.yaml`](./openapi.yaml) (OpenAPI 3.1.0)  
**Database Schema:** [`schema.sql`](./schema.sql) (PostgreSQL 16)

> **Isolation Note:** Migrating Click Contacts to AWS leaves `https://theaumengine.web.app` untouched on Firebase. Both clouds share the exact same `functions/lib/*` service handlers, RBAC rules, and `clickcontacts.lead.v1` schema.

---

## 1. Reference AWS Architecture

```text
  [Users / Browsers]
         |
         v
  [CloudFront + S3]  (ClickContacts dist/ static bundle, strict CSP + HSTS)
         |
         |  HTTPS + Cognito JWT (Authorization: Bearer <id_or_access_token>)
         v
  [API Gateway HTTP API / ALB]
         |
         +---> [ECS Fargate / App Runner]  (functions/portable/Dockerfile -> server.js)
         |        OR
         +---> [AWS Lambda (Node.js 22)]   (functions/portable/lambda.js)
                     |
                     +---> [Amazon RDS PostgreSQL 16] (schema.sql, TLS required)
                     +---> [AWS Secrets Manager]      (CRM_ENCRYPTION_KEY, Stripe, CRM/Enrichment keys)
                     +---> [Amazon SQS]               (Daily Digest batch queue -> /v1/internal/digest-batch)
                     +---> [Amazon Cognito]           (OIDC JWKS verification via auth_verifier.js)
```

---

## 2. Local Docker Parity Smoke Test (Zero AWS Cost)

Validate the complete Postgres 16 + Portable API stack locally before touching AWS:

```bash
cd /Users/kosalprum/Documents/AdvDiamondMining/functions/portable
docker compose up --build -d

# 1. Verify container + DB health
curl -fsS http://127.0.0.1:8080/health
# Expected: {"ok":true,"runtime":"click-contacts-portable-v2","dbBackend":"postgres",...}

# 2. Verify schema tables (12 tables + 27 property spec columns on master_leads)
docker compose exec postgres psql -U clickcontacts -d clickcontacts -c "\dt"
docker compose exec postgres psql -U clickcontacts -d clickcontacts -c "\d master_leads"

# 3. Tear down
docker compose down
```

---

## 3. Provision Core AWS Infrastructure

### 3.1 Amazon RDS for PostgreSQL 16
1. Provision an RDS PostgreSQL 16 (or Aurora Serverless v2) instance in private subnets with:
   - TLS enforced (`rds.force_ssl = 1`)
   - Automated backups (7–30 days) & KMS encryption at rest
   - Security group allowing port `5432` **only** from the ECS/App Runner/Lambda security group.
2. Apply [`schema.sql`](./schema.sql):
   ```bash
   psql "$DATABASE_URL?sslmode=require" -f functions/portable/schema.sql
   ```
3. Store `DATABASE_URL` in **AWS Secrets Manager** and set `PORTABLE_DB_BACKEND=postgres` and `PGSSL=require` on the compute runtime.

### 3.2 Amazon Cognito (OIDC Auth)
1. Create a Cognito User Pool (email sign-in + optional Google IdP federation).
2. Note:
   - `OIDC_ISSUER=https://cognito-idp.<REGION>.amazonaws.com/<USER_POOL_ID>`
   - `OIDC_JWKS_URL=https://cognito-idp.<REGION>.amazonaws.com/<USER_POOL_ID>/.well-known/jwks.json`
   - `OIDC_AUDIENCE=<APP_CLIENT_ID>`
   - `AUTH_PROVIDER=oidc_jwks`
3. `functions/portable/auth_verifier.js` automatically verifies RS256/ES256 signatures, enforces `exp` & `nbf`, resolves `kid`, and refreshes JWKS on key rotation.
   - *Phased cutover option:* Keep Firebase Auth during Phase 1 (`AUTH_PROVIDER=firebase` or Firebase OIDC JWKS `https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com` with `OIDC_ISSUER=https://securetoken.google.com/theaumengine`, `OIDC_AUDIENCE=theaumengine`) so existing users keep signing in without password resets, then migrate to Cognito in Phase 2.

### 3.3 Secrets Manager & Encryption Key
Generate a dedicated 32-byte AES-256-GCM key for CRM credential envelope encryption (`functions/lib/secrets_crypto.js`):
```bash
openssl rand -base64 32
```
Store in AWS Secrets Manager and map to container/Lambda environment variables (see `functions/env.template` for the full list):
- **Required for production:** `DATABASE_URL`, `PORTABLE_DB_BACKEND=postgres`, `PGSSL=require`, `AUTH_PROVIDER`, `OIDC_JWKS_URL`, `OIDC_ISSUER`, `OIDC_AUDIENCE`, `CRM_ENCRYPTION_KEY`, `CRM_ENCRYPTION_REQUIRED=true`, `CLICK_CONTACTS_APP_URL=https://clickcontacts.com`, `CORS_ALLOW_ORIGINS=https://clickcontacts.com,https://www.clickcontacts.com,https://click-contacts.web.app`
- **Billing & Partner Webhooks:** `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_ID_CC_SOLO`, `STRIPE_PRICE_ID_CC_TEAM`, `CLICK_CONTRACTS_WEBHOOK_SECRET`, `CLICK_CONTRACTS_OUTBOUND_WEBHOOK_URL`
- **Enrichment & Google Stack:** `APOLLO_API_KEY`, `PDL_API_KEY`, `BATCHDATA_API_KEY`, `REALESTATEAPI_KEY`, `RENTCAST_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_MAPS_API_KEY`, `GOOGLE_ADS_*`
- **Digest Fan-Out:** `DIGEST_FANOUT_MODE=sqs`, `AWS_SQS_QUEUE_URL`, `AWS_REGION`, `DIGEST_WORKER_SECRET`

---

## 4. Deploy Compute (Choose ECS Fargate / App Runner OR Lambda)

### Option A: ECS Fargate or AWS App Runner (Recommended for steady traffic & persistent pgPool)
1. Build and push the hardened non-root container image (`functions/portable/Dockerfile`) with `INSTALL_PG=true`:
   ```bash
   cd /Users/kosalprum/Documents/AdvDiamondMining/functions
   docker build -f portable/Dockerfile --build-arg INSTALL_PG=true -t click-contacts-api:latest .
   # Tag & push to Amazon ECR
   docker tag click-contacts-api:latest <ACCOUNT_ID>.dkr.ecr.<REGION>.amazonaws.com/click-contacts-api:latest
   docker push <ACCOUNT_ID>.dkr.ecr.<REGION>.amazonaws.com/click-contacts-api:latest
   ```
2. Configure health check path `/health` on port `8080`, min 2 tasks across 2 AZs, CPU/mem `0.5 vCPU / 1 GB`, behind an HTTPS ALB (ACM cert for `api.clickcontacts.com`).
3. `server.js` handles `SIGTERM` gracefully by draining in-flight requests and closing `pgPool.end()`.

### Option B: AWS Lambda + API Gateway HTTP API (Pay-per-request)
1. Install `pg` alongside production dependencies in a deployment package from `functions/`.
2. Set Lambda runtime to **Node.js 22.x**, handler to `portable/lambda.handler`, VPC attached to private RDS subnets, timeout `30s`, memory `512 MB`.
3. Attach API Gateway HTTP API v2 with `$default` proxy route and custom domain `api.clickcontacts.com`.

---

## 5. Amazon SQS + EventBridge Daily Digest Fan-Out

1. Create an SQS Standard Queue `click-contacts-daily-digest` with a DLQ (`maxReceiveCount = 3`).
2. Set `DIGEST_FANOUT_MODE=sqs` and `AWS_SQS_QUEUE_URL=https://sqs.<REGION>.amazonaws.com/<ACCOUNT_ID>/click-contacts-daily-digest`.
3. Attach a lightweight SQS consumer Lambda (or ECS worker) that forwards each batch message to `POST https://api.clickcontacts.com/v1/internal/digest-batch` signed with `X-Digest-Worker-Signature: sha256=<HMAC-SHA256(body, DIGEST_WORKER_SECRET)>`.
4. Schedule the daily trigger with **Amazon EventBridge Scheduler** (`cron(0 12 * * ? *)`, 7:00 AM CST).

---

## 6. Migrate Data from Firestore to RDS PostgreSQL

Use the idempotent migration script [`scripts/export_firestore_to_postgres.js`](../../scripts/export_firestore_to_postgres.js):

```bash
cd /Users/kosalprum/Documents/AdvDiamondMining

# Step 1: Dry-run count audit (no writes)
node scripts/export_firestore_to_postgres.js --dry-run

# Step 2: Optional SQL snapshot for review/backup (encrypts any plaintext CRM secrets via CRM_ENCRYPTION_KEY)
CRM_ENCRYPTION_KEY="<base64-32-byte-key>" \
  node scripts/export_firestore_to_postgres.js --sql-out=/tmp/click_contacts_export.sql

# Step 3: Direct idempotent upsert into RDS PostgreSQL (safe to re-run for delta sync before cutover)
PGSSL=require \
DATABASE_URL="postgres://<user>:<pass>@<rds-host>:5432/clickcontacts" \
CRM_ENCRYPTION_KEY="<base64-32-byte-key>" \
  node scripts/export_firestore_to_postgres.js --apply
```

Verify row counts match Firestore (`master_leads`, `advisor_pool`, `advisor_pool_pending`, `lead_assignments`, `crm_secrets`, `click_analytics`, `user_workspace_docs`, `advisor_settings`, `outreach_outcomes`).

---

## 7. Frontend Cutover (S3 + CloudFront + REST Mode)

1. Build the Click Contacts static bundle:
   ```bash
   cd /Users/kosalprum/Documents/ClickContacts
   npm run build
   ```
2. Configure runtime config in `index.html` (or injected `config.js` before the app bundle):
   ```html
   <script>
     window.CC_RUNTIME_CONFIG = {
       backend: 'rest',
       apiBaseUrl: 'https://api.clickcontacts.com',
       getAccessToken: async () => /* Cognito or Firebase ID token */
     };
   </script>
   ```
3. Sync `dist/` to S3:
   - `js/*.min.js`, `css/*.min.css`: `Cache-Control: public, max-age=31536000, immutable`
   - `index.html`, `sw.js`, `manifest.json`: `Cache-Control: no-cache`
4. Configure CloudFront:
   - SPA fallback: `403/404 -> /index.html` (HTTP 200)
   - Response Headers Policy matching `ClickContacts/firebase.json` (strict `Content-Security-Policy`, `Strict-Transport-Security`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`).
5. Update webhook URLs in external dashboards:
   - **Stripe Dashboard:** `https://api.clickcontacts.com/v1/webhooks/stripe` (`checkout.session.completed`, `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.payment_failed`)
   - **Click Contracts Partner Webhook:** `https://api.clickcontacts.com/v1/webhooks/click-contracts`

---

## 8. Cutover & Rollback Checklist

- [ ] `GET https://api.clickcontacts.com/health` returns `200 OK` with `"dbBackend":"postgres"`.
- [ ] Operator `GET https://api.clickcontacts.com/v1/admin/readiness` confirms all expected keys are active.
- [ ] Non-operator JWT test confirms `POST /v1/leads/search` returns only assigned leads (`scope: "assigned"`) and `POST /v1/assignments` rejects `masterLeadId` (`HTTP 403`).
- [ ] Stripe Checkout + Billing Portal + webhook test succeeds in test/live mode.
- [ ] Playwright E2E smoke tests pass against the CloudFront URL.
- [ ] **Rollback:** Switch DNS/CloudFront origin back to Firebase Hosting (`click-contacts.web.app`) and keep Firebase Cloud Functions active for 14 days post-cutover as a hot standby.
