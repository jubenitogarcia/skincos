import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import test, { after, before } from 'node:test'
import wrangler from 'wrangler'
import worker, { encodeSessionV2 } from '../src/worker.js'
import { encryptOnboardingPii } from '../src/lib/onboardingPii.js'
import {
  TEAM_UNIT_CONTACTS_HEADERS,
  buildTeamUnitContactsCanonicalQuery,
  canonicalTeamUnitContactsWorkforceIds,
  createTeamUnitContactsRequest,
  normalizeTeamUnitContactsSecret,
  parseTeamUnitContactsQuery,
  signTeamUnitContactsMessage,
  teamUnitContactsSigningMessage,
  verifyTeamUnitContactsRequest,
} from '../src/lib/teamUnitContactsContract.js'
import { handleTeamUnitContactsRoute, teamUnitContactsRouteEnabled } from '../src/routes/teamContacts.js'

const { getPlatformProxy } = wrangler

// All fixture data is fictitious: synthetic names, example.invalid e-mails and
// +55 51 9000-000x phone numbers.
const HMAC_KEY = 'team-contacts-test-hmac-key-0123456789'
const PII_KEY = 'team-contacts-test-pii-key'
const SESSION_SECRET = 'team-contacts-test-session-secret'
const ORIGIN = 'https://crm.skincos.com.br'
const BASE = 'https://api.skincos.com.br/insumos'
const PATH = '/internal/team/unit-contacts'

// Fixed interoperability vector: crm-api must produce this exact signature.
const VECTOR = Object.freeze({
  key: 'k'.repeat(32),
  ts: '1796740000',
  nonce: 'nonce-0123456789abcdef',
  unit: 'novo-hamburgo',
  wf: ['wf-b', 'wf-a', 'wf-b'],
  canonical: 'unit=novo-hamburgo&wf=wf-a,wf-b',
  message: 'team-unit-contacts/v1.1796740000.nonce-0123456789abcdef.GET./internal/team/unit-contacts?unit=novo-hamburgo&wf=wf-a,wf-b.crm-api-daily-report',
})
const VECTOR_SIGNATURE = createHmac('sha256', Buffer.from(VECTOR.key, 'utf8')).update(VECTOR.message, 'utf8').digest('base64url')

const FORBIDDEN_SQL = /email|username|_hash|invite|fingerprint|department|job_title|created_by|idempotency|correlation|history|audit/i

// ---------------------------------------------------------------------------
// Local D1 (wrangler platform proxy) with the identity and onboarding schema.

const SCHEMA_MIGRATIONS = [
  '0001_init.sql', '0002_backups.sql', '0003_share_history.sql', '0004_insumos_d1.sql',
  '0005_invites.sql', '0006_categories_policy.sql', '0007_user_prefs.sql', '0008_auth_attempts.sql',
  '0009_password_resets.sql', '0010_ponto.sql', '0011_crm_users_and_modules.sql',
  '0012_item_policy.sql', '0013_insumos_barcodes.sql', '0014_insumos_movements_agg.sql',
  '0015_password_reset_codes.sql', '0016_personal_invites.sql', '0017_employee_onboarding.sql',
  '0018_onboarding_consistency.sql', '0024_unified_team_identity.sql',
  '0025_onboarding_idempotency_fingerprint.sql', '0026_unified_invite_identity.sql',
  '0027_crm_employee_account_links.sql', '0028_unified_team_query_indexes.sql',
  '0031_team_contacts_read_nonces.sql',
]

// Same statement splitter as tests/unifiedTeamAccountScope.test.mjs.
function splitMigrationSql(sql) {
  const statements = []
  let buffer = ''
  let quote = null
  let lineComment = false
  let blockComment = false
  let compound = false
  for (let index = 0; index < sql.length; index += 1) {
    const char = sql[index]
    const next = sql[index + 1] || ''
    if (lineComment) {
      if (char === '\n') { buffer += char; lineComment = false }
      continue
    }
    if (blockComment) {
      if (char === '*' && next === '/') { blockComment = false; index += 1 }
      continue
    }
    if (!quote && char === '-' && next === '-') { lineComment = true; buffer += '\n'; index += 1; continue }
    if (!quote && char === '/' && next === '*') { blockComment = true; index += 1; continue }
    if (quote) {
      buffer += char
      if (char === quote && sql[index - 1] !== '\\') quote = null
      continue
    }
    if (char === "'" || char === '"' || char === '`') { quote = char; buffer += char; continue }
    buffer += char
    if (!compound && /CREATE\s+TRIGGER[\s\S]*\bBEGIN\s*$/i.test(buffer)) compound = true
    if (char === ';' && (!compound || /\bEND\s*;\s*$/i.test(buffer))) {
      const statement = buffer.slice(0, -1).trim()
      if (statement) statements.push(statement)
      buffer = ''
      compound = false
    }
  }
  if (buffer.trim()) statements.push(buffer.trim())
  return statements
}

async function applyMigration(database, name) {
  const sql = await readFile(new URL(`../migrations/${name}`, import.meta.url), 'utf8')
  for (const statement of splitMigrationSql(sql)) await database.prepare(statement).run()
}

let proxy
let database

before(async () => {
  proxy = await getPlatformProxy({
    configPath: fileURLToPath(new URL('../wrangler.toml', import.meta.url)),
    persist: false,
    remoteBindings: false,
  })
  database = proxy.env.DB
  for (const name of SCHEMA_MIGRATIONS) await applyMigration(database, name)
})

after(async () => {
  await proxy?.dispose?.()
})

