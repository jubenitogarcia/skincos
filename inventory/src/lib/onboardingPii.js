// @ts-nocheck

// Onboarding PII helpers shared by the authenticated team admin routes and the
// signed identity/team-unit-contacts/v1 read. Moved verbatim from
// routes/admin.js so both surfaces encrypt, decrypt and normalize identically.

function bytesToB64UrlPii(bytes) {
  let out = '';
  for (const byte of bytes) out += String.fromCharCode(byte);
  return btoa(out).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function b64UrlToBytes(value) {
  const raw = String(value || '').replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(String(value || '').length / 4) * 4, '=');
  return Uint8Array.from(atob(raw), (char) => char.charCodeAt(0));
}

export async function encryptOnboardingPii(env, value) {
  const secret = String(env?.IDENTITY_PII_KEY || '').trim();
  if (!secret) throw new Error('IDENTITY_PII_KEY_NOT_CONFIGURED');
  const rawKey = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
  const key = await crypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(String(value || '')));
  return `v1.${bytesToB64UrlPii(iv)}.${bytesToB64UrlPii(new Uint8Array(encrypted))}`;
}

export async function decryptOnboardingToken(env, value) {
  const secret = String(env?.IDENTITY_PII_KEY || '').trim();
  const parts = String(value || '').split('.');
  if (!secret || parts.length !== 3 || parts[0] !== 'v1') return '';
  const rawKey = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
  const key = await crypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, ['decrypt']);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64UrlToBytes(parts[1]) }, key, b64UrlToBytes(parts[2]));
  return new TextDecoder().decode(plain);
}

// Brazilian mobile numbers are stored and exposed as E.164 (+55...).
export function normalizePhone(value) {
  const digits = String(value || '').replace(/\D/g, '');
  if (!digits) return '';
  const e164 = digits.startsWith('55') ? digits : `55${digits}`;
  return e164.length >= 12 && e164.length <= 13 ? `+${e164}` : '';
}
