'use strict';

/**
 * Per-User Daily Rate Limiter & Seat Subscription Guard for Paid Backend Callables.
 * Works identically across Firestore (`rate_limit_counters/{uid}__{action}__{day}`),
 * PostgreSQL (`rate_limit_counters` table), and portable REST / Cloud Functions.
 */

const DEFAULT_DAILY_LIMITS = {
  gemini_extract: { standard: 60,  operator: 500,  demo: 15 },
  gemini_ad_copy: { standard: 30,  operator: 300,  demo: 10 },
  street_view:    { standard: 150, operator: 1000, demo: 40 },
  enrich_lead:    { standard: 25,  operator: 250,  demo: 5  },
  crm_sync:       { standard: 200, operator: 2000, demo: 20 },
};

const ENV_OVERRIDE_KEYS = {
  gemini_extract: 'RATE_LIMIT_GEMINI_EXTRACT_DAY',
  gemini_ad_copy: 'RATE_LIMIT_GEMINI_AD_COPY_DAY',
  street_view:    'RATE_LIMIT_STREET_VIEW_DAY',
  enrich_lead:    'RATE_LIMIT_ENRICH_DAY',
  crm_sync:       'RATE_LIMIT_CRM_SYNC_DAY',
};

const BLOCKED_SUBSCRIPTION_STATUSES = new Set(['canceled', 'unpaid']);

function utcDayBucket(now = new Date()) {
  return new Date(now).toISOString().slice(0, 10);
}

function resolveDailyLimit(action, { isOperator = false, email = '', env = process.env } = {}) {
  const cfg = DEFAULT_DAILY_LIMITS[action] || { standard: 100, operator: 1000, demo: 20 };
  const envKey = ENV_OVERRIDE_KEYS[action];
  const envRaw = envKey ? Number(env?.[envKey]) : NaN;
  if (Number.isFinite(envRaw) && envRaw > 0 && !isOperator) {
    return Math.floor(envRaw);
  }
  if (isOperator) return cfg.operator;
  if (String(email || '').trim().toLowerCase() === 'demo@clickcontacts.com') return cfg.demo;
  return cfg.standard;
}

async function enforceRateLimit({ repo, caller, action, env = process.env, now = new Date() }) {
  if (!caller?.uid || !repo || typeof repo.consumeRateLimit !== 'function') {
    return { allowed: true, skipped: true };
  }
  const isOperator = typeof repo.isOperatorEmail === 'function' && repo.isOperatorEmail(caller.email);
  const limit = resolveDailyLimit(action, { isOperator, email: caller.email, env });
  const bucket = utcDayBucket(now);

  const res = await repo.consumeRateLimit({
    uid: caller.uid,
    action,
    bucket,
    limit,
  });

  if (!res.allowed) {
    const err = new Error(`Daily usage limit reached for ${action.replace(/_/g, ' ')} (${limit}/day). Resets at 00:00 UTC.`);
    err.code = 'resource-exhausted';
    err.limit = limit;
    err.count = res.count;
    err.bucket = bucket;
    throw err;
  }
  return res;
}

async function assertActiveSeat({ repo, caller }) {
  if (!caller?.uid || !repo || typeof repo.getAdvisorPoolDoc !== 'function') return;
  if (typeof repo.isOperatorEmail === 'function' && repo.isOperatorEmail(caller.email)) return;
  const pool = await repo.getAdvisorPoolDoc(caller.uid).catch(() => null);
  const status = String(pool?.subscriptionStatus || '').trim().toLowerCase();
  if (BLOCKED_SUBSCRIPTION_STATUSES.has(status)) {
    const err = new Error('Your Click Contacts subscription is currently paused. Update billing to resume workspace actions.');
    err.code = 'permission-denied';
    throw err;
  }
}

module.exports = {
  DEFAULT_DAILY_LIMITS,
  BLOCKED_SUBSCRIPTION_STATUSES,
  utcDayBucket,
  resolveDailyLimit,
  enforceRateLimit,
  assertActiveSeat,
};
