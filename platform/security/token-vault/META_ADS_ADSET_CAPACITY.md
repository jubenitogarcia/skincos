# Token Vault — capacidade do conjunto (`adset_capacity_archive_v1`)

Ação `ensure_adset_capacity` do gateway `/v1/meta-ads-publish`. Fonte:
[`src/meta-ads-adset-capacity.js`](src/meta-ads-adset-capacity.js), ligada a
`src/meta-ads-publish.js` por injeção (mesmo padrão das leituras). Testes:
[`tests/meta-ads-adset-capacity.test.js`](tests/meta-ads-adset-capacity.test.js).

A Meta recusa anúncio novo num conjunto com 50 anúncios não arquivados. A
ação libera só as vagas que faltam, arquivando anúncios `PAUSED` pela
política decidida pelo dono em 15/12/2026.

## 1. Política (decisão de 15/12/2026)

- **Quantidade:** `free_slots_needed = max(0, required_free_slots - |own_run_live_ads|)`
  e `archive_needed = max(0, live_count + free_slots_needed - 50)`.
  Com 0, a ação devolve o resultado sem arquivar, sem insights e sem POST.
- **Anúncios do próprio run (`own_run_live_ads`):** anúncios vivos no
  conjunto que são `ad_id` de jobs `create_new` do **mesmo** `run_id` e deste
  conjunto (`resource_key = adset:<conjunto>:*`) **e** que constam com
  `created_new: true` no `result_json.jobs` de uma operação `stage_batch`
  **`completed`** do mesmo run. Numa retomada depois desse stage (o run já
  criou os anúncios PAUSED e o stage faz replay sem criar nada) eles já
  ocupam as vagas pedidas e são descontados de `required_free_slots`; sem
  isso a retomada arquivaria anúncios antigos sem necessidade. O status do
  job não decide: depois de um `activate_batch` falho os jobs ficam
  `rolled_back`, mas o stage `completed` faz replay e o desconto vale.
  Com o `stage_batch` **`failed`** (ou ausente) não há desconto: a
  compensação só pausa os `create_new` já criados (jobs `rolled_back`), e a
  retomada roda o stage do zero, criando anúncios novos que precisam das
  vagas de verdade. Descontar esses restos travaria o run: a Meta recusaria
  o stage no limite de 50 a cada execução. Todo `create_new` do próprio run
  com `ad_id` no journal, descontado ou não, em qualquer status do job, fica
  fora dos candidatos (conta em `excluded_run_targets`). Jobs e stages de
  outros runs não descontam nada.
- **Só `status` configurado `PAUSED`.** Nunca `ACTIVE`, mesmo com
  `effective_status` `ADSET_PAUSED` ou `CAMPAIGN_PAUSED`.
- **Fora da lista** (cada anúncio cai num único balde, nesta ordem):
  1. `excluded_active`: `status` diferente de `PAUSED`;
  2. `excluded_review`: `effective_status` `PENDING_REVIEW`, `IN_PROCESS` ou `PREAPPROVED`;
  3. `excluded_run_targets`: IDs em `exclude_ad_ids` (alvos de `replace_existing` do próprio run);
  4. `excluded_in_flight`: anúncio com job não terminal em
     `meta_ads_publish_jobs` de qualquer run (`resource_key = ad:<id>` ou
     `result_json.ad_id`), ou com lock `ad:<id>` vigente de outro run.
     Terminais: `active`, `rolled_back`, `archived`, `failed`; qualquer
     outro status, inclusive desconhecido, prende o anúncio. A varredura lê
     só jobs `ad:%` e `adset:<este conjunto>:%` (jobs de criativo e de outros
     conjuntos não contam para o limite de 500). O journal é lido **de novo**
     para cada anúncio logo antes do POST (ver §3, passo 8);
  5. `excluded_protected`: IDs em `metadata.meta_ads_publish.adset_capacity.protected_ad_ids`
     do token. Opcional; ausente ou vazio é o padrão (a decisão é não ter protegidos);
  6. `excluded_recent`: `created_time` há menos de 7 dias (data ilegível conta como recente).
