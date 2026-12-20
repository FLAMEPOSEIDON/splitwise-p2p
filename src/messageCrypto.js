/**
 * messageCrypto.js — Authenticated AES-256-GCM encryption for messages and
 * expense descriptions synced via Supabase (wire-compatible with MessageCrypto.java v1).
 */

const crypto = require('node:crypto');

const PREFIX_V1 = 'e2ee:v1:';
const HKDF_SALT_V1 = Buffer.from('splitwise-p2p:e2ee:v1', 'utf8');
const IV_BYTES = 12;
const TAG_BYTES = 16;

function normalizeKey(raw) {
  return String(raw || '').replace(/\s+/g, '');
}

function normalizeUrl(raw) {
  let u = String(raw || '').replace(/\s+/g, '').toLowerCase();
  while (u.endsWith('/')) u = u.slice(0, -1);
  if (u.endsWith('/rest/v1')) u = u.slice(0, -'/rest/v1'.length);
  return u;
}

function getConfigFingerprint(supabaseUrl, anonKey) {
  const normUrl = normalizeUrl(supabaseUrl);
  const cleanKey = normalizeKey(anonKey);
  if (!cleanKey) return '';
  return crypto.createHash('sha256').update(`${normUrl}\0${cleanKey}`, 'utf8').digest('hex').slice(0, 6).toUpperCase();
}

function isEncrypted(text) {
  return typeof text === 'string' && (text.startsWith(PREFIX_V1) || text.startsWith('e2ee:v2:'));
}

function deriveConversationKey(supabaseUrl, anonKey, convId) {
  const normUrl = normalizeUrl(supabaseUrl);
  const cleanKey = normalizeKey(anonKey);
  const cleanConv = String(convId || '').trim();
  if (!cleanKey || !cleanConv) return null;

  const ikm = Buffer.from(`${normUrl}\0${cleanKey}`, 'utf8');
  const prk = crypto.createHmac('sha256', HKDF_SALT_V1).update(ikm).digest();
  const info = Buffer.from(`conv:${cleanConv}\u0001`, 'utf8');
  return crypto.createHmac('sha256', prk).update(info).digest();
}

function buildAad(convId, msgId, senderDeviceId) {
  return Buffer.from(`${convId || ''}\0${msgId || ''}\0${senderDeviceId || ''}`, 'utf8');
}

function encryptText(supabaseUrl, anonKey, convId, msgId, senderDeviceId, plaintext) {
  const safePlain = plaintext === null || plaintext === undefined ? '' : String(plaintext);
  if (isEncrypted(safePlain)) return safePlain;

  const key = deriveConversationKey(supabaseUrl, anonKey, convId);
  if (!key) {
    throw new Error('Cannot derive encryption key without Supabase config and conversation ID');
  }

  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(buildAad(convId, msgId, senderDeviceId));

  const enc = Buffer.concat([cipher.update(safePlain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const combined = Buffer.concat([enc, tag]);

  return `${PREFIX_V1}${iv.toString('base64')}:${combined.toString('base64')}`;
}

function decryptText(supabaseUrl, anonKey, convId, msgId, senderDeviceId, storedText) {
  if (storedText === null || storedText === undefined) return '';
  const text = String(storedText);
  if (!isEncrypted(text)) return text;
  if (!text.startsWith(PREFIX_V1)) {
    // e2ee:v2 requires Android peer ECDH private key
    return '[Encrypted message]';
  }

  try {
    const payload = text.slice(PREFIX_V1.length);
    const sep = payload.indexOf(':');
    if (sep <= 0 || sep >= payload.length - 1) {
      return '[Encrypted message]';
    }

    const iv = Buffer.from(payload.slice(0, sep), 'base64');
    const combined = Buffer.from(payload.slice(sep + 1), 'base64');
    if (iv.length !== IV_BYTES || combined.length <= TAG_BYTES) {
      return '[Encrypted message]';
    }

    const key = deriveConversationKey(supabaseUrl, anonKey, convId);
    if (!key) return '[Encrypted message]';

    const ct = combined.subarray(0, combined.length - TAG_BYTES);
    const tag = combined.subarray(combined.length - TAG_BYTES);

    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(buildAad(convId, msgId, senderDeviceId));
    decipher.setAuthTag(tag);

    const plain = Buffer.concat([decipher.update(ct), decipher.final()]);
    return plain.toString('utf8');
  } catch {
    return '[Encrypted message]';
  }
}

function isDirectConversationParticipant(convId, myDeviceId) {
  if (!convId || typeof convId !== 'string' || !convId.startsWith('dm_') || !myDeviceId) {
    return false;
  }
  const prefix = `dm_${myDeviceId}_`;
  if (convId.startsWith(prefix)) {
    return convId.length > prefix.length;
  }
  const suffix = `_${myDeviceId}`;
  return convId.endsWith(suffix) && convId.length > ('dm_'.length + suffix.length);
}

function encryptMessageForCloud(msg, fallbackConvId, supabaseUrl, anonKey) {
  const convId = msg.group_id || fallbackConvId;
  return {
    ...msg,
    text: encryptText(supabaseUrl, anonKey, convId, msg.id || '', msg.sender_device_id || '', msg.text || ''),
  };
}

function decryptCloudFieldWithFallbacks(supabaseUrl, anonKey, convId, msgId, primarySender, storedText) {
  const safeSender = primarySender || '';
  const dec = decryptText(supabaseUrl, anonKey, convId, msgId, safeSender, storedText);
  if (dec !== '[Encrypted message]') return dec;
  for (const altSender of ['', 'null']) {
    if (altSender === safeSender) continue;
    const alt = decryptText(supabaseUrl, anonKey, convId, msgId, altSender, storedText);
    if (alt !== '[Encrypted message]') return alt;
  }
  return dec;
}

function decryptMessageFromCloud(msg, fallbackConvId, supabaseUrl, anonKey) {
  const convId = msg.group_id || fallbackConvId;
  return {
    ...msg,
    text: decryptCloudFieldWithFallbacks(supabaseUrl, anonKey, convId, msg.id || '', msg.sender_device_id || '', msg.text || ''),
  };
}

function encryptExpenseForCloud(exp, groupId, supabaseUrl, anonKey) {
  return {
    ...exp,
    description: encryptText(
      supabaseUrl,
      anonKey,
      groupId,
      `exp:${exp.id || ''}`,
      exp.created_by_device || '',
      exp.description || ''
    ),
  };
}

function decryptExpenseFromCloud(exp, groupId, supabaseUrl, anonKey) {
  return {
    ...exp,
    description: decryptCloudFieldWithFallbacks(
      supabaseUrl,
      anonKey,
      groupId,
      `exp:${exp.id || ''}`,
      exp.created_by_device || '',
      exp.description || ''
    ),
  };
}

module.exports = {
  PREFIX_V1,
  isEncrypted,
  getConfigFingerprint,
  isDirectConversationParticipant,
  encryptText,
  decryptText,
  encryptMessageForCloud,
  decryptMessageFromCloud,
  encryptExpenseForCloud,
  decryptExpenseFromCloud,
};
