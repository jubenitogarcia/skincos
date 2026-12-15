// Capacidade do conjunto de anúncios (`ensure_adset_capacity`).
//
// A Meta recusa anúncio novo quando o conjunto já tem 50 anúncios não
// arquivados. Esta ação, chamada dentro de um run de publicação antes do
// `stage_batch`, libera só as vagas que faltam, arquivando anúncios PAUSED
// pela política decidida pelo dono em 15/12/2026:
//
//   1. só anúncios com status configurado PAUSED (nunca ACTIVE, mesmo que o
//      effective_status seja ADSET_PAUSED/CAMPAIGN_PAUSED);
//   2. fora: criados há menos de 7 dias, alvos de replace_existing do próprio
//      run (`exclude_ad_ids`), anúncios com job não terminal ou lock de outro
//      run no journal, e anúncios em revisão (PENDING_REVIEW, IN_PROCESS,
//      PREAPPROVED);
//   3. ordem: sem entrega (spend = 0 e impressions = 0 vitalícios) primeiro,
//      depois menor gasto vitalício, depois o mais antigo, desempate pelo ID;
//   4. no máximo 5 arquivamentos por chamada (`max_archive` de 0 a 5; o
//      workflow reparte 5 por execução entre os conjuntos); sem candidatos
//      suficientes a ação falha fechada (`adset_capacity_insufficient_candidates`, 409).
//   5. anúncios create_new do próprio run (journal, mesmo run_id e conjunto)
//      nunca são candidatos. Os que constam como `created_new` no resultado
//      de um stage_batch COMPLETED do run e estão vivos ocupam as vagas
//      pedidas: numa retomada depois desse stage eles são descontados de
//      `required_free_slots`. Os que sobraram de um stage_batch falho não
//      são descontados, porque o stage vai rodar de novo e criar outros.
//
// O módulo recebe as primitivas do gateway por injeção (autenticação,
// graphRequest com o limitador de mutações, readAd, journal de jobs e locks). Não muda WORKFLOW_CONTRACT_REVISION: a capacidade
// é anunciada numa chave nova (`capabilities.adset_capacity`).

export const ADSET_CAPACITY_REVISION = 'adset_capacity_archive_v1';
export const ADSET_CAPACITY_ACTIONS = Object.freeze(['ensure_adset_capacity']);
export const ADSET_CAPACITY_POLICY = 'paused_nodelivery_lowspend_oldest_v1';

const ADSET_AD_LIMIT = 50;
const ADSET_CAPACITY_MAX_ARCHIVE = 5;
const ADSET_CAPACITY_MIN_AGE_DAYS = 7;
const ADSET_CAPACITY_MIN_AGE_MS = ADSET_CAPACITY_MIN_AGE_DAYS * 86_400_000;
const ADSET_CAPACITY_MAX_EXCLUDES = 50;
const ADSET_CAPACITY_PAGE_SIZE = 100;
const ADSET_CAPACITY_MAX_PAGES = 10;
const ADSET_CAPACITY_INSIGHTS_CHUNK = 50;
const ADSET_CAPACITY_MAX_JOB_ROWS = 500;
const ADSET_CAPACITY_MAX_STAGE_OPERATIONS = 50;
const ADSET_CAPACITY_AD_FIELDS = 'id,name,status,effective_status,created_time,updated_time';
// Tudo o que ainda ocupa vaga no conjunto (a Meta conta os não arquivados e
// não excluídos). ARCHIVED e DELETED ficam fora do filtro e, por defesa, são
// descartados de novo no código.
const ADSET_CAPACITY_LIVE_STATUSES = Object.freeze([
  'ACTIVE',
  'PAUSED',
  'PENDING_REVIEW',
  'DISAPPROVED',
  'PREAPPROVED',
  'PENDING_BILLING_INFO',
  'CAMPAIGN_PAUSED',
  'ADSET_PAUSED',
  'IN_PROCESS',
  'WITH_ISSUES',
]);
const ADSET_CAPACITY_GONE_STATUSES = Object.freeze(['ARCHIVED', 'DELETED']);
const ADSET_CAPACITY_REVIEW_STATUSES = Object.freeze(['PENDING_REVIEW', 'IN_PROCESS', 'PREAPPROVED']);
// Status de job que não prendem mais o anúncio. Qualquer outro (inclusive um
// desconhecido) conta como "em voo": na dúvida o anúncio não é arquivado.
const ADSET_CAPACITY_TERMINAL_JOB_STATUSES = Object.freeze(['active', 'rolled_back', 'archived', 'failed']);
// Falhas que o graphRequest lança antes do fetch (limitador de mutações e
// orçamento da operação): o POST não foi enviado.
const ADSET_CAPACITY_POST_NOT_SENT = Object.freeze([
  'meta_graph_rate_wait_budget_exhausted',
  'meta_graph_rate_state_unavailable',
  'meta_graph_request_budget_exhausted',
  'meta_graph_rate_reservation_expired',
]);

function capacityText(value) {
  return String(value ?? '').trim();
}

function capacityIsObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function capacityPresent(value) {
  return value !== undefined && value !== null && value !== '';
}

