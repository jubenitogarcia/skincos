import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { handleMetaAdsPublishRequest } from '../src/meta-ads-publish.js';
import {
  ADSET_CAPACITY_POLICY,
  adsetCapacityCapabilities,
  adsetCapacityInternals as capacity,
  createAdsetCapacityActions,
} from '../src/meta-ads-adset-capacity.js';

// Fixtures sintéticas: nenhum ID, nome ou valor abaixo corresponde a uma conta,
// campanha, conjunto ou anúncio real.
const ACCOUNT_ID = '123456789';
const ADSET_ID = '323456781';
const NATIVE_ADSET_ID = '823456781';
const OTHER_ADSET_ID = '999456781';
const NOW = Date.parse('2026-12-15T12:00:00.000Z');
const DAY = 86_400_000;

function graphTime(ms) {
  // Formato da Graph: `2026-12-01T10:00:00+0000`.
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, '+0000');
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

// D1 em memória com só o que o gateway usa: runs, operações, jobs, locks
// (recursos e limitador de mutações) e o perfil do token.
class CapacityStatement {
  constructor(db, sql) {
    this.db = db;
    this.sql = sql;
    this.values = [];
  }

  bind(...values) {
    this.values = values;
    return this;
  }

  async first() {
    const { db, sql, values } = this;
    if (sql.includes('FROM meta_ads_publish_runs')) return db.run;
    if (sql.includes('FROM credential_tokens')) return db.credential;
    if (sql.includes('FROM meta_ads_publish_locks')) {
      const lock = db.locks.get(values[0]);
      return lock ? { ...lock } : null;
    }
    if (sql.includes('FROM meta_ads_publish_operations')) {
      return db.operations.find((row) => row.operation_key === values[0] || row.id === values[0]) || null;
    }
    return null;
  }

  async all() {
    const { db, sql, values } = this;
    if (sql.includes('FROM meta_ads_publish_jobs')) {
      return { results: [...db.jobs.values()].filter((job) => !values.includes(job.status)).map((job) => ({ ...job })) };
    }
    if (sql.includes('FROM meta_ads_publish_operations')) {
      // Só a consulta da capacidade: stage_batch COMPLETED do run.
      assert.match(sql, /action = 'stage_batch' AND status = 'completed'/);
      const [runId] = values;
      return {
        results: db.operations
          .filter((row) => row.run_id === runId && row.action === 'stage_batch' && row.status === 'completed')
          .map((row) => ({ ...row })),
      };
    }
    if (sql.includes('FROM meta_ads_publish_locks') && sql.includes("LIKE 'ad:%'")) {
      const [runId, now] = values;
      return {
        results: [...db.locks.values()]
          .filter((lock) => lock.resource_key.startsWith('ad:') && lock.run_id !== runId && lock.expires_at > now)
          .map((lock) => ({ resource_key: lock.resource_key })),
      };
    }
    return { results: [] };
  }

  async run() {
    const { db, sql, values } = this;
    db.statements.push({ sql, values });
    const pacing = sql.includes("'graph-rate-limiter-v1'");
    if (pacing && sql.includes('INSERT INTO meta_ads_publish_locks')) {
      const [resourceKey, runId, owner, , expiresAt, , , casNow] = values;
      const current = db.locks.get(resourceKey);
      const granted = !current || (current.run_id === 'graph-rate-limiter-v1' && current.expires_at <= casNow);
      if (granted) {
        db.locks.set(resourceKey, { resource_key: resourceKey, run_id: runId, operation_key: owner, expires_at: expiresAt });
        db.pacingGrants.push(Date.now());
      }
      return { success: true, meta: { changes: granted ? 1 : 0 } };
    }
    if (pacing && sql.includes('UPDATE meta_ads_publish_locks')) {
      const [expiresAt, , , resourceKey, owner] = values;
      const current = db.locks.get(resourceKey);
      if (!current || current.operation_key !== owner) return { success: true, meta: { changes: 0 } };
      current.expires_at = expiresAt;
      return { success: true, meta: { changes: 1 } };
    }
    if (sql.includes('INSERT INTO meta_ads_publish_locks')) {
      const [resourceKey, runId, operationKey, heartbeatAt, expiresAt, , , now] = values;
      const current = db.locks.get(resourceKey);
      if (!current || current.expires_at <= now || current.run_id === runId) {
        db.locks.set(resourceKey, {
          resource_key: resourceKey, run_id: runId, operation_key: operationKey, heartbeat_at: heartbeatAt, expires_at: expiresAt,
        });
      }
      return { success: true, meta: { changes: 1 } };
    }
    if (sql.includes('DELETE FROM meta_ads_publish_locks')) {
      const [runId, operationKey] = values;
      for (const [key, lock] of db.locks) {
        if (lock.run_id === runId && lock.operation_key === operationKey && !key.startsWith('batch:') && !key.startsWith('drive:')) {
          db.locks.delete(key);
        }
      }
      return { success: true };
    }
    if (sql.includes('INSERT INTO meta_ads_publish_jobs')) {
      const [id, runId, operationKey, requestHash, destinationGroup, creativeGroupKey, action, resourceKey, status, previousStateJson, resultJson] = values;
      const current = db.jobs.get(operationKey);
      db.jobs.set(operationKey, {
        id: current?.id || id, run_id: current?.run_id || runId, operation_key: operationKey, request_hash: requestHash,
        destination_group: destinationGroup, creative_group_key: creativeGroupKey, action, resource_key: resourceKey,
        status, previous_state_json: previousStateJson, result_json: resultJson,
      });
      db.jobHistory.push({ operation_key: operationKey, status });
      return { success: true };
    }
    if (sql.includes('UPDATE meta_ads_publish_jobs')) {
      const [status, resultJson, , operationKey] = values;
      const job = db.jobs.get(operationKey);
      if (job) Object.assign(job, { status, result_json: resultJson });
      db.jobHistory.push({ operation_key: operationKey, status });
      return { success: true };
    }
    if (sql.includes('INSERT INTO meta_ads_publish_operations')) {
      const [id, runId, operationKey, requestHash, action, createdAt, updatedAt] = values;
      db.operations.push({
        id, run_id: runId, operation_key: operationKey, request_hash: requestHash, action,
        status: 'in_progress', attempt_count: 0, result_json: '{}', error_json: '{}',
        meta_trace_id: null, rate_usage_json: '{}', created_at: createdAt, updated_at: updatedAt,
      });
      return { success: true };
    }
    if (sql.includes('UPDATE meta_ads_publish_operations') && sql.includes("status = 'completed'")) {
      const [attempts, resultJson, traceId, rateUsage, updatedAt, id] = values;
      Object.assign(db.operations.find((row) => row.id === id), {
        status: 'completed', attempt_count: attempts, result_json: resultJson, error_json: '{}',
        meta_trace_id: traceId, rate_usage_json: rateUsage, updated_at: updatedAt,
      });
      return { success: true };
    }
    if (sql.includes('UPDATE meta_ads_publish_operations') && sql.includes('SET status = ?')) {
      const [status, errorJson, traceId, updatedAt, id] = values;
      Object.assign(db.operations.find((row) => row.id === id), { status, error_json: errorJson, meta_trace_id: traceId, updated_at: updatedAt });
      return { success: true };
    }
    if (sql.includes('UPDATE meta_ads_publish_runs') && sql.includes("status = 'reconciliation_required'")) {
      db.run = { ...db.run, status: 'reconciliation_required' };
      return { success: true };
    }
    return { success: true };
  }
}

class CapacityDb {
  constructor() {
    this.statements = [];
    this.operations = [];
    this.jobs = new Map();
    this.jobHistory = [];
    this.locks = new Map();
    this.pacingGrants = [];
    this.run = { id: 'map_capacity', status: 'processing', config_revision: 'a'.repeat(64) };
    this.credential = {
      id: 'facebook_fixture',
      provider: 'facebook',
      active: 1,
      token_ciphertext: 'encrypted',
      metadata_json: JSON.stringify({
        meta_ads_publish: {
          account_id: ACCOUNT_ID,
          api_version: 'v25.0',
          adset_id: ADSET_ID,
          carousel_native_adset_id: NATIVE_ADSET_ID,
        },
      }),
    };
  }

  prepare(sql) {
    return new CapacityStatement(this, sql);
  }

  addJob(job) {
    this.jobs.set(job.operation_key, {
      id: `job-${job.operation_key}`, run_id: 'map_other', destination_group: 'x', creative_group_key: 'y',
      request_hash: 'h', previous_state_json: '{}', result_json: '{}', ...job,
    });
  }
}

