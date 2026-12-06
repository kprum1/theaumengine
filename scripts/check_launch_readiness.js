'use strict';

/**
 * Safe Launch & Credential Readiness Checker (NEVER prints secret values).
 * Reports configured vs missing/placeholder status for all external services
 * and Sprint 2 scale infrastructure.
 */

const fs = require('fs');
const path = require('path');

function _parseEnv(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const map = {};
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq > 0) map[t.slice(0, eq).trim()] = t.slice(eq + 1).trim();
  }
  return map;
}

function _isRealValue(val) {
  if (!val) return false;
  return !/placeholder|replace_me|your_|example|changeme|todo/i.test(val);
}

function main() {
  const env = _parseEnv(path.resolve(__dirname, '../functions/.env'));
  const checks = [
    { key: 'PDL_API_KEY', group: 'Enrichment', required: 'Yes (Active Waterfall)' },
    { key: 'APOLLO_API_KEY', group: 'Enrichment', required: 'Replace expired 401 key' },
    { key: 'BATCHDATA_API_KEY', group: 'Skip-Trace (Optional)', required: 'For 1,362 Carver deeds' },
    { key: 'REALESTATEAPI_KEY', group: 'Skip-Trace (Optional)', required: 'Alternative skip-trace' },
    { key: 'GOOGLE_MAPS_API_KEY', group: 'Google Stack', required: 'Maps / Street View' },
    { key: 'GEMINI_API_KEY', group: 'Google Stack', required: 'Deal Extractor & Ad Copy' },
    { key: 'RESEND_API_KEY', group: 'Digest Email', required: 'Daily digest (rotate legacy history key)' },
    { key: 'DIGEST_WORKER_SECRET', group: 'Scale Fan-Out', required: 'Required for Cloud Tasks / SQS worker' },
    { key: 'CLICK_CONTRACTS_WEBHOOK_SECRET', group: 'Click Contracts', required: 'Shared HMAC secret w/ Kerby team' },
    { key: 'STRIPE_SECRET_KEY', group: 'Billing', required: 'Replace placeholder before paid checkout' },
    { key: 'STRIPE_WEBHOOK_SECRET', group: 'Billing', required: 'Replace placeholder before live webhooks' },
    { key: 'STRIPE_PRICE_ID_CC_SOLO', group: 'Billing', required: 'Optional explicit Stripe Price ($500)' },
    { key: 'STRIPE_PRICE_ID_CC_TEAM', group: 'Billing', required: 'Optional explicit Stripe Price ($1,250)' },
  ];

  const report = checks.map(c => ({
    group: c.group,
    key: c.key,
    configured: _isRealValue(env[c.key]),
    note: c.required,
  }));

  console.log(JSON.stringify({
    checkedAt: new Date().toISOString(),
    readyCount: report.filter(r => r.configured).length,
    pendingCount: report.filter(r => !r.configured).length,
    checks: report,
  }, null, 2));
}

main();
