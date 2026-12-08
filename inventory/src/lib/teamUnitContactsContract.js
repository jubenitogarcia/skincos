// identity/team-unit-contacts/v1: the signed, read-only server-to-server
// contract through which crm-api (service "crm-api-daily-report") reads the
// contacts of one unit's doctors and managers. Its structure mirrors the
// Escala schedule-public-read/v1 contract: a fixed version and service
// identity, a bounded clock skew, an HMAC-SHA256 over a canonical message and
// a constant-time comparison. Both sides must build the message byte for byte:
//
//   team-unit-contacts/v1.<ts>.<nonce>.GET./internal/team/unit-contacts?<canonicalQuery>.crm-api-daily-report
//
// canonicalQuery = "unit=" + unitSlug + (wf.length ? "&wf=" + wf.join(",") : "")
// where wf is the de-duplicated list of Workforce employee ids sorted by plain
// JS string comparison. The server never signs the raw query string: it parses
// the request, rejects unknown or repeated parameters and recomputes the
// canonical form from the parsed values.
//
// Responses. Every contract answer is JSON with cache-control no-store and no
// CORS headers, and every contract failure carries a TEAM_CONTACTS_* code:
// 400 TEAM_CONTACTS_QUERY_INVALID, 401 TEAM_CONTACTS_AUTH_INVALID,
// 405 TEAM_CONTACTS_METHOD_NOT_ALLOWED and 503 TEAM_CONTACTS_UNAVAILABLE
// (D1, storage or rate-limit guard). A disabled route answers exactly like an
// unknown path of the Worker, which for a session-less caller is
// 401 {"error":"Not authenticated"} (no code), not a 404. A client therefore
// reads "disabled" as any non-200 answer without a TEAM_CONTACTS_* code.

import { CANONICAL_UNIT_SCOPES } from '../../../shared/identity-contract/index.js';

export const TEAM_UNIT_CONTACTS_CONTRACT = 'identity/team-unit-contacts/v1';
export const TEAM_UNIT_CONTACTS_SIGNATURE_VERSION = 'team-unit-contacts/v1';
export const TEAM_UNIT_CONTACTS_SERVICE = 'crm-api-daily-report';
export const TEAM_UNIT_CONTACTS_PATH = '/internal/team/unit-contacts';
export const TEAM_UNIT_CONTACTS_METHOD = 'GET';
export const TEAM_UNIT_CONTACTS_MAX_SKEW_SECONDS = 300;
export const TEAM_UNIT_CONTACTS_MAX_WORKFORCE_IDS = 50;
export const TEAM_UNIT_CONTACTS_MIN_SECRET_LENGTH = 32;

export const TEAM_UNIT_CONTACTS_HEADERS = Object.freeze({
  version: 'x-skincos-team-read-version',
  service: 'x-skincos-team-read-service',
  timestamp: 'x-skincos-team-read-ts',
  nonce: 'x-skincos-team-read-nonce',
  signature: 'x-skincos-team-read-signature',
});