// Records every statement and can fail chosen ones, as a D1 outage would.
function instrumented(db, { fail = () => false } = {}) {
  const calls = []
  const guard = (kind, sql) => {
    calls.push({ kind, sql })
    if (fail(sql)) throw new Error('D1 unavailable (synthetic)')
  }
  const wrap = (sql, inner) => ({
    sql,
    inner,
    bind: (...values) => wrap(sql, inner.bind(...values)),
    async first(column) { guard('first', sql); return column === undefined ? inner.first() : inner.first(column) },
    async all() { guard('all', sql); return inner.all() },
    async run() { guard('run', sql); return inner.run() },
    async raw(options) { guard('raw', sql); return inner.raw(options) },
  })
  return {
    calls,
    prepare: (sql) => wrap(sql, db.prepare(sql)),
    async batch(statements) {
      for (const statement of statements) guard('batch', statement.sql)
      return db.batch(statements.map((statement) => statement.inner))
    },
    exec: (sql) => db.exec(sql),
  }
}

async function encryptPhone(value) {
  return encryptOnboardingPii({ IDENTITY_PII_KEY: PII_KEY }, value)
}

async function seedMembers() {
  const otherKeyPhone = await encryptOnboardingPii({ IDENTITY_PII_KEY: 'another-pii-key' }, '51900000009')
  const rows = [
    // Doctors (INJETOR) selected by Workforce id, any unit.
    ['onb-001', 'Doutora Sintetica Um', 'INJETOR', '["barra-shopping-sul"]', 'PENDING_ACCESS', 'wf-a', await encryptPhone('51900000001')],
    ['onb-002', 'Doutor Sintetico Dois', 'INJETOR', '["novo-hamburgo"]', 'ACTIVE', 'wf-b', ''],
    ['onb-003', 'Doutora Sintetica Tres', 'INJETOR', '["novo-hamburgo"]', 'INVITED', 'wf-c', await encryptPhone('123')],
    ['onb-004', 'Doutor Sintetico Quatro', 'INJETOR', '["novo-hamburgo"]', 'ACTIVE', 'wf-d', otherKeyPhone],
    ['onb-005', 'Doutora Sintetica Cinco', 'INJETOR', '["novo-hamburgo"]', 'ACTIVE', 'wf-e', 'legacy-plaintext-value'],
    ['onb-006', 'Doutor Suspenso', 'INJETOR', '["novo-hamburgo"]', 'SUSPENDED', 'wf-f', await encryptPhone('51900000006')],
    ['onb-007', 'Doutora Desligada', 'INJETOR', '["novo-hamburgo"]', 'TERMINATED', 'wf-g', await encryptPhone('51900000007')],
    ['onb-008', 'Consultor Sintetico', 'CONSULTOR', '["novo-hamburgo"]', 'ACTIVE', 'wf-h', await encryptPhone('51900000008')],
    ['onb-010', 'Doutor Nao Pedido', 'INJETOR', '["novo-hamburgo"]', 'ACTIVE', 'wf-z', await encryptPhone('51900000010')],
    // Managers (GERENTE) selected by unit.
    ['onb-009', 'Gerente Com Workforce Pedido', 'GERENTE', '["novo-hamburgo"]', 'ACTIVE', 'wf-i', await encryptPhone('51900000011')],
    ['onb-101', 'Gerente Sintetica NH', 'GERENTE', '["novo-hamburgo"]', 'ACTIVE', null, await encryptPhone('(51) 90000-0002')],
    ['onb-102', 'Gerente Sintetico BSS', 'GERENTE', '["barra-shopping-sul"]', 'INVITED', 'wf-m2', await encryptPhone('51900000012')],
    ['onb-103', 'Gerente Suspensa', 'GERENTE', '["novo-hamburgo"]', 'SUSPENDED', 'wf-m3', await encryptPhone('51900000013')],
    ['onb-104', 'Gerente Duas Unidades', 'GERENTE', '["novo-hamburgo","barra-shopping-sul"]', 'PENDING_ACCESS', 'wf-m4', await encryptPhone('+55 51 90000-0003')],
    ['onb-105', 'Gestor Sintetico', 'GESTOR', '["novo-hamburgo"]', 'ACTIVE', 'wf-m5', await encryptPhone('51900000014')],
    ['onb-106', 'Gerente Unidades Corrompidas', 'GERENTE', 'novo-hamburgo,barra', 'ACTIVE', 'wf-m6', await encryptPhone('51900000015')],
    ['onb-107', 'Gerente Desligado', 'GERENTE', '["novo-hamburgo"]', 'TERMINATED', 'wf-m7', await encryptPhone('51900000016')],
  ]
  await database.batch(rows.map(([id, name, profile, units, status, wf, phone]) => database.prepare(`INSERT INTO crm_employee_onboarding
    (id, full_name, corporate_email, personal_email_encrypted, personal_email_hash, mobile_phone_encrypted, mobile_phone_hash,
     profile, job_title, department_name, units_json, account_status, invite_id, workforce_employee_id, idempotency_key,
     created_by, created_at, updated_at, invite_token_encrypted, requested_username, request_fingerprint)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(
    id, name, `${id}@example.invalid`, 'v1.personal.encrypted', `personal-hash-${id}`, phone, `phone-hash-${id}`,
    profile, 'Cargo Sintetico', 'Departamento Sintetico', units, status, `invite-${id}`, wf, `idem-${id}`,
    'synthetic-admin', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'v1.invite.token', `user-${id}`, `fingerprint-${id}`,
  )))
}

async function seedSessionUser() {
  const now = new Date().toISOString()
  await database.batch([
    database.prepare(`INSERT INTO crm_users
      (username, email, display_name, password_hash, role, allowed_units_json, ativo, created_at, updated_at, session_version)
      VALUES ('synthetic-user', 'synthetic-user@example.invalid', 'Synthetic User', 'not-used', 'CONSULTOR', '["novo-hamburgo"]', 1, ?, ?, 0)`)
      .bind(now, now),
    database.prepare(`INSERT INTO crm_identity_sessions (id, username, session_version, created_at, last_seen_at)
      VALUES ('synthetic-session', 'synthetic-user', 0, ?, ?)`).bind(now, now),
  ])
}

// Resets the shared local D1 to the seeded state and returns an instrumented binding.
async function fixture({ fail } = {}) {
  await applyMigration(database, '0031_team_contacts_read_nonces.sql')
  await database.batch([
    database.prepare('DELETE FROM crm_team_contacts_read_nonces'),
    database.prepare('DELETE FROM crm_employee_onboarding'),
    database.prepare('DELETE FROM crm_identity_sessions'),
    database.prepare('DELETE FROM crm_users'),
  ])
  await seedMembers()
  await seedSessionUser()
  return { DB: instrumented(database, { fail }) }
}

function enabledEnv(DB, overrides = {}) {
  return {
    DB,
    SESSION_SECRET,
    INSUMOS_STORAGE: 'd1',
    APP_ORIGIN: ORIGIN,
    TEAM_CONTACTS_READ_ENABLED: 'true',
    UNIFIED_TEAM_ENABLED: 'true',
    IDENTITY_TEAM_CONTACTS_READ_HMAC_KEY: HMAC_KEY,
    IDENTITY_PII_KEY: PII_KEY,
    ...overrides,
  }
}

function ctx() {
  return { waitUntil() {}, passThroughOnException() {} }
}

let nonceCounter = 0
function freshNonce() {
  nonceCounter += 1
  return `test-nonce-${String(nonceCounter).padStart(8, '0')}`
}

async function signedRequest({
  unitSlug = 'novo-hamburgo',
  workforceEmployeeIds = [],
  query,
  secret = HMAC_KEY,
  timestamp = String(Math.floor(Date.now() / 1000)),
  nonce = freshNonce(),
  method = 'GET',
  headers: overrideHeaders = {},
  dropHeaders = [],
  path = PATH,
} = {}) {
  const signed = await createTeamUnitContactsRequest({ secret, unitSlug, workforceEmployeeIds, timestamp, nonce })
  const headers = { ...signed.headers, 'x-request-id': 'team-contacts-test', ...overrideHeaders }
  for (const name of dropHeaders) delete headers[name]
  const search = query === undefined ? signed.canonicalQuery : query
  return new Request(`${BASE}${path}${search ? `?${search}` : ''}`, { method, headers })
}

function headerEntries(response) {
  return [...response.headers.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
}

function assertContractHeaders(response) {
  assert.equal(response.headers.get('content-type'), 'application/json')
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(response.headers.get('set-cookie'), null)
  for (const [name] of response.headers.entries()) {
    assert.equal(name.startsWith('access-control-'), false, `unexpected CORS header ${name}`)
  }
  assert.equal(response.headers.get('vary'), null)
}

async function assertAuthInvalid(response, label) {
  assert.equal(response.status, 401, label)
  assertContractHeaders(response)
  assert.equal(await response.text(), '{"ok":false,"code":"TEAM_CONTACTS_AUTH_INVALID"}', label)
}

async function assertQueryInvalid(response, label) {
  assert.equal(response.status, 400, label)
  assertContractHeaders(response)
  assert.equal(await response.text(), '{"ok":false,"code":"TEAM_CONTACTS_QUERY_INVALID"}', label)
}

async function captureLogs(run) {
  const lines = []
  const original = { log: console.log, warn: console.warn, error: console.error }
  for (const level of Object.keys(original)) console[level] = (...args) => lines.push(args.map(String).join(' '))
  try {
    return { result: await run(), lines }
  } finally {
    Object.assign(console, original)
  }
}

const REQUESTED_WF = ['wf-a', 'wf-b', 'wf-c', 'wf-d', 'wf-e', 'wf-f', 'wf-g', 'wf-h', 'wf-i']

const EXPECTED_NH = Object.freeze({
  ok: true,
  contract: 'identity/team-unit-contacts/v1',
  unitSlug: 'novo-hamburgo',
  doctors: [
    { memberId: 'onb-001', workforceEmployeeId: 'wf-a', name: 'Doutora Sintetica Um', profile: 'INJETOR', phone: '+5551900000001', phoneStatus: 'ok' },
    { memberId: 'onb-002', workforceEmployeeId: 'wf-b', name: 'Doutor Sintetico Dois', profile: 'INJETOR', phone: null, phoneStatus: 'missing' },
    { memberId: 'onb-003', workforceEmployeeId: 'wf-c', name: 'Doutora Sintetica Tres', profile: 'INJETOR', phone: null, phoneStatus: 'invalid' },
    { memberId: 'onb-004', workforceEmployeeId: 'wf-d', name: 'Doutor Sintetico Quatro', profile: 'INJETOR', phone: null, phoneStatus: 'unavailable' },
    { memberId: 'onb-005', workforceEmployeeId: 'wf-e', name: 'Doutora Sintetica Cinco', profile: 'INJETOR', phone: null, phoneStatus: 'unavailable' },
  ],
  managers: [
    { memberId: 'onb-009', workforceEmployeeId: 'wf-i', name: 'Gerente Com Workforce Pedido', profile: 'GERENTE', phone: '+5551900000011', phoneStatus: 'ok' },
    { memberId: 'onb-101', workforceEmployeeId: null, name: 'Gerente Sintetica NH', profile: 'GERENTE', phone: '+5551900000002', phoneStatus: 'ok' },
    { memberId: 'onb-104', workforceEmployeeId: 'wf-m4', name: 'Gerente Duas Unidades', profile: 'GERENTE', phone: '+5551900000003', phoneStatus: 'ok' },
  ],
})

// ---------------------------------------------------------------------------
// Contract primitives

test(`fixed test vector: team-unit-contacts/v1 signature ${VECTOR_SIGNATURE}`, async () => {
  assert.equal(buildTeamUnitContactsCanonicalQuery({ unitSlug: VECTOR.unit, workforceEmployeeIds: VECTOR.wf }), VECTOR.canonical)
  assert.equal(
    teamUnitContactsSigningMessage({ timestamp: VECTOR.ts, nonce: VECTOR.nonce, canonicalQuery: VECTOR.canonical }),
    VECTOR.message,
  )
  assert.match(VECTOR_SIGNATURE, /^[A-Za-z0-9_-]{43}$/)
  assert.equal(await signTeamUnitContactsMessage(VECTOR.key, VECTOR.message), VECTOR_SIGNATURE)

  const signed = await createTeamUnitContactsRequest({
    secret: VECTOR.key,
    unitSlug: VECTOR.unit,
    workforceEmployeeIds: VECTOR.wf,
    timestamp: VECTOR.ts,
    nonce: VECTOR.nonce,
  })
  assert.equal(signed.canonicalQuery, VECTOR.canonical)
  assert.equal(signed.path, `/internal/team/unit-contacts?${VECTOR.canonical}`)
  assert.deepEqual(signed.headers, {
    'x-skincos-team-read-version': 'team-unit-contacts/v1',
    'x-skincos-team-read-service': 'crm-api-daily-report',
    'x-skincos-team-read-ts': VECTOR.ts,
    'x-skincos-team-read-nonce': VECTOR.nonce,
    'x-skincos-team-read-signature': VECTOR_SIGNATURE,
  })

  // The server accepts the vector at its own time, also when the query on the
  // wire is not in canonical order, because it re-canonicalizes before verifying.
  const { DB } = await fixture()
  for (const search of [VECTOR.canonical, 'wf=wf-b,wf-a,wf-b&unit=novo-hamburgo']) {
    const nonce = search === VECTOR.canonical ? VECTOR.nonce : 'nonce-0123456789abcdeg'
    const vectorSigned = await createTeamUnitContactsRequest({
      secret: VECTOR.key, unitSlug: VECTOR.unit, workforceEmployeeIds: VECTOR.wf, timestamp: VECTOR.ts, nonce,
    })
    const request = new Request(`${BASE}${PATH}?${search}`, { headers: vectorSigned.headers })
    const response = await handleTeamUnitContactsRoute({
      request,
      url: new URL(`https://api.skincos.com.br${PATH}?${search}`),
      env: enabledEnv(DB, { IDENTITY_TEAM_CONTACTS_READ_HMAC_KEY: VECTOR.key }),
      requestId: 'vector',
      now: Number(VECTOR.ts) * 1000,
    })
    assert.equal(response.status, 200, search)
    const body = await response.json()
    assert.deepEqual(body.doctors.map((doctor) => doctor.workforceEmployeeId), ['wf-a', 'wf-b'])
  }
})