// Capacidade pública (sem segredos) anunciada em GET /config.
export function adsetCapacityCapabilities() {
  return {
    revision: ADSET_CAPACITY_REVISION,
    actions: [...ADSET_CAPACITY_ACTIONS],
    policies: [ADSET_CAPACITY_POLICY],
    limit: ADSET_AD_LIMIT,
    max_archive: ADSET_CAPACITY_MAX_ARCHIVE,
    min_age_days: ADSET_CAPACITY_MIN_AGE_DAYS,
  };
}

export function isAdsetCapacityAction(action) {
  return ADSET_CAPACITY_ACTIONS.includes(capacityText(action));
}

// Lock de recurso: dois runs não reorganizam o mesmo conjunto ao mesmo tempo.
export function adsetCapacityResourceKeys(body) {
  const input = capacityIsObject(body) ? body : {};
  const account = capacityText(input.account_id).replace(/^act_/, '');
  const adset = capacityText(input.adset_id);
  return [`adset-capacity:${account}:${adset}`];
}

export function createAdsetCapacityActions(deps) {
  const {
    resolveGraphAuth,
    graphRequest,
    graphUrl,
    validatePagingUrl,
    readAd,
    upsertJob,
    updateJobStatus,
    acquireLocks,
    sanitizeGraphValue,
    normalizeNumericId,
    failure,
    dbFirst,
    dbAll,
  } = deps || {};
  for (const [name, dep] of Object.entries({
    resolveGraphAuth, graphRequest, graphUrl, validatePagingUrl, readAd,
    upsertJob, updateJobStatus, acquireLocks, sanitizeGraphValue, normalizeNumericId, failure, dbFirst, dbAll,
  })) {
    if (typeof dep !== 'function') throw new Error(`adset_capacity_dependency_missing:${name}`);
  }

  const reject = (code, httpStatus = 400, extra = {}) => failure(code, { classification: 'permanent', http_status: httpStatus, ...extra });

  function normalizeRequest(body) {
    const requiredFreeSlots = Number(body.required_free_slots);
    if (!Number.isInteger(requiredFreeSlots) || requiredFreeSlots < 1 || requiredFreeSlots > ADSET_AD_LIMIT) {
      throw reject('adset_capacity_required_free_slots_invalid');
    }
    if (capacityText(body.policy) !== ADSET_CAPACITY_POLICY) throw reject('adset_capacity_policy_invalid');
    let maxArchive = ADSET_CAPACITY_MAX_ARCHIVE;
    if (capacityPresent(body.max_archive)) {
      maxArchive = Number(body.max_archive);
      // 0 é válido: o workflow reparte 5 arquivamentos por execução entre os
      // conjuntos, e um conjunto sem orçamento só passa se não precisar arquivar.
      if (!Number.isInteger(maxArchive) || maxArchive < 0 || maxArchive > ADSET_CAPACITY_MAX_ARCHIVE) {
        throw reject('adset_capacity_max_archive_invalid');
      }
    }
    let excludeAdIds = [];
    if (capacityPresent(body.exclude_ad_ids)) {
      if (!Array.isArray(body.exclude_ad_ids) || body.exclude_ad_ids.length > ADSET_CAPACITY_MAX_EXCLUDES) {
        throw reject('adset_capacity_exclude_ad_ids_invalid');
      }
      excludeAdIds = [...new Set(body.exclude_ad_ids.map((id) => normalizeNumericId(id, 'exclude_ad_id')))];
    }
    return {
      adsetId: normalizeNumericId(body.adset_id, 'adset_id'),
      requiredFreeSlots,
      maxArchive,
      excludeAdIds,
    };
  }

  // (a) O conjunto precisa ser um dos configurados no perfil do token.
  async function loadAuthorizedAdset(tokenId, adsetId, env) {
    const row = await dbFirst(env, 'SELECT metadata_json FROM credential_tokens WHERE id = ?', tokenId);
    let metadata = {};
    try {
      metadata = JSON.parse(capacityText(row && row.metadata_json) || '{}');
    } catch {
      metadata = {};
    }
    const config = capacityIsObject(metadata) && capacityIsObject(metadata.meta_ads_publish) ? metadata.meta_ads_publish : {};
    const allowed = [config.adset_id, config.carousel_native_adset_id]
      .map((value) => capacityText(value).replace(/^act_/, ''))
      .filter((value) => /^\d{5,30}$/.test(value));
    if (!allowed.includes(adsetId)) {
      throw failure('adset_not_authorized_for_token', { classification: 'auth', http_status: 403 });
    }
    // Lista opcional de protegidos. Ausente ou vazia é o padrão (decisão de
    // 15/12: sem protegidos); só IDs numéricos válidos entram.
    const capacityConfig = capacityIsObject(config.adset_capacity) ? config.adset_capacity : {};
    const protectedIds = (Array.isArray(capacityConfig.protected_ad_ids) ? capacityConfig.protected_ad_ids : [])
      .map((value) => capacityText(value))
      .filter((value) => /^\d{5,30}$/.test(value));
    return { protectedIds: new Set(protectedIds) };
  }

  // (b) Leitura ao vivo de tudo o que ocupa vaga no conjunto, paginada.
  async function listLiveAds(auth, adsetId, context) {
    let url = graphUrl(auth.apiVersion, `${adsetId}/ads`, {
      fields: ADSET_CAPACITY_AD_FIELDS,
      effective_status: JSON.stringify(ADSET_CAPACITY_LIVE_STATUSES),
      limit: String(ADSET_CAPACITY_PAGE_SIZE),
    });
    const ads = [];
    const seen = new Set();
    let pages = 0;
    while (url) {
      pages += 1;
      if (pages > ADSET_CAPACITY_MAX_PAGES) throw reject('adset_capacity_page_limit', 409);
      const result = await graphRequest(url, { method: 'GET' }, auth, context);
      const payload = capacityIsObject(result.body) ? result.body : {};
      for (const raw of Array.isArray(payload.data) ? payload.data : []) {
        const ad = capacityIsObject(raw) ? raw : {};
        const id = capacityText(ad.id);
        if (!/^\d{5,30}$/.test(id) || seen.has(id)) continue;
        if (ADSET_CAPACITY_GONE_STATUSES.includes(capacityText(ad.effective_status).toUpperCase())) continue;
        if (ADSET_CAPACITY_GONE_STATUSES.includes(capacityText(ad.status).toUpperCase())) continue;
        seen.add(id);
        ads.push({
          id,
          name: capacityText(ad.name),
          status: capacityText(ad.status).toUpperCase(),
          effective_status: capacityText(ad.effective_status).toUpperCase(),
          created_time: capacityText(ad.created_time),
          updated_time: capacityText(ad.updated_time),
        });
      }
      url = validatePagingUrl(payload.paging && payload.paging.next, auth.apiVersion);
    }
    return { ads, pages };
  }

  function jobResultAdId(job) {
    let result = {};
    try { result = JSON.parse(capacityText(job && job.result_json) || '{}'); } catch { result = {}; }
    const adId = capacityText(capacityIsObject(result) ? result.ad_id : '');
    return /^\d{5,30}$/.test(adId) ? adId : '';
  }

  function ownArchivePrefix(context) {
    return `${capacityText(context.operationKey)}:archive:`;
  }

  // Anúncios presos por outro trabalho no journal: job não terminal (de
  // qualquer run) ou lock `ad:<id>` vigente de outro run. A varredura olha
  // só jobs que podem tocar este conjunto: `ad:<id>` (replace/archive de
  // qualquer conjunto; o ID só pesa se estiver na listagem) e `adset:<id>:*`
  // (create_new deste conjunto). Jobs de criativo e de outros conjuntos não
  // contam para o limite da varredura.
  async function loadInFlightAdIds(context, adsetId) {
    const terminal = ADSET_CAPACITY_TERMINAL_JOB_STATUSES;
    const adsetPrefix = `adset:${adsetId}:`;
    const jobs = await dbAll(context.env,
      `SELECT run_id, operation_key, resource_key, status, result_json
         FROM meta_ads_publish_jobs
        WHERE status NOT IN (${terminal.map(() => '?').join(', ')})
          AND (resource_key LIKE 'ad:%' OR substr(resource_key, 1, ?) = ?)
        LIMIT ${ADSET_CAPACITY_MAX_JOB_ROWS + 1}`,
      ...terminal, adsetPrefix.length, adsetPrefix,
    );
    const ownPrefix = ownArchivePrefix(context);
    const relevant = jobs.filter((job) => {
      const resourceKey = capacityText(job.resource_key);
      return /^ad:\d{5,30}$/.test(resourceKey) || resourceKey.startsWith(adsetPrefix);
    });
    if (relevant.length > ADSET_CAPACITY_MAX_JOB_ROWS) throw reject('adset_capacity_jobs_scan_limit', 409);
    const ids = new Set();
    for (const job of relevant) {
      // Um job de arquivamento desta mesma operação (tentativa anterior) não
      // entra aqui: resolvePreviousAttempt já o conferiu no início da chamada.
      if (capacityText(job.operation_key).startsWith(ownPrefix)) continue;
      const resourceKey = capacityText(job.resource_key);
      const adMatch = resourceKey.match(/^ad:(\d{5,30})$/);
      const resultAdId = jobResultAdId(job);
      if (adMatch) ids.add(adMatch[1]);
      if (resultAdId) ids.add(resultAdId);
      // Um create_new deste conjunto sem ad_id no journal (por exemplo, em
      // reconciliation_required) pode ser qualquer anúncio: falha fechada.
      if (!adMatch && !resultAdId && resourceKey.startsWith(adsetPrefix)) {
        throw reject('adset_capacity_in_flight_unresolved', 409);
      }
    }
    const locks = await dbAll(context.env,
      `SELECT resource_key FROM meta_ads_publish_locks
        WHERE resource_key LIKE 'ad:%' AND run_id != ? AND expires_at > ?`,
      capacityText(context.runId), new Date().toISOString(),
    );
    for (const lock of locks) {
      const match = capacityText(lock.resource_key).match(/^ad:(\d{5,30})$/);
      if (match) ids.add(match[1]);
    }
    return ids;
  }

  // Anúncios create_new do PRÓPRIO run neste conjunto, em dois recortes:
  //
  //   - `created`: todo create_new do run com ad_id no journal, em qualquer
  //     status do job. Nunca vira candidato a arquivamento.
  //   - `staged`: só os ad_id com `created_new` no result_json de uma operação
  //     stage_batch COMPLETED do run. Só esses ocupam as vagas pedidas: com o
  //     stage completed o replay devolve o resultado salvo e não cria nada.
  //
  // Um stage_batch que falhou deixa os create_new já feitos PAUSED (jobs
  // `rolled_back`), mas a operação fica `failed` e a retomada roda o stage do
  // zero, criando anúncios novos. Descontar esses anúncios deixaria o stage
  // sem vaga a cada execução; por isso o status do job não serve de critério.
  async function loadOwnRunCreatedAds(context, adsetId) {
    const runId = capacityText(context.runId);
    const adsetPrefix = `adset:${adsetId}:`;
    const created = new Set();
    const staged = new Set();
    if (!runId) return { created, staged };
    const jobs = await dbAll(context.env,
      `SELECT run_id, operation_key, resource_key, action, status, result_json
         FROM meta_ads_publish_jobs
        WHERE run_id = ? AND substr(resource_key, 1, ?) = ?
        LIMIT ${ADSET_CAPACITY_MAX_JOB_ROWS + 1}`,
      runId, adsetPrefix.length, adsetPrefix,
    );
    const own = jobs.filter((job) => (
      capacityText(job.run_id) === runId
      && capacityText(job.resource_key).startsWith(adsetPrefix)
      && capacityText(job.action) === 'create_new'
    ));
    if (own.length > ADSET_CAPACITY_MAX_JOB_ROWS) throw reject('adset_capacity_jobs_scan_limit', 409);
    for (const job of own) {
      const adId = jobResultAdId(job);
      if (adId) created.add(adId);
    }
    if (!created.size) return { created, staged };
    const operations = await dbAll(context.env,
      `SELECT run_id, action, status, result_json
         FROM meta_ads_publish_operations
        WHERE run_id = ? AND action = 'stage_batch' AND status = 'completed'
        LIMIT ${ADSET_CAPACITY_MAX_STAGE_OPERATIONS + 1}`,
      runId,
    );
    const completed = operations.filter((operation) => (
      capacityText(operation.run_id) === runId
      && capacityText(operation.action) === 'stage_batch'
      && capacityText(operation.status) === 'completed'
    ));
    if (completed.length > ADSET_CAPACITY_MAX_STAGE_OPERATIONS) throw reject('adset_capacity_jobs_scan_limit', 409);
    for (const operation of completed) {
      let result = {};
      try { result = JSON.parse(capacityText(operation.result_json) || '{}'); } catch { result = {}; }
      const records = capacityIsObject(result) && Array.isArray(result.jobs) ? result.jobs : [];
      for (const record of records) {
        if (!capacityIsObject(record) || record.created_new !== true) continue;
        if (capacityText(record.action) !== 'create_new') continue;
        if (!capacityText(record.resource_key).startsWith(adsetPrefix)) continue;
        const adId = capacityText(record.ad_id);
        if (created.has(adId)) staged.add(adId);
      }
    }
    return { created, staged };
  }

  function parseCreatedMs(value) {
    // A Graph devolve `2026-12-01T10:00:00-0300`; normaliza o fuso para
    // `-03:00` antes de interpretar.
    const text = capacityText(value).replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
    const parsed = Date.parse(text);
    return Number.isFinite(parsed) ? parsed : NaN;
  }

  // (d) Classifica cada anúncio vivo num único balde, na ordem abaixo.
  function classify(ads, { excludeAdIds, inFlight, protectedIds, nowMs }) {
    const counts = {
      eligible: 0,
      excluded_active: 0,
      excluded_review: 0,
      excluded_run_targets: 0,
      excluded_in_flight: 0,
      excluded_protected: 0,
      excluded_recent: 0,
    };
    const eligible = [];
    const runTargets = new Set(excludeAdIds);
    for (const ad of ads) {
      const createdMs = parseCreatedMs(ad.created_time);
      if (ad.status !== 'PAUSED') counts.excluded_active += 1;
      else if (ADSET_CAPACITY_REVIEW_STATUSES.includes(ad.effective_status)) counts.excluded_review += 1;
      else if (runTargets.has(ad.id)) counts.excluded_run_targets += 1;
      else if (inFlight.has(ad.id)) counts.excluded_in_flight += 1;
      else if (protectedIds.has(ad.id)) counts.excluded_protected += 1;
      // Data ilegível conta como recente: na dúvida não arquiva.
      else if (!Number.isFinite(createdMs) || nowMs - createdMs < ADSET_CAPACITY_MIN_AGE_MS) counts.excluded_recent += 1;
      else {
        counts.eligible += 1;
        eligible.push({ ...ad, created_ms: createdMs });
      }
    }
    return { counts, eligible };
  }

  // (e) Gasto e impressões vitalícios (date_preset=maximum) dos candidatos.
  // Sem a guarda de leitura do módulo meta-ads-read: esta ação é mutating e
  // roda dentro do run, depois de POSTs do próprio limitador.
  async function loadLifetimeDelivery(auth, adIds, context) {
    const delivery = new Map(adIds.map((id) => [id, { spend: 0, impressions: 0 }]));
    for (let index = 0; index < adIds.length; index += ADSET_CAPACITY_INSIGHTS_CHUNK) {
      const chunk = adIds.slice(index, index + ADSET_CAPACITY_INSIGHTS_CHUNK);
      let url = graphUrl(auth.apiVersion, `act_${auth.accountId}/insights`, {
        level: 'ad',
        fields: 'ad_id,spend,impressions',
        date_preset: 'maximum',
        filtering: JSON.stringify([{ field: 'ad.id', operator: 'IN', value: chunk }]),
        limit: String(ADSET_CAPACITY_PAGE_SIZE),
      });
      let pages = 0;
      while (url) {
        pages += 1;
        if (pages > ADSET_CAPACITY_MAX_PAGES) throw reject('adset_capacity_page_limit', 409);
        const result = await graphRequest(url, { method: 'GET' }, auth, context);
        const payload = capacityIsObject(result.body) ? result.body : {};
        for (const raw of Array.isArray(payload.data) ? payload.data : []) {
          const row = capacityIsObject(raw) ? raw : {};
          const adId = capacityText(row.ad_id);
          if (!delivery.has(adId)) continue;
          const spend = Number(capacityPresent(row.spend) ? row.spend : 0);
          const impressions = Number(capacityPresent(row.impressions) ? row.impressions : 0);
          if (!Number.isFinite(spend) || !Number.isFinite(impressions) || spend < 0 || impressions < 0) {
            throw reject('adset_capacity_insights_invalid', 502);
          }
          const current = delivery.get(adId);
          // Uma linha por anúncio sem time_increment; somar cobre uma divisão
          // inesperada em várias linhas.
          delivery.set(adId, { spend: current.spend + spend, impressions: current.impressions + impressions });
        }
        url = validatePagingUrl(payload.paging && payload.paging.next, auth.apiVersion);
      }
    }
    return delivery;
  }

  function compareIds(left, right) {
    if (left.length !== right.length) return left.length - right.length;
    return left < right ? -1 : left > right ? 1 : 0;
  }

  // (f) Sem entrega primeiro, depois menor gasto, mais antigo, menor ID.
  function rankCandidates(eligible, delivery) {
    return eligible
      .map((ad) => {
        const stats = delivery.get(ad.id) || { spend: 0, impressions: 0 };
        return { ...ad, spend: stats.spend, impressions: stats.impressions, no_delivery: stats.spend === 0 && stats.impressions === 0 };
      })
      .sort((left, right) => (
        (Number(right.no_delivery) - Number(left.no_delivery))
        || (left.spend - right.spend)
        || (left.created_ms - right.created_ms)
        || compareIds(left.id, right.id)
      ))
      .map((ad, index) => ({ ...ad, rank: index + 1 }));
  }

  // Job não terminal de outra operação que prende o anúncio agora (lido de
  // novo logo antes do POST, depois do lock `ad:<id>`): fecha a janela entre
  // a classificação e o arquivamento, em que outro run pode ter feito
  // stage_batch replace_existing no candidato e já ter soltado o lock.
  async function findBlockingJob(context, adId) {
    const terminal = ADSET_CAPACITY_TERMINAL_JOB_STATUSES;
    const jobs = await dbAll(context.env,
      `SELECT operation_key, resource_key, status, result_json
         FROM meta_ads_publish_jobs
        WHERE status NOT IN (${terminal.map(() => '?').join(', ')})
          AND (resource_key = ? OR instr(result_json, ?) > 0)
        LIMIT ${ADSET_CAPACITY_MAX_JOB_ROWS + 1}`,
      ...terminal, `ad:${adId}`, adId,
    );
    const ownPrefix = ownArchivePrefix(context);
    return jobs.find((job) => (
      !terminal.includes(capacityText(job.status))
      && !capacityText(job.operation_key).startsWith(ownPrefix)
      && (capacityText(job.resource_key) === `ad:${adId}` || jobResultAdId(job) === adId)
    )) || null;
  }

  function sameRevision(listed, current) {
    const left = capacityText(listed);
    const right = capacityText(current);
    if (!left || !right) return false;
    if (left === right) return true;
    const leftMs = parseCreatedMs(left);
    const rightMs = parseCreatedMs(right);
    return Number.isFinite(leftMs) && leftMs === rightMs;
  }

  // POST com efeito conhecido "nada mudou": a resposta HTTP 4xx da Meta ao
  // próprio POST, já classificada pelo graphRequest e não ambígua, ou uma
  // recusa do limitador de mutações, que o graphRequest lança antes de
  // enviar qualquer coisa (o POST nem saiu). Todo o resto (rede, timeout,
  // 5xx, erro sem classificação) é tratado como efeito desconhecido.
  function isPostRefusal(error) {
    if (!error || typeof error !== 'object' || !capacityText(error.classification)) return false;
    if (error.ambiguous) return false;
    if (ADSET_CAPACITY_POST_NOT_SENT.includes(capacityText(error.message))) return true;
    const status = Number(error.http_status);
    return Number.isInteger(status) && status >= 400 && status < 500;
  }

  function archivedEntry(candidate, previousEffective, extra = {}) {
    return {
      ad_id: candidate.id,
      name: candidate.name,
      created_time: candidate.created_time,
      effective_status_before: previousEffective || candidate.effective_status,
      spend: candidate.spend,
      impressions: candidate.impressions,
      rank: candidate.rank,
      ...extra,
    };
  }

  // (g) Um anúncio por vez: lock `ad:<id>`, journal de novo, readAd com a
  // mesma revisão da listagem, POST status=ARCHIVED pelo limitador, readback
  // exigindo ARCHIVED, job no journal. `progress.postPending` só fica true
  // entre o início do POST e o readback confirmado: é a única janela em que
  // o efeito na Meta pode ser desconhecido.
  async function archiveOne(auth, adsetId, candidate, context, progress) {
    const jobKey = `${capacityText(context.operationKey)}:archive:${candidate.id}`;
    const resourceKey = `ad:${candidate.id}`;
    await acquireLocks(context.env, context.runId, context.operationKey, [resourceKey]).catch((error) => {
      throw failure(capacityText(error && error.message) || 'resource_locked', { classification: 'transient', retryable: true, http_status: 409 });
    });
    if (await findBlockingJob(context, candidate.id)) throw reject('adset_capacity_candidate_changed', 409);
    const previous = await readAd(auth, candidate.id, context);
    const previousStatus = capacityText(previous && previous.status).toUpperCase();
    const previousEffective = capacityText(previous && previous.effective_status).toUpperCase();
    if (capacityText(previous && previous.adset_id) !== adsetId || previousStatus !== 'PAUSED'
      || ADSET_CAPACITY_REVIEW_STATUSES.includes(previousEffective)
      || !sameRevision(candidate.updated_time, previous && previous.updated_time)) {
      throw reject('adset_capacity_candidate_changed', 409);
    }
    const record = {
      operation_key: jobKey,
      token_id: auth.tokenId,
      account_id: auth.accountId,
      api_version: auth.apiVersion,
      destination_group: '',
      creative_group_key: '',
      action: 'archive_for_capacity',
      resource_key: resourceKey,
      ad_id: candidate.id,
      adset_id: adsetId,
      name: candidate.name,
      created_time: candidate.created_time,
      effective_status_before: previousEffective,
      previous_state: sanitizeGraphValue(previous),
      policy: ADSET_CAPACITY_POLICY,
      rank: candidate.rank,
      spend: candidate.spend,
      impressions: candidate.impressions,
    };
    // O job entra como `archiving` antes do POST: outro run que leia o
    // journal no meio do caminho já vê o anúncio como em voo.
    await upsertJob(context.env, context.runId, record, 'archiving');
    const markJob = async (status, error) => {
      try {
        await updateJobStatus(context.env, jobKey, status, {
          ...record,
          previous_state: undefined,
          error: capacityText(error && error.message).slice(0, 300),
        });
      } catch {
        // O erro original é o que importa; o job fica como `archiving`
        // (não terminal), o que mantém o anúncio fora de novos candidatos e
        // faz a retomada da mesma operação conferir o anúncio antes de tudo.
      }
    };
    const unverified = (code) => failure(code, {
      classification: 'ambiguous', ambiguous: true, retryable: false, http_status: 502,
    });
    progress.postPending = candidate.id;
    // POST direto pelo limitador, sem updateAdWithReconciliation: a leitura
    // de reconciliação interna dele, se falhasse com erro classificado,
    // transformaria um POST de efeito desconhecido em falha "conhecida".
    try {
      await graphRequest(graphUrl(auth.apiVersion, candidate.id), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'ARCHIVED' }),
      }, auth, context);
    } catch (error) {
      if (isPostRefusal(error)) {
        // Recusa conhecida da Meta ao próprio POST: nada mudou.
        await markJob('failed', error);
        progress.postPending = '';
        throw error;
      }
      // Rede, timeout, 5xx, erro sem classificação ou qualquer outra coisa:
      // o efeito é desconhecido. A retomada da mesma operação lê o anúncio
      // (resolvePreviousAttempt) antes de qualquer outro POST.
      await markJob('reconciliation_required', error);
      throw unverified('adset_capacity_archive_unverified');
    }
    try {
      let after;
      try {
        after = await readAd(auth, candidate.id, context);
      } catch {
        // O POST foi aceito; sem readback o efeito é desconhecido, seja qual
        // for a classificação do erro de leitura (inclusive orçamento).
        throw unverified('adset_capacity_archive_readback_failed');
      }
      if (capacityText(after && after.status).toUpperCase() !== 'ARCHIVED') {
        throw unverified('adset_capacity_archive_readback_mismatch');
      }
      await upsertJob(context.env, context.runId, { ...record, archive_readback: sanitizeGraphValue(after) }, 'archived');
    } catch (error) {
      // Depois de um POST aceito tudo é ambíguo, inclusive falha do journal.
      await markJob('reconciliation_required', error);
      if (error && typeof error === 'object' && error.classification === 'ambiguous' && error.ambiguous) throw error;
      throw unverified('adset_capacity_archive_unverified');
    }
    progress.postPending = '';
    return archivedEntry(candidate, previousEffective);
  }

  function savedEntry(adId, saved, extra) {
    return {
      ad_id: adId,
      name: capacityText(saved.name),
      created_time: capacityText(saved.created_time),
      effective_status_before: capacityText(saved.effective_status_before) || 'PAUSED',
      spend: Number(saved.spend || 0),
      impressions: Number(saved.impressions || 0),
      rank: Number(saved.rank || 0),
      ...extra,
    };
  }

  // Tentativas anteriores desta mesma operation_key (retry do nó HTTP depois
  // de uma falha). Arquivamentos já confirmados (`archived`) entram no
  // resultado e no limite de 5 por operação. Os que pararam com o efeito
  // desconhecido (`archiving` ou `reconciliation_required`) são lidos antes de
  // qualquer ranking novo: ARCHIVED vira job `archived` e conta como vaga já
  // liberada; qualquer outro estado falha fechado, sem POST. Assim uma
  // retomada nunca arquiva um segundo anúncio no lugar de um primeiro que
  // ainda pode sair na Meta.
  async function resolvePreviousAttempt(auth, adsetId, context) {
    const prefix = ownArchivePrefix(context);
    const terminal = ADSET_CAPACITY_TERMINAL_JOB_STATUSES;
    const rows = await dbAll(context.env,
      `SELECT operation_key, resource_key, status, result_json
         FROM meta_ads_publish_jobs
        WHERE substr(operation_key, 1, ?) = ?
        LIMIT ${ADSET_CAPACITY_MAX_JOB_ROWS + 1}`,
      prefix.length, prefix,
    );
    const own = rows
      .filter((job) => capacityText(job.operation_key).startsWith(prefix))
      .sort((left, right) => (capacityText(left.operation_key) < capacityText(right.operation_key) ? -1 : 1));
    if (own.length > ADSET_CAPACITY_MAX_JOB_ROWS) throw reject('adset_capacity_jobs_scan_limit', 409);
    const resolved = [];
    const unresolved = [];
    for (const job of own) {
      const status = capacityText(job.status);
      let saved = {};
      try { saved = JSON.parse(capacityText(job.result_json) || '{}'); } catch { saved = {}; }
      if (!capacityIsObject(saved)) saved = {};
      const adId = jobResultAdId(job) || capacityText(job.resource_key).replace(/^ad:/, '');
      if (status === 'archived' && /^\d{5,30}$/.test(adId)) {
        resolved.push(savedEntry(adId, saved, { archived_in_previous_attempt: true }));
        continue;
      }
      // `failed` (recusa conhecida, nada mudou) e demais terminais não contam.
      if (terminal.includes(status)) continue;
      if (!/^\d{5,30}$/.test(adId)) {
        unresolved.push(capacityText(job.operation_key).slice(prefix.length));
        continue;
      }
      const current = await readAd(auth, adId, context);
      if (capacityText(current && current.status).toUpperCase() !== 'ARCHIVED') {
        unresolved.push(adId);
        continue;
      }
      // Só status e result_json mudam; previous_state_json fica como estava.
      await updateJobStatus(context.env, capacityText(job.operation_key), 'archived', {
        ...saved,
        ad_id: adId,
        error: undefined,
        archive_readback: sanitizeGraphValue(current),
        resolved_after_previous_attempt: true,
      });
      resolved.push(savedEntry(adId, saved, { archived_in_previous_attempt: true, resolved_after_previous_attempt: true }));
    }
    if (unresolved.length) {
      throw reject('adset_capacity_reconciliation_required', 409, {
        capacity: {
          adset_id: adsetId,
          unresolved_ad_ids: unresolved,
          archived_ad_ids: resolved.map((entry) => entry.ad_id),
          archived: resolved,
        },
      });
    }
    return resolved;
  }

  async function ensureAdsetCapacity(body, context) {
    const input = capacityIsObject(body) ? body : {};
    // `postPending` marca o único trecho em que uma falha é ambígua: entre o
    // início de um POST e o readback ARCHIVED confirmado. `archived` guarda o
    // que já saiu nesta chamada, para que qualquer falha posterior o informe.
    const progress = { postPending: '', archived: [], adsetId: '' };
    try {
      const request = normalizeRequest(input);
      progress.adsetId = request.adsetId;
      const auth = await resolveGraphAuth(input, context);
      const { protectedIds } = await loadAuthorizedAdset(auth.tokenId, request.adsetId, context.env);
      const previousAttempt = await resolvePreviousAttempt(auth, request.adsetId, context);
      progress.archived.push(...previousAttempt);
      const before = await listLiveAds(auth, request.adsetId, context);
      const liveCountBefore = before.ads.length;
      // Retomada depois de um stage_batch COMPLETED: os anúncios que ele
      // criou e estão vivos ocupam as vagas pedidas (o stage faz replay e não
      // cria de novo). Só o restante precisa de vaga livre. Com o stage
      // falho ou ausente não há desconto (ver loadOwnRunCreatedAds).
      const ownRun = await loadOwnRunCreatedAds(context, request.adsetId);
      const liveIds = before.ads.map((ad) => ad.id);
      const ownRunLiveAds = liveIds.filter((id) => ownRun.staged.has(id)).sort(compareIds);
      const ownRunCreatedLive = liveIds.filter((id) => ownRun.created.has(id)).sort(compareIds);
      const freeSlotsNeeded = Math.max(0, request.requiredFreeSlots - ownRunLiveAds.length);
      const archiveNeeded = Math.max(0, liveCountBefore + freeSlotsNeeded - ADSET_AD_LIMIT);
      const base = {
        policy_revision: ADSET_CAPACITY_REVISION,
        policy: ADSET_CAPACITY_POLICY,
        adset_id: request.adsetId,
        limit: ADSET_AD_LIMIT,
        max_archive: request.maxArchive,
        live_count_before: liveCountBefore,
        required_free_slots: request.requiredFreeSlots,
        own_run_live_ads: ownRunLiveAds,
        free_slots_needed: freeSlotsNeeded,
        archive_needed: archiveNeeded,
      };
      if (archiveNeeded === 0) {
        return sanitizeGraphValue({
          ...base,
          archived: [...progress.archived],
          live_count_after: liveCountBefore,
          available_after: ADSET_AD_LIMIT - liveCountBefore,
          candidates: null,
        });
      }

      const inFlight = await loadInFlightAdIds(context, request.adsetId);
      // Os create_new do próprio run (qualquer status do job, descontados ou
      // não) nunca são candidatos: contam como alvos do run.
      const { counts, eligible } = classify(before.ads, {
        excludeAdIds: [...request.excludeAdIds, ...ownRunCreatedLive], inFlight, protectedIds, nowMs: Date.now(),
      });
      // O que tentativas anteriores desta operação já arquivaram entra no
      // limite de 5 por operação.
      const maxArchive = request.maxArchive - previousAttempt.length;
      if (archiveNeeded > eligible.length || archiveNeeded > maxArchive) {
        throw reject('adset_capacity_insufficient_candidates', 409, {
          capacity: {
            adset_id: request.adsetId,
            limit: ADSET_AD_LIMIT,
            live_count: liveCountBefore,
            required_free_slots: request.requiredFreeSlots,
            own_run_live_ads: ownRunLiveAds,
            free_slots_needed: freeSlotsNeeded,
            archive_needed: archiveNeeded,
            max_archive: request.maxArchive,
            ...(previousAttempt.length ? { max_archive_remaining: Math.max(0, maxArchive) } : {}),
            candidates: counts,
          },
        });
      }

      const delivery = await loadLifetimeDelivery(auth, eligible.map((ad) => ad.id), context);
      const ranked = rankCandidates(eligible, delivery);
      const selected = ranked.slice(0, archiveNeeded);

      for (const candidate of selected) {
        progress.archived.push(await archiveOne(auth, request.adsetId, candidate, context, progress));
      }

      // (h) Recontagem ao vivo. Os IDs com readback ARCHIVED confirmado não
      // contam, mesmo que a listagem ainda os traga por atraso de propagação.
      const archivedIds = new Set(progress.archived.map((entry) => entry.ad_id));
      const after = await listLiveAds(auth, request.adsetId, context);
      const liveCountAfter = after.ads.filter((ad) => !archivedIds.has(ad.id)).length;
      const availableAfter = ADSET_AD_LIMIT - liveCountAfter;
      if (availableAfter < freeSlotsNeeded) {
        // Alguém ocupou vaga em paralelo. Os arquivamentos feitos estão no
        // journal; uma nova operação recalcula a partir do estado ao vivo.
        throw failure('adset_capacity_not_reached', {
          classification: 'transient', retryable: false, http_status: 409,
          capacity: {
            adset_id: request.adsetId,
            live_count_after: liveCountAfter,
            required_free_slots: request.requiredFreeSlots,
            free_slots_needed: freeSlotsNeeded,
          },
        });
      }
      return sanitizeGraphValue({
        ...base,
        archived: [...progress.archived],
        live_count_after: liveCountAfter,
        available_after: availableAfter,
        candidates: counts,
      });
    } catch (caught) {
      let error = caught;
      if (progress.postPending) {
        // Falha com um POST em aberto: archiveOne já a marcou como ambígua
        // quando o efeito é desconhecido (o run vai para reconciliação).
        if (!(error && typeof error === 'object' && error.classification)) {
          error = failure(capacityText(error && error.message) || 'adset_capacity_archive_unverified', {
            classification: 'ambiguous', ambiguous: true, retryable: false, http_status: 502,
          });
        }
      } else if (error && typeof error === 'object' && error.classification) {
        // Nenhum POST em aberto: leitura, lock ou journal nunca levam o run a
        // `reconciliation_required`; os arquivamentos já confirmados estão no
        // journal e seguem no detalhe do erro.
        error.ambiguous = false;
      } else {
        error = failure('adset_capacity_read_failed', { classification: 'transient', retryable: false, http_status: 502 });
      }
      if (progress.archived.length || progress.postPending) {
        error.capacity = {
          adset_id: progress.adsetId,
          ...(capacityIsObject(error.capacity) ? error.capacity : {}),
          archived_ad_ids: progress.archived.map((entry) => entry.ad_id),
          archived: progress.archived.map((entry) => ({ ...entry })),
          ...(progress.postPending ? { unconfirmed_ad_id: progress.postPending } : {}),
        };
      }
      throw error;
    }
  }

  async function perform(action, body, context) {
    if (!isAdsetCapacityAction(action)) throw reject('invalid_action');
    return ensureAdsetCapacity(body, context);
  }

  return Object.freeze({ perform, ensureAdsetCapacity, classify, rankCandidates });
}

// Nomes únicos no bundle: evitam que o empacotador renomeie símbolos do gateway.
export const adsetCapacityInternals = Object.freeze({
  limit: ADSET_AD_LIMIT,
  maxArchive: ADSET_CAPACITY_MAX_ARCHIVE,
  minAgeDays: ADSET_CAPACITY_MIN_AGE_DAYS,
  liveStatuses: ADSET_CAPACITY_LIVE_STATUSES,
  reviewStatuses: ADSET_CAPACITY_REVIEW_STATUSES,
  terminalJobStatuses: ADSET_CAPACITY_TERMINAL_JOB_STATUSES,
  adFields: ADSET_CAPACITY_AD_FIELDS,
});
