// @ts-nocheck

// GET /internal/team/unit-contacts (identity/team-unit-contacts/v1).
//
// A signed server-to-server read for the crm-api daily report: the INJETOR
// members behind the requested Workforce employee ids and the GERENTE members
// of one unit, with their decrypted, E.164-normalized mobile phone. It never
// uses a session, a CSRF token or CORS, and it never returns e-mails,
// usernames, encrypted or hashed columns, invite data, fingerprints,
// departments, history or members of other profiles. Logs carry counts only.
//
// The route exists only while TEAM_CONTACTS_READ_ENABLED === 'true', the
// unified team is enabled and both IDENTITY_TEAM_CONTACTS_READ_HMAC_KEY
// (>= 32 chars) and IDENTITY_PII_KEY are configured. Otherwise the handler
// returns null and the Worker answers exactly as it does for any unknown path.
// For a caller without a session (crm-api) that is NOT a 404: the Worker's
// global session gate answers 401 {"error":"Not authenticated"}, with
// cookie-clearing Set-Cookie and CORS headers and no TEAM_CONTACTS_* code.
// Clients must read "disabled" as any non-200 answer without a TEAM_CONTACTS_*
// code and recognise contract failures only by that code (for example
// 401 TEAM_CONTACTS_AUTH_INVALID); they must not rely on a 404.
//
// Replay guard: like the Escala schedule-public-read/v1 adapter, every
// authenticated nonce is single-use for the whole authentication window
// (|now - ts| <= 300 s). The Escala adapter keeps the nonce in a dedicated
// Durable Object; this Worker keeps it in D1 instead
// (crm_team_contacts_read_nonces, migration 0031), because a new Durable
// Object class needs a migration that `wrangler versions upload` cannot ship.
// The insert is atomic on the nonce primary key. A replay answers the same 401
// as any other authentication failure; a guard failure answers 503 and never
// becomes a read-through bypass.

import {
  TEAM_UNIT_CONTACTS_CONTRACT,
  TEAM_UNIT_CONTACTS_MAX_SKEW_SECONDS,
  TEAM_UNIT_CONTACTS_PATH,
  normalizeTeamUnitContactsSecret,
  parseTeamUnitContactsQuery,
  verifyTeamUnitContactsRequest,
} from '../lib/teamUnitContactsContract.js';
import { decryptOnboardingToken, normalizePhone } from '../lib/onboardingPii.js';
import { unifiedTeamEnabled } from '../lib/unifiedTeam.js';

const MEMBER_LIMIT = 200;
const EXCLUDED_ACCOUNT_STATES_SQL = "('SUSPENDED', 'TERMINATED')";
// Only these columns are ever read for this contract.
const MEMBER_COLUMNS_SQL = 'id, full_name, workforce_employee_id, mobile_phone_encrypted';

export function teamUnitContactsRouteEnabled(env) {
  return env?.TEAM_CONTACTS_READ_ENABLED === 'true'
    && unifiedTeamEnabled(env)
    && Boolean(normalizeTeamUnitContactsSecret(env?.IDENTITY_TEAM_CONTACTS_READ_HMAC_KEY))
    && Boolean(String(env?.IDENTITY_PII_KEY || '').trim());
}

export function teamUnitContactsRouteActive(url, env) {
  return url?.pathname === TEAM_UNIT_CONTACTS_PATH && teamUnitContactsRouteEnabled(env);
}