test('canonical query de-duplicates and sorts Workforce ids by plain string comparison', () => {
  assert.deepEqual(canonicalTeamUnitContactsWorkforceIds(['b', 'B', 'a', 'A', 'b', '10', '9']), ['10', '9', 'A', 'B', 'a', 'b'])
  assert.equal(buildTeamUnitContactsCanonicalQuery({ unitSlug: 'barra-shopping-sul' }), 'unit=barra-shopping-sul')
  assert.equal(buildTeamUnitContactsCanonicalQuery({ unitSlug: 'novo-hamburgo', workforceEmployeeIds: [] }), 'unit=novo-hamburgo')

  assert.deepEqual(parseTeamUnitContactsQuery('?unit=novo-hamburgo&wf=wf-b,wf-a,wf-b'), {
    ok: true,
    unitSlug: 'novo-hamburgo',
    workforceEmployeeIds: ['wf-a', 'wf-b'],
    canonicalQuery: 'unit=novo-hamburgo&wf=wf-a,wf-b',
  })
  assert.deepEqual(parseTeamUnitContactsQuery('unit=barra-shopping-sul'), {
    ok: true,
    unitSlug: 'barra-shopping-sul',
    workforceEmployeeIds: [],
    canonicalQuery: 'unit=barra-shopping-sul',
  })
  // Percent-encoded commas decode to the same canonical form.
  assert.equal(parseTeamUnitContactsQuery('unit=novo-hamburgo&wf=wf-a%2Cwf-b').canonicalQuery, 'unit=novo-hamburgo&wf=wf-a,wf-b')
})

