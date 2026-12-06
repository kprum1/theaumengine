#!/usr/bin/env node
'use strict';
// =============================================================================
// Portable Firestore -> NDJSON + Manifest Exporter (for AWS RDS / S3 / DynamoDB)
// Secret-safe by default: `crm_secrets` is excluded unless `--include-crm-secrets`
// is explicitly specified.
//
// Usage:
//   node scripts/export_portable_snapshot.js --dry-run
//   node scripts/export_portable_snapshot.js --out /tmp/cc_snapshot --limit 500
// =============================================================================

const fs    = require('fs');
const path  = require('path');
const admin = require('./node_modules/firebase-admin');

const KEY = path.join(__dirname, 'serviceAccountKey.json');
admin.initializeApp({ credential: admin.credential.cert(require(KEY)) });
const db = admin.firestore();

const args = process.argv.slice(2);
const hasFlag = f => args.includes(f);
const getArg = (f, d = null) => { const i = args.indexOf(f); return i !== -1 && args[i + 1] ? args[i + 1] : d; };

const DRY_RUN = hasFlag('--dry-run');
const INCLUDE_SECRETS = hasFlag('--include-crm-secrets');
const OUT_DIR = getArg('--out', path.join('/tmp', `clickcontacts_export_${new Date().toISOString().slice(0, 10)}`));
const LIMIT = parseInt(getArg('--limit', '0'), 10);

const BASE_COLLECTIONS = [
  'master_leads',
  'advisor_pool',
  'lead_assignments',
  'routing_queue',
  'funnel_events',
  'routing_policies',
];

async function exportCollection(name) {
  let q = db.collection(name);
  if (LIMIT > 0) q = q.limit(LIMIT);
  const snap = await q.get();
  if (DRY_RUN) {
    return { collection: name, count: snap.size, file: null };
  }
  const filePath = path.join(OUT_DIR, `${name}.ndjson`);
  const lines = snap.docs.map(d => JSON.stringify({ id: d.id, ...d.data() }));
  fs.writeFileSync(filePath, lines.join('\n') + (lines.length ? '\n' : ''), 'utf8');
  return { collection: name, count: snap.size, file: filePath };
}

async function main() {
  const collections = INCLUDE_SECRETS ? [...BASE_COLLECTIONS, 'crm_secrets'] : BASE_COLLECTIONS;
  console.log(`\nPortable Snapshot Export | mode=${DRY_RUN ? 'DRY RUN' : 'WRITE'} | collections=${collections.join(', ')}`);
  if (!DRY_RUN) fs.mkdirSync(OUT_DIR, { recursive: true });

  const results = [];
  for (const col of collections) {
    results.push(await exportCollection(col));
  }

  const manifest = {
    schemaVersion: 'clickcontacts.export.v1',
    exportedAt: new Date().toISOString(),
    dryRun: DRY_RUN,
    includesCrmSecrets: INCLUDE_SECRETS,
    collections: results,
  };

  if (!DRY_RUN) {
    fs.writeFileSync(path.join(OUT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  }
  console.log(JSON.stringify(manifest, null, 2));
  process.exit(0);
}

main().catch(err => {
  console.error('Export failed:', err);
  process.exit(1);
});
