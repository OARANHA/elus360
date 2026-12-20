# ELUS360 — IA incluída OpenAI-compatível pré-configurada

A IA incluída é um provedor OpenAI-compatível qualquer, pré-configurado pela
instalação e oculto para o cliente: ele nasce com a IA ativa no onboarding,
sem ver nem mexer em qual fornecedor/modelo está por trás. Trocar de
fornecedor é trocar configuração do servidor, não código.

## Configuração (servidor, nunca no Git)

As três variáveis juntas ativam; faltando qualquer uma, a IA incluída não
ativa e o onboarding segue o fluxo original:

- `ELUS_INCLUDED_AI_BASE_URL` — endpoint OpenAI-compatível (ex.: gateway ou
  fornecedor com API compatível), endereço público HTTPS em produção.
- `ELUS_INCLUDED_AI_API_KEY` — chave central da instalação. Definir no app e
  no worker. Nunca como `OPENAI_API_KEY`: isso enviaria a chave ao endpoint
  da OpenAI.
- `ELUS_INCLUDED_AI_MODEL` — id do modelo com suporte a ferramentas, escolhido
  e testado pela plataforma. Não há catálogo sincronizado para ele.

## Como funciona

- No aceite de boas-vindas do primeiro onboarding, grava-se o par
  (`custom`, modelo configurado) em `organizations.settings.llm` juntos.
- Sem credencial da organização, o runtime resolve chave+endereço da
  configuração da instalação. Credencial BYOK da organização vence sempre e
  nunca é sobrescrita.
- O agente padrão publica com o modelo configurado, sem depender de linha em
  `ai_models`.
- A governança de IA (`lib/elus360/ai-managed/`, fail-closed) continua
  valendo: sem permissão concedida, o tenant não altera provedor, modelo,
  credenciais nem endpoint. Liberar provedor próprio é exceção Enterprise.
- O molde de IA não copia a IA incluída (binding `custom` com endpoint não é
  copiável); empresas novas a recebem pela ativação no onboarding.

## Cuidados

- Provar o endpoint escolhido com o agente real (tool calling e streaming)
  antes de receber clientes: "OpenAI-compatível" no papel nem sempre é
  compatível na prática.
- Custo e rate limit da chave central são da instalação: usar tetos por
  organização (`ai_budgets`) e monitorar consumo.
- Embeddings do RAG e transcrição de áudio são caminhos separados e não são
  resolvidos por esta configuração.
