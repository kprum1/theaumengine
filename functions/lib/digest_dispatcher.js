'use strict';

const crypto = require('crypto');
const { buildDigestContent } = require('../digest');
const { getAllDocsByRefs } = require('./firestore_repository');

const DEFAULT_DIGEST_BATCH_SIZE = 50;
const DIGEST_EMAIL_CONCURRENCY = 10;

function _hmacSha256Hex(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest('hex');
}

function _sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function _hmacSha256Buf(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function computeDigestWorkerSignature(rawPayload, secret) {
  const payload = typeof rawPayload === 'string' ? rawPayload : JSON.stringify(rawPayload || {});
  return `sha256=${_hmacSha256Hex(String(secret), payload)}`;
}

function verifyDigestWorkerSignature(rawPayload, signatureHeader, secret) {
  if (!secret || !String(secret).trim()) return false;
  if (!signatureHeader || typeof signatureHeader !== 'string') return false;
  const providedHex = signatureHeader.trim().replace(/^sha256=/i, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(providedHex)) return false;

  const expectedHex = _hmacSha256Hex(
    String(secret).trim(),
    typeof rawPayload === 'string' ? rawPayload : JSON.stringify(rawPayload || {})
  );
  return crypto.timingSafeEqual(Buffer.from(providedHex, 'hex'), Buffer.from(expectedHex, 'hex'));
}

function planDigestBatches(uids = [], batchSize = DEFAULT_DIGEST_BATCH_SIZE) {
  const clean = [...new Set((uids || []).filter(u => typeof u === 'string' && u.trim()))];
  const size = Math.max(1, Math.min(200, Number(batchSize) || DEFAULT_DIGEST_BATCH_SIZE));
  const batches = [];
  for (let i = 0; i < clean.length; i += size) {
    batches.push(clean.slice(i, i + size));
  }
  return batches;
}

function _buildAwsSigV4Headers({ url, body, region, service = 'sqs', accessKeyId, secretAccessKey, sessionToken, target, contentType = 'application/x-amz-json-1.0', amzDate }) {
  const parsed = new URL(url);
  const nowIso = amzDate || new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = nowIso.slice(0, 8);
  const canonicalUri = parsed.pathname || '/';
  const payloadHash = _sha256Hex(body);

  const baseHeaders = {
    'content-type': contentType,
    host: parsed.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': nowIso,
    'x-amz-target': target,
  };
  if (sessionToken) baseHeaders['x-amz-security-token'] = sessionToken;

  const sortedKeys = Object.keys(baseHeaders).sort();
  const canonicalHeaders = sortedKeys.map(k => `${k}:${baseHeaders[k]}\n`).join('');
  const signedHeaders = sortedKeys.join(';');

  const canonicalRequest = ['POST', canonicalUri, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', nowIso, credentialScope, _sha256Hex(canonicalRequest)].join('\n');

  const kDate = _hmacSha256Buf(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = _hmacSha256Buf(kDate, region);
  const kService = _hmacSha256Buf(kRegion, service);
  const kSigning = _hmacSha256Buf(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');

  return {
    ...baseHeaders,
    Authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

async function enqueueCloudTaskBatch({ queuePath, workerUrl, payload, workerSecret, serviceAccountEmail, accessToken, fetchImpl = fetch }) {
  const bodyStr = JSON.stringify(payload);
  const headers = { 'Content-Type': 'application/json' };
  if (workerSecret) {
    headers['X-Digest-Worker-Signature'] = computeDigestWorkerSignature(bodyStr, workerSecret);
  }

  const httpRequest = {
    httpMethod: 'POST',
    url: workerUrl,
    headers,
    body: Buffer.from(bodyStr, 'utf8').toString('base64'),
  };
  if (serviceAccountEmail) {
    httpRequest.oidcToken = { serviceAccountEmail };
  }

  const endpoint = `https://cloudtasks.googleapis.com/v2/${String(queuePath).replace(/^\/+/, '')}/tasks`;
  const resp = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ task: { httpRequest } }),
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`Cloud Tasks enqueue HTTP ${resp.status}: ${errText.slice(0, 200)}`);
  }
  return resp.json().catch(() => ({ ok: true }));
}

async function enqueueSqsBatches({ queueUrl, batchesPayload, region, accessKeyId, secretAccessKey, sessionToken, fetchImpl = fetch }) {
  const parsed = new URL(queueUrl);
  const resolvedRegion = region || parsed.hostname.split('.')[1] || 'us-east-1';
  const results = [];

  for (let i = 0; i < batchesPayload.length; i += 10) {
    const group = batchesPayload.slice(i, i + 10);
    const bodyStr = JSON.stringify({
      QueueUrl: queueUrl,
      Entries: group.map((item, idx) => ({
        Id: `digest_batch_${i + idx}`,
        MessageBody: JSON.stringify(item),
      })),
    });
    const headers = _buildAwsSigV4Headers({
      url: queueUrl,
      body: bodyStr,
      region: resolvedRegion,
      service: 'sqs',
      accessKeyId,
      secretAccessKey,
      sessionToken,
      target: 'AmazonSQS.SendMessageBatch',
    });
    const resp = await fetchImpl(queueUrl, {
      method: 'POST',
      headers,
      body: bodyStr,
    });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      throw new Error(`AWS SQS SendMessageBatch HTTP ${resp.status}: ${errText.slice(0, 200)}`);
    }
    results.push(await resp.json().catch(() => ({ ok: true })));
  }
  return results;
}

async function processDigestBatch({
  uids = [],
  byAdvisor = {},
  dateStr,
  since,
  db,
  authAdmin,
  resendClient,
}) {
  const cleanUids = [...new Set((uids || []).filter(u => typeof u === 'string' && u.trim()))];
  if (!cleanUids.length) return { sent: 0, skipped: 0, failed: 0 };

  let eventsByUid = byAdvisor;
  if ((!eventsByUid || Object.keys(eventsByUid).length === 0) && db && since) {
    eventsByUid = {};
    const snap = await db.collection('funnel_events').where('ts', '>=', since).get();
    for (const d of (snap?.docs || [])) {
      const ev = d.data() || {};
      if (!ev.advisorUid || !cleanUids.includes(ev.advisorUid)) continue;
      if (!eventsByUid[ev.advisorUid]) eventsByUid[ev.advisorUid] = [];
      eventsByUid[ev.advisorUid].push(ev);
    }
  }

  const poolRefs = cleanUids.map(uid => db.collection('advisor_pool').doc(uid));
  const poolSnaps = await getAllDocsByRefs(db, poolRefs, 200);
  const poolByUid = new Map((poolSnaps || []).filter(s => s?.exists).map(s => [s.id, s.data() || {}]));

  let sent = 0;
  let skipped = 0;
  let failed = 0;

  for (let i = 0; i < cleanUids.length; i += DIGEST_EMAIL_CONCURRENCY) {
    const chunk = cleanUids.slice(i, i + DIGEST_EMAIL_CONCURRENCY);
    const settled = await Promise.allSettled(chunk.map(async (uid) => {
      const events = eventsByUid[uid] || [];
      const userRecord = await authAdmin.getUser(uid);
      const email = userRecord?.email;
      if (!email) return 'skipped';
      const name = userRecord.displayName || email.split('@')[0];
      const poolData = poolByUid.get(uid) || {};
      const digest = buildDigestContent(name, dateStr, events, poolData);

      await resendClient.emails.send({
        from: `${digest.brand.fromName} <${digest.brand.fromEmail || 'hello@theaumengine.com'}>`,
        to: email,
        subject: digest.subject,
        text: digest.text,
        html: digest.html,
      });
      return 'sent';
    }));

    for (const res of settled) {
      if (res.status === 'fulfilled' && res.value === 'sent') sent++;
      else if (res.status === 'fulfilled') skipped++;
      else failed++;
    }
  }

  return { sent, skipped, failed };
}

function resolveDigestFanoutMode(env = process.env) {
  const explicit = String(env.DIGEST_FANOUT_MODE || '').trim().toLowerCase();
  if (explicit === 'inline' || explicit === 'cloud_tasks' || explicit === 'sqs') {
    return explicit;
  }
  if (env.CLOUD_TASKS_QUEUE_PATH && env.DIGEST_WORKER_URL) return 'cloud_tasks';
  if (env.AWS_SQS_QUEUE_URL && env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY) return 'sqs';
  return 'inline';
}

async function dispatchDigestBatches({
  runId,
  uids,
  byAdvisor,
  dateStr,
  since,
  db,
  authAdmin,
  resendClient,
  env = process.env,
  fetchImpl = fetch,
  getGoogleAccessToken = null,
}) {
  const mode = resolveDigestFanoutMode(env);
  const batches = planDigestBatches(uids, env.DIGEST_BATCH_SIZE || DEFAULT_DIGEST_BATCH_SIZE);

  if (mode === 'cloud_tasks' && batches.length > 1) {
    const token = typeof getGoogleAccessToken === 'function' ? await getGoogleAccessToken() : '';
    const settled = await Promise.allSettled(batches.map((batchUids, batchIndex) =>
      enqueueCloudTaskBatch({
        queuePath: env.CLOUD_TASKS_QUEUE_PATH,
        workerUrl: env.DIGEST_WORKER_URL,
        workerSecret: env.DIGEST_WORKER_SECRET || '',
        serviceAccountEmail: env.CLOUD_TASKS_SERVICE_ACCOUNT_EMAIL || '',
        accessToken: token,
        fetchImpl,
        payload: { runId, batchIndex, totalBatches: batches.length, uids: batchUids, dateStr, since },
      })
    ));
    const queued = settled.filter(r => r.status === 'fulfilled').length;
    const queueFailed = settled.length - queued;
    return { mode: 'cloud_tasks', queuedBatches: queued, failedBatches: queueFailed, sent: 0, skipped: 0, failed: 0 };
  }

  if (mode === 'sqs' && batches.length > 1) {
    const messages = batches.map((batchUids, batchIndex) => ({
      runId, batchIndex, totalBatches: batches.length, uids: batchUids, dateStr, since,
    }));
    await enqueueSqsBatches({
      queueUrl: env.AWS_SQS_QUEUE_URL,
      batchesPayload: messages,
      region: env.AWS_REGION,
      accessKeyId: env.AWS_ACCESS_KEY_ID,
      secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
      sessionToken: env.AWS_SESSION_TOKEN,
      fetchImpl,
    });
    return { mode: 'sqs', queuedBatches: batches.length, failedBatches: 0, sent: 0, skipped: 0, failed: 0 };
  }

  let sent = 0;
  let skipped = 0;
  let failed = 0;
  for (const batchUids of batches) {
    const res = await processDigestBatch({
      uids: batchUids,
      byAdvisor,
      dateStr,
      since,
      db,
      authAdmin,
      resendClient,
    });
    sent += res.sent;
    skipped += res.skipped;
    failed += res.failed;
  }
  return { mode: 'inline', queuedBatches: batches.length, failedBatches: 0, sent, skipped, failed };
}

module.exports = {
  DEFAULT_DIGEST_BATCH_SIZE,
  DIGEST_EMAIL_CONCURRENCY,
  computeDigestWorkerSignature,
  verifyDigestWorkerSignature,
  planDigestBatches,
  resolveDigestFanoutMode,
  enqueueCloudTaskBatch,
  enqueueSqsBatches,
  processDigestBatch,
  dispatchDigestBatches,
};
