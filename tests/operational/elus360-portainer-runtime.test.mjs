import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";

test("ELUS360 Portainer runtime observer: exact image identity, divergence and authenticated envelope", () => {
  // Exercise the real Python module under mocks: never call Portainer, GitHub or CRM.
  const code = String.raw`
import importlib.util
import io
import json
import os
from pathlib import Path
from unittest.mock import patch

path = Path("scripts/elus360-portainer-redeploy.py").resolve()
spec = importlib.util.spec_from_file_location("elus360_portainer_runtime_tested", path)
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

with patch.dict(os.environ, {"ELUS360_HEARTBEAT_SECRET": "render-secret"}, clear=True):
    assert m.operator_secret("ELUS360_HEARTBEAT_SECRET") == "render-secret"
with patch.dict(os.environ, {"ELUS360_HEARTBEAT_SECRET": "render" + chr(10) + "secret"}, clear=True):
    try:
        m.operator_secret("ELUS360_HEARTBEAT_SECRET")
        raise AssertionError("multiline secret accepted")
    except ValueError:
        pass
with patch.dict(os.environ, {"ELUS360_HEARTBEAT_SECRET_FILE": "/run/credentials/unit/heartbeat_secret"}, clear=True), \
     patch.object(m.Path, "read_text", return_value="render-secret" + chr(10)):
    assert m.operator_secret("ELUS360_HEARTBEAT_SECRET") == "render-secret"

sha = "a" * 40
digest = "b" * 64
iid = "sha256:" + "c" * 64
roles = ("app", "worker", "scheduler")
names = ("elus360", "elus360-worker", "elus360-scheduler")
ids = dict(zip(roles, ("d" * 64, "e" * 64, "f" * 64)))
refs = {name: f"{m.IMAGE_NS}/{name}:1.152.1@sha256:{digest}" for name in names}
image_names = dict(zip(roles, names))
stack = {
    "Id": 5, "Name": "elus", "EndpointId": 3, "Type": 2,
    "GitConfig": {"URL": "https://github.com/OARANHA/elus360",
                  "ReferenceName": "refs/heads/main", "ConfigHash": sha},
    "Env": [{"name": var, "value": refs[name]} for (var, name, _) in m.SERVICES],
}
def fake_http(url, *, key=None, **_):
    assert key == "test-key" or url.startswith("https://elus.wandora.com.br/")
    if url.endswith("/api/stacks/5"):
        return stack
    if url.endswith("/containers/json?all=1"):
        return [{"Names": ["/elus-" + role], "Id": ids[role]} for role in roles]
    for role in roles:
        if url.endswith("/containers/" + ids[role] + "/json"):
            return {
                "Id": ids[role], "Image": iid,
                "Config": {"Labels": {"com.docker.compose.project": "elus",
                                      "com.docker.compose.service": role}},
                "State": {"Running": True, "Health": {"Status": "healthy"}},
            }
    if url.endswith("/images/" + iid + "/json"):
        return {
            "Id": iid,
            "RepoDigests": [f"{m.IMAGE_NS}/{name}@sha256:{digest}" for name in names],
            "Config": {"Labels": {"org.opencontainers.image.source": "https://github.com/OARANHA/elus360",
                                  "org.opencontainers.image.revision": sha}},
        }
    if url.endswith("/api/v1/health"):
        return {"data": {"version": sha, "status": "healthy"}}
    raise AssertionError("unexpected endpoint: " + url)

with patch.object(m, "http_json", side_effect=fake_http):
    assert m.observed_portainer_release("test-key") == "v1.152.1"
    snapshot = m.observe_runtime("test-key", "v1.152.1", refs, sha)
    assert snapshot["project"] == "elus"
    assert len(snapshot["services"]) == 3
    assert all(s["source_verified"] and s["healthy"] and s["revision"] == sha
               for s in snapshot["services"])
    assert snapshot["supports_forced_update"] is False

    # No consistent release, no observation.
    stack["Env"][1]["value"] = refs["elus360-worker"].replace(":1.152.1", ":1.152.2")
    try:
        m.observed_portainer_release("test-key")
        raise AssertionError("mixed versions accepted")
    except ValueError:
        pass
    stack["Env"][1]["value"] = refs["elus360-worker"]

    wrong_refs = dict(refs)
    wrong_refs["elus360"] = refs["elus360"].replace("b" * 64, "0" * 64)
    try:
        m.observe_runtime("test-key", "v1.152.1", wrong_refs, sha)
        raise AssertionError("wrong digest accepted")
    except ValueError:
        pass

class Response(io.BytesIO):
    status = 200
class Opener:
    def open(self, request, timeout):
        payload = json.loads(request.data)
        assert payload["kind"] == "runtime_observation"
        assert "latest_version" not in payload
        assert "changelog" not in payload
        assert payload["runtime_confirmation"]["supports_forced_update"] is False
        assert request.get_header("Authorization") == "Bearer test-secret"
        return Response(b'{"data":{"runtime_confirmed":true}}')

with patch.object(m, "http_json", side_effect=fake_http), \
     patch.object(m, "official_release", return_value=(refs, sha)), \
     patch.object(m, "build_opener", return_value=Opener()), \
     patch.dict(os.environ, {"ELUS360_HEARTBEAT_SECRET": "test-secret"}):
    m.send_runtime_heartbeat("test-key", "auto")
`;
  const result = spawnSync("python3", ["-c", code], {
    encoding: "utf8",
    timeout: 15000,
    maxBuffer: 1024 * 1024,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /ELUS360_HEARTBEAT_ACCEPTED/);
});
test("Portainer observation must not dispatch host-update runs", () => {
  const route = readFileSync("app/api/v1/system/agent/route.ts", "utf8");
  const start = route.indexOf('if (payload.kind === "runtime_observation")');
  const end = route.indexOf('if (payload.kind === "heartbeat")', start);
  assert.ok(start > 0 && end > start);
  const observationBranch = route.slice(start, end);
  assert.match(observationBranch, /observer_only: true/);
  assert.doesNotMatch(observationBranch, /system_update_runs|latest_version|changelog_raw|update_requested|despacharAgendamentoVencido/);

  const update = readFileSync("app/api/v1/system/update/route.ts", "utf8");
  const policy = readFileSync("lib/system/pedido-de-atualizacao.ts", "utf8");
  const schedule = readFileSync("app/api/v1/system/update/schedule/route.ts", "utf8");
  const dispatch = readFileSync("lib/system/agendamento.ts", "utf8");
  assert.match(policy, /observation\.data\.observer_only === true/);
  assert.match(update, /avaliarElegibilidade\(version,/);
  assert.match(schedule, /avaliarElegibilidade\(version,/);
  assert.match(dispatch, /avaliarElegibilidade\(version,/);
  assert.match(route, /observacao\?\.observer_only === true/);

  const version = readFileSync("app/api/v1/system/version/route.ts", "utf8");
  assert.match(version, /update_available:\s*!observerOnly &&/);
  assert.match(version, /if \(!observerOnly\) schedule =/);
  assert.match(version, /agent_online:\s*!observerOnly &&/);
});

test("systemd local observer is periodic, uses the protected entrypoint and cannot execute the legacy updater", () => {
  const service = readFileSync("deploy/systemd/elus360-runtime-observer.service", "utf8");
  const timer = readFileSync("deploy/systemd/elus360-runtime-observer.timer", "utf8");
  const script = readFileSync("scripts/elus360-portainer-redeploy.py", "utf8");
  const starts = service.split(/\r?\n/).filter((line) => /^ExecStart/.test(line));
  assert.deepEqual(starts, [
    "ExecStart=/usr/bin/python3 -I /usr/local/sbin/elus360-runtime-observer.py --local-heartbeat --release auto",
  ]);
  assert.match(service, /^User=root$/m);
  assert.match(service, /^Group=root$/m);
  assert.match(service, /^WorkingDirectory=\/$/m);
  assert.match(service, /^NoNewPrivileges=yes$/m);
  assert.match(service, /^ProtectSystem=strict$/m);
  assert.match(service, /^ProtectHome=yes$/m);
  assert.match(service, /^UMask=0077$/m);
  assert.doesNotMatch(service, /LoadCredential|Environment(?:File)?=|ops-workspace|docker\.sock|agent\.sh|update\.sh|--execute|--pre-migration/);
  assert.match(script, /instalacao privilegiada permite apenas observador local/);
  assert.match(timer, /OnUnitInactiveSec=5min/);
  assert.match(timer, /Unit=elus360-runtime-observer\.service/);
});

test("local Docker observer verifies release evidence and posts only an authenticated observation", () => {
  const result = spawnSync("python3", ["tests/elus360-local-runtime-observer-test.py"], {
    encoding: "utf8",
    timeout: 15000,
    maxBuffer: 1024 * 1024,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
});