- **Ordem** dos elegíveis: (1) sem entrega (`spend = 0` e `impressions = 0`
  vitalícios) primeiro; (2) menor gasto vitalício; (3) mais antigo
  (`created_time` crescente); (4) menor `ad_id` numérico.
- **Travas:** no máximo 5 arquivamentos por chamada (`max_archive` de 0 a
  5; pode baixar, nunca subir). O limite do dono é **5 por execução** do
  workflow, somando todos os conjuntos: o workflow (Plan Adset Capacity)
  reparte o orçamento entre os conjuntos e manda o `max_archive` de cada um;
  um conjunto com `max_archive = 0` só passa se não precisar arquivar. Sem elegíveis suficientes, ou `archive_needed >
  max_archive`, a ação falha fechada **antes de qualquer POST e antes dos
  insights**: `adset_capacity_insufficient_candidates` (409, permanente), com
  as contagens em `detail.capacity`.

## 2. Contrato

`POST /v1/meta-ads-publish/runs/:run_id/operations` (mesmo bearer, journal,
auditoria `meta_ads_publish.ensure_adset_capacity` e idempotência por
`operation_key` das demais ações). A ação entra em `MUTATING_ACTIONS` e em
`ALLOWED_ACTIONS`. Lock de recurso: `adset-capacity:<account_id>:<adset_id>`
(dois runs não reorganizam o mesmo conjunto ao mesmo tempo); durante cada
arquivamento a operação também segura `ad:<ad_id>`.

### Pedido

| Campo | Regra |
|---|---|
| `action` | `"ensure_adset_capacity"` |
| `operation_key` | obrigatório, padrão das demais ações (`[A-Za-z0-9_.:-]{8,200}`) |
| `token_id`, `account_id`, `api_version` | como nas demais ações (conta = a do perfil do token) |
| `adset_id` | numérico; precisa ser `adset_id` ou `carousel_native_adset_id` do perfil do token, senão 403 |
| `required_free_slots` | inteiro de 1 a 50 |
| `exclude_ad_ids` | opcional, lista de até 50 IDs numéricos |
| `policy` | obrigatório, exatamente `"paused_nodelivery_lowspend_oldest_v1"` |
| `max_archive` | opcional, inteiro de 0 a 5 (padrão 5); 0 = sem orçamento nesta execução |

### Resposta de sucesso (200)

```json
{
  "ok": true,
  "replayed": false,
  "operation": {
    "operation_key": "...",
    "action": "ensure_adset_capacity",
    "status": "completed",
    "result": {
      "policy_revision": "adset_capacity_archive_v1",
      "policy": "paused_nodelivery_lowspend_oldest_v1",
      "adset_id": "...",
      "limit": 50,
      "max_archive": 5,
      "live_count_before": 50,
      "required_free_slots": 1,
      "own_run_live_ads": [],
      "free_slots_needed": 1,
      "archive_needed": 1,
      "archived": [
        { "ad_id": "...", "name": "...", "created_time": "...", "effective_status_before": "PAUSED",
          "spend": 0, "impressions": 0, "rank": 1 }
      ],
      "live_count_after": 49,
      "available_after": 1,
      "candidates": {
        "eligible": 6, "excluded_active": 44, "excluded_review": 0, "excluded_run_targets": 0,
        "excluded_in_flight": 0, "excluded_protected": 0, "excluded_recent": 0
      }
    },
    "...": "demais campos de serializeOperation (attempt_count, rate_usage, ...)"
  },
  "requestId": "..."
}
```

Com `archive_needed = 0`, `archived` é `[]`, `live_count_after =
live_count_before` e `candidates` é `null` (não há classificação). O
`replay` da mesma `operation_key` com o mesmo pedido devolve o resultado
salvo com `replayed: true`, sem chamar a Graph. A mesma chave com outro
pedido é `operation_key_conflict` (409).

