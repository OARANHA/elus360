import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { sql } from "./gov-helpers";

describe("ELUS360 · contrato de distribuição no baseline descartável", () => {
  it("todas as tabelas e colunas do manifesto são selecionáveis por service_role", () => {
    const contract = JSON.parse(readFileSync("deploy/elus360-schema-contract.json", "utf8")) as {
      tables: Record<string, string[]>;
    };
    const ident = /^[a-z][a-z0-9_]*$/;
    const entries = Object.entries(contract.tables);
    expect(entries.length).toBeGreaterThan(0);
    for (const [table, columns] of entries) {
      expect(table).toMatch(ident);
      expect(columns.length).toBeGreaterThan(0);
      expect(columns.every((column) => ident.test(column))).toBe(true);
    }
    const queries = entries.map(([table, columns]) =>
      'select ' + columns.map((column) => '"' + column + '"').join(", ") +
      ' from public."' + table + '" limit 0;',
    );
    expect(() => sql(["set role service_role;", ...queries].join("\n"))).not.toThrow();
  });
});
