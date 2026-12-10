'use strict';

/**
 * Centralized Environment Configuration, Placeholder Detection & Readiness Schema.
 * NEVER returns or logs raw secret values — strictly boolean readiness & safe metadata.
 */

const DEFAULT_CLICK_CONTACTS_APP_URL = 'https://click-contacts.web.app';
const DEFAULT_AUM_ENGINE_APP_URL = 'https://theaumengine.web.app';
const DEFAULT_FUNCTIONS_BASE_URL = 'https://us-central1-theaumengine.cloudfunctions.net';

const ALLOWED_CLICK_CONTACTS_ORIGINS = [
  'https://click-contacts.web.app',
  'https://click-contacts.firebaseapp.com',
  'https://clickcontacts.com',
  'https://www.clickcontacts.com',
];

const ALLOWED_AUM_ENGINE_ORIGINS = [
  'https://theaumengine.web.app',
  'https://www.theaumengine.com',
  'https://theaumengine.com',
];

const PLACEHOLDER_REGEX = /^(replace[_-]?me|placeholder|changeme|todo|test_key|dummy|xxx+)$|replace[_-]?me|your[_-][a-z0-9_]+|placeholder|changeme|example\.com/i;

function isConfiguredSecret(val) {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!trimmed) return false;
  return !PLACEHOLDER_REGEX.test(trimmed);
}

function isConfiguredUrl(val) {
  if (!isConfiguredSecret(val)) return false;
  try {
    const parsed = new URL(val.trim());
    return parsed.protocol === 'https:';
  } catch (_) {
    return false;
  }
}

function resolveClickContactsAppUrl(env = process.env, requestedOrigin = '') {
  const cleanOrigin = typeof requestedOrigin === 'string' ? requestedOrigin.trim().replace(/\/+$/, '') : '';
  if (cleanOrigin && ALLOWED_CLICK_CONTACTS_ORIGINS.includes(cleanOrigin)) {
    return cleanOrigin;
  }
  const envUrl = typeof env.CLICK_CONTACTS_APP_URL === 'string' ? env.CLICK_CONTACTS_APP_URL.trim().replace(/\/+$/, '') : '';
  if (envUrl && isConfiguredUrl(envUrl)) {
    return envUrl;
  }
  return DEFAULT_CLICK_CONTACTS_APP_URL;
}

function resolveAumEngineAppUrl(env = process.env, requestedOrigin = '') {
  const cleanOrigin = typeof requestedOrigin === 'string' ? requestedOrigin.trim().replace(/\/+$/, '') : '';
  if (cleanOrigin && ALLOWED_AUM_ENGINE_ORIGINS.includes(cleanOrigin)) {
    return cleanOrigin;
  }
  const envUrl = typeof env.AUM_ENGINE_APP_URL === 'string' ? env.AUM_ENGINE_APP_URL.trim().replace(/\/+$/, '') : '';
  if (envUrl && isConfiguredUrl(envUrl)) {
    return envUrl;
  }
  return DEFAULT_AUM_ENGINE_APP_URL;
}

function resolveClickContactsFromEmail(env = process.env) {
  const configured = typeof env.CLICK_CONTACTS_FROM_EMAIL === 'string' ? env.CLICK_CONTACTS_FROM_EMAIL.trim() : '';
  if (configured && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(configured) && !PLACEHOLDER_REGEX.test(configured)) {
    return configured;
  }
  return 'hello@theaumengine.com';
}

