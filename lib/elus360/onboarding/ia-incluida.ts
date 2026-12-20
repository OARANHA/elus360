/**
 * Extensão ELUS360: IA incluída no PRIMEIRO acesso.
 *
 * A instalação pode pré-configurar um provedor OpenAI-compatível qualquer
 * (o provedor genérico `custom` do DeskcommCRM) com três variáveis de
 * servidor: ELUS_INCLUDED_AI_BASE_URL, ELUS_INCLUDED_AI_API_KEY e
 * ELUS_INCLUDED_AI_MODEL. Com as três presentes, o aceite de boas-vindas
 * grava o par (custom, modelo configurado) e o cliente nasce com a IA
 * ativa — sem ver qual fornecedor/modelo é. Sem qualquer uma das três, a
 * IA incluída simplesmente não ativa e o onboarding segue o fluxo original.
 *
 * Este módulo é regra pura: não altera banco, não lê segredo para a tela e
 * nunca sobrescreve escolha/BYOK do cliente.
 */
import type { Idioma } from "@/lib/i18n/idiomas";
import type { FonteDeAmbiente } from "@/lib/instalacao/ambiente";

export interface ConfiguracaoIaIncluida {
  baseUrl: string;
  apiKey: string;
  modelo: string;
}

/** As três variáveis juntas, ou nada: configuração parcial não ativa. */
export function lerConfiguracaoIaIncluida(
  ambiente: FonteDeAmbiente,
): ConfiguracaoIaIncluida | null {
  const baseUrl = ambiente.ELUS_INCLUDED_AI_BASE_URL?.trim() ?? "";
  const apiKey = ambiente.ELUS_INCLUDED_AI_API_KEY?.trim() ?? "";
  const modelo = ambiente.ELUS_INCLUDED_AI_MODEL?.trim() ?? "";
  if (!baseUrl || !apiKey || !modelo) return null;
  return { baseUrl, apiKey, modelo };
}

export type EstadoIaIncluida = "modelo_disponivel" | "configuracao_pendente";

export interface ContextoOfertaIaIncluida {
  ambiente: FonteDeAmbiente;
  provedorAtual: string;
  onboardingConcluido: boolean;
  boasVindasAceitas: boolean;
  credencialDaOrganizacao: boolean;
}

/**
 * Não oferecer uma troca implícita quando o cliente já fez sua escolha.
 * O padrão provisório Anthropic do trigger e um padrão `custom` já gravado
 * são os únicos estados em que a oferta faz sentido.
 */
export function deveOferecerIaIncluida(ctx: ContextoOfertaIaIncluida): boolean {
  if (!lerConfiguracaoIaIncluida(ctx.ambiente)) return false;
  if (ctx.onboardingConcluido || ctx.boasVindasAceitas || ctx.credencialDaOrganizacao) return false;
  return ctx.provedorAtual === "anthropic" || ctx.provedorAtual === "custom";
}

export function estadoIaIncluida(configurada: boolean): EstadoIaIncluida {
  return configurada ? "modelo_disponivel" : "configuracao_pendente";
}

/** Rótulo sem nome de fornecedor: a IA incluída é da plataforma, não do gateway. */
export function textoIaIncluida(estado: EstadoIaIncluida, idioma: Idioma): string {
  if (idioma === "en") {
    return estado === "modelo_disponivel"
      ? "ELUS360 AI included — available to activate when you continue"
      : "ELUS360 AI included — platform configuration pending";
  }
  if (idioma === "es") {
    return estado === "modelo_disponivel"
      ? "IA ELUS360 incluida — disponible para activar al continuar"
      : "IA ELUS360 incluida — configuración de la plataforma pendiente";
  }
  return estado === "modelo_disponivel"
    ? "IA ELUS360 incluída — disponível para ativar ao continuar"
    : "IA ELUS360 incluída — configuração da plataforma pendente";
}