test('the shared secret drops one trailing newline and must have at least 32 characters', async () => {
  assert.equal(normalizeTeamUnitContactsSecret(`${HMAC_KEY}\n`), HMAC_KEY)
  assert.equal(normalizeTeamUnitContactsSecret(HMAC_KEY), HMAC_KEY)
  assert.equal(normalizeTeamUnitContactsSecret('k'.repeat(31)), '')
  assert.equal(normalizeTeamUnitContactsSecret(`${'k'.repeat(31)}\n`), '')
  assert.equal(normalizeTeamUnitContactsSecret(undefined), '')

  const signed = await createTeamUnitContactsRequest({ secret: HMAC_KEY, unitSlug: 'novo-hamburgo', nonce: freshNonce() })
  const request = new Request(`${BASE}${signed.path}`, { headers: signed.headers })
  const verified = await verifyTeamUnitContactsRequest(request, { secret: `${HMAC_KEY}\n`, canonicalQuery: signed.canonicalQuery })
  assert.equal(verified.ok, true)
})

test('route gating requires the exact flag, unified team, a long HMAC key and the PII key', () => {
  const base = enabledEnv({})
  assert.equal(teamUnitContactsRouteEnabled(base), true)
  for (const value of ['false', 'TRUE', ' true', '1', 'yes', '', undefined, true]) {
    assert.equal(teamUnitContactsRouteEnabled({ ...base, TEAM_CONTACTS_READ_ENABLED: value }), false, String(value))
  }
  // Unified team parsing is the admin routes' parser.
  for (const value of ['1', 'true', 'TRUE', ' yes ', 'on']) {
    assert.equal(teamUnitContactsRouteEnabled({ ...base, UNIFIED_TEAM_ENABLED: value }), true, value)
  }
  for (const value of ['0', 'false', 'off', '', undefined]) {
    assert.equal(teamUnitContactsRouteEnabled({ ...base, UNIFIED_TEAM_ENABLED: value }), false, String(value))
  }
  assert.equal(teamUnitContactsRouteEnabled({ ...base, IDENTITY_TEAM_CONTACTS_READ_HMAC_KEY: undefined }), false)
  assert.equal(teamUnitContactsRouteEnabled({ ...base, IDENTITY_TEAM_CONTACTS_READ_HMAC_KEY: 'k'.repeat(31) }), false)
  assert.equal(teamUnitContactsRouteEnabled({ ...base, IDENTITY_PII_KEY: '' }), false)
  assert.equal(teamUnitContactsRouteEnabled({ ...base, IDENTITY_PII_KEY: '   ' }), false)
})

