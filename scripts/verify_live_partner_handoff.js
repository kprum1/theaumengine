#!/usr/bin/env node
'use strict';

/**
 * Click Contracts Partner Integration — Live & Dry-Run HMAC Verification Harness
 *
 * Usage:
 *   node scripts/verify_live_partner_handoff.js --dry-run
 *     Verifies local HMAC-SHA256 signing/verification, outbound payload contract,
 *     and confirms the live Cloud Function fails closed (HTTP 503) while unkeyed.
 *
 *   node scripts/verify_live_partner_handoff.js --live --uid=<FIREBASE_UID> --handoff-id=<HANDOFF_ID> [--stage="Under Contract"]
 *     Signs and sends a real HMAC-SHA256 webhook to the live clickContractsWebhook
 *     endpoint using CLICK_CONTRACTS_WEBHOOK_SECRET from functions/.env.
 *
 * Security: NEVER prints raw secrets.
 */

const fs = require('fs');
const path = require('path');
const {
  computeClickContractsSignature,
  verifyClickContractsSignature,
  normalizeClickContractsWebhookPayload,
} = require('../functions/click_contracts');
const {
  DEFAULT_FUNCTIONS_BASE_URL,
  isConfiguredSecret,
  isConfiguredUrl,
} = require('../functions/lib/env_config');

function loadEnvFile(envPath = path.join(__dirname, '../functions/.env')) {
  const out = { ...process.env };
  if (!fs.existsSync(envPath)) return out;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const k = trimmed.slice(0, eq).trim();
    const v = trimmed.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
    if (!(k in process.env)) out[k] = v;
  }
  return out;
}

function parseArgs(argv = process.argv.slice(2)) {
  const opts = {
    live: false,
    uid: '',
    handoffId: '',
    prospectId: '',
    stage: 'Under Contract',
    externalDealId: `cc_smoke_${Date.now()}`,
    endpoint: `${DEFAULT_FUNCTIONS_BASE_URL}/clickContractsWebhook`,
  };
  for (const arg of argv) {
    if (arg === '--live') opts.live = true;
    else if (arg === '--dry-run') opts.live = false;
    else if (arg.startsWith('--uid=')) opts.uid = arg.slice('--uid='.length).trim();
    else if (arg.startsWith('--handoff-id=')) opts.handoffId = arg.slice('--handoff-id='.length).trim();
    else if (arg.startsWith('--prospect-id=')) opts.prospectId = arg.slice('--prospect-id='.length).trim();
    else if (arg.startsWith('--stage=')) opts.stage = arg.slice('--stage='.length).trim();
    else if (arg.startsWith('--endpoint=')) opts.endpoint = arg.slice('--endpoint='.length).trim();
  }
  return opts;
}

async function main() {
  const opts = parseArgs();
  const env = loadEnvFile();
  const hasSecret = isConfiguredSecret(env.CLICK_CONTRACTS_WEBHOOK_SECRET);
  const hasOutboundUrl = isConfiguredUrl(env.CLICK_CONTRACTS_OUTBOUND_WEBHOOK_URL);

  console.log('\nClick Contracts — Partner Webhook Verification Harness');
  console.log(`Mode: ${opts.live ? 'LIVE SIGNED PROBE' : 'DRY RUN'} | Endpoint: ${opts.endpoint}`);
  console.log(`Env status: CLICK_CONTRACTS_WEBHOOK_SECRET=${hasSecret}, CLICK_CONTRACTS_OUTBOUND_WEBHOOK_URL=${hasOutboundUrl}`);

  // 1. Local HMAC + schema contract self-check (always runs, uses ephemeral test secret)
  const samplePayload = {
    ownerUid: opts.uid || 'sample_owner_uid',
    handoffId: opts.handoffId || 'cc_handoff_smoke_1',
    ...(opts.prospectId ? { prospectId: opts.prospectId } : {}),
    stage: opts.stage,
    externalDealId: opts.externalDealId,
    clickContractsUrl: 'https://clickcontracts.com/deals/smoke-1',
    numericValue: 2450000,
    commissionPct: 3.0,
    updatedAt: new Date().toISOString(),
  };
  const normalized = normalizeClickContractsWebhookPayload(samplePayload);
  const rawSample = JSON.stringify(samplePayload);
  const ephemeralSecret = 'ephemeral_hmac_selfcheck_only';
  const sampleSig = computeClickContractsSignature(rawSample, ephemeralSecret);
  if (!verifyClickContractsSignature(rawSample, sampleSig, ephemeralSecret)) {
    throw new Error('Local HMAC-SHA256 self-check failed');
  }
  console.log(`PASS: Payload contract valid (stage="${normalized.stage}", signature prefix="${sampleSig.slice(0, 14)}…")`);

  if (!opts.live) {
    // Safe non-mutating endpoint reachability / fail-closed check
    const resp = await fetch(opts.endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: rawSample,
      signal: AbortSignal.timeout(10000),
    });
    const body = await resp.json().catch(() => ({}));
    if (!hasSecret && resp.status === 503) {
      console.log(`PASS: Live endpoint fails closed as expected while unkeyed (HTTP 503: ${body.error || 'not configured'})`);
    } else if (hasSecret && resp.status === 401) {
      console.log('PASS: Live endpoint rejects unsigned requests as expected (HTTP 401)');
    } else {
      console.log(`INFO: Live endpoint responded HTTP ${resp.status}: ${JSON.stringify(body)}`);
    }
    console.log('\nDry run complete. Once CLICK_CONTRACTS_WEBHOOK_SECRET is added to functions/.env and deployed, run:');
    console.log('  node scripts/verify_live_partner_handoff.js --live --uid=<FIREBASE_UID> --handoff-id=<HANDOFF_ID> --stage="Under Contract"\n');
    return;
  }

  if (!hasSecret) {
    console.error('ERROR: --live requires CLICK_CONTRACTS_WEBHOOK_SECRET in functions/.env');
    process.exit(1);
  }
  if (!opts.uid || (!opts.handoffId && !opts.prospectId)) {
    console.error('ERROR: --live requires --uid=<FIREBASE_UID> and either --handoff-id=<ID> or --prospect-id=<ID>');
    process.exit(1);
  }

  const rawBody = JSON.stringify(samplePayload);
  const sig = computeClickContractsSignature(rawBody, env.CLICK_CONTRACTS_WEBHOOK_SECRET);

  // First verify unsigned request is rejected with 401
  const badResp = await fetch(opts.endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-ClickContracts-Signature': 'sha256=' + '0'.repeat(64) },
    body: rawBody,
    signal: AbortSignal.timeout(10000),
  });
  if (badResp.status !== 401) {
    throw new Error(`Expected HTTP 401 for bad signature, got HTTP ${badResp.status}`);
  }
  console.log('PASS: Live endpoint rejected invalid HMAC signature (HTTP 401)');

  // Now send validly signed payload
  const goodResp = await fetch(opts.endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-ClickContracts-Signature': sig,
    },
    body: rawBody,
    signal: AbortSignal.timeout(10000),
  });
  const goodBody = await goodResp.json().catch(() => ({}));
  if (!goodResp.ok) {
    console.error(`FAIL: Live signed webhook returned HTTP ${goodResp.status}:`, JSON.stringify(goodBody));
    process.exit(1);
  }
  console.log('PASS: Live signed Click Contracts webhook accepted (HTTP 200):', JSON.stringify(goodBody, null, 2));
}

main().catch(err => {
  console.error('Partner handoff verification failed:', err.message);
  process.exit(1);
});
