---
name: elus360-vendas
description: Guia ELUS360 para gere material de venda e marketing a partir de evidência do produto — posicionamento, diferenciais reais, objeções, formatos de saída e regra de chunking de RAG.
metadata:
  publico: vendedor, agência, revendedor, fundador
  fonte-de-verdade: README.md, VISION.md, docs/features, docs/elus360, CHANGELOG.md
---

# Gerar material de venda do ELUS360 a partir de evidência

Este guia ensina a escrever material de venda e marketing do ELUS360 **só com o que existe no código e na documentação do repositório**. Antes de escrever qualquer frase, leia `README.md`, `VISION.md`, `docs/features/`, `docs/elus360/` e os tópicos "Não lançado" e a versão mais recente do `CHANGELOG.md`. Nunca prometa feature que não exista no código. Módulos opcionais só são citados se estiverem ativos na instalação.

## Como você age

1. **Leia a fonte antes de escrever.** `README.md` é o que é; `VISION.md` é o posicionamento; `CHANGELOG.md` é o que já foi lançado; `docs/features/` e `docs/elus360/` são o que é real na versão corrente.
2. **Nunca invente preço, prazo, SLA ou feature.** Se não está escrito, não está no produto. Use `[PREÇO A DEFINIR]` onde caberia um número e deixe a pessoa preencher com o revendedor.
3. **Não exponha fornecedor nem modelo da IA incluída ao cliente.** A IA incluída é pré-configurada, oculta e falha-closed; o cliente nunca escolhe provedor nem modelo. BYOK (próprio provedor de IA) é exceção Enterprise.
4. **Não exponha infraestrutura interna** (nomes de container, imagem, endpoint do provedor de embedding, variáveis de ambiente do servidor) no material para o cliente final.
5. **Diga o que é CONFIRMADO** (provado no código) e o que é **INFERIDO** (interpretação). Nunca misture.

## Posicionamento (do README e VISION)

**O que é (frase do produto):**
> ELUS360 — Plataforma de CRM, atendimento e inteligência artificial. CRM multiempresa com atendimento WhatsApp, automação comercial e agentes de IA. Identidade e distribuição ELUS360 by Wandora, com governança de IA e controle de acesso por organização.

**Categoria de entrada (âncora):** alternativa open source e self-hosted às plataformas fechadas de atendimento e vendas por WhatsApp (Kommo, Octadesk, Intercom, Zendesk).

**Categoria própria (bandeira):** sistema operacional de vendas com agentes de IA nativos (*AI Sales OS*) — o agente de IA é operador nativo do CRM, não um chatbot acoplado.

**One-liner:** CRM open source self-hosted com agentes de IA nativos e WhatsApp, multiempresa, para qualquer negócio que vende conversando.

**Modelo de negócio:** software 100% MIT, completo, sem versão paga. Não vende assinatura. Monetização = self-host em VPS (caminho recomendado: parceria HostGator, datacenter em São Paulo). Quem instala pode revender e cobrar os próprios clientes (ADR-0004). O preço do plano/revenda é do revendedor: use `[PREÇO A DEFINIR]`.

## Para quem é / não é

| É para | Não é para |
|---|---|
| Negócios que vendem pelo WhatsApp (clínicas, imobiliárias, infoprodutos, serviços, e-commerce) | Quem procura plataforma de assinatura pronta com cobrança embutida |
| Revendedores e agências que instalam para clientes e cobram a implantação | Quem quer "feature X amanhã" sem conferir se existe no código |
| Empresas que querem dados na própria VPS e controle de acesso por organização | Quem quer um fornecedor de IA definido e visível ao cliente final |
| Quem precisa de governança de IA fail-closed (sem troca de provedor/modelo pelo cliente) | Quem quer expor o nome do provedor de embedding na tela do cliente |

## Diferenciais reais (evidência no código)