const QUERY_KEYS = new Set(['unit', 'wf']);
const encoder = new TextEncoder();
const noncePattern = /^[A-Za-z0-9_-]{16,64}$/;
// Canonical decimal unix seconds: no sign, no leading zero, no fraction.
const timestampPattern = /^[1-9][0-9]{0,15}$/;
// base64url (no padding) of a 32-byte HMAC-SHA256 digest.
const signaturePattern = /^[A-Za-z0-9_-]{43}$/;
// Workforce ids are UUIDs today; the pattern keeps every separator used by the
// canonical query and the signed message (",", "&", "=", "?") out of them.
const workforceIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function base64UrlEncode(bytes) {
  let binary = '';
  for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function constantTimeEqual(left, right) {
  const leftValue = String(left || '');
  const rightValue = String(right || '');
  const maxLength = Math.max(leftValue.length, rightValue.length);
  let mismatch = leftValue.length ^ rightValue.length;
  for (let index = 0; index < maxLength; index += 1) {
    mismatch |= (leftValue.charCodeAt(index) || 0) ^ (rightValue.charCodeAt(index) || 0);
  }
  return mismatch === 0;
}

/**
 * The shared secret is the exact string provisioned on both sides. crm-api
 * reads it from a file and drops one trailing newline; the Worker applies the
 * same normalization so both derive identical key bytes. Anything shorter
 * than 32 characters is treated as not configured.
 */
export function normalizeTeamUnitContactsSecret(value) {
  if (typeof value !== 'string') return '';
  const secret = value.endsWith('\n') ? value.slice(0, -1) : value;
  return secret.length >= TEAM_UNIT_CONTACTS_MIN_SECRET_LENGTH ? secret : '';
}

export function isTeamUnitContactsUnit(value) {
  return CANONICAL_UNIT_SCOPES.includes(value);
}

export function isTeamUnitContactsWorkforceId(value) {
  return typeof value === 'string' && workforceIdPattern.test(value);
}

export function canonicalTeamUnitContactsWorkforceIds(ids) {
  const unique = Array.from(new Set((Array.isArray(ids) ? ids : []).map(String)));
  return unique.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

export function buildTeamUnitContactsCanonicalQuery({ unitSlug, workforceEmployeeIds = [] } = {}) {
  const wf = canonicalTeamUnitContactsWorkforceIds(workforceEmployeeIds);
  return `unit=${unitSlug}${wf.length ? `&wf=${wf.join(',')}` : ''}`;
}

export function teamUnitContactsSigningMessage({ timestamp, nonce, canonicalQuery }) {
  return [
    TEAM_UNIT_CONTACTS_SIGNATURE_VERSION,
    String(timestamp),
    String(nonce),
    TEAM_UNIT_CONTACTS_METHOD,
    `${TEAM_UNIT_CONTACTS_PATH}?${canonicalQuery}`,
    TEAM_UNIT_CONTACTS_SERVICE,
  ].join('.');
}

export async function signTeamUnitContactsMessage(secret, message) {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(String(secret)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(String(message)));
  return base64UrlEncode(signature);
}

/**
 * Reference signer for the crm-api side of the contract (used by tests and
 * interop checks). Returns the canonical query the request must carry and the
 * five contract headers.
 */
export async function createTeamUnitContactsRequest({
  secret,
  unitSlug,
  workforceEmployeeIds = [],
  timestamp = String(Math.floor(Date.now() / 1000)),
  nonce = crypto.randomUUID(),
} = {}) {
  const canonicalQuery = buildTeamUnitContactsCanonicalQuery({ unitSlug, workforceEmployeeIds });
  const signature = await signTeamUnitContactsMessage(
    secret,
    teamUnitContactsSigningMessage({ timestamp, nonce, canonicalQuery }),
  );
  return {
    canonicalQuery,
    path: `${TEAM_UNIT_CONTACTS_PATH}?${canonicalQuery}`,
    headers: {
      [TEAM_UNIT_CONTACTS_HEADERS.version]: TEAM_UNIT_CONTACTS_SIGNATURE_VERSION,
      [TEAM_UNIT_CONTACTS_HEADERS.service]: TEAM_UNIT_CONTACTS_SERVICE,
      [TEAM_UNIT_CONTACTS_HEADERS.timestamp]: String(timestamp),
      [TEAM_UNIT_CONTACTS_HEADERS.nonce]: String(nonce),
      [TEAM_UNIT_CONTACTS_HEADERS.signature]: signature,
    },
  };
}

/**
 * Parses the request query. Only `unit` (required) and `wf` (optional,
 * non-empty, comma separated) are accepted, each at most once.
 */
export function parseTeamUnitContactsQuery(search) {
  const params = new URLSearchParams(search);
  const seen = new Set();
  for (const key of params.keys()) {
    if (!QUERY_KEYS.has(key) || seen.has(key)) return { ok: false };
    seen.add(key);
  }
  const unitSlug = params.get('unit');
  if (!isTeamUnitContactsUnit(unitSlug)) return { ok: false };

  let workforceEmployeeIds = [];
  if (seen.has('wf')) {
    const items = String(params.get('wf')).split(',');
    if (items.length > TEAM_UNIT_CONTACTS_MAX_WORKFORCE_IDS) return { ok: false };
    if (!items.every(isTeamUnitContactsWorkforceId)) return { ok: false };
    workforceEmployeeIds = canonicalTeamUnitContactsWorkforceIds(items);
  }
  return {
    ok: true,
    unitSlug,
    workforceEmployeeIds,
    canonicalQuery: buildTeamUnitContactsCanonicalQuery({ unitSlug, workforceEmployeeIds }),
  };
}

/**
 * Verifies the contract headers against the canonical query recomputed by the
 * server. The returned reason is for internal counters only; callers answer
 * every failure with the same 401 body.
 */
export async function verifyTeamUnitContactsRequest(request, {
  secret,
  canonicalQuery,
  nowSeconds = Math.floor(Date.now() / 1000),
} = {}) {
  const key = normalizeTeamUnitContactsSecret(secret);
  if (!key) return { ok: false, reason: 'KEY_MISSING' };

  const header = (name) => String(request?.headers?.get(name) ?? '');
  const version = header(TEAM_UNIT_CONTACTS_HEADERS.version);
  const service = header(TEAM_UNIT_CONTACTS_HEADERS.service);
  const timestamp = header(TEAM_UNIT_CONTACTS_HEADERS.timestamp);
  const nonce = header(TEAM_UNIT_CONTACTS_HEADERS.nonce);
  const signature = header(TEAM_UNIT_CONTACTS_HEADERS.signature);

  if (version !== TEAM_UNIT_CONTACTS_SIGNATURE_VERSION) return { ok: false, reason: 'VERSION' };
  if (service !== TEAM_UNIT_CONTACTS_SERVICE) return { ok: false, reason: 'SERVICE' };
  if (!noncePattern.test(nonce)) return { ok: false, reason: 'NONCE' };
  if (!signaturePattern.test(signature)) return { ok: false, reason: 'SIGNATURE_FORMAT' };
  const timestampSeconds = timestampPattern.test(timestamp) ? Number(timestamp) : Number.NaN;
  if (!Number.isSafeInteger(timestampSeconds)) return { ok: false, reason: 'TIMESTAMP' };
  if (Math.abs(nowSeconds - timestampSeconds) > TEAM_UNIT_CONTACTS_MAX_SKEW_SECONDS) return { ok: false, reason: 'SKEW' };

  const expected = await signTeamUnitContactsMessage(
    key,
    teamUnitContactsSigningMessage({ timestamp, nonce, canonicalQuery }),
  );
  if (!constantTimeEqual(expected, signature)) return { ok: false, reason: 'SIGNATURE' };
  return { ok: true, nonce, timestamp: timestampSeconds };
}

export const __testables = {
  constantTimeEqual,
  noncePattern,
  signaturePattern,
  timestampPattern,
  workforceIdPattern,
};