// Conta Meta em memória: anúncios do conjunto, insights vitalícios e as
// chamadas recebidas.
class FakeMeta {
  constructor({ ads = [], insights = {}, pageSize = 100 } = {}) {
    this.ads = new Map(ads.map((ad) => [ad.id, { adset_id: ADSET_ID, ...ad }]));
    this.insights = insights;
    this.pageSize = pageSize;
    this.calls = [];
    this.archiveSticks = true;
    this.failListing = false;
    // Ganchos dos testes de corrida: rodam no meio da operação (depois da
    // classificação, durante os insights; logo depois de cada POST).
    this.onInsights = null;
    this.onPost = null;
    // (adId, { posted }) => 'network' | 'error' | '' para falhar o GET do anúncio.
    this.failAdRead = null;
    // (adId) => 'refuse' (400 da Meta, nada muda) | 'network' (cai antes de
    // aplicar) | 'network_after' (aplica e a resposta se perde) | ''.
    this.failPost = null;
    this.posted = new Set();
  }

  async fetch(url, init) {
    const parsed = new URL(url);
    const method = init.method || 'GET';
    const body = init.body && typeof init.body === 'string' ? JSON.parse(init.body) : null;
    this.calls.push({ path: parsed.pathname, method, params: Object.fromEntries(parsed.searchParams), body, at: Date.now() });
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (method === 'GET' && parts.length === 3 && parts[2] === 'ads') {
      if (this.failListing) throw new TypeError('network down');
      const statuses = JSON.parse(parsed.searchParams.get('effective_status') || '[]');
      const all = [...this.ads.values()]
        .filter((ad) => ad.adset_id === parts[1] && statuses.includes(ad.effective_status))
        .sort((a, b) => a.id.localeCompare(b.id));
      const offset = Number(parsed.searchParams.get('after') || 0);
      const page = all.slice(offset, offset + this.pageSize);
      const next = offset + this.pageSize < all.length
        ? `https://graph.facebook.com/v25.0/${parts[1]}/ads?after=${offset + this.pageSize}&effective_status=${encodeURIComponent(JSON.stringify(statuses))}`
        : undefined;
      return jsonResponse({
        data: page.map(({ id, name, status, effective_status: effective, created_time: created, updated_time: updated }) => ({
          id, name, status, effective_status: effective, created_time: created, updated_time: updated,
        })),
        paging: next ? { next, cursors: { after: 'x' } } : {},
      });
    }
    if (method === 'GET' && parts[1] === `act_${ACCOUNT_ID}` && parts[2] === 'insights') {
      if (this.onInsights) await this.onInsights(this);
      const filtering = JSON.parse(parsed.searchParams.get('filtering') || '[]');
      const ids = filtering[0]?.value || [];
      return jsonResponse({
        data: ids.filter((id) => this.insights[id]).map((id) => ({ ad_id: id, ...this.insights[id] })),
        paging: {},
      });
    }
    if (method === 'GET' && parts.length === 2) {
      const failMode = this.failAdRead ? this.failAdRead(parts[1], { posted: this.posted.has(parts[1]) }) : '';
      if (failMode === 'network') throw new TypeError('network down');
      if (failMode === 'error') return jsonResponse({ error: { code: 100, message: 'Invalid parameter', is_transient: false } }, 400);
      const ad = this.ads.get(parts[1]);
      if (!ad) return jsonResponse({ error: { code: 100, message: 'not found' } }, 400);
      return jsonResponse({ ...ad, creative: { id: '777777777' } });
    }
    if (method === 'POST' && parts.length === 2) {
      const ad = this.ads.get(parts[1]);
      const postMode = this.failPost ? this.failPost(parts[1]) : '';
      if (postMode === 'refuse') {
        return jsonResponse({ error: { code: 100, message: 'Invalid parameter', is_transient: false } }, 400);
      }
      if (postMode === 'network') throw new TypeError('network down');
      if (body?.status === 'ARCHIVED' && this.archiveSticks) {
        ad.status = 'ARCHIVED';
        ad.effective_status = 'ARCHIVED';
      }
      this.posted.add(parts[1]);
      if (this.onPost) await this.onPost(parts[1], this);
      if (postMode === 'network_after') throw new TypeError('network down');
      return jsonResponse({ success: true });
    }
    return jsonResponse({ error: { code: 100, message: `unexpected ${method} ${parsed.pathname}` } }, 400);
  }

  posts() {
    return this.calls.filter((call) => call.method === 'POST');
  }
}

function ad(id, { status = 'PAUSED', effective = status, ageDays = 30, adset = ADSET_ID } = {}) {
  const created = graphTime(NOW - ageDays * DAY);
  return { id, name: `Fixture ${id}`, status, effective_status: effective, created_time: created, updated_time: created, adset_id: adset };
}

function activeAds(count, start = 100000) {
  return Array.from({ length: count }, (_, index) => ad(String(start + index), { status: 'ACTIVE' }));
}

function withClock(fn) {
  return async (t) => {
    mock.timers.enable({ apis: ['Date'], now: NOW });
    try {
      await fn(t);
    } finally {
      mock.timers.reset();
    }
  };
}

async function ensure(body, { db = new CapacityDb(), meta, audits = [], operationKey } = {}) {
  const key = operationKey || `capacity-fixture-${Math.random().toString(16).slice(2)}`;
  const callsBefore = meta.calls.length;
  const result = await handleMetaAdsPublishRequest({
    request: new Request('https://token-vault.test/internal/token-vault/v1/meta-ads-publish/runs/map_capacity/operations', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'ensure_adset_capacity',
        operation_key: key,
        token_id: 'facebook_fixture',
        account_id: ACCOUNT_ID,
        api_version: 'v25.0',
        adset_id: ADSET_ID,
        required_free_slots: 1,
        exclude_ad_ids: [],
        policy: ADSET_CAPACITY_POLICY,
        max_archive: 5,
        ...body,
      }),
    }),
    env: {
      TOKEN_VAULT_DB: db,
      META_GRAPH_FETCH: (url, init) => meta.fetch(url, init),
      // O relógio é virtual: "dormir" só avança o Date simulado.
      META_GRAPH_SLEEP: async (delay) => { mock.timers.tick(delay); },
    },
    requestId: 'capacity-fixture',
    pathname: '/v1/meta-ads-publish/runs/map_capacity/operations',
    decryptToken: async () => 'fixture-secret',
    writeAudit: async (_env, entry) => { audits.push(entry); },
  });
  return { status: result.status, body: await result.json(), db, calls: meta.calls.slice(callsBefore), key };
}

test('capability is additive and fixed to the owner decision of 15/12', () => {
  const capabilities = adsetCapacityCapabilities();
  assert.deepEqual(capabilities, {
    revision: 'adset_capacity_archive_v1',
    actions: ['ensure_adset_capacity'],
    policies: ['paused_nodelivery_lowspend_oldest_v1'],
    limit: 50,
    max_archive: 5,
    min_age_days: 7,
  });
  assert.equal(capacity.liveStatuses.includes('ARCHIVED'), false);
  assert.equal(capacity.liveStatuses.includes('DELETED'), false);
  assert.deepEqual([...capacity.reviewStatuses], ['PENDING_REVIEW', 'IN_PROCESS', 'PREAPPROVED']);
});

test('needed=0 returns without archiving, without insights and without any POST', withClock(async () => {
  const meta = new FakeMeta({ ads: [...activeAds(38), ad('200001'), ad('200002')] });
  const { status, body, calls } = await ensure({ required_free_slots: 5 }, { meta });
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.replayed, false);
  const result = body.operation.result;
  assert.equal(body.operation.status, 'completed');
  assert.equal(result.live_count_before, 40);
  assert.equal(result.archive_needed, 0);
  assert.deepEqual(result.archived, []);
  assert.equal(result.live_count_after, 40);
  assert.equal(result.available_after, 10);
  assert.equal(result.policy_revision, 'adset_capacity_archive_v1');
  assert.equal(calls.filter((call) => call.method === 'POST').length, 0);
  assert.equal(calls.some((call) => call.path.endsWith('/insights')), false);
  // A listagem pede só o que ocupa vaga: nada de ARCHIVED ou DELETED.
  const listing = calls.find((call) => call.path.endsWith(`/${ADSET_ID}/ads`));
  const statuses = JSON.parse(listing.params.effective_status);
  assert.equal(statuses.includes('ARCHIVED') || statuses.includes('DELETED'), false);
  assert.equal(listing.params.fields, 'id,name,status,effective_status,created_time,updated_time');
}));

