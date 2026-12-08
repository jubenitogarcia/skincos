// GET /api/escala/schedule/contacts (CRM daily report, 08/12/2026): the active professionals of one unit with their
// WhatsApp number normalized to E.164, and nothing else (no e-mail, Instagram, nickname, color or shift). Synthetic
// people and fictitious phones only (+55519000000xx).
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import test from 'node:test'

import worker, { normalizeBrazilMobileE164 } from './worker.js'

const actorSecret = 'synthetic-actor-hmac-secret'
const crmApiReadSecret = 'synthetic-crm-api-read-hmac-secret'

class FakeD1 {
  constructor({ professionals, withWorkforce = true, fail = false } = {}) {
    this.fail = fail
    this.queries = []
    this.columns = new Set(['id', 'name', 'status', 'role', 'phone', 'email', 'instagram', 'nickname', 'shift', 'units_json'])
    if (withWorkforce) this.columns.add('workforce_employee_id')
    this.professionals = professionals ?? [
      { id: 'esc-1', name: 'Ana Souza', status: 'Ativo', role: 'Injetor', phone: '(51) 90000-0001', email: 'ana@example.invalid', instagram: '@ana', nickname: 'Ana', shift: 'Manhã', units_json: '["Novo Hamburgo"]', workforce_employee_id: 'employee-a' },
      { id: 'esc-2', name: 'Gerente Sintética', status: 'Ativo', role: 'Gerente, Injetor', phone: '5551900000003', units_json: '["Novo Hamburgo","BarraShoppingSul"]', workforce_employee_id: null },
      { id: 'esc-3', name: 'Sem Celular', status: '', role: 'Injetor', phone: '', units_json: '["Novo Hamburgo"]' },
      { id: 'esc-4', name: 'Celular Torto', status: 'Ativo', role: 'Injetor', phone: '9000-01', units_json: '["Novo Hamburgo"]' },
      { id: 'esc-5', name: 'Desligada', status: 'Desligado', role: 'Injetor', phone: '+5551900000005', units_json: '["Novo Hamburgo"]' },
      { id: 'esc-6', name: 'Outra Unidade', status: 'Ativo', role: 'Injetor', phone: '+5551900000006', units_json: '["BarraShoppingSul"]' },
    ]
  }

  prepare(sql) {
    const db = this
    return {
      bind() { return this },
      async all() {
        const query = String(sql).replace(/\s+/g, ' ').trim().toLowerCase()
        db.queries.push(query)
        const pragma = query.match(/^pragma table_info\(([^)]+)\)$/)
        if (pragma) return { results: [...db.columns].map((name, cid) => ({ cid, name })) }
        if (db.fail) throw new Error('synthetic SQL failure must not escape')
        if (query.startsWith('select id, name, status, role, phone,')) {
          return { results: db.professionals.map((row) => ({
            id: row.id, name: row.name, status: row.status, role: row.role, phone: row.phone,
            workforce_employee_id: query.includes('null as workforce_employee_id') ? null : row.workforce_employee_id ?? null,
            units_json: row.units_json,
          })) }
        }
        throw new Error(`Unexpected query: ${sql}`)
      },
    }
  }
}

function signedRequest({ unit = 'Novo Hamburgo', role = 'GESTOR', allowedUnits = ['Novo Hamburgo'], method = 'GET', secret = actorSecret, path = '/api/escala/schedule/contacts' } = {}) {
  const payload = Buffer.from(JSON.stringify({ id: 'synthetic-crm-daily-report', role, allowedUnits })).toString('base64url')
  const timestamp = String(Date.now())
  const signature = createHmac('sha256', secret).update(`${timestamp}.${payload}`).digest('base64url')
  return new Request(`https://escala.example.invalid${path}?unit=${encodeURIComponent(unit)}`, {
    method,
    headers: { 'x-crm-user': payload, 'x-crm-ts': timestamp, 'x-crm-signature': signature, 'x-request-id': 'synthetic-contacts-request' },
  })
}

async function fetchContacts(db, options = {}) {
  const logs = []
  const original = console.log
  console.log = (line) => logs.push(String(line))
  try {
    const response = await worker.fetch(signedRequest(options), { DB: db, ESCALA_ACTOR_HMAC_KEY: actorSecret })
    return { response, body: await response.json(), logs }
  } finally {
    console.log = original
  }
}

test('normalizeBrazilMobileE164: digits only, +55 with 10-11 digits, 55 with 12-13; the rest is invalid', () => {
  assert.deepEqual(normalizeBrazilMobileE164('(51) 90000-0001'), { phone: '+5551900000001', phoneStatus: 'ok' })
  assert.deepEqual(normalizeBrazilMobileE164('5551900000003'), { phone: '+5551900000003', phoneStatus: 'ok' })
  assert.deepEqual(normalizeBrazilMobileE164('+55 51 90000-0002'), { phone: '+5551900000002', phoneStatus: 'ok' })
  assert.deepEqual(normalizeBrazilMobileE164(''), { phone: null, phoneStatus: 'missing' })
  assert.deepEqual(normalizeBrazilMobileE164(null), { phone: null, phoneStatus: 'missing' })
  assert.deepEqual(normalizeBrazilMobileE164('9000-01'), { phone: null, phoneStatus: 'invalid' })
  assert.deepEqual(normalizeBrazilMobileE164('0044 20 0000 00000'), { phone: null, phoneStatus: 'invalid' })
})

