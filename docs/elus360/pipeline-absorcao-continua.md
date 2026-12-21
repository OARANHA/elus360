# ELUS360 — pipeline de absorção contínua: plano implementável

Base: `main ab8ff109` (PR #79 mergeado), release v1.164.0 publicada.
Status: **desenho aprovado pelo Atlas em 2026-12-21.** Implementação faseada em PRs P1–P11. Nada além de leitura foi executado até a abertura de P1.
**Merge, release, plano de schema, gate, Portainer, waiver e heartbeat continuam humanos** (Atlas). Este documento não autoriza nenhum deles.

---

## 0.1 Decisões do Atlas (2026-12-21)

| Assunto | Decisão |
|---|---|
| Draft com conflito previsto | **Sim.** O draft é o lugar de resolver o conflito com evidência. P6 nasce com `open_on_conflict=false`, prova o manifesto `conflicts_pending` em execução real e só então vira `true`. |
| Vigia de deriva | Credencial de serviço no environment `elus360-production`, **leitura apenas**. Sessão de dono não entra em workflow agendado. Permissões: `contents: read`, `issues: write`. Nenhum POST de update, nenhum Portainer. |
| Gerador de baseline `--check` (P8) | **Antes da próxima release, depois do deploy v1.164.0 GREEN.** `--check` é leitura. `--write` (P9) exige duas releases verdes com `--check` e hash aprovado. |
| Faseamento | P1–P4 autorizados desde já. P5 em diante só após o deploy v1.164.0 fechar GREEN em produção. |

Regras mantidas: bloqueio pertence à rodada, não ao repositório; `unknown` sem ação automática; `flake` só com prova; gates humanos (governança, DDL destrutiva, waiver, gasto) param a rodada sem travar a seguinte; nenhum mecanismo paralelo de update.

---

## 0. O que mudou nesta revisão

A versão anterior era um desenho. Esta é um plano com:

1. **Etapas com contrato fechado** — gatilho, entrada, saída, onde roda, código de saída, parada automática e gate humano.
2. **Inventário do overlay medido**, não estimado, com uma correção importante de método (§6): a métrica anterior contava entradas de manifesto, o que inflava caminhos de uma única release.
3. **Classes de CI com prova exigida** e um quarto rótulo, `unknown`, para o caso em que não há evidência — que hoje é o que mais acontece.
4. **Heartbeat sem mecanismo novo**: a leitura já existe em `/api/v1/system/version`; o que falta é só a comparação agendada e o alerta.
5. **Regra explícita de não-bloqueio**: uma rodada parada em gate humano não impede a descoberta da release seguinte.
6. **Lista ordenada de 11 PRs**, sendo 7 sem qualquer mudança de comportamento.

O desenho continua o mesmo em espírito: **nenhum mecanismo paralelo de update; nenhum gate enfraquecido.**

---

## 1. Invariantes

| Invariante | Consequência prática |
|---|---|
| Um único caminho de update | O pipeline **não** cria cron de deploy, tag, release ou update. Ele produz PR, relatório e alerta. |
| `integrated_upstream` só avança após merge | Enquanto não houver merge, o detector continua oferecendo a mesma release. Não existe "quase integrada". |
| Coalescência por construção | O detector escolhe a **maior** release estável. Pular intermediárias é o comportamento normal, não exceção. |
| Gates existentes não são contornados | `elus360-portainer-upgrade.yml` continua `workflow_dispatch` + environment + `DEPLOY-ELUS360` + política de backup. |
| Nenhum segredo no documento ou em log | Comparações usam as credenciais já existentes, com o mesmo escopo; nada é impresso. |
| Falha sem prova não vira `flake` | Sem reexecução do mesmo SHA ou padrão de tempo absoluto, o rótulo é `unknown`. |

---

## 2. Mecanismos existentes e contratos reais

Nada novo é inventado. Esta tabela é a interface que os PRs vão consumir.

| Mecanismo | Comando | Saída | Códigos | Consumidor |
|---|---|---|---|---|
| `scripts/elus360-autosync.mjs` | `ELUS_INTEGRATED_RELEASE=... node ...autosync.mjs` | JSON 1 linha: `{status:"up_to_date"\|"candidate", release, sha}`; erro em stderr `{status:"blocked",reason}` | `0`, `3` | `.github/workflows/elus360-autosync.yml` |
| `scripts/elus360-upstream-sync.mjs fetch-ref` | `... fetch-ref --release vX --expected-sha SHA40` | `{mode:"fetch_ref_only", commit, ref}` | `0`, `3` | autosync, G02 |
| `scripts/elus360-upstream-sync.mjs inspect` | `... inspect --target vX` | Relatório com `predicted_merge.clean`, `conflicts[]`, `counts`, `ancestry`, `next_steps` | `0` limpo, `2` revisão, `3` recusa | G02, autosync |
| `scripts/elus360-ci-scope.mjs` | importado pelo `ci.yml` | `"docs"` ou `"full"` | — | `.github/workflows/ci.yml` |
| `scripts/elus360-schema-delta.py` | `--source vA --target vB [--approved-sha256 H] [--paths]` | JSON com `migrations[]`, `plan_sha256`, `status` | `0`, `3` | workflow de schema |
| `scripts/elus360-portainer-schema-gate.py` | `--release vX [--contract-only]` | valida contrato/manifesto | `0`, `3` | `--schema-only`, deploy |
| `scripts/elus360-portainer-redeploy.py` | `--heartbeat` / `--local-heartbeat` / `--execute` | `ELUS360_HEARTBEAT_ACCEPTED`; com `--heartbeat` **nunca** faz update | `0`, `3` | host / Portainer |
| `/api/v1/system/version` (GET) | leitura | `current_version`, `identity`, `runtime_services`, `official_latest_version`, `update_available`, `compare_failed`, `agent_stale`, `agent_last_seen_at` | HTTP | tela de atualização |
| `POST /api/v1/system/agent` | observação do host | grava `system_version.runtime_confirmation` | HTTP | `--heartbeat` |

Três consequências que o plano usa:

- `inspect` **já** distingue "limpo" de "precisa de revisão" com código de saída. O autosync atual descarta o caso `2`; é exatamente aí que entra o draft com conflito (§3.5).
- `schema-delta` **já** é offline e **já** aceita hash aprovado. O elo que falta é só o relatório carregar esse hash.
- `/api/v1/system/version` **já** compara release publicada, serviços e frescor. O vigia de deriva não precisa de endpoint novo nem de escrita.

---

## 3. Etapas da rodada

Cada etapa tem o mesmo contrato: **gatilho · entradas · saídas · onde roda · código · parada automática · gate humano.**

### E0 — Descoberta

- **Gatilho:** `schedule: "23 9 * * *"` ou `workflow_dispatch` com `release` opcional.
- **Entradas:** `config/elus360-upstream-sync.json → integrated_upstream.release`; API de releases oficiais.
- **Saída:** `decision.json` (`up_to_date` ou `candidate` + `release` + `sha`).
- **Onde roda:** `elus360-autosync.yml` → `scripts/elus360-autosync.mjs`.
- **Código:** `0` decidido; `3` estado inválido/API indisponível.
- **Parada automática:** `up_to_date` encerra a rodada; `3` encerra com `blocked` e **não** abre nada.
- **Gate humano:** nenhum.

### E1 — Proveniência

- **Gatilho:** E0 retornou `candidate`.
- **Entradas:** tag oficial + SHA declarado.
- **Saída:** ref isolada em `refs/elus-upstream/tags/vX`; `fetch.json`.
- **Onde roda:** `elus360-autosync.yml` / job `g02-inspect`.
- **Código:** `0`; `3` `tag_oficial_nao_preparada` ou `sha_esperado_divergente`.
- **Parada automática:** qualquer `3`. Tag anotada cujo objeto não resolve para commit também para aqui.
- **Gate humano:** nenhum — é prova mecânica, não homologação.

### E2 — Previsão de merge

- **Gatilho:** E1 concluída.
- **Entradas:** `HEAD`, tag preparada, `config/elus360-upstream-sync.json → conflict_policy`.
- **Saída:** `inspect.json` com `predicted_merge.clean`, `conflicts[].path/policies`, `counts`, `ancestry`.
- **Onde roda:** `elus360-upstream-sync.mjs inspect` em banco de objetos descartável.
- **Código:** `0` limpo; `2` conflito previsto/`repair_required`; `3` recusa de preflight.
- **Parada automática:** `3`.
- **Gate humano:** nenhum para `0`. Para `2`, **não** é parada: é entrada da etapa E3 (ver §3.5).

### E3 — Plano do candidato (novo, P5)

- **Gatilho:** E2 retornou `0` ou `2`.
- **Entradas:** `inspect.json`; `config/elus360-upgrade-target.json`; releases oficiais.
- **Saída:** `candidate-plan.json` — release, SHA, merge base, caminhos sobrepostos, conflitos previstos, política por caminho, migrations do delta, `verdict: proceed|blocked`, `blocked_reason`.
- **Onde roda:** script novo `scripts/elus360-candidate-plan.mjs`, **modo `--dry-run` por padrão**, sem push.
- **Código:** `0` plano emitido; `3` entrada inconsistente.
- **Parada automática:** `verdict: blocked` quando: **caminho em conflito sem `conflict_policy`** (textual *com* política não bloqueia); caminho de governança de IA/modelo comercial; DDL não aditiva fora do delta; `repair_required` não explicado.
- **Gate humano:** nenhum. O plano é insumo, não autorização.

### E4 — Montagem do candidato (novo, P6)

- **Gatilho:** E3 com `verdict: proceed`.
- **Entradas:** `candidate-plan.json`; política de conflito.
- **Saída:** branch `autosync/deskcommcrm-vX`, commit de proveniência, **draft PR** — inclusive quando `inspect` retornou `2`.
- **Onde roda:** `elus360-autosync.yml`.
- **Código:** `0` branch/PR criados ou já existentes; `3` sem permissão/estado inválido.
- **Parada automática:** só `blocked` de E3 e erro de push. Conflito textual **não** para a rodada.
- **Gate humano:** o draft é o pedido de revisão. Ninguém é acordado por conflito rotineiro.

Regra de montagem em conflito: **não** se empurra árvore com marcadores. Cria-se a branch a partir de `main`, grava-se o manifesto `config/elus360-<rel>-resolutions.json` com `status: "conflicts_pending"` e a lista prevista, e o PR explica que a resolução é assistida. O merge textual fica no branch de trabalho humano, não no PR automático.

### E5 — CI do candidato

- **Gatilho:** PR aberto/sincronizado.
- **Entradas:** diff do PR.
- **Saída:** checks; `ci.yml` escolhe `docs` ou `full` via `elus360-ci-scope.mjs`.
- **Onde roda:** workflows existentes (`ci`, `e2e`, `perf`, `elus360-*`).
- **Código:** conclusão dos checks.
- **Parada automática:** nenhuma parada nova — o PR fica vermelho e a rodada aguarda triagem.
- **Gate humano:** nenhum para rodar; o merge é gate humano (E7).

### E6 — Triagem de falha (novo, P3)

- **Gatilho:** qualquer check `failure`/`cancelled` no PR candidato.
- **Entradas:** nome do check, `head_sha`, `run_attempt`, conclusão, log recortado, `inspect.json`, lista de caminhos do overlay.
- **Saída:** `triage.json` — `label` (`overlay|upstream|flake|unknown`), `evidence`, `allowed_actions`, `forbidden_actions`, `owner`.
- **Onde roda:** `scripts/elus360-ci-triage.mjs`, offline, também chamável em `$GITHUB_STEP_SUMMARY` (P4).
- **Código:** `0` classificado com prova; `2` `unknown` (exige humano); `3` entrada inválida.
- **Parada automática:** `unknown` **para a correção automática**, não a rodada. `flake` sem prova é rebaixado a `unknown` pelo próprio script.
- **Gate humano:** confirmar `unknown` e autorizar waiver — sempre do Atlas.

### E7 — Merge e release

- **Gatilho:** PR `GREEN` + decisão do Atlas.
- **Entradas:** PR, checks, relatório de uma tela (§8).
- **Saída:** merge commit (nunca squash/rebase — a proveniência depende dos dois pais); release manual.
- **Onde roda:** GitHub, **Atlas**.
- **Código:** —.
- **Parada automática:** o pipeline **não** tem como mergear. Fim da automação.
- **Gate humano:** **este é o gate real.** O pipeline só entrega o dossiê.

### E8 — Schema

- **Gatilho:** release publicada + `workflow_dispatch` do Atlas.
- **Entradas:** `release`, `source_release`, `plan_sha256`, `authorization`, `backup_policy`.
- **Saída:** plano incremental, gate de contrato, reconciliação `--schema-only`.
- **Onde roda:** `elus360-portainer-upgrade.yml` (environment `elus360-production`).
- **Código:** `0`; `3` NO_GO.
- **Parada automática:** hash divergente, DDL não incremental, contrato divergente, backup não comprovado.
- **Gate humano:** `DEPLOY-ELUS360`, política de backup e dispensa — **Atlas**.

### E9 — Deploy

- **Gatilho:** schema OK + autorização.
- **Entradas:** mesmas + gate Portainer.
- **Saída:** 4 serviços atualizados; remoção de `CHUTES_API_KEY` quando prevista.
- **Onde roda:** `elus360-portainer-redeploy.py` + Remote-Ops-MCP.
- **Código:** `0`; `3` recusa.
- **Parada automática:** identidade Docker divergente, digest divergente, serviço unhealthy, pin inconsistente.
- **Gate humano:** **Atlas**.

### E10 — Heartbeat e deriva

- **Gatilho:** heartbeat do host (`--heartbeat`) + verificação agendada (§7).
- **Entradas:** `system_version.runtime_confirmation`, `/api/v1/system/version`, release oficial, SHA da `main`.
- **Saída:** `drift.json`; issue única `runtime-drift` quando diverge.
- **Onde roda:** host (observação) + workflow novo somente leitura (P7).
- **Código:** `0` convergente; `2` divergente.
- **Parada automática:** divergência **não** dispara update; apenas alerta.
- **Gate humano:** decidir o que fazer com a divergência.

### E11 — Relatório

- **Gatilho:** fim de qualquer rodada, inclusive bloqueada.
- **Saídas:** uma tela (§8) + `round-report.json`.
- **Onde roda:** `scripts/elus360-round-report.mjs` (P4), consumido por G02 e pelo vigia.
- **Código:** `0` emitido.
- **Parada automática:** nenhuma.
- **Gate humano:** leitura.

---

## 4. Máquina de estados

```mermaid
flowchart TD
  A[cron 09:23] --> B{release estável > integrada?}
  B -- não --> Z[up_to_date]
  B -- sim --> C[fetch-ref + inspect]
  C --> D[plano do candidato]
  D --> E{verdict}
  E -- blocked --> F[draft blocked + relatório PENDENTE]
  E -- proceed --> G[draft PR + CI]
  G --> H{CI}
  H -- verde --> I[gate humano: Atlas mergeia]
  H -- vermelho --> J[triagem: overlay/upstream/flake/unknown]
  J --> G
  I --> K[release + schema + deploy: Atlas]
  K --> L[heartbeat + vigia de deriva]
  L --> M[GREEN / RED / PENDENTE]
```

Estados: `up_to_date`, `planned`, `blocked_auto`, `blocked_human`, `draft_ci`, `ci_red`, `ready_for_merge`, `merged`, `released`, `schema_ok`, `deployed`, `green`, `red`.

**Regra de não-bloqueio (obrigatória):** o detector sempre parte de `integrated_upstream`. Uma rodada `blocked_human` na release X **não** altera o config e **não** impede X+1 de ser descoberta. Como o candidato é coalescido, X+1 já contém X; o PR de X é fechado como `blocked` (ou mantido draft) e o de X+1 assume. Se o motivo do bloqueio estiver no delta de X+1, X+1 nasce `blocked` com o mesmo motivo — sem repetir o trabalho de análise, porque o motivo é herdado do plano.

Anti-spam: no máximo **um** PR aberto por release; um comentário por mudança de estado, não por dia.

---

## 5. Classificação de falha de CI

Quatro rótulos. O quarto é o que evita mentira.

| Rótulo | Prova exigida | Ação permitida | Proibido |
|---|---|---|---|
| `overlay` | caminho presente em `main` e ausente no upstream, **ou** casa `conflict_policy.pattern`; diff do PR toca o caminho | corrigir a fonte ELUS | aceitar `theirs`, desativar teste |
| `upstream` | caminho/teste idêntico ao alvo (`git diff --quiet target -- path`) e não tocado pela resolução | portar correção oficial citando commit de origem | inventar correção local sem origem |
| `flake` | **mesmo SHA** + **mesmo runner** + passa em reexecução; **ou** o teste mede tempo absoluto/paralelismo (padrão detectável no código) | corrigir a causa (contagem relativa, isolamento) | "só reexecutar" como solução |
| `unknown` | nenhuma das provas acima | parar a correção e pedir decisão | rotular como flake, waiver silencioso |

Regras duras:

1. **Primeiro vermelho nunca é `flake`.** Reexecução só conta se o SHA for o mesmo e o resultado anterior estiver registrado.
2. **Gate de schema não se reexecuta** para herdar dispensa de backup. A dispensa vale na run original; retry é run nova e exige nova política.
3. `cancelled` não é `failure`: entra como `unknown` até haver conclusão.
4. Toda correção no PR leva um comentário de 3 linhas: rótulo, evidência, origem (commit oficial quando `upstream`).
5. `allowed_actions` de `unknown` é vazio. O script não "chuta" correção.

Sem humano: `overlay` e `upstream` seguem para correção; `flake` idem, mas com a causa; `unknown` **para** e espera o Atlas. Nenhum caminho fecha o PR sozinho.

---

## 6. Inventário do overlay — medido

### 6.1 Correção de método

A contagem anterior somava entradas de manifesto. Isso mistura duas coisas: **recorrência real** e **uma release grande de primeira absorção**.

- `config/elus360-g02-resolutions.json` é um **diagnóstico único** (30 caminhos), não uma release. Contá-lo como release infla qualquer caminho que ele tocou.
- `v1.152` foi a primeira absorção ampla (13 caminhos). Caminhos que aparecem só ali têm frequência 1 e não justificam refatoração.

Medição correta: **em quantas releases distintas** o caminho exigiu resolução, contando só manifestos de release (`v1152…v11640`).

### 6.2 Resultado (6 releases, 30 resoluções, 23 caminhos)

| Caminho | Releases | Estratégia | Leitura |
|---|---:|---|---|
| `supabase/baseline.sql` | **6/6** | `baseline_forward` | Estrutural, não conflito. Sempre recomposto. |
| `lib/i18n/dicionario.ts` | **2/6** | `exact_edits`, `materialized` | Bloco aditivo ELUS dentro de arquivo upstream. |
| `app/api/v1/ai/providers/route.ts` | **2/6** | `materialized`, `rpc_elus` | Conflito **semântico** (RPC transacional vs. update direto). |
| `app/(public)/login/page.tsx` | 1/6 | `materialized` | Wrapper já estável. |
| `.github/workflows/ci.yml` | 1/6 | `exact_edits` | Só em v1.152. |
| `hostgator-setup-kit/_common.sh` | 1/6 | `ours_edits` | Só em v1.152. |
| `hostgator-setup-kit/update.sh` | 1/6 | `ours_edits` | Só em v1.152. |
| `tests/shell/*` (3 arquivos) | 1/6 | `ours*` | Só em v1.152. |
| `components/inbox/InboxFilters.tsx` | 1/6 | `gate_hidratacao_elus` | v1.164.0: conflito **só de comentário**; gate já veio do upstream. |
| `tests/invariants/metricas-…`, `tests/unit/webchat-…` | 1/6 | `teste_flake_elus` | v1.164.0: correção de flake já aplicada. |
| demais 13 caminhos | 1/6 | vários | Absorção inicial; não reincidiram. |

Com `g02` incluído, nove caminhos aparecem com "2" e um com "3" — mas o segundo é sempre o diagnóstico, não uma release. **Não usar essa contagem para priorizar.**

### 6.3 KPI honesto

Duas métricas, medidas por release:

- **J** = caminhos que exigiram **julgamento humano** (semântico ou de governança).
- **M** = hunks editados à mão.

`baseline.sql` tem J=0 depois do gerador (é composição mecânica). Hoje ela domina a contagem de arquivos e esconde que o custo real caiu: v1.162.1 teve 1 resolução; v1.164.0 teve 5, das quais 2 eram testes de flake e 1 era comentário.

### 6.4 Tratamento, custo e risco

| Caminho | Tratamento | Custo | Risco | Fase |
|---|---|---|---|---|
| `baseline.sql` | Gerar o apêndice a partir das migrations forward; `--check` no CI; `--write` só com hash aprovado. O teste `apendice-do-baseline-nao-diverge-da-cadeia` já cobra paridade — o gerador é o outro lado dela. | Médio | **Alto** se `--write` entrar antes do `--check` ficar verde em 2 releases. DDL é o ativo mais caro de errar. | 2 |
| `providers/route.ts` | Extrair o guard ELUS para uma função de biblioteca + **um** adaptador; o RPC continua o único caminho de escrita. | Médio | **Médio-alto**: é produção e mexe em escrita de IA. Exige teste de equivalência (mesmas recusas, mesmo 500/503, mesmas chaves preservadas). | 3 |
| `dicionario.ts` | Compor o bloco ELUS a partir de arquivo próprio no `IdiomaProvider`, sem editar o dicionário upstream. | Alto | **Médio**: o guard de i18n varre `app/` e `components/`; composição em runtime pode escapar da catraca. Só com o guard ajustado no mesmo PR. | 3 |
| `login/page.tsx` | Wrapper fino; **não** refatorar agora. | Baixo | Baixo | — |
| `ci.yml`, `hostgator-setup-kit/*`, `tests/shell/*` | **Não investir.** Frequência 1. Refatorar custa mais que resolver de novo se voltar. | — | — | — |
| `InboxFilters.tsx` | Já resolvido: divergência de comentário removida, arquivo upstream. | — | — | feito |

**Meta revisada:** em duas rodadas, `J ≤ 1` por release e `baseline.sql` deixa de ser edição manual. O alvo "só baseline + providers" é alcançável, mas o caminho é `--check` → duas releases verdes → `--write`, não um PR grande.

**Critério de parada do próprio esforço:** se em 3 releases consecutivas `J ≤ 1` sem o gerador, o gerador deixa de ser prioridade — o custo de mantê-lo passa a ser maior que o de compor à mão.

---

## 7. Heartbeat e vigia de deriva

O que já existe e **não** será duplicado:

- o host envia `runtime_observation` com `published_release`, `services[].revision`, `healthy`, `pin`, digest;
- `/api/v1/system/version` devolve `current_version`, `identity`, `runtime_services`, `official_latest_version`, `update_available`, `compare_failed`, `agent_stale`, `agent_last_seen_at`;
- `--heartbeat` **nunca** faz update (o próprio script garante e documenta).

O que falta (P7), e só isso:

- **Gatilho:** cron diário, 30 min depois do autosync.
- **Entrada:** leitura de `system_version` com a credencial de serviço já usada pelo workflow de schema (environment `elus360-production`); release oficial e SHA da `main` via API pública.
- **Comparação (4 igualdades):** `published_release` == última release estável; `services[].revision` == SHA da tag; `pin` das 4 imagens == digest da release; `healthy` == true nos 4.
- **Saída:** `drift.json` + **uma** issue aberta/atualizada com etiqueta `runtime-drift`, contendo esperado vs. observado **por serviço**.
- **Fechamento:** quando as 4 igualdades voltam, a issue é fechada com o comentário de convergência.
- **Proibições explícitas:** não chama `POST /api/v1/system/agent` com intenção de update; não chama Portainer; não cria tag; não altera `system_version`. Permissões do workflow: `contents: read`, `issues: write`. Nada além.
- **Divergência de versão em runtime:** alerta, não update. Se `current_version` (git describe do host) divergir de `published_release`, isso é **esperado** durante um deploy e vira alerta só depois de `agent_stale` ou de 30 min — a régua já existe na rota e é reutilizada, não recriada.

---

## 8. Relatório de uma tela

Formato fixo, gerado por `scripts/elus360-round-report.mjs` a partir dos artefatos. Exemplo real do PR #79:

```text
ELUS360 v1.164.0 — GREEN
PR #79 · merge ab8ff109 · 65 checks (60 ok / 5 skip / 0 fail)
Overlay: 3 resolvidos · baseline (recomposto) · providers (RPC) · InboxFilters (comentário)
Migrations: 9772 9773 9774 9777 (aditivas, idempotentes) · contrato 35 tabelas
Plano: sha256 <hash> · gate de schema: OK em run nova
Release: v1.164.0 @ b89f331 → tag publicada · 4 imagens GHCR
Runtime: confirmado · 4/4 healthy · deriva: não
Pendências humanas: nenhuma
```

Regras de status:

| Status | Condição |
|---|---|
| `GREEN` | todos os checks concluídos sem falha, gate de schema OK, plano com hash aprovado, release publicada, runtime confirmado nas 4 igualdades |
| `RED` | falha não classificada, gate NO_GO, hash divergente, migration não aditiva, deriva de runtime, ou `unknown` pendente |
| `PENDENTE` | checks em execução/fila, merge não feito, release não publicada, ou gate humano aguardando |

Campos obrigatórios: release, PR, SHA de merge, contagem `ok/skip/fail`, caminhos do overlay com estratégia, migrations com classificação, hash do plano, tag e imagens, estado do runtime, pendências humanas nomeadas.

O relatório **não** decide nada. Ele resume o que já foi provado e nomeia o que falta.

---

## 9. O que NÃO automatizar

| Ponto | Por quê | Como o pipeline para sem travar a próxima rodada |
|---|---|---|
| **Merge** | é o gate de homologação | PR fica `ready_for_merge`; detector continua na release atual |
| **Release/tag** | publica imagem e dispara distribuição | release é `workflow_dispatch`; nada no pipeline cria tag |
| **Plano de schema e hash** | DDL em produção | `PENDENTE` com `plan_sha256` ausente; próxima release é descoberta normalmente |
| **Gate de schema / backup** | perda de dados é irreversível | NO_GO encerra **aquela** rodada; `integrated_upstream` não muda |
| **Dispensa de backup** | risco assumido pelo proprietário | só `DISPENSO-COMPROVACAO:<tag>` pelo Atlas, na run 1 |
| **Deploy Portainer** | mutação em produção | workflow manual + environment; pipeline nunca o invoca |
| **DDL destrutiva / migração de dados** | não é reversível por revert | plano `blocked`; release seguinte não herda a decisão |
| **Modelo comercial / governança de IA** | decisão de produto | `blocked_human` com motivo; delta seguinte avaliado por si |
| **Waiver de gate** | enfraquece garantia | `unknown` + decisão registrada; nunca automático |
| **Segredos** | rotação e escopo | fora do pipeline; documentado só por nome |
| **"Conflito semântico" em onboarding/governança** | exige leitura de intenção | `blocked_human`; conflito textual rotineiro segue |

Regra única que faz o não-bloqueio funcionar: **o estado de bloqueio pertence à rodada, não ao repositório.** Nada de "congelar o autosync". O config só muda no merge.

---

## 10. PRs de implementação — ordem de abertura

Ordem por risco crescente. P1–P4 estão liberados desde já (nenhum muda comportamento). P5 em diante só após o deploy v1.164.0 fechar GREEN em produção. P8 entra antes da release seguinte, depois desse GREEN; P9–P11 continuam um por vez.

| # | PR | Tipo | Toca produção? | Reversão |
|---|---|---|---|---|
| P1 | Proposta no repositório (`docs/elus360/pipeline-absorcao-continua.md`) | docs | não | apagar arquivo |
| P2 | `elus360-overlay-inventory.mjs` + teste | ferramenta | não | apagar 2 arquivos |
| P3 | `elus360-ci-triage.mjs` + teste (offline) | ferramenta | não | apagar 2 arquivos |
| P4 | `elus360-round-report.mjs` + resumo no `GITHUB_STEP_SUMMARY` do G02 | ferramenta/relatório | não | remover step |
| P5 | `elus360-candidate-plan.mjs` + modo `--dry-run` no autosync | workflow | não (não empurra) | flag default off |
| P6 | Autosync abre draft com conflito previsto | workflow | **sim** (cria branch/PR) | `open_on_conflict: false` |
| P7 | `elus360-runtime-drift.yml` (cron, leitura + issue) | workflow | não escreve no app | apagar workflow + etiqueta |
| P8 | `elus360-baseline-generate.py --check` no CI | ferramenta SQL | não (só compara) | remover step |
| P9 | `--write` plugado na resolução, com hash aprovado | SQL | **sim** | reverter PR; baseline volta ao blob |
| P10 | `providers/route.ts`: guard em lib + adaptador único | produção | **sim** | `git revert` (RPC mantido) |
| P11 | `dicionario.ts`: composição do bloco ELUS | produção | **sim** | `git revert` + guard no mesmo PR |

### Detalhe dos críticos

**P5 — plano do candidato.** Adiciona script puro e um step que roda com `--dry-run` e publica `candidate-plan.json` como artefato. Critério de pronto: para v1.164.0 (histórico), o plano reproduz os 3 caminhos e as 4 migrations; para uma release sem delta, emite `NO_SQL_DELTA`. Nenhum push.

**P6 — draft com conflito.** Duas chaves no `workflow_dispatch`: `open_on_conflict` (default `false`) e `release`. Com `false`, o comportamento é o de hoje. Só vira `true` depois de uma execução real em `false` provar que o plano e o manifesto `conflicts_pending` estão corretos. A branch nasce de `main` e **não** contém marcador de conflito. Critério de pronto: abrir draft para uma release com conflito previsto, com o corpo listando caminho→política, e CI rodando em `full`.

**P8 — baseline `--check`.** Gera o apêndice forward das migrations ELUS e compara bytes com `supabase/baseline.sql`. Sai `0` se igual, `3` se divergente, imprimindo o primeiro diff. Nenhuma escrita. Critério de pronto: verde em `main` atual. Se não ficar verde, o gerador está errado — e é melhor descobrir aqui.

**P9 — `--write`.** Só depois de P8 verde em duas releases. Exige `plan_sha256` aprovado, como o `schema-delta` já faz. Reversão: o PR é um único ponto no fluxo de resolução; revert devolve o baseline ao blob anterior.

**P10 — providers.** Teste de equivalência obrigatório: mesmas recusas (`grant`, MFA, conflito otimista), mesmos códigos (`503 configuracao_ia_indisponivel`, `500 save_failed`), mesmas chaves preservadas em `settings.llm`. Sem esse teste, não abre.

**P11 — dicionário.** O guard de i18n varre `app/` e `components/`; a composição precisa continuar dentro da catraca. Se não der para provar isso no mesmo PR, não abrir.

### O que **não** virou PR

- `ci.yml`, `hostgator-setup-kit/_common.sh`, `update.sh`, `tests/shell/*`: frequência 1. Refatorar é prejuízo.
- `login/page.tsx`: wrapper já estável.
- Qualquer coisa que crie update paralelo, cron de deploy, tag automática ou waiver.

---

## 11. Critérios de aceite e decisões registradas

Critérios aceitos pelo Atlas em 2026-12-21:

1. **Automação para em E7.** O pipeline entrega PR + relatório; merge, release, schema, deploy e waiver são humanos. (§3, §9)
2. **Conflito textual não para a rodada**; conflito semântico de governança para. (§3.4, §3.5)
3. **`flake` exige prova**; sem prova é `unknown` e espera. (§5)
4. **Bloqueio é da rodada, não do repositório** — X+1 é descoberta mesmo com X parada. (§4)
5. **Overlay só se mexe onde há recorrência**: `baseline` (gerado) e `providers` (adaptador). O resto não. (§6)
6. **Heartbeat alerta, não atualiza.** (§7)
7. **Ordem P1→P11**, com P1–P4 liberados agora e P5+ após v1.164.0 GREEN em produção. (§10)

As três perguntas abertas da revisão anterior foram respondidas em §0.1 e não bloqueiam mais P5–P8.

---

## 12. Riscos e o que os contém

| Risco | Contenção |
|---|---|
| Draft automático virar ruído | um PR por release; corpo fixo; CI `full`; sem auto-merge |
| Triagem "explicar" falha real | `unknown` é o default; `flake` exige SHA + runner + prova |
| Gerador de baseline divergir em silêncio | `--check` no CI antes de qualquer `--write`; hash aprovado |
| Vigia com credencial demais | leitura de uma tabela + issues; `contents: read`; sem POST de update |
| Refatoração de produção quebrar escrita de IA | P10 por último, com teste de equivalência de recusas e códigos |
| Release bloqueada parecer "parada geral" | relatório nomeia a pendência e a próxima release segue sendo descoberta |

---

## 13. Fechamento

O pipeline não substitui o Atlas em nada que importa: ele reduz o trabalho **antes** do gate a algo mecânico e verificável, e mantém o gate exatamente onde está. O que muda de fato é pouco e é mensurável: conflito textual deixa de acordar alguém, `flake` deixa de ser desculpa, e `baseline.sql` deixa de ser editado à mão — nessa ordem.