function policyFixture() {
  // 44 ativos + 6 pausados antigos = 50 vivos.
  const ads = [
    ...activeAds(44),
    ad('300001', { ageDays: 75 }), // sem entrega, 2026-10-01
    ad('300002', { ageDays: 105 }), // sem entrega, mais antigo
    ad('300003', { ageDays: 136 }), // impressões sem gasto: tem entrega
    ad('300004', { ageDays: 348 }), // gasto 5.10
    ad('300005', { ageDays: 379 }), // gasto 5.10, mais antigo que o 300004
    ad('300006', { ageDays: 44 }), // sem linha de insights = sem entrega
  ];
  const insights = {
    300001: { spend: '0', impressions: '0' },
    300002: { spend: '0.00', impressions: '0' },
    300003: { spend: '0', impressions: '120' },
    300004: { spend: '5.10', impressions: '900' },
    300005: { spend: '5.10', impressions: '950' },
  };
  return { ads, insights };
}

test('needed=1 archives exactly the first ad by policy: no delivery, then oldest', withClock(async () => {
  const meta = new FakeMeta(policyFixture());
  const { status, body, calls, db } = await ensure({ required_free_slots: 1 }, { meta });
  assert.equal(status, 200, JSON.stringify(body));
  const result = body.operation.result;
  assert.equal(result.live_count_before, 50);
  assert.equal(result.archive_needed, 1);
  assert.deepEqual(result.archived.map((entry) => entry.ad_id), ['300002']);
  assert.deepEqual(result.archived[0], {
    ad_id: '300002',
    name: 'Fixture 300002',
    created_time: graphTime(NOW - 105 * DAY),
    effective_status_before: 'PAUSED',
    spend: 0,
    impressions: 0,
    rank: 1,
  });
  assert.equal(result.live_count_after, 49);
  assert.equal(result.available_after, 1);
  assert.deepEqual(result.candidates, {
    eligible: 6,
    excluded_active: 44,
    excluded_review: 0,
    excluded_run_targets: 0,
    excluded_in_flight: 0,
    excluded_protected: 0,
    excluded_recent: 0,
  });
  const posts = calls.filter((call) => call.method === 'POST');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].path, '/v25.0/300002');
  assert.deepEqual(posts[0].body, { status: 'ARCHIVED' });
  // Insights vitalícios no nível de anúncio, só dos candidatos.
  const insights = calls.find((call) => call.path === `/v25.0/act_${ACCOUNT_ID}/insights`);
  assert.equal(insights.params.level, 'ad');
  assert.equal(insights.params.date_preset, 'maximum');
  assert.equal(insights.params.fields, 'ad_id,spend,impressions');
  assert.deepEqual(JSON.parse(insights.params.filtering)[0].value.sort(), ['300001', '300002', '300003', '300004', '300005', '300006']);
  const job = db.jobs.get(`${body.operation.operation_key}:archive:300002`);
  assert.equal(job.action, 'archive_for_capacity');
  assert.equal(job.resource_key, 'ad:300002');
  assert.equal(job.status, 'archived');
  assert.equal(JSON.parse(job.previous_state_json).status, 'PAUSED');
  assert.deepEqual(db.jobHistory.map((entry) => entry.status), ['archiving', 'archived']);
  // Locks da operação liberados no fim.
  assert.equal([...db.locks.keys()].some((key) => key.startsWith('adset-capacity:') || key.startsWith('ad:')), false);
}));

test('policy order: no delivery (oldest first), then lowest spend, then oldest, then ad id', () => {
  const actions = createAdsetCapacityActions(Object.fromEntries([
    'resolveGraphAuth', 'graphRequest', 'graphUrl', 'validatePagingUrl', 'readAd',
    'upsertJob', 'updateJobStatus', 'acquireLocks', 'sanitizeGraphValue', 'normalizeNumericId', 'failure', 'dbFirst', 'dbAll',
  ].map((name) => [name, () => {}])));
  const created = (days) => NOW - days * DAY;
  const eligible = [
    { id: '400005', created_ms: created(379) },
    { id: '400004', created_ms: created(348) },
    { id: '400003', created_ms: created(136) },
    { id: '400001', created_ms: created(75) },
    { id: '400006', created_ms: created(44) },
    { id: '400002', created_ms: created(105) },
    { id: '400010', created_ms: created(44) },
    { id: '40009', created_ms: created(44) },
  ];
  const delivery = new Map([
    ['400003', { spend: 0, impressions: 120 }],
    ['400004', { spend: 5.1, impressions: 900 }],
    ['400005', { spend: 5.1, impressions: 950 }],
    ['400001', { spend: 0, impressions: 0 }],
  ]);
  const ranked = actions.rankCandidates(eligible, delivery);
  // Desempate pelo ID numérico: 40009 < 400006 < 400010.
  assert.deepEqual(ranked.map((entry) => entry.id), ['400002', '400001', '40009', '400006', '400010', '400003', '400005', '400004']);
  assert.deepEqual(ranked.map((entry) => entry.rank), [1, 2, 3, 4, 5, 6, 7, 8]);
});

test('exclusions: ACTIVE under paused parents, recent, run targets, in-flight jobs/locks and review never archived', withClock(async () => {
  const db = new CapacityDb();
  const meta = new FakeMeta({
    ads: [
      ...activeAds(37),
      ad('500001', { status: 'ACTIVE', effective: 'ADSET_PAUSED' }),
      ad('500002', { status: 'ACTIVE', effective: 'CAMPAIGN_PAUSED' }),
      ad('500003', { ageDays: 3 }), // recente
      ad('500004', { ageDays: 6.9 }), // ainda recente
      ad('500005'), // alvo de replace_existing do próprio run
      ad('500006'), // job staged (replace) de outro run
      ad('500007'), // job create_new de outro run, com ad_id no resultado
      ad('500008'), // lock ad:<id> vigente de outro run
      ad('500009', { effective: 'PENDING_REVIEW' }),
      ad('500010', { effective: 'IN_PROCESS' }),
      ad('500011', { effective: 'PREAPPROVED' }),
      ad('500012', { ageDays: 8 }), // único elegível
      ad('500013'), // job terminal (active): não prende
    ],
  });
  db.addJob({ operation_key: 'other:job:6', resource_key: 'ad:500006', status: 'staged', action: 'replace_existing' });
  db.addJob({
    operation_key: 'other:job:7', resource_key: `adset:${ADSET_ID}:name:abc`, status: 'staged', action: 'create_new',
    result_json: JSON.stringify({ ad_id: '500007' }),
  });
  db.addJob({ operation_key: 'other:job:13', resource_key: 'ad:500013', status: 'active', action: 'replace_existing' });
  db.locks.set('ad:500008', { resource_key: 'ad:500008', run_id: 'map_other', operation_key: 'x', expires_at: new Date(NOW + 60_000).toISOString() });
  // 500013 também é elegível; com required 1 e 2 elegíveis, a política
  // escolhe o mais antigo dos dois sem entrega (500013, 30 dias).
  const { status, body, calls } = await ensure({ required_free_slots: 1, exclude_ad_ids: ['500005'] }, { db, meta });
  assert.equal(status, 200, JSON.stringify(body));
  const result = body.operation.result;
  assert.deepEqual(result.candidates, {
    eligible: 2,
    excluded_active: 39,
    excluded_review: 3,
    excluded_run_targets: 1,
    excluded_in_flight: 3,
    excluded_protected: 0,
    excluded_recent: 2,
  });
  assert.deepEqual(result.archived.map((entry) => entry.ad_id), ['500013']);
  const posted = calls.filter((call) => call.method === 'POST').map((call) => call.path);
  assert.deepEqual(posted, ['/v25.0/500013']);
}));

test('protected ids from config are optional and honored when present', withClock(async () => {
  const db = new CapacityDb();
  const metadata = JSON.parse(db.credential.metadata_json);
  metadata.meta_ads_publish.adset_capacity = { protected_ad_ids: ['600001'] };
  db.credential.metadata_json = JSON.stringify(metadata);
  const meta = new FakeMeta({ ads: [...activeAds(48), ad('600001', { ageDays: 300 }), ad('600002', { ageDays: 30 })] });
  const { status, body } = await ensure({ required_free_slots: 1 }, { db, meta });
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.operation.result.candidates.excluded_protected, 1);
  assert.deepEqual(body.operation.result.archived.map((entry) => entry.ad_id), ['600002']);
}));

