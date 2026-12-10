'use strict';

const crypto = require('crypto');

const ENVELOPE_FORMAT = 'aes-256-gcm-v1';
const DEFAULT_KEY_ID = 'env-v1';
const IV_BYTES = 12;
const KEY_BYTES = 32;

function _isPlaceholder(val) {
  const s = String(val || '').trim();
  if (!s) return true;
  return /^(replace_me|your_|changeme|todo|placeholder|example)/i.test(s);
}

/**
 * Parses a 32-byte encryption key from base64 (44 chars) or hex (64 chars).
 * Returns null if unset/placeholder; throws if set to an invalid format.
 */
function parseEncryptionKey(rawKey) {
  if (_isPlaceholder(rawKey)) return null;
  const trimmed = String(rawKey).trim();

  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  const b64 = Buffer.from(trimmed, 'base64');
  if (b64.length === KEY_BYTES && b64.toString('base64').replace(/=+$/, '') === trimmed.replace(/=+$/, '')) {
    return b64;
  }
  throw new Error(
    'CRM_ENCRYPTION_KEY must be a 32-byte key encoded as 64 hex chars or 44-char base64 ' +
    '(generate with: openssl rand -base64 32).'
  );
}

function isEncryptedEnvelope(obj) {
  return Boolean(
    obj &&
    typeof obj === 'object' &&
    obj.__enc === ENVELOPE_FORMAT &&
    typeof obj.iv === 'string' &&
    typeof obj.tag === 'string' &&
    typeof obj.ct === 'string'
  );
}

function _buildAad(uid) {
  return Buffer.from(`clickcontacts:crm_secrets:${String(uid || '')}`, 'utf8');
}

function encryptCrmSecretsDoc(plainObj, { key = null, uid = '', keyId = DEFAULT_KEY_ID, required = false } = {}) {
  const data = (plainObj && typeof plainObj === 'object') ? plainObj : {};
  if (!key) {
    if (required) {
      throw new Error('CRM_ENCRYPTION_KEY is required when CRM_ENCRYPTION_REQUIRED=true');
    }
    return data;
  }
  if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) {
    throw new Error('Encryption key must be a 32-byte Buffer');
  }
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  if (uid) cipher.setAAD(_buildAad(uid));
  const plaintext = Buffer.from(JSON.stringify(data), 'utf8');
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    __enc: ENVELOPE_FORMAT,
    kid: String(keyId || DEFAULT_KEY_ID),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ct: ct.toString('base64'),
    updatedAt: new Date().toISOString(),
  };
}

function decryptCrmSecretsDoc(storedObj, { key = null, uid = '' } = {}) {
  if (!storedObj || typeof storedObj !== 'object') return {};
  if (!isEncryptedEnvelope(storedObj)) {
    // Backward-compatible passthrough for legacy plaintext documents
    return storedObj;
  }
  if (!key) {
    throw new Error('Cannot decrypt CRM secrets: CRM_ENCRYPTION_KEY is not configured');
  }
  if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) {
    throw new Error('Decryption key must be a 32-byte Buffer');
  }
  const iv = Buffer.from(storedObj.iv, 'base64');
  const tag = Buffer.from(storedObj.tag, 'base64');
  const ct = Buffer.from(storedObj.ct, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  if (uid) decipher.setAAD(_buildAad(uid));
  decipher.setAuthTag(tag);
  const plainBuf = Buffer.concat([decipher.update(ct), decipher.final()]);
  const parsed = JSON.parse(plainBuf.toString('utf8'));
  return (parsed && typeof parsed === 'object') ? parsed : {};
}

function createSecretsCipher(env = process.env) {
  const key = parseEncryptionKey(env.CRM_ENCRYPTION_KEY);
  const keyId = String(env.CRM_ENCRYPTION_KEY_ID || DEFAULT_KEY_ID).trim() || DEFAULT_KEY_ID;
  const required = String(env.CRM_ENCRYPTION_REQUIRED || '').trim().toLowerCase() === 'true';

  return {
    enabled: Boolean(key),
    required,
    keyId,
    encrypt: (doc, uid = '') => encryptCrmSecretsDoc(doc, { key, uid, keyId, required }),
    decrypt: (doc, uid = '') => decryptCrmSecretsDoc(doc, { key, uid }),
  };
}

module.exports = {
  ENVELOPE_FORMAT,
  parseEncryptionKey,
  isEncryptedEnvelope,
  encryptCrmSecretsDoc,
  decryptCrmSecretsDoc,
  createSecretsCipher,
};