// ---------------------------------------------------------------------------
// Disabled: the path is indistinguishable from an unknown route.

const DISABLED_VARIANTS = [
  ['flag off', { TEAM_CONTACTS_READ_ENABLED: 'false' }],
  ['flag absent', { TEAM_CONTACTS_READ_ENABLED: undefined }],
  ['flag not exactly "true"', { TEAM_CONTACTS_READ_ENABLED: 'TRUE' }],
  ['HMAC key missing', { IDENTITY_TEAM_CONTACTS_READ_HMAC_KEY: undefined }],
  ['HMAC key shorter than 32 chars', { IDENTITY_TEAM_CONTACTS_READ_HMAC_KEY: 'k'.repeat(31) }],
  ['unified team off', { UNIFIED_TEAM_ENABLED: 'false' }],
  ['PII key missing', { IDENTITY_PII_KEY: undefined }],
]

async function sessionCookie() {
  const token = await encodeSessionV2({
    username: 'synthetic-user',
    sv: 0,
    sid: 'synthetic-session',
    csrf: 'synthetic-csrf',
    exp: Date.now() + 60_000,
  }, SESSION_SECRET)
  return `session=${token}; csrfToken=synthetic-csrf`
}

test('disabled route answers exactly like an unknown path (status, body and headers)', async () => {
  const { DB } = await fixture()
  const cookie = await sessionCookie()
  for (const [label, overrides] of DISABLED_VARIANTS) {
    const env = enabledEnv(DB, overrides)
    const scenarios = [
      ['signed GET without session', {}, 'GET', 401],
      ['signed GET with session', { cookie }, 'GET', 404],
      ['POST without CSRF', {}, 'POST', 403],
      ['OPTIONS preflight', { origin: ORIGIN }, 'OPTIONS', 204],
    ]
    for (const [scenario, extraHeaders, method, expectedStatus] of scenarios) {
      const known = await signedRequest({ workforceEmployeeIds: ['wf-a'], method, headers: extraHeaders })
      const unknown = await signedRequest({ workforceEmployeeIds: ['wf-a'], method, headers: extraHeaders, path: '/internal/team/unknown-route' })
      const knownResponse = await worker.fetch(known, env, ctx())
      const unknownResponse = await worker.fetch(unknown, env, ctx())
      const where = `${label} / ${scenario}`
      assert.equal(knownResponse.status, unknownResponse.status, where)
      assert.equal(knownResponse.status, expectedStatus, where)
      assert.deepEqual(headerEntries(knownResponse), headerEntries(unknownResponse), where)
      assert.equal(await knownResponse.text(), await unknownResponse.text(), where)
    }
    // With a session the answer is the Worker's normal not-found.
    const notFound = await worker.fetch(await signedRequest({ headers: { cookie } }), env, ctx())
    assert.equal(notFound.status, 404, label)
    assert.deepEqual(await notFound.json(), { error: 'Not Found' }, label)
  }
  // No contract query ran while disabled.
  assert.equal(DB.calls.some((call) => /crm_employee_onboarding|crm_team_contacts_read_nonces/.test(call.sql)), false)
})

// ---------------------------------------------------------------------------
// Enabled: authentication

