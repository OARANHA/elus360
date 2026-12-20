import { describe, expect, it } from "vitest";

import {
  deveOferecerIaIncluida,
  lerConfiguracaoIaIncluida,
  textoIaIncluida,
} from "./ia-incluida";

const COMPLETA = {
  ELUS_INCLUDED_AI_BASE_URL: "https://gateway.exemplo/v1",
  ELUS_INCLUDED_AI_API_KEY: "chave-ficticia",
  ELUS_INCLUDED_AI_MODEL: "modelo-incluido",
};

describe("IA incluída ELUS360 (OpenAI-compatível pré-configurada)", () => {
  it("só ativa com as três variáveis juntas", () => {
    expect(lerConfiguracaoIaIncluida(COMPLETA)).toEqual({
      baseUrl: COMPLETA.ELUS_INCLUDED_AI_BASE_URL,
      apiKey: COMPLETA.ELUS_INCLUDED_AI_API_KEY,
      modelo: COMPLETA.ELUS_INCLUDED_AI_MODEL,
    });
    expect(lerConfiguracaoIaIncluida({ ...COMPLETA, ELUS_INCLUDED_AI_BASE_URL: "" })).toBeNull();
    expect(lerConfiguracaoIaIncluida({ ...COMPLETA, ELUS_INCLUDED_AI_API_KEY: "  " })).toBeNull();
    expect(lerConfiguracaoIaIncluida({ ...COMPLETA, ELUS_INCLUDED_AI_MODEL: undefined })).toBeNull();
    expect(lerConfiguracaoIaIncluida({})).toBeNull();
  });

  it("oferece só no primeiro onboarding, sem BYOK e sem escolha prévia", () => {
    const base = {
      ambiente: COMPLETA,
      provedorAtual: "anthropic",
      onboardingConcluido: false,
      boasVindasAceitas: false,
      credencialDaOrganizacao: false,
    };
    expect(deveOferecerIaIncluida(base)).toBe(true);
    expect(deveOferecerIaIncluida({ ...base, credencialDaOrganizacao: true })).toBe(false);
    expect(deveOferecerIaIncluida({ ...base, boasVindasAceitas: true })).toBe(false);
    expect(deveOferecerIaIncluida({ ...base, onboardingConcluido: true })).toBe(false);
    expect(deveOferecerIaIncluida({ ...base, provedorAtual: "openai" })).toBe(false);
  });

  it("o rótulo não nomeia fornecedor nem modelo", () => {
    const texto = textoIaIncluida("modelo_disponivel", "pt-BR");
    expect(texto).toContain("IA ELUS360 incluída");
    expect(texto).not.toContain(COMPLETA.ELUS_INCLUDED_AI_MODEL);
  });
});