### Erros (`ok: false`, `error: "meta_operation_failed"`, código em `detail.message`)

| HTTP | `detail.message` | Classificação | Quando |
|---|---|---|---|
| 400 | `adset_capacity_required_free_slots_invalid`, `adset_capacity_policy_invalid`, `adset_capacity_max_archive_invalid`, `adset_capacity_exclude_ad_ids_invalid`, `exclude_ad_id_invalid`, `adset_id_invalid` | permanent | pedido inválido; nada é lido na Graph |
| 401/403 | `facebook_token_not_available`, `account_not_authorized_for_token` | auth | como nas demais ações |
| 403 | `adset_not_authorized_for_token` | auth | conjunto fora do perfil do token; nada é lido na Graph |
| 409 | `adset_capacity_insufficient_candidates` | permanent | elegíveis < necessário ou necessário > `max_archive` (inclusive `max_archive = 0`); `detail.capacity = {adset_id, limit, live_count, required_free_slots, own_run_live_ads, free_slots_needed, archive_needed, max_archive, candidates}` |
| 409 | `adset_capacity_in_flight_unresolved` | permanent | há job não terminal de `create_new` neste conjunto sem `ad_id` no journal (não dá para saber qual anúncio está em voo) |
| 409 | `adset_capacity_jobs_scan_limit`, `adset_capacity_page_limit` | permanent | mais de 500 jobs não terminais / mais de 10 páginas |
| 409 | `adset_capacity_candidate_changed` | permanent | logo antes do POST: job não terminal de outra operação apareceu para o anúncio (`resource_key = ad:<id>` ou `result_json.ad_id`), ou o `readAd` mostrou outro conjunto, status ≠ `PAUSED`, revisão, ou `updated_time` diferente do da listagem |
| 409 | `adset_capacity_reconciliation_required` | permanent | a mesma `operation_key` tem arquivamento de tentativa anterior com efeito desconhecido (job `archiving`/`reconciliation_required`) e o anúncio ainda não está `ARCHIVED`; nada é arquivado. `detail.capacity = {adset_id, unresolved_ad_ids, archived_ad_ids, archived}` |
| 409 | `resource_locked:ad:<id>` | transient | outro run pegou o anúncio entre a classificação e o arquivamento |
| 409 | `adset_capacity_not_reached` | transient | depois de arquivar, a recontagem ao vivo ainda não tem as vagas (alguém ocupou em paralelo); `detail.capacity = {adset_id, live_count_after, required_free_slots, archived_ad_ids, archived}` |
| 502 | `adset_capacity_archive_unverified` | ambiguous | o POST de arquivamento falhou sem ser uma recusa conhecida (rede, timeout, 5xx, erro sem classificação) ou o journal falhou depois do POST aceito; job `reconciliation_required` com o `ad_id`, `detail.capacity.unconfirmed_ad_id`; o run vai para `reconciliation_required` |
| 502 | `adset_capacity_archive_readback_mismatch` | ambiguous | o readback depois do POST não está `ARCHIVED`; o run vai para `reconciliation_required` |
| 502 | `adset_capacity_archive_readback_failed` | ambiguous | o POST foi aceito, mas o readback falhou (qualquer erro, inclusive orçamento esgotado); o run vai para `reconciliation_required` e o job fica `reconciliation_required` com o `ad_id` |
| 502 | `adset_capacity_insights_invalid` | permanent | linha de insights com número inválido |
| 502 | `adset_capacity_read_failed` | transient | falha de leitura sem classificação antes do primeiro POST |
| 503 | `meta_graph_rate_wait_budget_exhausted` e demais do limitador | transient | orçamento de 300 s da operação esgotado na fila de POSTs |
| 409 | `resource_locked:adset-capacity:<conta>:<conjunto>`, `operation_in_progress`, `run_already_terminal` | — | respostas já existentes do gateway (fora de `detail`) |