const INTEGRATION_KEY_SPECS = [
  { key: 'PDL_API_KEY', group: 'Enrichment', kind: 'secret', required: true, note: 'Primary waterfall contact enrichment' },
  { key: 'APOLLO_API_KEY', group: 'Enrichment', kind: 'secret', required: true, note: 'B2B contact enrichment' },
  { key: 'BATCHDATA_API_KEY', group: 'Skip-Trace & Property Details (Optional)', kind: 'secret', required: false, note: 'Primary residential skip-trace + property specs (sqft/beds/baths/equity)' },
  { key: 'REALESTATEAPI_KEY', group: 'Skip-Trace & Property Details (Optional)', kind: 'secret', required: false, note: 'Fallback residential skip-trace + property specs (sqft/beds/baths/equity)' },
  { key: 'RENTCAST_API_KEY', group: 'Property Details (Optional)', kind: 'secret', required: false, note: 'Lightweight property attributes fallback (living sqft, beds, baths, lot size, tax)' },
  { key: 'GOOGLE_MAPS_API_KEY', group: 'Google Stack', kind: 'secret', required: true, note: 'Maps & Street View previews' },
  { key: 'GEMINI_API_KEY', group: 'Google Stack', kind: 'secret', required: true, note: 'Deal Extractor & Local Ad Copy' },
  { key: 'GOOGLE_ADS_DEVELOPER_TOKEN', group: 'Google Ads API (Optional)', kind: 'secret', required: false, note: 'Google Ads Data Manager API developer token' },
  { key: 'GOOGLE_ADS_CLIENT_ID', group: 'Google Ads API (Optional)', kind: 'secret', required: false, note: 'OAuth2 Client ID for direct conversion upload' },
  { key: 'GOOGLE_ADS_CLIENT_SECRET', group: 'Google Ads API (Optional)', kind: 'secret', required: false, note: 'OAuth2 Client Secret for direct conversion upload' },
  { key: 'GOOGLE_ADS_REFRESH_TOKEN', group: 'Google Ads API (Optional)', kind: 'secret', required: false, note: 'OAuth2 Refresh Token for direct conversion upload' },
  { key: 'GOOGLE_ADS_CUSTOMER_ID', group: 'Google Ads API (Optional)', kind: 'secret', required: false, note: '10-digit Google Ads Customer ID (no hyphens required)' },
  { key: 'RESEND_API_KEY', group: 'Digest Email', kind: 'secret', required: true, note: 'Daily digest email delivery' },
  { key: 'CLICK_CONTACTS_FROM_EMAIL', group: 'Custom Domain', kind: 'email', required: false, note: 'Branded sender (e.g. hello@clickcontacts.com once verified in Resend)' },
  { key: 'CLICK_CONTACTS_APP_URL', group: 'Custom Domain', kind: 'url', required: false, note: 'Primary Click Contacts URL (defaults to https://click-contacts.web.app)' },
  { key: 'DIGEST_WORKER_SECRET', group: 'Scale Fan-Out', kind: 'secret', required: false, note: 'HMAC secret for Cloud Tasks / AWS SQS digest worker' },
  { key: 'CRM_ENCRYPTION_KEY', group: 'Security', kind: 'secret', required: true, note: '32-byte AES-256-GCM key for encrypting brokerage CRM credentials at rest' },
  { key: 'CLICK_CONTRACTS_WEBHOOK_SECRET', group: 'Click Contracts', kind: 'secret', required: true, note: 'Shared HMAC-SHA256 secret with Kerby team (inbound + outbound)' },
  { key: 'CLICK_CONTRACTS_OUTBOUND_WEBHOOK_URL', group: 'Click Contracts', kind: 'url', required: false, note: 'Partner HTTPS endpoint for server-to-server deal handoff push' },
  { key: 'STRIPE_SECRET_KEY', group: 'Billing', kind: 'secret', required: true, note: 'Live Stripe secret key (sk_live_... or sk_test_...)' },
  { key: 'STRIPE_WEBHOOK_SECRET', group: 'Billing', kind: 'secret', required: true, note: 'Stripe webhook signing secret (whsec_...)' },
  { key: 'STRIPE_PRICE_ID_CC_SOLO', group: 'Billing', kind: 'secret', required: false, note: 'Optional Stripe Price ID for Solo seat ($500 one-time or recurring)' },
  { key: 'STRIPE_PRICE_ID_CC_TEAM', group: 'Billing', kind: 'secret', required: false, note: 'Optional Stripe Price ID for Team seat ($1,250 one-time or recurring)' },
];

function _checkSpecConfigured(spec, rawVal) {
  if (spec.kind === 'url') return isConfiguredUrl(rawVal);
  if (spec.kind === 'email') {
    return typeof rawVal === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawVal.trim()) && !PLACEHOLDER_REGEX.test(rawVal.trim());
  }
  return isConfiguredSecret(rawVal);
}