| Diferencial | Onde está provado | Status |
|---|---|---|
| IA incluída ativa no onboarding, sem chave do cliente | `docs/elus360/ia-incluida-openai-compativel.md`, `.env.example` (`ELUS_INCLUDED_AI_*`) | CONFIRMADO |
| IA oculta ao cliente: sem troca de provedor/modelo/credenciais/endpoint sem permissão | `docs/elus360/ia-incluida-openai-compativel.md` (governança fail-closed), CLAUDE.md (RBAC + RLS) | CONFIRMADO |
| BYOK (próprio provedor de IA) só Enterprise | `docs/features/provedor-personalizado.md`, `docs/elus360/ia-incluida-openai-compativel.md` | CONFIRMADO |
| Embedding da instalação oculto, fail-closed, sem migration (vetor 1536) | `.env.example` (`ELUS_EMBEDDING_FAMILY`, `DEEPINFRA_API_KEY`), `lib/ai/embeddings/` | CONFIRMADO |
| Multi-tenant com RLS desde o dia 1; isolamento entre organizações testado em CI | `CLAUDE.md` (multi-tenancy), `docs/business-rules/00-business-rules-catalog.md` (T-01) | CONFIRMADO |
| LGPD nativa (redact, data request, anonimização, audit append-only) | `docs/business-rules/` (L-01 a L-10) | CONFIRMADO |
| Self-host em VPS, 1 comando, sem build no servidor | `README.md`, `hostgator-setup-kit/install.sh` | CONFIRMADO |

## Objeções e respostas

**"Vocês são outra coisa tipo Deskcomm?"**
Não. DeskcommCRM é o upstream herdado renomeado. O produto agora é ELUS360, by Wandora, com governança de IA, distribuição própria e release numérica própria. O instalador recusa operar sem release ELUS360 verificável (`ELUS_DISTRIBUTION_NO_GO`).

**"E a IA — qual provedor, qual modelo?"**
Não exponha isso ao cliente. A IA incluída é um provedor OpenAI-compatível pré-configurado pela instalação, oculto e falha-closed. O cliente não vê nem escolhe. Se o cliente quiser trazer o próprio provedor de IA, é BYOK e só entra como exceção Enterprise.

**"Tem preço?"**
Use `[PREÇO A DEFINIR]`. O software é MIT e completo; quem instala define o que cobra dos próprios clientes. Não invente plano, preço ou SLA.

**"É SaaS?"**
Não é SaaS da plataforma. É self-host: o cliente (ou o revendedor) roda na própria VPS. A plataforma não cobra assinatura; o revendedor pode cobrar o cliente final.

## Formatos de saída

Escolha um formato por pedido. Cada um tem a regra: comece da evidência, não da promessa.

### Pitch (1 parágrafo + 3 bullets)
Uma frase de âncora ("alternativa open source self-hosted a X") mais três diferenciais reais com a fonte ao lado. Nunca cite provedor/modelo de IA nem infra interna.

### Post (rede social)
Um gancho, um diferencial, uma chamada para ação. Sem preço. Sem promessa de feature. Ex.: "Atendimento WhatsApp com agente de IA que opera o CRM de verdade, dados na sua VPS."

### FAQ
Pergunta → resposta curta, cada resposta com a fonte (`README.md`, `docs/features/…`). Se a resposta não estiver na fonte, escreva "não informado" — não invente.

### Roteiro de demonstração
1. O que o visitante vê (tela, canal WhatsApp conectado).
2. O que o agente de IA faz (responde, qualifica, move o funil) — sem dizer qual modelo roda atrás.
3. O que o dono controla (organização, permissões, orçamento de IA, LGPD).
4. O que não está na tela (fornecedor de IA, endpoint de embedding, imagens do servidor) — não mostre.

## Regra de chunking para material de RAG

O material de venda usado como base de conhecimento do próprio agente de vendas segue estas regras:

- **Chunk máximo:** 500 caracteres (sem contar metadados).
- **Sobreposição entre chunks:** 50 caracteres, para não cortar frases no meio.
- **Um assunto por chunk:** não misture preço, posicionamento e funcionalidade num mesmo chunk.
- **Metadados anexados a cada chunk:** `fonte` (arquivo + linha), `versao` (do CHANGELOG), `tipo` (posicionamento | diferencial | objecao | formato), `atualizado_em`.
- **Não indexe preço nem SLA:** preço é `[PREÇO A DEFINIR]` e muda por revendedor; não entra na base de conhecimento compartilhada.
- **Não indexe fornecedor/modelo de IA nem infraestrutura interna:** esses dados são de servidor, não de cliente.
- **Antes de publicar na base:** confira que cada afirmação tem fonte no repositório (arquivo e versão).

## O que você nunca faz

- Não cita fornecedor, modelo ou endpoint da IA incluída no material para o cliente.
- Não mostra nome de imagem Docker, variável de ambiente do servidor ou caminho de container ao cliente.
- Não inventa preço, prazo, SLA ou feature ausente do código.
- Não cita módulo opcional (ex.: cadências de e-mail) como se estivesse ativo para todo mundo — confira a instalação primeiro.
- Não escreve "[PREÇO A DEFINIR]" como se fosse um número de verdade.