**Ambiguidade:** só é ambígua a falha com um POST em aberto, isto é, entre
o início do POST de arquivamento e o readback `ARCHIVED` confirmado. O POST
vai direto pelo `graphRequest` (não por `updateAdWithReconciliation`, cuja
leitura de reconciliação interna, se falhasse com erro classificado, faria
um POST de efeito desconhecido sair como falha "conhecida" e o job virar
`failed`). Só não é ambíguo, e o job fica `failed`, quando o efeito é
conhecido: resposta 4xx da Meta ao próprio POST, já classificada e não
ambígua, ou recusa do limitador antes do envio
(`meta_graph_rate_wait_budget_exhausted`, `meta_graph_rate_state_unavailable`,
`meta_graph_request_budget_exhausted`, `meta_graph_rate_reservation_expired`).
Todo o resto (rede, timeout, 5xx, erro sem classificação) vira
`adset_capacity_archive_unverified`: job `reconciliation_required` com o
`ad_id`, `unconfirmed_ad_id` em `detail.capacity`, e a retomada da mesma
`operation_key` confere o anúncio (`resolvePreviousAttempt`) antes de
qualquer outro POST. Readback diferente de `ARCHIVED` ou que falhou também é
ambíguo. Leituras, locks e o journal antes do POST, inclusive o `readAd` de
um candidato depois de outros já arquivados, nunca levam o run a
`reconciliation_required`.

**O que já saiu é sempre informado:** qualquer falha depois de pelo menos um
arquivamento confirmado (ou com um POST em aberto) traz em `detail.capacity`
`archived_ad_ids`, `archived` (mesmo formato do sucesso) e, se houver,
`unconfirmed_ad_id` (o anúncio cujo POST ficou sem confirmação).

**Falha no meio e retomada:** cada arquivamento confirmado já está no journal
(job `archive_for_capacity`, `status = archived`, `previous_state` com o
estado anterior). No início de toda chamada a ação lê os jobs da **mesma**
`operation_key` (`<operation_key>:archive:*`): os já `archived` entram em
`archived` com `archived_in_previous_attempt: true` (o resultado final do
retry informa tudo o que a operação arquivou) e contam no limite de 5 por
operação (`detail.capacity.max_archive_remaining` quando faltar). Os que não
terminaram (`archiving` ou `reconciliation_required`) têm o anúncio lido:
`ARCHIVED` vira job `archived` e entra em `archived` também com
`resolved_after_previous_attempt: true`; qualquer outro estado falha com
`adset_capacity_reconciliation_required` antes de listar, ranquear ou fazer
POST. Assim uma retomada depois de resposta ambígua nunca arquiva um segundo
anúncio no lugar do primeiro. Uma `operation_key` nova (o workflow usa uma
por execução) recalcula a partir do estado ao vivo; um job não terminal de
outra operação continua prendendo o anúncio.

## 3. Passos por chamada

1. Validar o pedido; autenticar o token (conta do perfil).
2. Conferir `adset_id` contra `adset_id`/`carousel_native_adset_id` do perfil.
2a. Resolver arquivamentos não terminais da mesma `operation_key` (§2, "Falha no meio e retomada").
3. Listar ao vivo `GET /<adset>/ads?fields=id,name,status,effective_status,created_time,updated_time&effective_status=[todos menos ARCHIVED/DELETED]&limit=100`,
   seguindo `paging.next` (só host e versão da Graph, até 10 páginas).
4. Ler no journal os `create_new` do próprio run neste conjunto e, deles,
   os que constam num `stage_batch` `completed` do run (`own_run_live_ads`),
   calcular `free_slots_needed` e `archive_needed`; com 0, devolver.
