'use strict';

/**
 * Safe Launch & Credential Readiness Checker (NEVER prints secret values).
 * Reports configured vs missing/placeholder status for all external services
 * using the canonical functions/lib/env_config.js schema.
 *
 * Usage:
 *   node scripts/check_launch_readiness.js
 *   node scripts/check_launch_readiness.js --live-probe   (safe non-mutating API key auth ping)
 */

const fs = require('fs');
const path = require('path');
const {
  isConfiguredSecret,
  getIntegrationReadinessReport,
} = require('../functions/lib/env_config');

function _parseEnv(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const map = {};
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq > 0) {
      const k = t.slice(0, eq).trim();
      const v = t.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
      map[k] = v;
    }
  }
  return map;
}

async function _safeProbe(name, fn) {
  try {
    const res = await fn();
    return { service: name, ...res };
  } catch (err) {
    return { service: name, status: 'error', detail: err.message };
  }
}

async function runLiveProbes(env) {
  const probes = [];

  if (isConfiguredSecret(env.APOLLO_API_KEY)) {
    probes.push(_safeProbe('apollo', async () => {
      const r = await fetch('https://api.apollo.io/v1/auth/health', {
        headers: { 'X-Api-Key': env.APOLLO_API_KEY.trim(), 'Cache-Control': 'no-cache' },
        signal: AbortSignal.timeout(8000),
      });
      return { httpStatus: r.status, healthy: r.ok };
    }));
  }

  if (isConfiguredSecret(env.RESEND_API_KEY)) {
    probes.push(_safeProbe('resend', async () => {
      const r = await fetch('https://api.resend.com/domains', {
        headers: { Authorization: `Bearer ${env.RESEND_API_KEY.trim()}` },
        signal: AbortSignal.timeout(8000),
      });
      const body = await r.json().catch(() => ({}));
      const verifiedDomains = Array.isArray(body?.data)
        ? body.data.filter(d => d.status === 'verified').map(d => d.name)
        : [];
      const isSendOnlyKey = (r.status === 400 || r.status === 401 || r.status === 403)
        && /restricted|only send|permission/i.test(String(body?.message || ''));
      return {
        httpStatus: r.status,
        healthy: r.ok || isSendOnlyKey,
        ...(isSendOnlyKey ? { scope: 'send_only_key' } : {}),
        verifiedDomains,
      };
    }));
  }

  if (isConfiguredSecret(env.GEMINI_API_KEY)) {
    probes.push(_safeProbe('gemini', async () => {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash?key=${encodeURIComponent(env.GEMINI_API_KEY.trim())}`, {
        signal: AbortSignal.timeout(8000),
      });
      return { httpStatus: r.status, healthy: r.ok };
    }));
  }

  if (isConfiguredSecret(env.GOOGLE_MAPS_API_KEY)) {
    probes.push(_safeProbe('google_maps_streetview', async () => {
      const r = await fetch(`https://maps.googleapis.com/maps/api/streetview/metadata?location=44.9778,-93.2650&key=${encodeURIComponent(env.GOOGLE_MAPS_API_KEY.trim())}`, {
        signal: AbortSignal.timeout(8000),
      });
      const body = await r.json().catch(() => ({}));
      return { httpStatus: r.status, apiStatus: body.status || null, healthy: r.ok && body.status === 'OK' };
    }));
  }

  if (isConfiguredSecret(env.STRIPE_SECRET_KEY)) {
    probes.push(_safeProbe('stripe', async () => {
      const r = await fetch('https://api.stripe.com/v1/balance', {
        headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY.trim()}` },
        signal: AbortSignal.timeout(8000),
      });
      const body = await r.json().catch(() => ({}));
      return { httpStatus: r.status, healthy: r.ok, livemode: Boolean(body?.livemode) };
    }));
  }

  if (isConfiguredSecret(env.PDL_API_KEY)) {
    probes.push(_safeProbe('pdl', async () => {
      const r = await fetch('https://api.peopledatalabs.com/v5/person/enrich?profile=linkedin.com/in/nonexistent-probe-check-000', {
        headers: { 'X-Api-Key': env.PDL_API_KEY.trim(), Accept: 'application/json' },
        signal: AbortSignal.timeout(8000),
      });
      // 404 means key authenticated cleanly and no match was found (0 credits consumed)
      return { httpStatus: r.status, healthy: r.status === 200 || r.status === 404 };
    }));
  }

  if (isConfiguredSecret(env.RENTCAST_API_KEY)) {
    probes.push(_safeProbe('rentcast', async () => {
      const r = await fetch('https://api.rentcast.io/v1/properties?address=000%20Nonexistent%20Probe%20Rd%2C%20Wayzata%2C%20MN%2055391', {
        headers: { 'X-Api-Key': env.RENTCAST_API_KEY.trim(), Accept: 'application/json' },
        signal: AbortSignal.timeout(8000),
      });
      return { httpStatus: r.status, healthy: r.status === 200 || r.status === 404 };
    }));
  }

  return Promise.all(probes);
}

async function main() {
  const fileEnv = _parseEnv(path.resolve(__dirname, '../functions/.env'));
  const mergedEnv = { ...fileEnv, ...process.env };
  const report = getIntegrationReadinessReport(mergedEnv);

  if (process.argv.includes('--live-probe')) {
    report.liveProbes = await runLiveProbes(mergedEnv);
  }

  console.log(JSON.stringify(report, null, 2));
}

main().catch(err => {
  console.error(err.message);
  process.exit(1);
});