function getIntegrationReadinessReport(env = process.env) {
  const checks = INTEGRATION_KEY_SPECS.map(spec => ({
    group: spec.group,
    key: spec.key,
    required: spec.required,
    configured: _checkSpecConfigured(spec, env[spec.key]),
    note: spec.note,
  }));

  const byKey = Object.fromEntries(checks.map(c => [c.key, c.configured]));
  const propertyDetailProviders = [
    byKey.BATCHDATA_API_KEY ? 'batchdata' : null,
    byKey.REALESTATEAPI_KEY ? 'realestateapi' : null,
    byKey.RENTCAST_API_KEY ? 'rentcast' : null,
  ].filter(Boolean);

  const capabilities = {
    enrichmentWaterfall: {
      pdl: byKey.PDL_API_KEY,
      apollo: byKey.APOLLO_API_KEY,
      skipTrace: byKey.BATCHDATA_API_KEY || byKey.REALESTATEAPI_KEY,
      skipTraceProvider: byKey.BATCHDATA_API_KEY
        ? (byKey.REALESTATEAPI_KEY ? 'batchdata+realestateapi' : 'batchdata')
        : (byKey.REALESTATEAPI_KEY ? 'realestateapi' : 'none'),
      propertyDetails: propertyDetailProviders.length > 0,
      propertyDetailsProvider: propertyDetailProviders.length ? propertyDetailProviders.join('+') : 'gis_only',
    },
    googleStack: {
      mapsStreetView: byKey.GOOGLE_MAPS_API_KEY,
      geminiAi: byKey.GEMINI_API_KEY,
      adsDirectUpload: Boolean(
        byKey.GOOGLE_ADS_DEVELOPER_TOKEN &&
        byKey.GOOGLE_ADS_CLIENT_ID &&
        byKey.GOOGLE_ADS_CLIENT_SECRET &&
        byKey.GOOGLE_ADS_REFRESH_TOKEN &&
        byKey.GOOGLE_ADS_CUSTOMER_ID
      ),
    },
    clickContracts: {
      inboundWebhookReady: byKey.CLICK_CONTRACTS_WEBHOOK_SECRET,
      outboundPushReady: Boolean(
        byKey.CLICK_CONTRACTS_OUTBOUND_WEBHOOK_URL &&
        (isConfiguredSecret(env.CLICK_CONTRACTS_OUTBOUND_SECRET) || byKey.CLICK_CONTRACTS_WEBHOOK_SECRET)
      ),
      inboundWebhookUrl: `${DEFAULT_FUNCTIONS_BASE_URL}/clickContractsWebhook`,
    },
    stripeBilling: {
      checkoutReady: byKey.STRIPE_SECRET_KEY,
      webhookReady: byKey.STRIPE_SECRET_KEY && byKey.STRIPE_WEBHOOK_SECRET,
      portalReady: byKey.STRIPE_SECRET_KEY,
      explicitPriceIds: {
        solo: byKey.STRIPE_PRICE_ID_CC_SOLO,
        team: byKey.STRIPE_PRICE_ID_CC_TEAM,
      },
      webhookUrl: `${DEFAULT_FUNCTIONS_BASE_URL}/stripeWebhook`,
      checkoutModeOverride: String(env.STRIPE_CHECKOUT_MODE || 'auto').trim().toLowerCase(),
    },
    digestAndScale: {
      resendReady: byKey.RESEND_API_KEY,
      workerSecretReady: byKey.DIGEST_WORKER_SECRET,
      workerUrl: `${DEFAULT_FUNCTIONS_BASE_URL}/processDailyDigestBatch`,
      clickContactsFromEmail: resolveClickContactsFromEmail(env),
      clickContactsAppUrl: resolveClickContactsAppUrl(env),
    },
    security: {
      crmEncryptionReady: byKey.CRM_ENCRYPTION_KEY,
      crmEncryptionRequired: String(env.CRM_ENCRYPTION_REQUIRED || '').trim().toLowerCase() === 'true',
    },
  };

  return {
    checkedAt: new Date().toISOString(),
    readyCount: checks.filter(c => c.configured).length,
    pendingCount: checks.filter(c => !c.configured).length,
    requiredPendingCount: checks.filter(c => c.required && !c.configured).length,
    capabilities,
    checks,
  };
}

module.exports = {
  DEFAULT_CLICK_CONTACTS_APP_URL,
  DEFAULT_AUM_ENGINE_APP_URL,
  DEFAULT_FUNCTIONS_BASE_URL,
  ALLOWED_CLICK_CONTACTS_ORIGINS,
  ALLOWED_AUM_ENGINE_ORIGINS,
  INTEGRATION_KEY_SPECS,
  isConfiguredSecret,
  isConfiguredUrl,
  resolveClickContactsAppUrl,
  resolveAumEngineAppUrl,
  resolveClickContactsFromEmail,
  getIntegrationReadinessReport,
};
