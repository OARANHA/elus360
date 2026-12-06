# ELUS Upstream Sync — continuidade sem perder o overlay

> **Escopo:** preparar, inspecionar e integrar releases oficiais do DeskcommCRM no fork `OARANHA/elus360`. Nada aqui autoriza auto-merge, migration em produção, publicação de release ou deploy. A publicação de releases ELUS continua exclusivamente no fluxo manual do repositório.

## O defeito que esta estratégia corrige

O ELUS360 é derivado do DeskcommCRM, mas as integrações até a v1.108.x foram feitas por **composição/overlay de arquivos**, não por um merge Git que preservasse o upstream como pai. Consequência medida: mesmo depois de a árvore ELUS já conter a v1.108.0, o Git ainda usava a v1.94.0 como base comum e reinterpretava código upstream já integrado como divergência própria.

Havia ainda uma colisão de namespace: tags ELUS como `v1.102.0` e `v1.108.0` não são os mesmos objetos das tags oficiais homônimas do DeskcommCRM. Por isso o upstream nunca é buscado para `refs/tags/` neste fluxo.

A correção estrutural tem três partes:

1. **Refs isoladas:** releases oficiais vivem em `refs/elus-upstream/tags/vX.Y.Z`.
2. **Proveniência registrada:** um merge `-s ours` torna o commit oficial já integrado pai da história ELUS **sem alterar nenhum arquivo**.
3. **Inspeção antes do merge:** `scripts/elus360-upstream-sync.mjs` mede overlay, sobreposição e conflitos reais com `git merge-tree`, sem tocar worktree, índice ou banco.

## 0. Fontes e limites

- Upstream oficial: `https://github.com/melgarafael/DeskcommCRM`.
- Fork: `https://github.com/OARANHA/elus360`.
- Use release/tag publicada e SHA completo conferidos no GitHub. Nunca use `upstream/main` móvel como entrada de release.
- O analisador prevê conflito **textual** do Git. Ele não prova compatibilidade semântica, TypeScript, RLS, migration, runtime, autorização, Chutes, instalador ou experiência de usuário.
- O arquivo `config/elus360-upstream-sync.json` é a fonte versionada da proveniência e das políticas de resolução por área.

## 1. Preparar refs oficiais sem colidir com tags ELUS

No clone de desenvolvimento, limpo e fora da produção:

```bash
git remote add upstream https://github.com/melgarafael/DeskcommCRM.git 2>/dev/null || true
node scripts/elus360-upstream-sync.mjs fetch-ref \
  --release v1.137.0 \
  --expected-sha 09c81836aa343507c7018544730660bd82515a6e
```

O comando grava somente a ref isolada:

```text
refs/elus-upstream/tags/v1.137.0
```

O `--expected-sha` é obrigatório e deve ser o commit completo da release publicado e conferido independentemente no GitHub oficial. Ausência ou SHA malformado falha antes do fetch. Ele não sobrescreve `refs/tags/v1.137.0`, não faz checkout e não inicia merge. `--refmap=` impede que um refspec forçado configurado no remoto regrave tags ELUS durante a busca. Se o SHA não for o informado, a ref temporária é descartada e qualquer ref já existente é preservada.

## 2. Proveniência: o merge que não muda arquivos

A base semanticamente integrada na ELUS360 v1.108.4 é DeskcommCRM v1.108.0:

```text
0b60c5abaace17922ae645399a6a6183a5f5c357
```

O registro de proveniência já está nesta branch como merge commit cujo primeiro pai é a main ELUS e cujo segundo pai é esse commit upstream. A árvore antes e depois é idêntica. Para reproduzir a verificação:

```bash
git show --no-patch --format='%H%n%P' \
  79db504ae88567440d186335e11cffd78a637e6d
git merge-base --is-ancestor \
  0b60c5abaace17922ae645399a6a6183a5f5c357 HEAD && echo proveniencia-ok
```

Se for necessário reconstruir esse passo em outra branch limpa derivada da mesma main, a forma é:

```bash
node scripts/elus360-upstream-sync.mjs fetch-ref \
  --release v1.108.0 \
  --expected-sha 0b60c5abaace17922ae645399a6a6183a5f5c357

git merge -s ours -m \
  'chore(elus360): registrar proveniencia upstream v1.108.0' \
  refs/elus-upstream/tags/v1.108.0

# obrigatório: a árvore não pode mudar
test "$(git rev-parse HEAD^{tree})" = "$(git rev-parse HEAD^1^{tree})"
```

**Nunca integrar essa branch por squash ou rebase.** Squash/rebase regrava a história e descarta o segundo pai upstream; o problema volta. Use **merge commit**. O Gate 1 verifica o ancestral declarado, o fork de referência e sua árvore na candidata e em pushes de `main`, inclusive após a integração. O check pós-merge detecta perda de ancestralidade, mas não impede por si só a escolha incorreta do método de merge. Uma nova release integrada deve atualizar a proveniência declarada após a validação de conteúdo; o check não substitui essa validação.

## 3. Medir antes de integrar

```bash
node scripts/elus360-upstream-sync.mjs inspect --target v1.137.0
```

