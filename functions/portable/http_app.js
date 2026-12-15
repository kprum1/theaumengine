'use strict';

const handlers = require('../lib/service_handlers');
const { verifyDigestWorkerSignature } = require('../lib/digest_dispatcher');

const DEFAULT_ALLOW_ORIGINS = [
  'https://click-contacts.web.app',
  'https://click-contacts.firebaseapp.com',
  'https://clickcontacts.com',
  'https://www.clickcontacts.com',
  'https://theaumengine.web.app',
  'https://www.theaumengine.com',
];

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
};

function _corsHeaders(origin, env = process.env) {
  const configured = String(env.CORS_ALLOW_ORIGINS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  const allowed = configured.length ? configured : DEFAULT_ALLOW_ORIGINS;
  const headers = {
    ...SECURITY_HEADERS,
    'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-ClickContracts-Signature,Stripe-Signature',
    'Vary': 'Origin',
  };
  if (origin && allowed.includes(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
  } else if (!origin && allowed.length) {
    headers['Access-Control-Allow-Origin'] = allowed[0];
  }
  return headers;
}

function _mapServiceErrorStatus(err) {
  switch (err?.code) {
    case 'unauthenticated': return 401;
    case 'permission-denied': return 403;
    case 'not-found': return 404;
    case 'invalid-argument': return 400;
    case 'failed-precondition': return 412;
    case 'resource-exhausted': return 429;
    default: return 500;
  }
}

function _parseQueryParams(rawPath) {
  const qIdx = String(rawPath || '').indexOf('?');
  if (qIdx < 0) return {};
  const qs = String(rawPath).slice(qIdx + 1);
  const params = {};
  for (const [k, v] of new URLSearchParams(qs).entries()) {
    params[k] = v;
  }
  return params;
}

function createPortableApp({
  repo,
  verifyBearerToken,
  digestBatchHandler = null,
  stripeClient = null,
  env = process.env,
}) {
  async function handleRequest({ method = 'GET', path = '/', headers = {}, rawBody = '' }) {
    const cleanMethod = String(method).toUpperCase();
    const cleanPath   = String(path).split('?')[0].replace(/\/+$/, '') || '/';
    const queryParams = _parseQueryParams(path);
    const lowerHeaders = {};
    for (const [k, v] of Object.entries(headers || {})) {
      lowerHeaders[String(k).toLowerCase()] = v;
    }
    const cors = _corsHeaders(lowerHeaders.origin, env);

    if (cleanMethod === 'OPTIONS') {
      return { status: 204, headers: cors, body: '' };
    }

    if (cleanMethod === 'GET' && cleanPath === '/health') {
      return {
        status: 200,
        headers: { 'Content-Type': 'application/json', ...cors },
        body: JSON.stringify({
          ok: true,
          runtime: 'click-contacts-portable-v2',
          dbBackend: repo?.backend || 'firestore',
          authProvider: env.AUTH_PROVIDER || (env.OIDC_JWKS_URL ? 'oidc_jwks' : 'firebase'),
          ts: new Date().toISOString(),
        }),
      };
    }

    // Stripe webhook requires raw unmodified body before JSON parsing
    if (cleanMethod === 'POST' && cleanPath === '/v1/webhooks/stripe') {
      const sig = lowerHeaders['stripe-signature'] || '';
      const res = await handlers.handleStripeWebhook({
        repo,
        env,
        rawBody: typeof rawBody === 'string' ? rawBody : JSON.stringify(rawBody || {}),
        signatureHeader: sig,
        stripeClient,
      });
      return {
        status: res.status,
        headers: { 'Content-Type': 'application/json', ...cors },
        body: JSON.stringify(res.body),
      };
    }

    let parsedBody = {};
    if (rawBody) {
      try {
        parsedBody = typeof rawBody === 'string' ? JSON.parse(rawBody) : rawBody;
      } catch (_) {
        return {
          status: 400,
          headers: { 'Content-Type': 'application/json', ...cors },
          body: JSON.stringify({ error: 'Invalid JSON request body' }),
        };
      }
    }

    // Public Stripe Checkout session endpoint (matches Cloud Function createCheckoutSession)
    if (cleanMethod === 'POST' && cleanPath === '/v1/billing/checkout') {
      const res = await handlers.createCheckoutSession({
        env,
        body: parsedBody,
        originHeader: lowerHeaders.origin || '',
        stripeClient,
      });
      return {
        status: res.status,
        headers: { 'Content-Type': 'application/json', ...cors },
        body: JSON.stringify(res.body),
      };
    }

    // Inbound HMAC-authenticated webhook (no Bearer JWT required)
    if (cleanMethod === 'POST' && cleanPath === '/v1/webhooks/click-contracts') {
      const sig = lowerHeaders['x-clickcontracts-signature'] || lowerHeaders['x-signature-256'] || '';
      const res = await handlers.handleClickContractsWebhook({
        repo,
        env,
        rawBody,
        signatureHeader: sig,
        body: parsedBody,
      });
      return {
        status: res.status,
        headers: { 'Content-Type': 'application/json', ...cors },
        body: JSON.stringify(res.body),
      };
    }

    // Internal HMAC-authenticated digest worker batch route (Cloud Tasks / AWS SQS consumer)
    if (cleanMethod === 'POST' && cleanPath === '/v1/internal/digest-batch') {
      const workerSecret = env.DIGEST_WORKER_SECRET;
      if (!workerSecret || !String(workerSecret).trim()) {
        return {
          status: 503,
          headers: { 'Content-Type': 'application/json', ...cors },
          body: JSON.stringify({ error: 'DIGEST_WORKER_SECRET not configured yet' }),
        };
      }
      const sig = lowerHeaders['x-digest-worker-signature'] || '';
      if (!verifyDigestWorkerSignature(rawBody || JSON.stringify(parsedBody || {}), sig, workerSecret)) {
        return {
          status: 401,
          headers: { 'Content-Type': 'application/json', ...cors },
          body: JSON.stringify({ error: 'Invalid digest worker signature' }),
        };
      }
      if (typeof digestBatchHandler !== 'function') {
        return {
          status: 501,
          headers: { 'Content-Type': 'application/json', ...cors },
          body: JSON.stringify({ error: 'Digest batch handler not configured in this runtime' }),
        };
      }
      const out = await digestBatchHandler(parsedBody || {});
      return {
        status: 200,
        headers: { 'Content-Type': 'application/json', ...cors },
        body: JSON.stringify({ ok: true, ...out }),
      };
    }

    // All remaining /v1/* endpoints require verified JWT Bearer token
    let caller;
    try {
      caller = await verifyBearerToken(lowerHeaders.authorization);
    } catch (err) {
      return {
        status: 401,
        headers: { 'Content-Type': 'application/json', ...cors },
        body: JSON.stringify({ error: err?.message || 'Unauthorized' }),
      };
    }

    try {
      let result;
      const assignmentMatch = cleanPath.match(/^\/v1\/assignments\/([^/]+)$/);
      const workspaceDocMatch = cleanPath.match(/^\/v1\/workspace\/([^/]+)$/);

      if (cleanMethod === 'POST' && cleanPath === '/v1/leads') {
        result = await repo.getLeadsForCaller({
          callerUid: caller.uid,
          callerEmail: caller.email,
          ids: parsedBody.ids,
          advisorMode: parsedBody.advisorMode,
          vertical: parsedBody.vertical,
        });
      } else if (cleanMethod === 'POST' && cleanPath === '/v1/leads/search') {
        result = await handlers.searchLeads({ repo, caller, data: parsedBody });
      } else if (cleanMethod === 'POST' && cleanPath === '/v1/leads/enrich') {
        result = await handlers.enrichLead({ repo, env, caller, data: parsedBody });
      } else if (cleanMethod === 'GET' && cleanPath === '/v1/assignments') {
        result = await handlers.listAssignments({ repo, caller, data: queryParams });
      } else if (cleanMethod === 'POST' && cleanPath === '/v1/assignments') {
        result = await handlers.createAssignment({ repo, caller, data: parsedBody });
      } else if ((cleanMethod === 'PATCH' || cleanMethod === 'PUT' || cleanMethod === 'POST') && assignmentMatch) {
        result = await handlers.updateAssignment({
          repo,
          caller,
          assignmentId: decodeURIComponent(assignmentMatch[1]),
          data: parsedBody,
        });
      } else if (cleanMethod === 'GET' && cleanPath === '/v1/workspace') {
        result = await handlers.getWorkspace({ repo, caller });
      } else if ((cleanMethod === 'PUT' || cleanMethod === 'POST') && workspaceDocMatch) {
        result = await handlers.saveWorkspaceDoc({
          repo,
          caller,
          docName: decodeURIComponent(workspaceDocMatch[1]),
          data: parsedBody,
        });
      } else if (cleanMethod === 'GET' && cleanPath === '/v1/settings') {
        result = await handlers.getSettings({ repo, caller });
      } else if ((cleanMethod === 'PUT' || cleanMethod === 'POST' || cleanMethod === 'PATCH') && cleanPath === '/v1/settings') {
        result = await handlers.saveSettings({ repo, caller, data: parsedBody });
      } else if (cleanMethod === 'GET' && cleanPath === '/v1/outcomes') {
        result = await handlers.listOutcomes({ repo, caller, data: queryParams });
      } else if (cleanMethod === 'POST' && cleanPath === '/v1/outcomes') {
        result = await handlers.createOutcome({ repo, caller, data: parsedBody });
      } else if (cleanMethod === 'POST' && cleanPath === '/v1/billing/portal') {
        result = await handlers.createBillingPortal({ repo, env, caller, data: parsedBody, stripeClient });
      } else if ((cleanMethod === 'GET' || cleanMethod === 'POST') && cleanPath === '/v1/crm/status') {
        result = await handlers.getCrmStatus({ repo, caller });
      } else if (cleanMethod === 'POST' && cleanPath === '/v1/crm/config') {
        result = await handlers.saveCrmConfig({ repo, caller, data: parsedBody });
      } else if (cleanMethod === 'POST' && cleanPath === '/v1/crm/sync') {
        result = await handlers.syncLead({ repo, env, caller, data: parsedBody });
      } else if (cleanMethod === 'POST' && cleanPath === '/v1/crm/sync-bulk') {
        result = await handlers.syncLeadsBulk({ repo, env, caller, data: parsedBody });
      } else if (cleanMethod === 'POST' && cleanPath === '/v1/google/extract-deal') {
        result = await handlers.extractDeal({ repo, env, caller, data: parsedBody });
      } else if (cleanMethod === 'POST' && cleanPath === '/v1/google/ad-copy') {
        result = await handlers.generateAdCopy({ repo, env, caller, data: parsedBody });
      } else if (cleanMethod === 'POST' && cleanPath === '/v1/google/street-view') {
        result = await handlers.getStreetView({ repo, env, caller, data: parsedBody });
      } else if (cleanMethod === 'POST' && cleanPath === '/v1/google/ads-conversions') {
        result = await handlers.exportAds({ repo, env, caller, data: parsedBody });
      } else if (cleanMethod === 'GET' && cleanPath === '/v1/suppression') {
        result = await handlers.listSuppressed({ repo, caller, data: queryParams });
      } else if (cleanMethod === 'POST' && cleanPath === '/v1/suppression') {
        result = await handlers.suppressContact({ repo, caller, data: parsedBody });
      } else if (cleanMethod === 'POST' && cleanPath === '/v1/suppression/clear') {
        result = await handlers.clearSuppression({ repo, caller, data: parsedBody });
      } else if (cleanMethod === 'POST' && cleanPath === '/v1/intel/ripple-radar') {
        result = await handlers.runRippleRadar({ repo, caller, data: parsedBody });
      } else if ((cleanMethod === 'GET' || cleanMethod === 'POST') && cleanPath === '/v1/intel/equity-refi') {
        result = await handlers.scanEquityAndRefiOpportunities({ repo, caller, data: { ...queryParams, ...parsedBody } });
      } else if (cleanMethod === 'POST' && cleanPath === '/v1/click-contracts/handoff') {
        result = await handlers.pushClickContractsHandoff({ repo, env, caller, data: parsedBody });
      } else if ((cleanMethod === 'GET' || cleanMethod === 'POST') && cleanPath === '/v1/admin/readiness') {
        result = await handlers.getIntegrationReadiness({ repo, env, caller });
      } else {
        return {
          status: 404,
          headers: { 'Content-Type': 'application/json', ...cors },
          body: JSON.stringify({ error: `Route not found: ${cleanMethod} ${cleanPath}` }),
        };
      }

      return {
        status: 200,
        headers: { 'Content-Type': 'application/json', ...cors },
        body: JSON.stringify(result),
      };
    } catch (err) {
      return {
        status: err?.status || _mapServiceErrorStatus(err),
        headers: { 'Content-Type': 'application/json', ...cors },
        body: JSON.stringify({
          error: err?.message || 'Internal error',
          ...(err?.unconfigured ? { unconfigured: true } : {}),
        }),
      };
    }
  }

  return { handleRequest };
}

module.exports = { createPortableApp };