test('insufficient candidates fail closed with 409, counts and no Meta mutation', withClock(async () => {
  const meta = new FakeMeta({ ads: [...activeAds(49), ad('700001', { ageDays: 2 })] });
  const { status, body, calls, db } = await ensure({ required_free_slots: 2 }, { meta });
  assert.equal(status, 409);
  assert.equal(body.ok, false);
  assert.equal(body.detail.message, 'adset_capacity_insufficient_candidates');
  assert.equal(body.detail.classification, 'permanent');
  assert.equal(body.detail.ambiguous, false);
  assert.deepEqual(body.detail.capacity, {
    adset_id: ADSET_ID,
    limit: 50,
    live_count: 50,
    required_free_slots: 2,
    own_run_live_ads: [],
    free_slots_needed: 2,
    archive_needed: 2,
    max_archive: 5,
    candidates: {
      eligible: 0,
      excluded_active: 49,
      excluded_review: 0,
      excluded_run_targets: 0,
      excluded_in_flight: 0,
      excluded_protected: 0,
      excluded_recent: 1,
    },
  });
  assert.equal(calls.filter((call) => call.method === 'POST').length, 0);
  assert.equal(calls.some((call) => call.path.endsWith('/insights')), false);
  assert.equal(db.run.status, 'processing');
  assert.equal(db.operations[0].status, 'failed');
}));

test('needed above max_archive fails closed even with enough eligible ads', withClock(async () => {
  const meta = new FakeMeta({ ads: [...activeAds(40), ...Array.from({ length: 10 }, (_, index) => ad(String(710000 + index)))] });
  const { status, body, calls } = await ensure({ required_free_slots: 6 }, { meta });
  assert.equal(status, 409);
  assert.equal(body.detail.message, 'adset_capacity_insufficient_candidates');
  assert.equal(body.detail.capacity.archive_needed, 6);
  assert.equal(body.detail.capacity.candidates.eligible, 10);
  assert.equal(calls.filter((call) => call.method === 'POST').length, 0);

  const lower = await ensure({ required_free_slots: 3, max_archive: 2 }, { meta });
  assert.equal(lower.status, 409);
  assert.equal(lower.body.detail.capacity.max_archive, 2);
  for (const bad of [6, -1, 1.5, 'x']) {
    const invalid = await ensure({ required_free_slots: 1, max_archive: bad }, { meta });
    assert.equal(invalid.status, 400, String(bad));
    assert.equal(invalid.body.detail.message, 'adset_capacity_max_archive_invalid');
  }
}));

test('max_archive 0 (no budget left in this execution) passes without archiving and fails closed when it would need to', withClock(async () => {
  // Com vaga: nada a arquivar, orçamento 0 basta.
  const roomy = new FakeMeta({ ads: [...activeAds(40), ad('720001')] });
  const fine = await ensure({ required_free_slots: 2, max_archive: 0 }, { meta: roomy });
  assert.equal(fine.status, 200, JSON.stringify(fine.body));
  assert.equal(fine.body.operation.result.archive_needed, 0);
  assert.equal(fine.body.operation.result.max_archive, 0);
  // Cheio: precisaria arquivar, mas o conjunto ficou sem orçamento.
  const meta = new FakeMeta(policyFixture());
  const { status, body, calls } = await ensure({ required_free_slots: 1, max_archive: 0 }, { meta });
  assert.equal(status, 409);
  assert.equal(body.detail.message, 'adset_capacity_insufficient_candidates');
  assert.equal(body.detail.capacity.max_archive, 0);
  assert.equal(body.detail.capacity.archive_needed, 1);
  assert.equal(calls.filter((call) => call.method === 'POST').length, 0);
  assert.equal(calls.some((call) => call.path.endsWith('/insights')), false);
}));

test('readback that is not ARCHIVED is ambiguous and sends the run to reconciliation', withClock(async () => {
  const meta = new FakeMeta(policyFixture());
  meta.archiveSticks = false;
  const { status, body, calls, db } = await ensure({ required_free_slots: 1 }, { meta });
  assert.equal(status, 502);
  assert.equal(body.detail.message, 'adset_capacity_archive_readback_mismatch');
  assert.equal(body.detail.ambiguous, true);
  assert.equal(db.run.status, 'reconciliation_required');
  assert.equal(db.operations[0].status, 'reconciliation_required');
  assert.equal(calls.filter((call) => call.method === 'POST').length, 1);
  const job = db.jobs.get(`${db.operations[0].operation_key}:archive:300002`);
  assert.equal(job.status, 'reconciliation_required');
}));

test('replay of the same operation_key returns the saved result without archiving again', withClock(async () => {
  const db = new CapacityDb();
  const meta = new FakeMeta(policyFixture());
  const first = await ensure({ required_free_slots: 2 }, { db, meta, operationKey: 'capacity-replay-0001' });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual(first.body.operation.result.archived.map((entry) => entry.ad_id), ['300002', '300001']);
  const second = await ensure({ required_free_slots: 2 }, { db, meta, operationKey: 'capacity-replay-0001' });
  assert.equal(second.status, 200);
  assert.equal(second.body.replayed, true);
  assert.deepEqual(second.body.operation.result, first.body.operation.result);
  assert.equal(second.calls.length, 0);
  // Mesma chave com outro pedido é conflito, não um segundo arquivamento.
  const conflict = await ensure({ required_free_slots: 3 }, { db, meta, operationKey: 'capacity-replay-0001' });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error, 'operation_key_conflict');
  assert.equal(conflict.calls.length, 0);
}));

test('adset outside the token profile is refused with 403 before any Graph call', withClock(async () => {
  const meta = new FakeMeta({ ads: [ad('800001', { adset: OTHER_ADSET_ID })] });
  const { status, body, calls } = await ensure({ adset_id: OTHER_ADSET_ID }, { meta });
  assert.equal(status, 403);
  assert.equal(body.detail.message, 'adset_not_authorized_for_token');
  assert.equal(calls.length, 0);

  // O conjunto do carrossel nativo do mesmo destino é aceito.
  const native = new FakeMeta({ ads: [ad('800002', { adset: NATIVE_ADSET_ID })] });
  const allowed = await ensure({ adset_id: NATIVE_ADSET_ID }, { meta: native });
  assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
  assert.equal(allowed.body.operation.result.live_count_before, 1);
}));

test('live listing follows Graph pagination and counts every page', withClock(async () => {
  const meta = new FakeMeta({ ...policyFixture(), pageSize: 20 });
  const { status, body, calls } = await ensure({ required_free_slots: 1 }, { meta });
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.operation.result.live_count_before, 50);
  assert.equal(body.operation.result.live_count_after, 49);
  const listings = calls.filter((call) => call.path === `/v25.0/${ADSET_ID}/ads`);
  // 3 páginas antes e 3 depois do arquivamento.
  assert.equal(listings.length, 6);
}));

test('five archives fit the operation budget under the 35 s per-account POST pacing', withClock(async () => {
  const db = new CapacityDb();
  // Outro POST da conta acabou de sair: a primeira reserva ainda espera.
  db.locks.set(`graph-rate-account:${ACCOUNT_ID}`, {
    resource_key: `graph-rate-account:${ACCOUNT_ID}`, run_id: 'graph-rate-limiter-v1', operation_key: 'previous',
    expires_at: new Date(NOW + 35_000).toISOString(),
  });
  const meta = new FakeMeta({ ads: [...activeAds(40), ...Array.from({ length: 10 }, (_, index) => ad(String(900000 + index), { ageDays: 10 + index }))] });
  const started = Date.now();
  const { status, body, calls } = await ensure({ required_free_slots: 5 }, { db, meta });
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.operation.result.archived.length, 5);
  // Mais antigos primeiro (todos sem entrega).
  assert.deepEqual(body.operation.result.archived.map((entry) => entry.ad_id), ['900009', '900008', '900007', '900006', '900005']);
  const posts = calls.filter((call) => call.method === 'POST');
  assert.equal(posts.length, 5);
  for (let index = 1; index < posts.length; index += 1) {
    assert.ok(posts[index].at - posts[index - 1].at >= 35_000);
  }
  const elapsed = Date.now() - started;
  // 35 s de espera inicial + 4 x 35 s entre POSTs = 175 s, abaixo dos 300 s
  // do orçamento da operação e dos 330 s do nó HTTP do n8n.
  assert.ok(elapsed <= 180_000, `elapsed ${elapsed} ms`);
  assert.ok(elapsed >= 175_000, `elapsed ${elapsed} ms`);
}));

test('a read failure before the first archive is not ambiguous', withClock(async () => {
  const meta = new FakeMeta(policyFixture());
  meta.failListing = true;
  const { status, body, db } = await ensure({ required_free_slots: 1 }, { meta });
  assert.equal(status, 502);
  // A queda de rede numa leitura vem classificada pelo graphRequest; antes do
  // primeiro POST ela perde a marca de ambígua.
  assert.equal(body.detail.message, 'network down');
  assert.equal(body.detail.ambiguous, false);
  assert.equal(body.detail.classification, 'transient');
  assert.equal(db.run.status, 'processing');
}));