5. Classificar (journal de jobs e locks no D1) e falhar fechado se faltar candidato.
6. Ler insights vitalícios dos elegíveis: `GET act_<conta>/insights?level=ad&fields=ad_id,spend,impressions&date_preset=maximum&filtering=[ad.id IN ...]`
   (blocos de 50). Usa o `graphRequest` normal (sem a guarda
   `meta_ads_read_publish_in_progress` das leituras históricas, porque roda
   dentro do run, logo depois de POSTs do próprio limitador). Anúncio sem
   linha = `spend 0`, `impressions 0`. `date_preset=maximum` cobre 37 meses,
   o teto da Graph para "vitalício".
7. Ordenar pela política e pegar exatamente `archive_needed`.
8. Para cada um: lock `ad:<id>`; nova consulta ao journal (job não
   terminal de outra operação com `resource_key = ad:<id>` ou
   `result_json.ad_id = <id>` → `adset_capacity_candidate_changed`); `readAd`
   exigindo o mesmo conjunto, `PAUSED`, fora de revisão e o mesmo
   `updated_time` da listagem; job `archive_for_capacity` como `archiving`;
   `POST /<ad> {status: 'ARCHIVED'}` direto pelo `graphRequest` (limitador);
   `readAd` exigindo `ARCHIVED`; job `archived`.
9. Recontar ao vivo (IDs com readback `ARCHIVED` confirmado não contam, mesmo
   que a listagem ainda os traga por atraso de propagação) e exigir
   `available_after >= required_free_slots`.

## 4. Tempo: 5 arquivamentos cabem no limitador

- O limitador de mutações serializa os POSTs da conta com 35 s entre a
  resposta de um e o início do próximo, e recusa reservar um POST quando
  faltam 95 s ou menos para o fim do orçamento da operação (300 s contados
  da primeira chamada à Graph).
- Cinco arquivamentos = 5 POSTs: no pior caso comum, 35 s de espera inicial
  (POST anterior da conta) + 4 × 35 s = **175 s** até o último POST, abaixo
  do corte de 205 s, e a operação termina perto de 180 s, dentro dos 330 s do
  nó HTTP do n8n. O teste `five archives fit the operation budget...` mede
  isso com relógio virtual.
- Se a conta estiver mais ocupada (outro run postando, throttle 613 com
  espera extra), a operação pode parar em `meta_graph_rate_wait_budget_exhausted`
  (503, transitório, não ambíguo) depois de arquivar parte. O chamador deve
  repetir a **mesma** `operation_key`; a recontagem garante que só o restante
  é arquivado.
- Se o n8n cortar a conexão antes do fim (330 s), a operação fica
  `in_progress` e o reenvio recebe `operation_in_progress` (409), como em
  todas as ações; o lock vence em 30 min.

## 5. O que não muda

- `WORKFLOW_CONTRACT_REVISION` continua `meta_destination_contract_v18_live_campaign_cta`.
- `GET /config` ganha só a chave `capabilities.adset_capacity`
  (`{revision, actions, policies, limit, max_archive, min_age_days}`); as
  chaves que o workflow confere (`workflow_contract_revision`, `video_upload`)
  e `read_only` ficam iguais.
- `compensateStaged` (stage_batch) passa a gravar o `ad_id` junto do erro
  quando a compensação falha e o job vai para `reconciliation_required`;
  antes o `result_json` ficava só com o erro.
- Nenhuma migration: usa `meta_ads_publish_jobs`, `meta_ads_publish_locks` e
  `meta_ads_publish_operations` que já existem.
- `src/index.js` (Token Manager, `/v1/token-metadata`, admin),
  `src/social-publish.js` (Livia) e `src/compat-entry.js` não mudam.
- `normalizeFailure` só acrescenta `capacity` quando o erro a traz; nas
  demais ações a chave nem aparece.

Diferenças de bundle esperadas: `scripts/meta-ads-adset-capacity-v1.allow`
(em relação ao branch `codex/token-vault-meta-ads-leitura-prod`). Para
comparar com a fonte de produção, use as duas listas:
`--allow-file scripts/meta-ads-read-v1.allow --allow-file scripts/meta-ads-adset-capacity-v1.allow`.