test('every authentication failure answers the same 401 body', async () => {
  const { DB } = await fixture()
  const env = enabledEnv(DB)
  const now = Math.floor(Date.now() / 1000)
  const wf = ['wf-a', 'wf-b']
  const H = TEAM_UNIT_CONTACTS_HEADERS
  const cases = [
    ['bad signature', await signedRequest({ workforceEmployeeIds: wf, headers: { [H.signature]: 'A'.repeat(43) } })],
    ['signature by another key', await signedRequest({ workforceEmployeeIds: wf, secret: 'x'.repeat(40) })],
    ['signature over another query', await signedRequest({ workforceEmployeeIds: ['wf-a'], query: 'unit=novo-hamburgo&wf=wf-a,wf-b' })],
    ['signature over another unit', await signedRequest({ unitSlug: 'barra-shopping-sul', query: 'unit=novo-hamburgo' })],
    ['padded signature', await (async () => {
      const request = await signedRequest({ workforceEmployeeIds: wf })
      const headers = new Headers(request.headers)
      headers.set(H.signature, `${headers.get(H.signature)}=`)
      return new Request(request.url, { headers })
    })()],
    ['timestamp too old', await signedRequest({ workforceEmployeeIds: wf, timestamp: String(now - 301) })],
    ['timestamp too new', await signedRequest({ workforceEmployeeIds: wf, timestamp: String(now + 301) })],
    ['timestamp in milliseconds', await signedRequest({ workforceEmployeeIds: wf, timestamp: String(Date.now()) })],
    ['timestamp with leading zero', await signedRequest({ workforceEmployeeIds: wf, timestamp: `0${now}` })],
    ['timestamp not numeric', await signedRequest({ workforceEmployeeIds: wf, timestamp: 'now' })],
    ['wrong service', await signedRequest({ workforceEmployeeIds: wf, headers: { [H.service]: 'crm-api-other' } })],
    ['wrong version', await signedRequest({ workforceEmployeeIds: wf, headers: { [H.version]: 'team-unit-contacts/v2' } })],
    ['contract name as version', await signedRequest({ workforceEmployeeIds: wf, headers: { [H.version]: 'identity/team-unit-contacts/v1' } })],
    ['nonce too short', await signedRequest({ workforceEmployeeIds: wf, nonce: 'short-nonce' })],
    ['nonce too long', await signedRequest({ workforceEmployeeIds: wf, nonce: 'n'.repeat(65) })],
    ['nonce with a dot', await signedRequest({ workforceEmployeeIds: wf, nonce: 'nonce.0123456789abcdef' })],
  ]
  for (const name of Object.values(H)) {
    cases.push([`missing ${name}`, await signedRequest({ workforceEmployeeIds: wf, dropHeaders: [name] })])
  }
  cases.push(['no contract headers', new Request(`${BASE}${PATH}?unit=novo-hamburgo`)])
  for (const [label, request] of cases) {
    await assertAuthInvalid(await worker.fetch(request, env, ctx()), label)
  }
  // Authentication failures never reach the member table or the nonce guard.
  assert.equal(DB.calls.some((call) => /crm_employee_onboarding|crm_team_contacts_read_nonces/.test(call.sql)), false)

  // The skew bound is inclusive.
  for (const timestamp of [String(now - 299), String(now + 299)]) {
    const response = await worker.fetch(await signedRequest({ timestamp }), env, ctx())
    assert.equal(response.status, 200, timestamp)
  }
})

test('a signed request is single-use: replaying its nonce answers the same 401', async () => {
  const { DB } = await fixture()
  const env = enabledEnv(DB)
  const replayable = await signedRequest({ workforceEmployeeIds: ['wf-a'] })
  const first = await worker.fetch(replayable.clone(), env, ctx())
  assert.equal(first.status, 200)
  await assertAuthInvalid(await worker.fetch(replayable.clone(), env, ctx()), 'replay')
  // A concurrent duplicate cannot pass either.
  const twin = await signedRequest({ workforceEmployeeIds: ['wf-b'] })
  const statuses = (await Promise.all([worker.fetch(twin.clone(), env, ctx()), worker.fetch(twin.clone(), env, ctx())])).map((r) => r.status).sort()
  assert.deepEqual(statuses, [200, 401])
  // Nonces are stored until their signed timestamp leaves the window.
  const { results: stored } = await database.prepare('SELECT nonce, expires_at FROM crm_team_contacts_read_nonces ORDER BY nonce').all()
  assert.equal(stored.length, 2)
  const ts = Number(replayable.headers.get(TEAM_UNIT_CONTACTS_HEADERS.timestamp))
  assert.equal(stored.find((row) => row.nonce === replayable.headers.get(TEAM_UNIT_CONTACTS_HEADERS.nonce)).expires_at, ts + 300)
  // Expired nonces are purged by the next accepted request.
  await database.prepare("INSERT INTO crm_team_contacts_read_nonces (nonce, expires_at) VALUES ('expired-nonce-000001', 1)").run()
  assert.equal((await worker.fetch(await signedRequest(), env, ctx())).status, 200)
  const expired = await database.prepare("SELECT COUNT(*) AS n FROM crm_team_contacts_read_nonces WHERE nonce = 'expired-nonce-000001'").first()
  assert.equal(expired.n, 0)
})

// ---------------------------------------------------------------------------
// Enabled: query validation

test('unknown or repeated parameters, bad units and bad Workforce ids answer 400', async () => {
  const { DB } = await fixture()
  const env = enabledEnv(DB)
  const fiftyOne = Array.from({ length: 51 }, (_, index) => `wf-${String(index).padStart(3, '0')}`)
  const fifty = fiftyOne.slice(0, 50)
  const cases = [
    ['unknown parameter', 'unit=novo-hamburgo&foo=1'],
    ['legacy unidade parameter', 'unit=novo-hamburgo&unidade=novo-hamburgo'],
    ['invalid unidade parameter', 'unit=novo-hamburgo&unidade=porto-alegre'],
    ['repeated unit', 'unit=novo-hamburgo&unit=novo-hamburgo'],
    ['repeated wf', 'unit=novo-hamburgo&wf=wf-a&wf=wf-b'],
    ['missing unit', 'wf=wf-a'],
    ['empty query', ''],
    ['empty unit', 'unit='],
    ['unit alias', 'unit=nh'],
    ['unit with capitals', 'unit=Novo-Hamburgo'],
    ['unknown unit', 'unit=porto-alegre'],
    ['more than 50 Workforce ids', `unit=novo-hamburgo&wf=${fiftyOne.join(',')}`],
    ['empty wf', 'unit=novo-hamburgo&wf='],
    ['empty wf item', 'unit=novo-hamburgo&wf=wf-a,,wf-b'],
    ['trailing comma', 'unit=novo-hamburgo&wf=wf-a,'],
    ['Workforce id with a space', 'unit=novo-hamburgo&wf=wf%20a'],
    ['Workforce id with a slash', 'unit=novo-hamburgo&wf=wf%2Fa'],
    ['Workforce id with a quote', "unit=novo-hamburgo&wf=wf'a"],
    ['Workforce id too long', `unit=novo-hamburgo&wf=${'w'.repeat(129)}`],
    ['empty key', 'unit=novo-hamburgo&=x'],
  ]
  for (const [label, query] of cases) {
    await assertQueryInvalid(await worker.fetch(await signedRequest({ query }), env, ctx()), label)
  }
  assert.equal(DB.calls.some((call) => /crm_employee_onboarding|crm_team_contacts_read_nonces/.test(call.sql)), false)

  // Exactly 50 ids is accepted.
  const ok = await worker.fetch(await signedRequest({ workforceEmployeeIds: fifty }), env, ctx())
  assert.equal(ok.status, 200)
})