Códigos:

| Código | Significado | Ação |
| --- | --- | --- |
| 0 | proveniência presente, merge textual limpo e nenhum caminho upstream coberto pelas políticas | seguir para branch de upgrade e gates; não é aprovação semântica |
| 2 | proveniência pendente, conflito previsto ou revisão de contrato requerida | revisar conflitos e contratos listados antes de homologar |
| 3 | pré-condição recusada | corrigir remoto, ref, versão ou configuração |

O JSON informa:

- `base`: release upstream já integrada e se ela veio da ancestralidade real ou só da declaração. Em clone novo sem a ref isolada local, `release` pode ser `null`; nesse caso `commit` + `source=git_merge_base_without_local_release_ref` são a prova da base integrada;
- `counts.elus_overlay_paths`: arquivos que diferem da base upstream;
- `counts.upstream_delta_paths`: arquivos alterados pela nova release;
- `counts.overlapping_paths`: arquivos tocados pelos dois lados;
- `counts.automatically_merged_overlay_paths`: sobreposições que o Git resolve sozinho;
- `predicted_merge.conflicts`: conflitos textuais reais previstos, com política de resolução quando houver.
- `contract_review.paths`: caminhos de TODO o delta upstream cobertos pelas políticas, inclusive adições e alterações sem sobreposição ou conflito. Cada entrada informa a política e se houve sobreposição/conflito. `counts.contract_review_paths` mede a fila, não a quantidade de defeitos. Caminhos não classificados não estão aprovados automaticamente.

A previsão usa object directory descartável. Ela não inicia merge e não deixa marcadores no checkout.

## 4. Integrar uma release nova

Depois de conferir release publicada, SHA e relatório:

```bash
git switch main
git pull --ff-only
git switch -c upgrade/deskcommcrm-v1.137.0
git merge --no-ff refs/elus-upstream/tags/v1.137.0
```

Resolver os conflitos textuais reais e revisar também os contratos indicados em `contract_review`. Uma rota ou serviço novo pode contornar a governança sem tocar arquivos do overlay. A lista inicial esperada não deve ser adivinhada: rode `inspect` no HEAD atual. Em seguida:

1. conferir cada política em `config/elus360-upstream-sync.json`;
2. recompor `supabase/baseline.sql` conforme a política SQL — nunca escolher `ours` ou `theirs` inteiro;
3. portar correções upstream do `hostgator-setup-kit` sem perder proveniência ELUS, namespace de imagens, preflight OCI e proibição de build implícito;
4. portar a política de IA gerenciada para a arquitetura upstream vigente, sem reintroduzir escrita não transacional nem contorno de grant;
5. rodar gates dirigidos do overlay ELUS; não revalidar rotineiramente o produto upstream inteiro;
6. abrir PR de integração, sem auto-merge e sem deploy.

## 5. Políticas permanentes de conflito e revisão de contratos

A versão executável está em `config/elus360-upstream-sync.json`. Resumo:

| Área | Política |
| --- | --- |
| `supabase/baseline.sql` | baseline oficial da release + migrations ELUS forward antes da varredura final de `anon`; validar em banco descartável |
| `hostgator-setup-kit/` | correções operacionais upstream + proveniência/imagens/preflight ELUS |
| `.github/workflows/` | estrutura upstream + runner público/gates ELUS explicitamente revisados |
| `lib/i18n/dicionario.ts` | dicionário upstream + bloco aditivo ELUS |
| `docker-compose*.yml` | serviços upstream + imagens/namespace ELUS e sem build implícito |
| `app/api/v1/ai/agents/` | API upstream + escrita transacional/governança ELUS |
| `app/app/ai/agents/` | UX upstream + controles de IA gerenciada ELUS |
| `tests/shell/` | dublês upstream atuais + asserções ELUS de distribuição |

Se uma nova release criar conflito fora dessas áreas, classifique primeiro: é funcionalidade ELUS real ou apenas arquivo upstream que o fork não deveria ter alterado? A resposta entra na política antes da próxima integração.

## 6. Banco, migrations e produção

A sincronização de código **não** é autorização para schema:

- não aplicar `baseline.sql` em banco existente como se fosse migration;
- não editar migration já publicada;
- migration ELUS nova segue a tripla obrigatória do repositório: arquivo versionado, cabeçalho `-- manifest:` e apêndice idempotente no baseline;
- upgrade com dados exige ensaio descartável e gate de restore/rollback;
- produção somente depois de release ELUS publicada, imagens verificadas e autorização explícita do proprietário.

## 7. Relação com o Gate 1 antigo

`scripts/elus-upstream-prepare.mjs` continua útil para comparar duas releases upstream e classificar a superfície alterada. Ele não mede o overlay ELUS nem a ancestralidade do fork. Para continuidade do fork, use `scripts/elus360-upstream-sync.mjs`.

## Referências

- [Configuração executável de proveniência e políticas](../../config/elus360-upstream-sync.json)
- [Contrato da camada ELUS](./extension-contract.md)
- [Atualizador original](../../hostgator-setup-kit/update.sh)
- [Origem oficial](https://github.com/melgarafael/DeskcommCRM)
