import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// Regressão: variáveis ELUS declaradas em lib/env.ts precisam ser repassadas
// pelo compose.portainer.yml aos containers app e worker. Sem o repasse, a
// variável existe na stack do Portainer mas nunca chega ao processo
// (foi o que aconteceu com ELUS_INCLUDED_AI_* e ELUS_EMBEDDING_FAMILY).
// DEEPSEEK_THINKING entra pela mesma razão: declarada em lib/env.ts e no
// schema do worker, sem o repasse o knob nunca chegava ao container.
test("ELUS360 compose repassa variáveis ELUS de lib/env.ts para app e worker", () => {
  const envTs = readFileSync("lib/env.ts", "utf8");
  const compose = readFileSync("compose.portainer.yml", "utf8");

  const declaradas = [
    ...new Set([
      ...[...envTs.matchAll(/^\s{2}((?:ELUS|NVIDIA|DEEPINFRA)_[A-Z0-9_]+):/gm)].map(
        (m) => m[1],
      ),
      "DEEPSEEK_THINKING",
    ]),
  ];
  assert.ok(
    declaradas.length > 0,
    "nenhuma variável ELUS/NVIDIA encontrada em lib/env.ts",
  );

  // Recorta o bloco environment de cada serviço (app e worker).
  const blocoDoServico = (servico) => {
    const inicio = compose.indexOf(`\n  ${servico}:\n`);
    assert.notEqual(inicio, -1, `serviço ${servico} não encontrado no compose`);
    const resto = compose.slice(inicio + 1);
    const fim = resto.search(/\n  [a-z][a-z0-9-]*:\n/);
    return fim === -1 ? resto : resto.slice(0, fim);
  };

  for (const servico of ["app", "worker"]) {
    const bloco = blocoDoServico(servico);
    for (const variavel of declaradas) {
      assert.match(
        bloco,
        new RegExp(`^\\s+${variavel}: \\$\\{${variavel}:-\\}$`, "m"),
        `${variavel} declarada em lib/env.ts mas não repassada ao serviço ${servico} em compose.portainer.yml`,
      );
    }
  }
});
