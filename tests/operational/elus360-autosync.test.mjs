import { test } from "node:test";
import assert from "node:assert/strict";
import { chooseRelease, newer, semver } from "../../scripts/elus360-autosync.mjs";

const stable = (tagName) => ({ tagName, draft: false, prerelease: false });

test("releases são ordenadas semanticamente, nunca lexicograficamente", () => {
  const choice = chooseRelease([stable("v1.9.0"), stable("v1.153.0"), stable("v1.152.8")], "v1.152.1");
  assert.equal(choice.tagName, "v1.153.0");
});

test("pré-release, draft, downgrade e repetição são ignorados", () => {
  assert.equal(chooseRelease([
    { ...stable("v1.154.0"), prerelease: true },
    { ...stable("v1.155.0"), draft: true },
    stable("v1.153.0"),
    stable("v1.152.1"),
  ], "v1.153.0"), null);
});

test("tag explicitamente requisitada só pode ser oficial, estável e progressiva", () => {
  const releases = [stable("v1.153.0"), stable("v1.154.0")];
  assert.equal(chooseRelease(releases, "v1.152.0", "v1.153.0")?.tagName, "v1.153.0");
  assert.equal(chooseRelease(releases, "v1.153.0", "v1.153.0"), null);
  assert.equal(chooseRelease(releases, "v1.153.0", "v1.154.0-rc.1"), null);
  assert.equal(chooseRelease(releases, "v1.153.0", "v1.999.0"), null);
});

test("versionamento exige três componentes numéricos", () => {
  assert.equal(semver("v1.153.0")?.join("."), "1.153.0");
  assert.equal(semver("v1.153.0-rc.1"), null);
  assert.equal(semver("1.153.0"), null);
  assert.equal(newer("v1.153.0", "v1.152.9"), true);
});