test('an in-flight create job of this adset without ad_id fails closed', withClock(async () => {
  const db = new CapacityDb();
  db.addJob({
    operation_key: 'other:job:x', resource_key: `adset:${ADSET_ID}:name:abc`, status: 'reconciliation_required', action: 'create_new',
    result_json: JSON.stringify({ message: 'timeout' }),
  });
  const meta = new FakeMeta(policyFixture());
  const { status, body, calls } = await ensure({ required_free_slots: 1 }, { db, meta });
  assert.equal(status, 409);
  assert.equal(body.detail.message, 'adset_capacity_in_flight_unresolved');
  assert.equal(calls.filter((call) => call.method === 'POST').length, 0);
}));

test('request validation rejects unknown policy, bad slots and bad exclusions', withClock(async () => {
  const meta = new FakeMeta(policyFixture());
  for (const [body, code] of [
    [{ policy: 'oldest_first' }, 'adset_capacity_policy_invalid'],
    [{ required_free_slots: 0 }, 'adset_capacity_required_free_slots_invalid'],
    [{ required_free_slots: 51 }, 'adset_capacity_required_free_slots_invalid'],
    [{ exclude_ad_ids: 'abc' }, 'adset_capacity_exclude_ad_ids_invalid'],
    [{ exclude_ad_ids: ['x1'] }, 'exclude_ad_id_invalid'],
  ]) {
    const result = await ensure(body, { meta });
    assert.equal(result.status, 400, code);
    assert.equal(result.body.detail.message, code);
    assert.equal(result.calls.length, 0);
  }
}));

test('existing actions keep their lock keys and the workflow contract revision', async () => {
  const { __test } = await import('../src/meta-ads-publish.js');
  assert.ok(__test);
  const source = await import('node:fs').then((fs) => fs.readFileSync(new URL('../src/meta-ads-publish.js', import.meta.url), 'utf8'));
  assert.match(source, /const WORKFLOW_CONTRACT_REVISION = 'meta_destination_contract_v18_live_campaign_cta';/);
});

// ---------------------------------------------------------------------------
// Correções da revisão de 15/12: corridas, retomada, ambiguidade e códigos.

test('a staged job of another run inserted after the listing blocks the archive without POST', withClock(async () => {
  const db = new CapacityDb();
  const meta = new FakeMeta(policyFixture());
  // Outro run fez stage_batch replace_existing no 1º da política (300002),
  // deixou-o PAUSED, gravou o job `staged` e já soltou o lock ad:300002.
  meta.onInsights = () => {
    db.addJob({ operation_key: 'other:stage:300002', resource_key: 'ad:300002', status: 'staged', action: 'replace_existing' });
  };
  const { status, body, calls } = await ensure({ required_free_slots: 1 }, { db, meta });
  assert.equal(status, 409, JSON.stringify(body));
  assert.equal(body.detail.message, 'adset_capacity_candidate_changed');
  assert.equal(body.detail.ambiguous, false);
  assert.equal(calls.filter((call) => call.method === 'POST').length, 0);
  assert.equal(db.run.status, 'processing');
  assert.equal(db.operations[0].status, 'failed');
  assert.equal([...db.jobs.keys()].some((key) => key.includes(':archive:')), false);
}));

test('a create_new job whose result carries the candidate ad_id also blocks the archive', withClock(async () => {
  const db = new CapacityDb();
  const meta = new FakeMeta(policyFixture());
  meta.onInsights = () => {
    db.addJob({
      operation_key: 'other:create:x', resource_key: `adset:${ADSET_ID}:name:x`, status: 'staged', action: 'create_new',
      result_json: JSON.stringify({ ad_id: '300002' }),
    });
  };
  const { status, body, calls } = await ensure({ required_free_slots: 1 }, { db, meta });
  assert.equal(status, 409);
  assert.equal(body.detail.message, 'adset_capacity_candidate_changed');
  assert.equal(calls.filter((call) => call.method === 'POST').length, 0);
}));

test('an ad edited after the listing (updated_time changed) is not archived', withClock(async () => {
  const meta = new FakeMeta(policyFixture());
  meta.onInsights = (fake) => {
    // Criativo trocado e devolvido a PAUSED: mesmo status, outra revisão.
    fake.ads.get('300002').updated_time = graphTime(NOW - 60_000);
  };
  const { status, body, calls, db } = await ensure({ required_free_slots: 1 }, { meta });
  assert.equal(status, 409);
  assert.equal(body.detail.message, 'adset_capacity_candidate_changed');
  assert.equal(calls.filter((call) => call.method === 'POST').length, 0);
  assert.equal(db.run.status, 'processing');
}));

test('a lock ad:<id> taken by another run after the classification fails as resource_locked', withClock(async () => {
  const db = new CapacityDb();
  const meta = new FakeMeta(policyFixture());
  meta.onInsights = () => {
    db.locks.set('ad:300002', { resource_key: 'ad:300002', run_id: 'map_other', operation_key: 'x', expires_at: new Date(NOW + 60_000).toISOString() });
  };
  const { status, body, calls } = await ensure({ required_free_slots: 1 }, { db, meta });
  assert.equal(status, 409);
  assert.equal(body.detail.message, 'resource_locked:ad:300002');
  assert.equal(body.detail.ambiguous, false);
  assert.equal(calls.filter((call) => call.method === 'POST').length, 0);
  assert.equal(db.run.status, 'processing');
}));

test('a failed GET of the candidate before the first POST does not send the run to reconciliation', withClock(async () => {
  const meta = new FakeMeta(policyFixture());
  meta.failAdRead = (adId, { posted }) => (adId === '300002' && !posted ? 'network' : '');
  const { status, body, calls, db } = await ensure({ required_free_slots: 1 }, { meta });
  assert.equal(status, 502, JSON.stringify(body));
  assert.equal(body.detail.ambiguous, false);
  assert.equal(db.run.status, 'processing');
  assert.equal(db.operations[0].status, 'failed');
  assert.equal(calls.filter((call) => call.method === 'POST').length, 0);
  assert.equal(db.jobs.size, 0);
  assert.equal(body.detail.capacity, undefined);
}));

test('a classified readback failure after an accepted POST is ambiguous, never a terminal failed job', withClock(async () => {
  const meta = new FakeMeta(policyFixture());
  meta.failAdRead = (adId, { posted }) => (adId === '300002' && posted ? 'error' : '');
  const { status, body, calls, db } = await ensure({ required_free_slots: 1 }, { meta });
  assert.equal(status, 502, JSON.stringify(body));
  assert.equal(body.detail.message, 'adset_capacity_archive_readback_failed');
  assert.equal(body.detail.ambiguous, true);
  assert.equal(db.run.status, 'reconciliation_required');
  assert.equal(calls.filter((call) => call.method === 'POST').length, 1);
  const job = db.jobs.get(`${db.operations[0].operation_key}:archive:300002`);
  assert.equal(job.status, 'reconciliation_required');
  assert.equal(JSON.parse(job.result_json).ad_id, '300002');
  assert.equal(body.detail.capacity.unconfirmed_ad_id, '300002');
  assert.deepEqual(body.detail.capacity.archived_ad_ids, []);
}));

test('re-running the same operation after a readback mismatch never archives a second ad', withClock(async () => {
  const db = new CapacityDb();
  const meta = new FakeMeta(policyFixture());
  meta.archiveSticks = false;
  const key = 'capacity-retry-0001';
  const first = await ensure({ required_free_slots: 1 }, { db, meta, operationKey: key });
  assert.equal(first.status, 502);
  assert.equal(first.body.detail.message, 'adset_capacity_archive_readback_mismatch');
  assert.equal(db.run.status, 'reconciliation_required');

  // Retomada com a mesma chave enquanto a Meta ainda mostra PAUSED: falha
  // fechada, sem ranking novo e sem POST.
  const second = await ensure({ required_free_slots: 1 }, { db, meta, operationKey: key });
  assert.equal(second.status, 409, JSON.stringify(second.body));
  assert.equal(second.body.detail.message, 'adset_capacity_reconciliation_required');
  assert.deepEqual(second.body.detail.capacity.unresolved_ad_ids, ['300002']);
  assert.equal(second.calls.filter((call) => call.method === 'POST').length, 0);
  assert.equal(second.calls.some((call) => call.path.endsWith('/insights')), false);

  // O arquivamento de 300002 se efetiva depois na Meta: a retomada o conta
  // como vaga liberada e não arquiva mais nada.
  Object.assign(meta.ads.get('300002'), { status: 'ARCHIVED', effective_status: 'ARCHIVED' });
  const third = await ensure({ required_free_slots: 1 }, { db, meta, operationKey: key });
  assert.equal(third.status, 200, JSON.stringify(third.body));
  const result = third.body.operation.result;
  assert.equal(result.archive_needed, 0);
  assert.equal(result.live_count_before, 49);
  assert.deepEqual(result.archived.map((entry) => entry.ad_id), ['300002']);
  assert.equal(result.archived[0].resolved_after_previous_attempt, true);
  assert.equal(result.archived[0].name, 'Fixture 300002');
  assert.equal(third.calls.filter((call) => call.method === 'POST').length, 0);
  const job = db.jobs.get(`${key}:archive:300002`);
  assert.equal(job.status, 'archived');
  // O estado anterior do anúncio continua no journal.
  assert.equal(JSON.parse(job.previous_state_json).status, 'PAUSED');
  assert.equal(meta.posts().length, 1);
}));