// ---------------------------------------------------------------------------
// Enabled: data

test('returns the requested doctors and the unit managers with exact fields and phone statuses', async () => {
  const { DB } = await fixture()
  const env = enabledEnv(DB)
  // Non-canonical order and a duplicate on the wire; the signature is over the canonical form.
  const request = await signedRequest({
    workforceEmployeeIds: REQUESTED_WF,
    query: `wf=${[...REQUESTED_WF].reverse().join(',')},wf-a&unit=novo-hamburgo`,
  })
  const { result: response, lines } = await captureLogs(() => worker.fetch(request, env, ctx()))
  assert.equal(response.status, 200)
  assertContractHeaders(response)
  assert.equal(response.headers.get('x-request-id'), 'team-contacts-test')
  const text = await response.text()
  const body = JSON.parse(text)
  assert.deepEqual(body, EXPECTED_NH)
  assert.deepEqual(Object.keys(body), ['ok', 'contract', 'unitSlug', 'doctors', 'managers'])
  for (const member of [...body.doctors, ...body.managers]) {
    assert.deepEqual(Object.keys(member), ['memberId', 'workforceEmployeeId', 'name', 'profile', 'phone', 'phoneStatus'])
  }
  assert.doesNotMatch(text, /example\.invalid|hash|invite|fingerprint|Departamento|Cargo|user-onb|v1\./i)

  // Only the four allowed columns are read, and no forbidden column is referenced.
  const memberQueries = DB.calls.filter((call) => call.sql.includes('crm_employee_onboarding'))
  assert.equal(memberQueries.length, 2)
  for (const call of memberQueries) {
    assert.match(call.sql, /^SELECT id, full_name, workforce_employee_id, mobile_phone_encrypted\s+FROM crm_employee_onboarding/)
    assert.doesNotMatch(call.sql, FORBIDDEN_SQL)
    assert.match(call.sql, /ORDER BY id\s+LIMIT 200/)
    assert.match(call.sql, /account_status NOT IN \('SUSPENDED', 'TERMINATED'\)/)
  }

  // Logs carry counts only: no names, phones, e-mails or Workforce ids.
  const contractLogs = lines.filter((line) => line.includes('"event":"team_unit_contacts"'))
  assert.equal(contractLogs.length, 1)
  const logged = JSON.parse(contractLogs[0])
  assert.deepEqual(logged.counts, {
    requested: 9,
    doctors: 5,
    managers: 3,
    phone: { ok: 4, missing: 1, invalid: 1, unavailable: 2 },
  })
  assert.equal(logged.status, 200)
  assert.equal(logged.path, PATH)
  for (const line of lines) {
    assert.doesNotMatch(line, /Sintetic|Gerente |Doutor|\+55|51900|example\.invalid|wf-[a-z]/)
  }
})

test('managers are filtered by unit and an empty Workforce list returns no doctors', async () => {
  const { DB } = await fixture()
  const env = enabledEnv(DB)
  const response = await worker.fetch(await signedRequest({ unitSlug: 'barra-shopping-sul' }), env, ctx())
  assert.equal(response.status, 200)
  assertContractHeaders(response)
  assert.deepEqual(await response.json(), {
    ok: true,
    contract: 'identity/team-unit-contacts/v1',
    unitSlug: 'barra-shopping-sul',
    doctors: [],
    managers: [
      { memberId: 'onb-102', workforceEmployeeId: 'wf-m2', name: 'Gerente Sintetico BSS', profile: 'GERENTE', phone: '+5551900000012', phoneStatus: 'ok' },
      { memberId: 'onb-104', workforceEmployeeId: 'wf-m4', name: 'Gerente Duas Unidades', profile: 'GERENTE', phone: '+5551900000003', phoneStatus: 'ok' },
    ],
  })
  // Without Workforce ids the doctors query never runs.
  const memberQueries = DB.calls.filter((call) => call.sql.includes('crm_employee_onboarding'))
  assert.equal(memberQueries.length, 1)
  assert.match(memberQueries[0].sql, /profile = 'GERENTE'/)

  // Doctors are matched by Workforce id in any unit; unknown ids are ignored.
  const doctors = await worker.fetch(await signedRequest({ unitSlug: 'barra-shopping-sul', workforceEmployeeIds: ['wf-b', 'wf-unknown', 'wf-m4'] }), env, ctx())
  const doctorsBody = await doctors.json()
  assert.deepEqual(doctorsBody.doctors.map((doctor) => doctor.memberId), ['onb-002'])
})

test('POST and other non-GET methods answer 405 without CORS while enabled', async () => {
  const { DB } = await fixture()
  const env = enabledEnv(DB)
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']) {
    const response = await worker.fetch(await signedRequest({ method, headers: { origin: ORIGIN } }), env, ctx())
    assert.equal(response.status, 405, method)
    assertContractHeaders(response)
    assert.equal(response.headers.get('allow'), 'GET', method)
    if (method !== 'HEAD') {
      assert.equal(await response.text(), '{"ok":false,"code":"TEAM_CONTACTS_METHOD_NOT_ALLOWED"}', method)
    }
  }
})