test('only the active professionals of the unit, with roles and the E.164 phone; nothing else; no-store; the log has no phone', async () => {
  const db = new FakeD1()
  const { response, body, logs } = await fetchContacts(db)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(body.contract, 'crm/escala/unit-contacts/v1')
  assert.equal(body.unitSlug, 'novo-hamburgo')
  assert.equal(body.rosterScopeVerified, true)
  assert.deepEqual(body.professionals.map((row) => [row.professionalId, row.phone, row.phoneStatus]), [
    ['esc-1', '+5551900000001', 'ok'],
    ['esc-2', '+5551900000003', 'ok'],
    ['esc-3', null, 'missing'],
    ['esc-4', null, 'invalid'],
  ])
  assert.deepEqual(body.professionals[1].roles, ['Gerente', 'Injetor'])
  assert.equal(body.professionals[0].workforceEmployeeId, 'employee-a')
  assert.equal(body.professionals[1].workforceEmployeeId, null)
  for (const key of ['email', 'instagram', 'nickname', 'shift', 'color', 'units_json']) {
    assert.ok(!JSON.stringify(body).includes(`"${key}"`), key)
  }
  assert.ok(!JSON.stringify(body).includes('example.invalid'))
  const line = logs.find((entry) => entry.includes('escala.schedule.contacts'))
  assert.deepEqual(JSON.parse(line), {
    event: 'escala.schedule.contacts', requestId: 'synthetic-contacts-request', actor: 'synthetic-crm-daily-report',
    unit: 'novo-hamburgo', status: 200, total: 4, withPhone: 2,
  })
  assert.ok(!logs.join('\n').includes('5551900000001'))
})

test('an invalid units_json leaves the row out and marks the roster unverified; no workforce column still answers', async () => {
  const db = new FakeD1({ withWorkforce: false, professionals: [
    { id: 'esc-1', name: 'Ana Souza', status: 'Ativo', role: 'Injetor', phone: '+5551900000001', units_json: '["Novo Hamburgo"]' },
    { id: 'esc-x', name: 'Quebrada', status: 'Ativo', role: 'Injetor', phone: '+5551900000002', units_json: '{bad' },
  ] })
  const { response, body } = await fetchContacts(db)
  assert.equal(response.status, 200)
  assert.equal(body.rosterScopeVerified, false)
  assert.deepEqual(body.professionals.map((row) => [row.professionalId, row.workforceEmployeeId]), [['esc-1', null]])
})

test('INVALID_UNIT, FORBIDDEN_UNIT, 405 and a failed read as 503 without the SQL error', async () => {
  const invalid = await fetchContacts(new FakeD1(), { unit: 'São Paulo' })
  assert.deepEqual([invalid.response.status, invalid.body.error], [400, 'INVALID_UNIT'])
  const forbidden = await fetchContacts(new FakeD1(), { unit: 'BarraShoppingSul', role: 'GERENTE', allowedUnits: ['Novo Hamburgo'] })
  assert.deepEqual([forbidden.response.status, forbidden.body.error], [403, 'FORBIDDEN_UNIT'])
  const post = await fetchContacts(new FakeD1(), { method: 'POST' })
  assert.deepEqual([post.response.status, post.body.error], [405, 'METHOD_NOT_ALLOWED'])
  const failed = await fetchContacts(new FakeD1({ fail: true }))
  assert.deepEqual([failed.response.status, failed.body], [503, { ok: false, error: 'SCHEDULE_CONTACTS_UNAVAILABLE' }])
})

test('the CRM API read key (ESCALA_CRM_API_READ_HMAC_KEY) reaches GET /schedule/contacts and still nothing else', async () => {
  const env = { DB: new FakeD1(), ESCALA_ACTOR_HMAC_KEY: actorSecret, ESCALA_CRM_API_READ_HMAC_KEY: crmApiReadSecret }
  const original = console.log
  console.log = () => {}
  try {
    const contacts = await worker.fetch(signedRequest({ secret: crmApiReadSecret }), env)
    assert.equal(contacts.status, 200)
    const body = await contacts.json()
    assert.equal(body.contract, 'crm/escala/unit-contacts/v1')
    assert.ok(body.professionals.length > 0)
    const professionals = await worker.fetch(signedRequest({ secret: crmApiReadSecret, path: '/api/escala/professionals' }), env)
    assert.equal(professionals.status, 401)
    const write = await worker.fetch(signedRequest({ secret: crmApiReadSecret, method: 'POST' }), env)
    assert.notEqual(write.status, 200)
    const readOnlyEnv = { DB: new FakeD1(), ESCALA_CRM_API_READ_HMAC_KEY: crmApiReadSecret }
    const readOnly = await worker.fetch(signedRequest({ secret: crmApiReadSecret }), readOnlyEnv)
    assert.equal(readOnly.status, 200)
  } finally {
    console.log = original
  }
})