test('candidate_changed on the second ad reports the ad already archived in this call', withClock(async () => {
  const meta = new FakeMeta(policyFixture());
  meta.onPost = (adId, fake) => {
    // Alguém ativa o 2º da política enquanto o 1º era arquivado.
    if (adId === '300002') Object.assign(fake.ads.get('300001'), { status: 'ACTIVE', effective_status: 'ACTIVE' });
  };
  const { status, body, calls, db } = await ensure({ required_free_slots: 2 }, { meta });
  assert.equal(status, 409, JSON.stringify(body));
  assert.equal(body.detail.message, 'adset_capacity_candidate_changed');
  assert.equal(body.detail.ambiguous, false);
  assert.deepEqual(body.detail.capacity.archived_ad_ids, ['300002']);
  assert.equal(body.detail.capacity.archived[0].name, 'Fixture 300002');
  assert.equal(body.detail.capacity.unconfirmed_ad_id, undefined);
  assert.deepEqual(calls.filter((call) => call.method === 'POST').map((call) => call.path), ['/v25.0/300002']);
  assert.equal(db.run.status, 'processing');
  assert.equal(db.jobs.get(`${db.operations[0].operation_key}:archive:300002`).status, 'archived');
}));

test('not_reached reports the archived ads when another ad takes the slot in parallel', withClock(async () => {
  const meta = new FakeMeta(policyFixture());
  meta.onPost = (adId, fake) => {
    const intruder = ad('390001', { status: 'ACTIVE' });
    fake.ads.set(intruder.id, intruder);
  };
  const { status, body, db } = await ensure({ required_free_slots: 1 }, { meta });
  assert.equal(status, 409, JSON.stringify(body));
  assert.equal(body.detail.message, 'adset_capacity_not_reached');
  assert.equal(body.detail.ambiguous, false);
  assert.equal(body.detail.capacity.live_count_after, 50);
  assert.deepEqual(body.detail.capacity.archived_ad_ids, ['300002']);
  assert.equal(db.run.status, 'processing');
}));

test('the journal scan only counts jobs that can touch this adset and fails closed above 500', withClock(async () => {
  const db = new CapacityDb();
  for (let index = 0; index < 600; index += 1) {
    db.addJob({ operation_key: `old:creative:${index}`, resource_key: `creative:${ACCOUNT_ID}:${index}`, status: 'in_progress', action: 'create_creative' });
    db.addJob({ operation_key: `old:other-adset:${index}`, resource_key: `adset:${OTHER_ADSET_ID}:name:${index}`, status: 'staged', action: 'create_new' });
  }
  const meta = new FakeMeta(policyFixture());
  const ok = await ensure({ required_free_slots: 1 }, { db, meta });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));

  const crowded = new CapacityDb();
  for (let index = 0; index < 501; index += 1) {
    crowded.addJob({ operation_key: `old:stage:${index}`, resource_key: `ad:${910000 + index}`, status: 'staged', action: 'replace_existing' });
  }
  const blocked = await ensure({ required_free_slots: 1 }, { db: crowded, meta: new FakeMeta(policyFixture()) });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.detail.message, 'adset_capacity_jobs_scan_limit');
  assert.equal(blocked.calls.filter((call) => call.method === 'POST').length, 0);
}));

test('invalid lifetime insights fail before any POST', withClock(async () => {
  const fixture = policyFixture();
  fixture.insights['300002'] = { spend: 'abc', impressions: '0' };
  const meta = new FakeMeta(fixture);
  const { status, body, calls, db } = await ensure({ required_free_slots: 1 }, { meta });
  assert.equal(status, 502);
  assert.equal(body.detail.message, 'adset_capacity_insights_invalid');
  assert.equal(body.detail.ambiguous, false);
  assert.equal(calls.filter((call) => call.method === 'POST').length, 0);
  assert.equal(db.run.status, 'processing');
}));

test('more than 10 listing pages fail closed with page_limit', withClock(async () => {
  const meta = new FakeMeta({ ...policyFixture(), pageSize: 4 });
  const { status, body, calls } = await ensure({ required_free_slots: 1 }, { meta });
  assert.equal(status, 409);
  assert.equal(body.detail.message, 'adset_capacity_page_limit');
  assert.equal(calls.filter((call) => call.method === 'POST').length, 0);
  assert.equal(calls.filter((call) => call.path === `/v25.0/${ADSET_ID}/ads`).length, 10);
}));

test('a retry of the same operation after a partial failure reports earlier archives and keeps the limit of 5', withClock(async () => {
  const db = new CapacityDb();
  const meta = new FakeMeta(policyFixture());
  const key = 'capacity-partial-0001';
  meta.onPost = (adId, fake) => {
    if (adId === '300002') Object.assign(fake.ads.get('300001'), { status: 'ACTIVE', effective_status: 'ACTIVE' });
  };
  const first = await ensure({ required_free_slots: 2 }, { db, meta, operationKey: key });
  assert.equal(first.status, 409);
  assert.equal(db.operations[0].status, 'failed');
  meta.onPost = null;
  // Retry do nó HTTP: mesma chave, mesmo corpo. Recalcula ao vivo e informa
  // também o que a tentativa anterior já arquivou.
  const second = await ensure({ required_free_slots: 2 }, { db, meta, operationKey: key });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  const result = second.body.operation.result;
  assert.equal(result.live_count_before, 49);
  assert.equal(result.archive_needed, 1);
  assert.deepEqual(result.archived.map((entry) => entry.ad_id), ['300002', '300006']);
  assert.equal(result.archived[0].archived_in_previous_attempt, true);
  assert.equal(result.archived[0].name, 'Fixture 300002');
  assert.equal(result.archived[1].archived_in_previous_attempt, undefined);
  assert.equal(result.live_count_after, 48);
  assert.deepEqual(second.calls.filter((call) => call.method === 'POST').map((call) => call.path), ['/v25.0/300006']);

  // Com 5 já arquivados pela mesma operação, nada mais sai por ela.
  const crowded = new CapacityDb();
  for (const id of ['310001', '310002', '310003', '310004', '310005']) {
    crowded.addJob({
      operation_key: `capacity-cap-0001:archive:${id}`, resource_key: `ad:${id}`, status: 'archived', action: 'archive_for_capacity',
      run_id: 'map_capacity', result_json: JSON.stringify({ ad_id: id, name: `Fixture ${id}` }),
    });
  }
  const capped = await ensure({ required_free_slots: 1 }, { db: crowded, meta: new FakeMeta(policyFixture()), operationKey: 'capacity-cap-0001' });
  assert.equal(capped.status, 409);
  assert.equal(capped.body.detail.message, 'adset_capacity_insufficient_candidates');
  assert.deepEqual(capped.body.detail.capacity.archived_ad_ids, ['310001', '310002', '310003', '310004', '310005']);
  assert.equal(capped.body.detail.capacity.max_archive_remaining, 0);
  assert.equal(capped.calls.filter((call) => call.method === 'POST').length, 0);
}));