test('D1 failures answer 503 and never fall through to the data', async () => {
  const unavailable = '{"ok":false,"code":"TEAM_CONTACTS_UNAVAILABLE"}'

  const readFailure = await fixture({ fail: (sql) => sql.includes('FROM crm_employee_onboarding') })
  const readResponse = await worker.fetch(await signedRequest({ workforceEmployeeIds: ['wf-a'] }), enabledEnv(readFailure.DB), ctx())
  assert.equal(readResponse.status, 503)
  assertContractHeaders(readResponse)
  assert.equal(await readResponse.text(), unavailable)

  const guardFailure = await fixture({ fail: (sql) => sql.includes('crm_team_contacts_read_nonces') })
  const guardResponse = await worker.fetch(await signedRequest({ workforceEmployeeIds: ['wf-a'] }), enabledEnv(guardFailure.DB), ctx())
  assert.equal(guardResponse.status, 503)
  assertContractHeaders(guardResponse)
  assert.equal(await guardResponse.text(), unavailable)
  assert.equal(guardFailure.DB.calls.some((call) => call.sql.includes('FROM crm_employee_onboarding')), false)

  // Migration 0031 not applied: fail closed instead of reading without a replay guard.
  const missingTable = await fixture()
  await database.prepare('DROP TABLE crm_team_contacts_read_nonces').run()
  const missingResponse = await worker.fetch(await signedRequest(), enabledEnv(missingTable.DB), ctx())
  assert.equal(missingResponse.status, 503)
  assert.equal(await missingResponse.text(), unavailable)

  const batchThrows = await fixture()
  batchThrows.DB.batch = async () => { throw new Error('D1 batch unavailable (synthetic)') }
  const batchResponse = await worker.fetch(await signedRequest(), enabledEnv(batchThrows.DB), ctx())
  assert.equal(batchResponse.status, 503)
  assert.equal(await batchResponse.text(), unavailable)
})

// A Durable Object namespace stand-in whose limiter answers a fixed verdict.
function fakeRateLimiter(verdict) {
  const seen = []
  return {
    seen,
    idFromName: (name) => ({ name }),
    get: () => ({
      async fetch(input) {
        seen.push(String(input))
        return new Response(JSON.stringify(verdict), { headers: { 'content-type': 'application/json' } })
      },
    }),
  }
}

test('shared storage, D1 and rate-limit guards answer the enabled path in the contract shape', async () => {
  const unavailable = '{"ok":false,"code":"TEAM_CONTACTS_UNAVAILABLE"}'
  const { DB } = await fixture()
  const limited = { allowed: false, limit: 240, remaining: 0 }

  const guardCases = [
    ['rate limited GET', enabledEnv(DB, { RATE_LIMITER: fakeRateLimiter(limited) }), 'GET', 'RATE_LIMITED'],
    ['rate limited POST', enabledEnv(DB, { RATE_LIMITER: fakeRateLimiter(limited) }), 'POST', 'RATE_LIMITED'],
    ['non-D1 storage mode', enabledEnv(DB, { INSUMOS_STORAGE: 'sheets' }), 'GET', 'STORAGE_NOT_SUPPORTED'],
    ['D1 binding missing', enabledEnv(undefined), 'GET', 'DB_NOT_CONFIGURED'],
  ]
  for (const [label, env, method, reason] of guardCases) {
    const request = await signedRequest({ workforceEmployeeIds: ['wf-a'], method, headers: { origin: ORIGIN } })
    const { result: response, lines } = await captureLogs(() => worker.fetch(request, env, ctx()))
    assert.equal(response.status, 503, label)
    assertContractHeaders(response)
    assert.equal(response.headers.get('x-request-id'), 'team-contacts-test', label)
    assert.equal(await response.text(), unavailable, label)
    const contractLogs = lines.filter((line) => line.includes('"event":"team_unit_contacts"'))
    assert.equal(contractLogs.length, 1, label)
    assert.equal(JSON.parse(contractLogs[0]).reason, reason, label)
  }
  // The limiter was consulted with the ordinary read bucket before the route.
  const consulted = fakeRateLimiter(limited)
  await worker.fetch(await signedRequest(), enabledEnv(DB, { RATE_LIMITER: consulted }), ctx())
  assert.equal(consulted.seen.length, 1)
  assert.match(consulted.seen[0], /[?&]key=read&/)
  // No guard answer touched the nonce table or the member table.
  assert.equal(DB.calls.some((call) => /crm_employee_onboarding|crm_team_contacts_read_nonces/.test(call.sql)), false)

  // An allowing limiter lets the signed read through.
  const allowed = await worker.fetch(
    await signedRequest({ workforceEmployeeIds: ['wf-a'] }),
    enabledEnv(DB, { RATE_LIMITER: fakeRateLimiter({ allowed: true, remaining: 10 }) }),
    ctx(),
  )
  assert.equal(allowed.status, 200)
  assertContractHeaders(allowed)

  // While disabled, the same guards answer the path exactly like an unknown path.
  for (const [label, env] of [
    ['disabled + rate limited', enabledEnv(DB, { TEAM_CONTACTS_READ_ENABLED: 'false', RATE_LIMITER: fakeRateLimiter(limited) })],
    ['disabled + D1 binding missing', enabledEnv(undefined, { TEAM_CONTACTS_READ_ENABLED: 'false' })],
  ]) {
    const known = await worker.fetch(await signedRequest({ headers: { origin: ORIGIN } }), env, ctx())
    const unknown = await worker.fetch(await signedRequest({ headers: { origin: ORIGIN }, path: '/internal/team/unknown-route' }), env, ctx())
    assert.notEqual(known.status, 200, label)
    assert.equal(known.status, unknown.status, label)
    assert.deepEqual(headerEntries(known), headerEntries(unknown), label)
    assert.equal(await known.text(), await unknown.text(), label)
  }
})
