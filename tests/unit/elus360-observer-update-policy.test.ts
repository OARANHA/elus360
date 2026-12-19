import { describe, expect, it } from "vitest";
import { avaliarElegibilidade } from "@/lib/system/pedido-de-atualizacao";
import { confirmedRuntime } from "../helpers/runtime-confirmation";

describe("ELUS360 observer-only update eligibility", () => {
  const now = new Date("2026-12-19T12:00:00Z");
  for (const collectedAt of [now.toISOString(), "2026-12-18T12:00:00Z"]) {
    for (const exigeVersaoNova of [true, false]) {
      it(`blocks observer at ${collectedAt}, requires newer: ${exigeVersaoNova}`, () => {
        const result = avaliarElegibilidade({
          current_version: "1.159.0", latest_version: "1.160.0",
          runtime_confirmation: { ...confirmedRuntime("1.159.0", collectedAt), observer_only: true },
          agent_last_seen_at: collectedAt,
        }, { exigeVersaoNova, now });
        expect(result.elegivel).toBe(false);
        if (!result.elegivel) expect(result.recusa.mensagem).toContain("AutoSync autorizado");
      });
    }
  }
  it("keeps upstream scheduling eligible for a confirmed non-observer", () => {
    const result = avaliarElegibilidade({
      current_version: "1.159.0", latest_version: "1.160.0",
      runtime_confirmation: confirmedRuntime("1.159.0", now.toISOString()),
      agent_last_seen_at: now.toISOString(),
    }, { exigeVersaoNova: true, now });
    expect(result.elegivel).toBe(true);
  });
});