## 6. Jobs presos no journal (antes de promover e para destravar)

Jobs que nunca saem de um status não terminal reduzem candidatos ou travam
a ação (fail-closed, seguro, mas pode parar o objetivo):

- `staged` de runs que morreram antes de `activate_batch`/`rollback_batch`;
- `reconciliation_required` de compensação que falhou;
- `create_new` deste conjunto sem `ad_id` no `result_json` (gravados antes
  desta versão pela compensação) → `adset_capacity_in_flight_unresolved` em
  toda chamada;
- mais de 500 jobs `ad:%`/`adset:<conjunto>:%` não terminais →
  `adset_capacity_jobs_scan_limit`;
- status legado `paused` (abaixo).

**Jobs legados com status `paused` (D1 de produção, leitura de 15/12/2026).**
`paused` não está entre os terminais (`active`, `rolled_back`, `archived`,
`failed`), então esses jobs contam como "em voo" para sempre e os anúncios
deles ficam fora dos candidatos (`excluded_in_flight`). São 12 jobs de
julho/2026, todos de runs `completed` (calibração e testes de publicação):

| Anúncio | Conjunto | Jobs `paused` (run → `operation_key`) |
|---|---|---|
| `120247210328550157` | BSS `120238540710280157` | `map_ca7af35e64161411d8e80a07` → `ad:…:BarraShoppingSul:video_single` (create_new, 21/07); `map_bb89b84855b3d438783b9d2b` → `calibration.replace-ad.0.…`; `map_14ab172a541d9f47aa503bd0` → `calibration.rollback-ad.0.…`; `map_5acbdf5a1312a0935937ada7` → `calibration.restore-exact-ad.0.…` |
| `120247210335430157` | NH `120238487337990157` | `map_ca7af35e64161411d8e80a07` → `ad:…:Novo_Hamburgo:video_single` (create_new, 21/07); `map_bb89b84855b3d438783b9d2b` → `calibration.replace-ad.1.…`; `map_14ab172a541d9f47aa503bd0` → `calibration.rollback-ad.1.…`; `map_5acbdf5a1312a0935937ada7` → `calibration.restore-exact-ad.1.…` |
| `120247361835760157` | BSS | `map_3151e21a7ea76d92b9f0f6d3` → `ad:…:BarraShoppingSul:carousel` (create_new, 27/07) |
| `120247361837200157` | NH | `map_3151e21a7ea76d92b9f0f6d3` → `ad:…:Novo_Hamburgo:carousel` (create_new, 27/07) |
| `120247362151010157` | BSS | `map_7c267c609bf9198225991f5e` → `ad:…:BarraShoppingSul:carousel` (create_new, 27/07) |
| `120247362151520157` | NH | `map_7c267c609bf9198225991f5e` → `ad:…:Novo_Hamburgo:carousel` (create_new, 27/07) |

A semântica fica como está (fail-closed: na dúvida o anúncio não é
arquivado). Liberar esses 6 anúncios para a política é **decisão futura do
dono**; se ele decidir, o caminho é o do passo 3 abaixo: confirmar ao vivo o
estado de cada anúncio e gravar, nos 12 jobs, o status terminal coerente
(`rolled_back` para os que ficaram pausados), com o registro no handoff.
Conferência (só leitura):

```sql
SELECT j.run_id, j.operation_key, j.action, json_extract(j.result_json, '$.ad_id') AS ad_id,
       j.created_at, r.status AS run_status
  FROM meta_ads_publish_jobs j LEFT JOIN meta_ads_publish_runs r ON r.id = j.run_id
 WHERE j.status = 'paused' ORDER BY j.created_at;
```

**Antes da promoção** (leitura no D1 de produção, sem escrita), contar:

```sql
SELECT status, COUNT(*) FROM meta_ads_publish_jobs
 WHERE status NOT IN ('active','rolled_back','archived','failed')
   AND (resource_key LIKE 'ad:%' OR resource_key LIKE 'adset:%')
 GROUP BY status;

SELECT run_id, operation_key, resource_key, status, updated_at
  FROM meta_ads_publish_jobs
 WHERE status NOT IN ('active','rolled_back','archived','failed')
   AND resource_key LIKE 'adset:120238540710280157:%'
   AND (json_extract(result_json, '$.ad_id') IS NULL OR json_extract(result_json, '$.ad_id') = '');
```

**Destravar um job preso (manual, com aprovação do dono):**

1. Identificar o anúncio real: para `create_new` sem `ad_id`, listar no
   Gerenciador (ou `GET /<adset>/ads` só leitura) os anúncios com o nome do
   `ad_payload` do job e `created_time` próximo de `created_at` do job.
2. Ler o estado ao vivo do anúncio e decidir com o dono o estado final
   (pausado, ativo ou arquivado). Nada é repetido às cegas.
3. Só então, no D1, gravar o desfecho no job: `status` terminal coerente com
   o estado real (`rolled_back` se ficou pausado/restaurado, `active` se
   ficou ativo, `failed` se o anúncio não existe) e `result_json` com o
   `ad_id` encontrado; registrar a mudança no handoff.
4. Para `archive_for_capacity` em `reconciliation_required`: se o anúncio
   está `ARCHIVED`, a própria ação resolve na retomada com a mesma
   `operation_key`; caso contrário, gravar `failed` (o POST não pegou) depois
   de confirmar o estado ao vivo.

## 7. Ordem de promoção

O workflow `adset-capacity-20261215` falha fechado em todo `create_new`
enquanto o Worker não anunciar `capabilities.adset_capacity`. Promover
**primeiro o Worker** (§8) e só depois o workflow.

## 8. Promoção e rollback

Mesmo caminho único de [META_ADS_READ.md §2.7](META_ADS_READ.md) — este
branch empilha sobre `codex/token-vault-meta-ads-leitura-prod`, então
promovê-lo leva também as leituras históricas. Nunca promover a `main` (v20).

1. `wrangler deployments status --name skincos-token-vault` → `<VERSAO_ATUAL>`.
2. Conferir o bundle atual (§2.7 passo 2) e bindings/variáveis (passo 3).
3. `wrangler deploy --dry-run --outdir <dir>` e
   `node scripts/compare-worker-bundle.mjs --esbuild <esbuild> --deployed <bundle> --allow-file scripts/meta-ads-read-v1.allow --allow-file scripts/meta-ads-adset-capacity-v1.allow`
   → `SÓ AS DIFERENÇAS ESPERADAS`.
4. `wrangler versions upload` → `<VERSAO_NOVA>`.
5. `wrangler versions deploy <VERSAO_ATUAL>@100% <VERSAO_NOVA>@0% -y`.
6. Com `Cloudflare-Workers-Version-Overrides: skincos-token-vault="<VERSAO_NOVA>"`:
   `GET /v1/meta-ads-publish/config` com o mesmo status, v18, as mesmas
   chaves e mais `read_only` e `adset_capacity`; `GET /health` responde.
   Sem o header, nada novo.
7. `wrangler versions deploy <VERSAO_NOVA>@100% -y`.
8. Aceite: preflight do Meta Ads – Publish verde; preflight de token da Livia
   verde; Token Manager lê `/v1/token-metadata`. **Não** chamar
   `ensure_adset_capacity` no aceite sem aprovação do dono (ela arquiva
   anúncios reais).

Rollback: `wrangler versions deploy <VERSAO_ATUAL>@100% -y` (ou
`wrangler rollback <VERSAO_ATUAL>`). Os jobs `archive_for_capacity` e os
locks gravados pela ação são inertes para a versão anterior. Anúncios já
arquivados continuam arquivados (o arquivamento não é desfeito pelo
rollback do Worker); o `previous_state` de cada job registra o estado
anterior.