function contactsResponse(body, status, requestId, extraHeaders = {}) {
  const headers = new Headers({
    'content-type': 'application/json',
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  if (requestId) headers.set('x-request-id', String(requestId));
  return new Response(JSON.stringify(body), { status, headers });
}

// The Worker's shared storage, D1-binding and rate-limit guards run before
// this route. While the route is active they answer through this helper, so
// every response on the path keeps the contract shape (no CORS, no-store and
// a TEAM_CONTACTS_* code) instead of the browser-facing guard responses.
export function teamUnitContactsUnavailableResponse({ request, requestId, reason }) {
  const status = 503;
  logOutcome({ request, requestId, startedAt: Date.now(), status, reason });
  return contactsResponse({ ok: false, code: 'TEAM_CONTACTS_UNAVAILABLE' }, status, requestId);
}

function logOutcome({ request, requestId, startedAt, status, reason, unitSlug, counts }) {
  const payload = {
    level: status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info',
    event: 'team_unit_contacts',
    contract: TEAM_UNIT_CONTACTS_CONTRACT,
    request_id: requestId || null,
    method: request.method,
    path: TEAM_UNIT_CONTACTS_PATH,
    status,
    duration_ms: Date.now() - startedAt,
  };
  if (reason) payload.reason = reason;
  if (unitSlug) payload.unit = unitSlug;
  if (counts) payload.counts = counts;
  const line = JSON.stringify(payload);
  if (payload.level === 'error') console.error(line);
  else if (payload.level === 'warn') console.warn(line);
  else console.log(line);
}

async function consumeNonce(db, { nonce, timestampSeconds, nowSeconds }) {
  const expiresAt = timestampSeconds + TEAM_UNIT_CONTACTS_MAX_SKEW_SECONDS;
  const results = await db.batch([
    db.prepare('DELETE FROM crm_team_contacts_read_nonces WHERE expires_at < ?').bind(nowSeconds),
    db.prepare('INSERT INTO crm_team_contacts_read_nonces (nonce, expires_at) VALUES (?, ?) ON CONFLICT(nonce) DO NOTHING')
      .bind(nonce, expiresAt),
  ]);
  const changes = Number(results?.[1]?.meta?.changes);
  if (changes === 1) return 'FRESH';
  if (changes === 0) return 'REPLAYED';
  throw new Error('TEAM_CONTACTS_NONCE_GUARD_UNKNOWN');
}

async function loadMembers(db, { unitSlug, workforceEmployeeIds }) {
  const managersStatement = db.prepare(`SELECT ${MEMBER_COLUMNS_SQL}
    FROM crm_employee_onboarding
    WHERE profile = 'GERENTE'
      AND account_status NOT IN ${EXCLUDED_ACCOUNT_STATES_SQL}
      AND EXISTS (
        SELECT 1 FROM json_each(CASE WHEN json_valid(units_json) THEN units_json ELSE '[]' END) AS member_unit
        WHERE CAST(member_unit.value AS TEXT) = ?
      )
    ORDER BY id
    LIMIT ${MEMBER_LIMIT}`).bind(unitSlug);
  if (!workforceEmployeeIds.length) {
    const managers = await managersStatement.all();
    return { doctors: [], managers: managers?.results || [] };
  }
  const doctorsStatement = db.prepare(`SELECT ${MEMBER_COLUMNS_SQL}
    FROM crm_employee_onboarding
    WHERE profile = 'INJETOR'
      AND account_status NOT IN ${EXCLUDED_ACCOUNT_STATES_SQL}
      AND workforce_employee_id IN (${workforceEmployeeIds.map(() => '?').join(', ')})
    ORDER BY id
    LIMIT ${MEMBER_LIMIT}`).bind(...workforceEmployeeIds);
  const [doctors, managers] = await db.batch([doctorsStatement, managersStatement]);
  return { doctors: doctors?.results || [], managers: managers?.results || [] };
}

async function memberPhone(env, encrypted) {
  if (!String(encrypted ?? '').trim()) return { phone: null, phoneStatus: 'missing' };
  let plain = '';
  try {
    plain = await decryptOnboardingToken(env, encrypted);
  } catch {
    plain = '';
  }
  if (!plain) return { phone: null, phoneStatus: 'unavailable' };
  const phone = normalizePhone(plain);
  return phone ? { phone, phoneStatus: 'ok' } : { phone: null, phoneStatus: 'invalid' };
}

async function contactFor(env, row, profile) {
  const workforceEmployeeId = String(row?.workforce_employee_id ?? '').trim();
  const { phone, phoneStatus } = await memberPhone(env, row?.mobile_phone_encrypted);
  return {
    memberId: String(row?.id ?? ''),
    workforceEmployeeId: workforceEmployeeId || null,
    name: String(row?.full_name ?? '').trim(),
    profile,
    phone,
    phoneStatus,
  };
}

function contactCounts(requested, doctors, managers) {
  const phone = { ok: 0, missing: 0, invalid: 0, unavailable: 0 };
  for (const member of [...doctors, ...managers]) phone[member.phoneStatus] += 1;
  return { requested, doctors: doctors.length, managers: managers.length, phone };
}

export async function handleTeamUnitContactsRoute({ request, url, env, requestId, now = Date.now() }) {
  if (!teamUnitContactsRouteActive(url, env)) return null;
  const startedAt = Date.now();
  const respond = (body, status, { reason, unitSlug, counts, headers } = {}) => {
    logOutcome({ request, requestId, startedAt, status, reason, unitSlug, counts });
    return contactsResponse(body, status, requestId, headers);
  };

  if (request.method !== 'GET') {
    return respond(
      { ok: false, code: 'TEAM_CONTACTS_METHOD_NOT_ALLOWED' },
      405,
      { reason: 'METHOD', headers: { allow: 'GET' } },
    );
  }

  const query = parseTeamUnitContactsQuery(url.search);
  if (!query.ok) return respond({ ok: false, code: 'TEAM_CONTACTS_QUERY_INVALID' }, 400, { reason: 'QUERY' });

  const nowSeconds = Math.floor(now / 1000);
  const auth = await verifyTeamUnitContactsRequest(request, {
    secret: env.IDENTITY_TEAM_CONTACTS_READ_HMAC_KEY,
    canonicalQuery: query.canonicalQuery,
    nowSeconds,
  });
  const authInvalid = { ok: false, code: 'TEAM_CONTACTS_AUTH_INVALID' };
  if (!auth.ok) return respond(authInvalid, 401, { reason: auth.reason });

  const unavailable = { ok: false, code: 'TEAM_CONTACTS_UNAVAILABLE' };
  try {
    const nonce = await consumeNonce(env.DB, { nonce: auth.nonce, timestampSeconds: auth.timestamp, nowSeconds });
    if (nonce === 'REPLAYED') return respond(authInvalid, 401, { reason: 'REPLAYED' });
  } catch {
    return respond(unavailable, 503, { reason: 'NONCE_GUARD' });
  }

  let rows;
  try {
    rows = await loadMembers(env.DB, query);
  } catch {
    return respond(unavailable, 503, { reason: 'D1', unitSlug: query.unitSlug });
  }

  const doctors = await Promise.all(rows.doctors.map((row) => contactFor(env, row, 'INJETOR')));
  const managers = await Promise.all(rows.managers.map((row) => contactFor(env, row, 'GERENTE')));
  return respond(
    {
      ok: true,
      contract: TEAM_UNIT_CONTACTS_CONTRACT,
      unitSlug: query.unitSlug,
      doctors,
      managers,
    },
    200,
    {
      unitSlug: query.unitSlug,
      counts: contactCounts(query.workforceEmployeeIds.length, doctors, managers),
    },
  );
}
