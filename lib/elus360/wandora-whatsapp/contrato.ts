import { z } from "zod";

import { fail } from "@/lib/api/wrappers";
import { MENSAGEM_DA_RECUSA_DO_MODULO, MODULO_NAO_ENTRA_AQUI } from "@/lib/auth/modulo-autorizado";
import {
  McpAuthError,
  validateBearerToken,
  type McpAuthResult,
} from "@/lib/mcp/auth";

/** Escopo de máquina da integração de onboarding do Wandora. */
export const ESCOPO_WANDORA_WHATSAPP = "integration:wandora";

/** Versão do aviso de risco aceita pelo cliente do Wandora no passo 3. */
export const VERSAO_DO_RISCO_DO_QR_WANDORA = "qr-ban-risk-v1";

const corpoDeInicioSchema = z
  .object({
    risk_acknowledged: z.literal(true),
    risk_text_version: z.literal(VERSAO_DO_RISCO_DO_QR_WANDORA),
    risk_acknowledged_by: z
      .object({
        provider: z.literal("wandora"),
        user_id: z.string().uuid(),
        role: z.enum(["owner", "admin"]),
      })
      .strict(),
  })
  .strict();

export type CorpoDeInicioDeSessao = z.infer<typeof corpoDeInicioSchema>;
export type IdentidadeQueAceitou = CorpoDeInicioDeSessao["risk_acknowledged_by"];

export function interpretarCorpoDeInicio(raw: unknown): CorpoDeInicioDeSessao | null {
  const parsed = corpoDeInicioSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export type AutenticacaoWandora =
  | {
      ok: true;
      organizationId: string;
      apiTokenId: string;
      scopes: string[];
    }
  | { ok: false; response: Response };

/**
 * Autentica EXCLUSIVAMENTE o token de serviço com o escopo da integração.
 * Sessão de navegador, token de módulo e token de agente não passam: a rota é
 * de máquina, e a organização vem da linha do token — nunca de path ou corpo.
 */
export async function autenticarTokenWandora(
  req: Request,
  requestId: string,
): Promise<AutenticacaoWandora> {
  let auth: McpAuthResult;
  try {
    auth = await validateBearerToken(req.headers.get("authorization"), { requestId });
  } catch (error) {
    if (error instanceof McpAuthError) {
      const status = error.httpStatus;
      const code =
        error.codigo ??
        (status === 401
          ? "unauthenticated"
          : status === 403
            ? "forbidden"
            : status === 429
              ? "rate_limited"
              : "internal_error");
      return { ok: false, response: fail(code, error.message, status, { requestId }) };
    }
    return {
      ok: false,
      response: fail("internal_error", "Não foi possível validar o acesso agora.", 500, {
        requestId,
      }),
    };
  }

  if (auth.actor.type === "module") {
    return {
      ok: false,
      response: fail(
        MODULO_NAO_ENTRA_AQUI,
        MENSAGEM_DA_RECUSA_DO_MODULO[MODULO_NAO_ENTRA_AQUI],
        403,
        { requestId },
      ),
    };
  }
  if (auth.actor.type !== "api_token") {
    return {
      ok: false,
      response: fail(
        "forbidden",
        "A rota exige um token de serviço da integração.",
        403,
        { requestId },
      ),
    };
  }
  if (!auth.scopes.includes(ESCOPO_WANDORA_WHATSAPP)) {
    return {
      ok: false,
      response: fail(
        "forbidden_scope",
        `Token sem o escopo ${ESCOPO_WANDORA_WHATSAPP}.`,
        403,
        { requestId },
      ),
    };
  }

  return {
    ok: true,
    organizationId: auth.organizationId,
    apiTokenId: auth.apiTokenId,
    scopes: auth.scopes,
  };
}