// Retomada depois de um stage_batch COMPLETED: o run já criou (PAUSED) os
// anúncios dele no conjunto; o stage vai fazer replay e não cria nada. As
// vagas pedidas já estão ocupadas por eles e não podem virar arquivamento de
// anúncios antigos. Se o stage_batch FALHOU, ele roda de novo do zero e cria
// anúncios novos: aí os que sobraram não ocupam vaga pedida nenhuma.
function resumeAfterStageFixture() {
  const own = [ad('600001', { ageDays: 0 }), ad('600002', { ageDays: 0 })];
  const old = ['610001', '610002', '610003', '610004'].map((id, index) => ad(id, { ageDays: 60 + index }));
  return { ads: [...activeAds(44), ...own, ...old], own, old };
}
function addOwnRunCreates(db, ids, statuses = ['staged', 'staged']) {
  ids.forEach((id, index) => db.addJob({
    operation_key: `ad:map_capacity:G:${index}`, run_id: 'map_capacity', action: 'create_new',
    resource_key: `adset:${ADSET_ID}:name:own${index}`, status: statuses[index] || 'staged',
    result_json: JSON.stringify({ ad_id: id, created_new: true }),
  }));
}
// Operação stage_batch do run no journal, com o resultado que o gateway grava
// (`jobs` com ad_id/created_new/action/resource_key de cada anúncio).
function addStageOperation(db, ids, status = 'completed', { runId = 'map_capacity' } = {}) {
  db.operations.push({
    id: `op-stage-${db.operations.length}`, run_id: runId, operation_key: `stage:${runId}`, request_hash: 'h',
    action: 'stage_batch', status, attempt_count: 1, error_json: '{}', meta_trace_id: null, rate_usage_json: '{}',
    result_json: status === 'completed'
      ? JSON.stringify({
        status: 'staged',
        job_count: ids.length,
        jobs: ids.map((id, index) => ({
          operation_key: `ad:${runId}:G:${index}`, action: 'create_new', resource_key: `adset:${ADSET_ID}:name:own${index}`,
          ad_id: id, created_new: true,
        })),
      })
      : '{}',
    created_at: '2026-12-15T10:00:00.000Z', updated_at: '2026-12-15T10:00:00.000Z',
  });
}

test('resume after stage_batch: own-run live ads fill the requested slots and nothing old is archived', withClock(async () => {
  const db = new CapacityDb();
  const fixture = resumeAfterStageFixture();
  // Stage completed: os jobs staged do próprio run contam.
  addOwnRunCreates(db, fixture.own.map((entry) => entry.id), ['staged', 'staged']);
  addStageOperation(db, fixture.own.map((entry) => entry.id));
  // Job de OUTRO run com ad_id de um anúncio vivo não é descontado.
  db.addJob({
    operation_key: 'ad:map_other:G:0', run_id: 'map_other', action: 'create_new',
    resource_key: `adset:${ADSET_ID}:name:other`, status: 'active', result_json: JSON.stringify({ ad_id: '610001' }),
  });
  const meta = new FakeMeta({ ads: fixture.ads });
  const { status, body, calls } = await ensure({ required_free_slots: 2 }, { db, meta });
  assert.equal(status, 200, JSON.stringify(body));
  const result = body.operation.result;
  assert.equal(result.live_count_before, 50);
  assert.equal(result.required_free_slots, 2);
  assert.deepEqual(result.own_run_live_ads, ['600001', '600002']);
  assert.equal(result.free_slots_needed, 0);
  assert.equal(result.archive_needed, 0);
  assert.deepEqual(result.archived, []);
  assert.equal(calls.filter((call) => call.method === 'POST').length, 0);
  assert.equal(calls.some((call) => call.path.endsWith('/insights')), false);
  for (const entry of fixture.old) assert.equal(meta.ads.get(entry.id).status, 'PAUSED');
}));

test('resume after stage_batch with one more create: archives only the missing slot, never the own-run ads', withClock(async () => {
  const db = new CapacityDb();
  const fixture = resumeAfterStageFixture();
  addOwnRunCreates(db, fixture.own.map((entry) => entry.id), ['active', 'active']);
  addStageOperation(db, fixture.own.map((entry) => entry.id));
  // Os do próprio run, mesmo PAUSED e antigos, nunca são candidatos.
  for (const entry of fixture.own) Object.assign(meta0(fixture, entry.id), { created_time: graphTime(NOW - 90 * DAY), updated_time: graphTime(NOW - 90 * DAY) });
  const meta = new FakeMeta({ ads: fixture.ads });
  const { status, body, calls } = await ensure({ required_free_slots: 3 }, { db, meta });
  assert.equal(status, 200, JSON.stringify(body));
  const result = body.operation.result;
  assert.deepEqual(result.own_run_live_ads, ['600001', '600002']);
  assert.equal(result.free_slots_needed, 1);
  assert.equal(result.archive_needed, 1);
  assert.deepEqual(result.archived.map((entry) => entry.ad_id), ['610004']);
  assert.equal(result.candidates.excluded_run_targets, 2);
  assert.equal(result.live_count_after, 49);
  assert.deepEqual(calls.filter((call) => call.method === 'POST').map((call) => call.path), ['/v25.0/610004']);
}));

function meta0(fixture, id) { return fixture.ads.find((entry) => entry.id === id); }

test('resume after a FAILED stage_batch: leftover own-run ads (rolled_back, PAUSED) do not fill the slots', withClock(async () => {
  // O stage_batch falhou no meio: compensateStaged pausou os create_new já
  // feitos (jobs rolled_back), mas eles seguem vivos no conjunto. A operação
  // stage ficou failed e a retomada roda o stage do zero, criando 2 anúncios
  // novos; as 2 vagas precisam existir de verdade.
  const db = new CapacityDb();
  const fixture = resumeAfterStageFixture();
  addOwnRunCreates(db, fixture.own.map((entry) => entry.id), ['rolled_back', 'rolled_back']);
  addStageOperation(db, fixture.own.map((entry) => entry.id), 'failed');
  const meta = new FakeMeta({ ads: fixture.ads });
  const { status, body, calls } = await ensure({ required_free_slots: 2 }, { db, meta });
  assert.equal(status, 200, JSON.stringify(body));
  const result = body.operation.result;
  assert.deepEqual(result.own_run_live_ads, []);
  assert.equal(result.free_slots_needed, 2);
  assert.equal(result.archive_needed, 2);
  assert.equal(result.available_after, 2);
  // Os do próprio run seguem fora dos candidatos; saem os 2 antigos mais velhos.
  assert.equal(result.candidates.excluded_run_targets, 2);
  assert.deepEqual(result.archived.map((entry) => entry.ad_id), ['610004', '610003']);
  assert.deepEqual(calls.filter((call) => call.method === 'POST').map((call) => call.path), ['/v25.0/610004', '/v25.0/610003']);
  for (const entry of fixture.own) assert.equal(meta.ads.get(entry.id).status, 'PAUSED');
}));

test('resume without any stage_batch operation: own-run jobs do not fill the slots', withClock(async () => {
  const db = new CapacityDb();
  const fixture = resumeAfterStageFixture();
  addOwnRunCreates(db, fixture.own.map((entry) => entry.id), ['rolled_back', 'reconciliation_required']);
  const meta = new FakeMeta({ ads: fixture.ads });
  const { status, body } = await ensure({ required_free_slots: 2 }, { db, meta });
  assert.equal(status, 200, JSON.stringify(body));
  assert.deepEqual(body.operation.result.own_run_live_ads, []);
  assert.equal(body.operation.result.archive_needed, 2);
  assert.equal(body.operation.result.candidates.excluded_run_targets, 2);
}));

test('resume after a completed stage_batch whose activate failed (jobs rolled_back) still fills the slots', withClock(async () => {
  // activate_batch falhou depois de um stage completed: os jobs ficam
  // rolled_back, mas a retomada faz replay do stage salvo e não cria nada.
  const db = new CapacityDb();
  const fixture = resumeAfterStageFixture();
  addOwnRunCreates(db, fixture.own.map((entry) => entry.id), ['rolled_back', 'rolled_back']);
  addStageOperation(db, fixture.own.map((entry) => entry.id));
  const meta = new FakeMeta({ ads: fixture.ads });
  const { status, body, calls } = await ensure({ required_free_slots: 2 }, { db, meta });
  assert.equal(status, 200, JSON.stringify(body));
  assert.deepEqual(body.operation.result.own_run_live_ads, ['600001', '600002']);
  assert.equal(body.operation.result.archive_needed, 0);
  assert.equal(calls.filter((call) => call.method === 'POST').length, 0);
}));

test('a completed stage_batch only discounts its own created_new ads of this adset that the journal also lists', withClock(async () => {
  const db = new CapacityDb();
  const fixture = resumeAfterStageFixture();
  // Só 600001 tem job create_new do run; 600002 aparece no stage completed,
  // mas sem job do run neste conjunto não é descontado. O stage de OUTRO run
  // com 610001 também não conta.
  addOwnRunCreates(db, ['600001']);
  addStageOperation(db, ['600001', '600002']);
  addStageOperation(db, ['610001'], 'completed', { runId: 'map_other' });
  const meta = new FakeMeta({ ads: fixture.ads });
  const { status, body } = await ensure({ required_free_slots: 2 }, { db, meta });
  assert.equal(status, 200, JSON.stringify(body));
  assert.deepEqual(body.operation.result.own_run_live_ads, ['600001']);
  assert.equal(body.operation.result.archive_needed, 1);
}));

