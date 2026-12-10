'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ADM_DIR = path.resolve(__dirname, '../..');
const FUNCTIONS_DIR = path.join(ADM_DIR, 'functions');

function collectJsFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectJsFiles(full, out);
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

function runNode(args, cwd) {
  const res = spawnSync(process.execPath, args, { cwd, stdio: 'inherit', env: process.env });
  if (res.status !== 0) {
    process.exit(res.status || 1);
  }
}

console.log('=== 1. Backend JS Syntax Check (functions/**/*.js) ===');
const jsFiles = collectJsFiles(FUNCTIONS_DIR);
for (const file of jsFiles) {
  runNode(['-c', file], ADM_DIR);
}
console.log(`PASS: Syntax valid across ${jsFiles.length} backend JS files\n`);

const suites = [
  'verify_all.js',
  'verify_google_and_qa.js',
  'verify_scale_crm_portable.js',
  'verify_sprint2_scale.js',
  'verify_integrations_wiring.js',
  'verify_property_specs.js',
  'verify_security_hardening.js',
  'verify_aws_parity.js',
  'verify_multi_agent_e2e.js',
  'verify_gate1_launch_controls.js',
];

for (const suite of suites) {
  console.log(`=== Running ${suite} ===`);
  runNode([path.join(__dirname, suite)], ADM_DIR);
  console.log('');
}

console.log('ALL BACKEND + CROSS-REPO VERIFICATION SUITES PASSED.');
