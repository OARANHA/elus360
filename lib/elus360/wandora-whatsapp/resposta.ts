import { fail } from "@/lib/api/wrappers";
import { SessaoWhatsappError } from "@/lib/channels/wandora-whatsapp/sessao";

export function respostaDeErroDaSessao(error: unknown, requestId: string): Response {
  if (error instanceof SessaoWhatsappError) {
    return fail(error.code, error.message, error.httpStatus, {
      requestId,
      ...(error.details !== undefined ? { details: error.details } : {}),
    });
  }
  return fail("internal_error", "Não foi possível concluir a operação.", 500, { requestId });
}