test('a Meta 4xx refusal of the archive POST is a known failure: job failed, run keeps going', withClock(async () => {
  const meta = new FakeMeta(policyFixture());
  meta.failPost = (adId) => (adId === '300002' ? 'refuse' : '');
  const { status, body, db } = await ensure({ required_free_slots: 1 }, { meta });
  assert.equal(status, 400, JSON.stringify(body));
  assert.equal(body.detail.ambiguous, false);
  assert.equal(db.run.status, 'processing');
  assert.equal(db.jobs.get(`${db.operations[0].operation_key}:archive:300002`).status, 'failed');
  assert.equal(body.detail.capacity, undefined);
}));

test('POST lost on the network with a failing readback stays ambiguous and the retry confirms it without a second POST', withClock(async () => {
  const db = new CapacityDb();
  const meta = new FakeMeta(policyFixture());
  const key = 'capacity-network-0001';
  // O POST pega na Meta, mas a resposta se perde; a leitura seguinte dá 400.
  meta.failPost = (adId) => (adId === '300002' ? 'network_after' : '');
  meta.failAdRead = (adId, { posted }) => (adId === '300002' && posted ? 'error' : '');
  const first = await ensure({ required_free_slots: 1 }, { db, meta, operationKey: key });
  assert.equal(first.status, 502, JSON.stringify(first.body));
  assert.equal(first.body.detail.message, 'adset_capacity_archive_unverified');
  assert.equal(first.body.detail.ambiguous, true);
  assert.equal(first.body.detail.capacity.unconfirmed_ad_id, '300002');
  assert.equal(db.run.status, 'reconciliation_required');
  const job = db.jobs.get(`${key}:archive:300002`);
  assert.equal(job.status, 'reconciliation_required');
  assert.equal(JSON.parse(job.result_json).ad_id, '300002');
  // O POST foi direto, sem leitura de reconciliação embutida entre ele e o erro.
  assert.equal(first.calls.filter((call) => call.method === 'POST').length, 1);

  meta.failPost = null;
  meta.failAdRead = null;
  db.run = { ...db.run, status: 'processing' };
  const second = await ensure({ required_free_slots: 1 }, { db, meta, operationKey: key });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.deepEqual(second.body.operation.result.archived.map((entry) => entry.ad_id), ['300002']);
  assert.equal(second.body.operation.result.archived[0].resolved_after_previous_attempt, true);
  assert.equal(second.calls.filter((call) => call.method === 'POST').length, 0);
  assert.equal(db.jobs.get(`${key}:archive:300002`).status, 'archived');
}));

// Harness com as dependências injetadas direto (sem o gateway): permite que
// as primitivas lancem Error simples, sem a classificação do graphRequest.
function directHarness(fixture, { onGraph } = {}) {
  const meta = new FakeMeta(fixture);
  const jobs = new Map();
  const failure = (message, extra = {}) => Object.assign(new Error(message), {
    classification: 'permanent', retryable: false, ambiguous: false, http_status: 400, ...extra,
  });
  const counters = { listing: 0, post: 0 };
  const graphRequest = async (url, init) => {
    const parsed = new URL(url);
    const isListing = parsed.pathname.endsWith('/ads');
    if (isListing) counters.listing += 1;
    if ((init.method || 'GET') === 'POST') counters.post += 1;
    if (onGraph) await onGraph({ url: parsed, init, counters, meta });
    const response = await meta.fetch(url, init);
    const body = await response.json();
    if (!response.ok) throw failure(body.error.message, { http_status: response.status, code: body.error.code });
    return { body, status: response.status };
  };
  const graphUrl = (version, pathName, params = {}) => {
    const target = new URL(`https://graph.facebook.com/${version}/${pathName}`);
    for (const [name, value] of Object.entries(params)) target.searchParams.set(name, value);
    return target.toString();
  };
  const deps = {
    resolveGraphAuth: async () => ({ tokenId: 'facebook_fixture', accountId: ACCOUNT_ID, apiVersion: 'v25.0' }),
    graphRequest,
    graphUrl,
    validatePagingUrl: (next) => (next ? String(next) : null),
    readAd: async (auth, adId) => (await graphRequest(graphUrl(auth.apiVersion, adId, { fields: 'id' }), { method: 'GET' })).body,
    upsertJob: async (_env, runId, record, status) => {
      jobs.set(record.operation_key, { run_id: runId, operation_key: record.operation_key, resource_key: record.resource_key, action: record.action, status, result_json: JSON.stringify(record) });
    },
    updateJobStatus: async (_env, operationKey, status, result) => {
      const job = jobs.get(operationKey);
      if (job) Object.assign(job, { status, result_json: JSON.stringify(result) });
    },
    acquireLocks: async () => {},
    sanitizeGraphValue: (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value))),
    normalizeNumericId: (value, name) => {
      const textValue = String(value ?? '').trim();
      if (!/^\d{5,30}$/.test(textValue)) throw failure(`${name}_invalid`);
      return textValue;
    },
    failure,
    dbFirst: async (_env, sql) => (sql.includes('credential_tokens') ? new CapacityDb().credential : null),
    dbAll: async (_env, sql) => (sql.includes('meta_ads_publish_jobs') ? [...jobs.values()].map((job) => ({ ...job })) : []),
  };
  const actions = createAdsetCapacityActions(deps);
  const run = (body = {}) => actions.ensureAdsetCapacity({
    action: 'ensure_adset_capacity', token_id: 'facebook_fixture', account_id: ACCOUNT_ID, api_version: 'v25.0',
    adset_id: ADSET_ID, required_free_slots: 1, policy: ADSET_CAPACITY_POLICY, max_archive: 5, ...body,
  }, { env: {}, runId: 'map_capacity', operationKey: 'capacity-direct-0001' });
  return { meta, jobs, counters, run };
}

test('the archive POST throwing a plain Error is ambiguous (archive_unverified) with the ad in reconciliation', withClock(async () => {
  const harness = directHarness(policyFixture(), {
    onGraph: ({ init }) => {
      if ((init.method || 'GET') === 'POST') throw new Error('socket hang up');
    },
  });
  await assert.rejects(harness.run(), (error) => {
    assert.equal(error.message, 'adset_capacity_archive_unverified');
    assert.equal(error.ambiguous, true);
    assert.equal(error.classification, 'ambiguous');
    assert.equal(error.capacity.unconfirmed_ad_id, '300002');
    assert.deepEqual(error.capacity.archived_ad_ids, []);
    return true;
  });
  const job = harness.jobs.get('capacity-direct-0001:archive:300002');
  assert.equal(job.status, 'reconciliation_required');
  assert.equal(JSON.parse(job.result_json).ad_id, '300002');
  assert.equal(harness.counters.post, 1);
}));

test('a limiter refusal before the POST is sent is a known failure, not a reconciliation', withClock(async () => {
  const harness = directHarness(policyFixture(), {
    onGraph: ({ init }) => {
      if ((init.method || 'GET') === 'POST') {
        throw Object.assign(new Error('meta_graph_rate_wait_budget_exhausted'), {
          classification: 'transient', retryable: true, ambiguous: false, http_status: 503,
        });
      }
    },
  });
  await assert.rejects(harness.run(), (error) => {
    assert.equal(error.message, 'meta_graph_rate_wait_budget_exhausted');
    assert.equal(error.ambiguous, false);
    assert.equal(error.capacity, undefined);
    return true;
  });
  assert.equal(harness.jobs.get('capacity-direct-0001:archive:300002').status, 'failed');
}));

test('the final listing throwing a plain Error after archiving is read_failed and reports what was archived', withClock(async () => {
  const harness = directHarness(policyFixture(), {
    onGraph: ({ url, counters }) => {
      if (url.pathname.endsWith('/ads') && counters.listing === 2) throw new Error('boom');
    },
  });
  await assert.rejects(harness.run({ required_free_slots: 2 }), (error) => {
    assert.equal(error.message, 'adset_capacity_read_failed');
    assert.equal(error.ambiguous, false);
    assert.deepEqual(error.capacity.archived_ad_ids, ['300002', '300001']);
    assert.deepEqual(error.capacity.archived.map((entry) => entry.name), ['Fixture 300002', 'Fixture 300001']);
    assert.equal(error.capacity.unconfirmed_ad_id, undefined);
    return true;
  });
  assert.equal(harness.jobs.get('capacity-direct-0001:archive:300002').status, 'archived');
  assert.equal(harness.jobs.get('capacity-direct-0001:archive:300001').status, 'archived');
}));
