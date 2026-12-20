import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { sql } from "./gov-helpers";

describe("ELUS360 · contrato de distribuição no baseline descartável", () => {
  it("colunas físicas e campos calculados do manifesto são acessíveis por service_role", () => {
    const contract = JSON.parse(readFileSync("deploy/elus360-schema-contract.json", "utf8")) as {
      tables: Record<string, string[]>;
      computed_fields?: Record<string, string[]>;
    };
    const ident = /^[a-z][a-z0-9_]*$/;
    const entries = Object.entries(contract.tables);
    const computed = contract.computed_fields ?? {};
    expect(entries.length).toBeGreaterThan(0);
    for (const [table, columns] of entries) {
      expect(table).toMatch(ident);
      expect(columns.length).toBeGreaterThan(0);
      expect(columns.every((column) => ident.test(column))).toBe(true);
    }
    for (const [table, fields] of Object.entries(computed)) {
      expect(Object.hasOwn(contract.tables, table)).toBe(true);
      expect(fields.length).toBeGreaterThan(0);
      expect(fields.every((field) => ident.test(field))).toBe(true);
      expect(new Set(fields).size).toBe(fields.length);
      expect(fields.some((field) => (contract.tables[table] ?? []).includes(field))).toBe(false);
    }
    const queries = entries.map(([table, columns]) => {
      const physical = columns.map((column) => 'r."' + column + '"');
      const calculated = (computed[table] ?? []).map((field) => 'public."' + field + '"(r)');
      return 'select ' + [...physical, ...calculated].join(", ") +
        ' from public."' + table + '" as r limit 0;';
    });
    expect(() => sql(["set role service_role;", ...queries].join("\n"))).not.toThrow();

    // LIMIT 0 does not execute expressions: prove the exact row-type overload
    // and its EXECUTE grant independently, without touching tenant rows.
    const grants = Object.entries(computed).flatMap(([table, fields]) =>
      fields.map((field) =>
        "select coalesce(has_function_privilege('service_role', " +
        "to_regprocedure('public." + field + "(public." + table + ")'), 'EXECUTE'), false);",
      ),
    );
    if (grants.length > 0) {
      expect(sql(grants.join("\n")).split("\n")).toEqual(grants.map(() => "t"));
    }
  });
});
