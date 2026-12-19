#!/usr/bin/env python3
"""Fail-closed ELUS360 Portainer Git stack upgrade.

Sequence: official fork release -> live schema gate -> preserve stack Env ->
pin 3 image digests -> Portainer Git redeploy with Prune=false -> inspect
containers. No database mutations occur here: schema must be reconciled FIRST.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path
from datetime import datetime, timezone
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import HTTPRedirectHandler, Request, build_opener

REPO = "OARANHA/elus360"
def image_namespace() -> str:
    # The installed observer is a single root-owned file, without a writable checkout.
    if Path(__file__).resolve() == Path("/usr/local/sbin/elus360-runtime-observer.py"):
        return "ghcr.io/" + REPO.split("/", 1)[0].lower()
    source = (Path(__file__).resolve().parents[1] / "hostgator-setup-kit" / "_common.sh").read_text(encoding="utf-8")
    match = re.search(r'^IMG_NS="(ghcr\.io/[a-z0-9_-]+)"$', source, re.MULTILINE)
    if match is None:
        raise ValueError("IMG_NS nao encontrado no kit canonico")
    return match.group(1)


IMAGE_NS = image_namespace()
PORTAINER = "https://ops-vigia.wandora.com.br"
STACK_ID = 5
ENDPOINT_ID = 3
TAG = re.compile(r"^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$")
DIGEST = re.compile(r"^sha256:[0-9a-f]{64}$")
PACKAGES = ("elus360", "elus360-worker", "elus360-scheduler", "elus360-voice-agent")
SERVICES = (("APP_IMAGE", "elus360", "elus-app"),
            ("WORKER_IMAGE", "elus360-worker", "elus-worker"),
            ("SCHEDULER_IMAGE", "elus360-scheduler", "elus-scheduler"))


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def http_json(url: str, *, key: str | None = None, method: str = "GET",
              payload: dict | None = None, timeout: int = 25) -> dict | list:
    # URLs are constructed only from fixed trusted origins in this file.
    headers = {"Accept": "application/json"}
    if key:
        headers["X-API-Key"] = key
    if payload is not None:
        headers["Content-Type"] = "application/json"
    req = Request(url, headers=headers, method=method,
                  data=json.dumps(payload).encode() if payload is not None else None)
    with build_opener(NoRedirect()).open(req, timeout=timeout) as response:
        if response.status not in (200, 201, 204):
            raise ValueError(f"HTTP {response.status} from trusted provider")
        if response.status == 204:
            return {}
        return json.load(response)


def digest_refs(notes: str, tag: str) -> dict[str, str]:
    version = tag[1:]
    refs = {}
    for name in PACKAGES:
        pattern = rf"(?m)^{re.escape(IMAGE_NS)}/{re.escape(name)}:{re.escape(version)}@(sha256:[0-9a-f]{{64}})$"
        found = re.findall(pattern, notes)
        if len(found) != 1 or not DIGEST.fullmatch(found[0]):
            raise ValueError(f"release sem digest unico para {name}")
        refs[name] = f"{IMAGE_NS}/{name}:{version}@{found[0]}"
    return refs


def official_release(tag: str, *, require_current_main: bool = True) -> tuple[dict[str, str], str]:
    if not TAG.fullmatch(tag):
        raise ValueError("release deve ser vN.N.N")
    release = http_json(f"https://api.github.com/repos/{REPO}/releases/tags/{tag}")
    if (release.get("tag_name") != tag or release.get("draft") is not False or
        release.get("prerelease") is not False or not release.get("published_at")):
        raise ValueError("GitHub Release nao publicada, invalida ou prerelease")
    compare = http_json(f"https://api.github.com/repos/{REPO}/compare/main...{tag}")
    if compare.get("status") not in ("behind", "identical"):
        raise ValueError("tag nao esta contida em main")
    # Only current main can be deployed by an unpinned Portainer Git main stack.
    branch = http_json(f"https://api.github.com/repos/{REPO}/branches/main")
    actual_main = branch.get("commit", {}).get("sha", "")
    # Compare API base_commit identifies the common ancestor for a tag behind main.
    # For immutable exact-deploy, resolve the tag commit through the API.
    tag_ref = http_json(f"https://api.github.com/repos/{REPO}/git/ref/tags/{tag}")
    tag_sha = tag_ref.get("object", {}).get("sha", "")
    if not re.fullmatch(r"[0-9a-f]{40}", tag_sha):
        raise ValueError("tag Git invalida")
    if tag_ref.get("object", {}).get("type") != "commit":
        raise ValueError("tags anotadas exigem validacao adicional")
    if require_current_main and actual_main != tag_sha:
        raise ValueError("main divergiu da release; publique uma nova release antes do GitOps")
    return digest_refs(release.get("body") or "", tag), tag_sha


def stack_environment(stack: dict, refs: dict[str, str]) -> tuple[list[dict], dict[str, str]]:
    if (stack.get("Id") != STACK_ID or stack.get("Name") != "elus" or
        stack.get("EndpointId") != ENDPOINT_ID or stack.get("Type") != 2 or
        stack.get("GitConfig", {}).get("URL") != f"https://github.com/{REPO}" or
        stack.get("GitConfig", {}).get("ReferenceName") != "refs/heads/main"):
        raise ValueError("stack fora do destino permitido")
    old = stack.get("Env")
    if not isinstance(old, list) or not all(isinstance(e, dict) and
        isinstance(e.get("name"), str) and isinstance(e.get("value"), str) for e in old):
        raise ValueError("Portainer Env incompleto; nao substituir")
    names = [e["name"] for e in old]
    if len(names) != len(set(names)):
        raise ValueError("Portainer Env contem chaves duplicadas")
    previous = {}
    changed = []
    by_var = {v: refs[package] for v, package, _ in SERVICES}
    for e in old:
        name = e["name"]
        if name in by_var:
            previous[name] = e["value"]
            changed.append({**e, "value": by_var[name]})
        else:
            changed.append(dict(e))
    if set(previous) != set(by_var):
        raise ValueError("Portainer Env nao possui todos os pins de imagem")
    for image in previous.values():
        if not re.fullmatch(rf"{re.escape(IMAGE_NS)}/[a-z0-9_-]+(?::[a-z0-9._-]+)?@sha256:[0-9a-f]{{64}}", image):
            raise ValueError("imagem atual nao tem digest OCI confiavel; interromper")
    return changed, previous


def deployed_commit_hash(stack: dict) -> str:
    """ConfigHash is the LAST deployed Git commit, not the release being deployed."""
    git_config = stack.get("GitConfig")
    deployed = git_config.get("ConfigHash") if isinstance(git_config, dict) else None
    if not isinstance(deployed, str) or not re.fullmatch(r"[0-9a-f]{40}", deployed):
        raise ValueError("Portainer nao informa SHA do ultimo deploy; bloquear atualizacao")
    return deployed


def assert_stack_unchanged(before: dict, after: dict) -> None:
    """Prevent overwriting a concurrent Portainer edit after the first preflight."""
    identity = ("Id", "Name", "EndpointId", "Type", "GitConfig", "Env")
    if any(before.get(field) != after.get(field) for field in identity):
        raise ValueError("Portainer mudou durante o preflight; reconciliar antes de atualizar")


def schema_gate(tag: str) -> None:
    gate = Path(__file__).with_name("elus360-portainer-schema-gate.py")
    result = subprocess.run([sys.executable, str(gate), "--release", tag],
                            check=False, timeout=180)
    if result.returncode != 0:
        raise ValueError("Supabase nao compativel com contrato da release; nada implantado")


def inspect_containers(key: str, refs: dict[str, str]) -> bool:
    containers = http_json(
        f"{PORTAINER}/api/endpoints/{ENDPOINT_ID}/docker/containers/json?all=1", key=key)
    for var, name, container_name in SERVICES:
        rows = [c for c in containers if f"/{container_name}" in c.get("Names", [])]
        if len(rows) != 1:
            return False
        row = rows[0]
        wanted = refs[name].split("@", 1)[1]
        if (row.get("State") != "running" or "(healthy)" not in row.get("Status", "") or
                not row.get("Image", "").endswith("@" + wanted)):
            return False
    return True


def observe_runtime(key: str, tag: str, refs: dict[str, str], sha: str) -> dict:
    """Read only the deployed stack; never trust a tag or health alone."""
    prefix = f"{PORTAINER}/api/endpoints/{ENDPOINT_ID}/docker"
    stack_url = f"{PORTAINER}/api/stacks/{STACK_ID}"
    stack = http_json(stack_url, key=key)
    _, pins = stack_environment(stack, refs)
    if deployed_commit_hash(stack) != sha or any(pins[var] != refs[name] for var, name, _ in SERVICES):
        raise ValueError("stack nao corresponde a release publicada")
    def collect():
        rows = http_json(prefix + "/containers/json?all=1", key=key)
        result = []
        for var, name, container_name in SERVICES:
            matches = [r for r in rows if "/" + container_name in r.get("Names", [])]
            if len(matches) != 1:
                raise ValueError("container ausente ou ambiguo")
            cid = matches[0].get("Id", "")
            if not re.fullmatch(r"[a-f0-9]{64}", cid):
                raise ValueError("ID de container invalido")
            c = http_json(prefix + "/containers/" + cid + "/json", key=key)
            labels = c.get("Config", {}).get("Labels") or {}
            role = var.removesuffix("_IMAGE").lower()
            iid = c.get("Image", "")
            if (c.get("Id") != cid or labels.get("com.docker.compose.project") != "elus"
                    or labels.get("com.docker.compose.service") != role
                    or not DIGEST.fullmatch(iid)):
                raise ValueError("identidade do container invalida")
            image = http_json(prefix + "/images/" + iid + "/json", key=key)
            digest = refs[name].split("@", 1)[1]
            expected = f"{IMAGE_NS}/{name}@{digest}"
            meta = image.get("Config", {}).get("Labels") or {}
            state = c.get("State", {})
            verified = (image.get("Id") == iid and expected in (image.get("RepoDigests") or [])
                        and meta.get("org.opencontainers.image.source") == f"https://github.com/{REPO}"
                        and meta.get("org.opencontainers.image.revision") == sha)
            result.append(dict(role=role, container_id=cid, image_id=iid, revision=sha if verified else None,
                               base_version=tag[1:] if verified else None, base_revision=sha if verified else None,
                               source_verified=verified, running=state.get("Running") is True,
                               healthy=state.get("Health", {}).get("Status") == "healthy"))
        return result
    services = collect()
    if services != collect():
        raise ValueError("runtime mudou durante coleta")
    assert_stack_unchanged(stack, http_json(stack_url, key=key))
    if not all(s["source_verified"] and s["running"] and s["healthy"] for s in services):
        raise ValueError("runtime sem evidencia completa")
    health = http_json("https://elus.wandora.com.br/api/v1/health", timeout=15).get("data", {})
    if health.get("version") != sha or health.get("status") != "healthy":
        raise ValueError("health publica diverge da release")
    return dict(schema=1, collected_at=datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
                project="elus", published_release=tag, supports_forced_update=False,
                services=services, issues=[])


def observed_portainer_release(key: str) -> str:
    """Derive a candidate from the three pinned stack images, never from a fixed timer version."""
    stack = http_json(f"{PORTAINER}/api/stacks/{STACK_ID}", key=key)
    if (stack.get("Id") != STACK_ID or stack.get("Name") != "elus" or
        stack.get("EndpointId") != ENDPOINT_ID or stack.get("Type") != 2 or
        (stack.get("GitConfig") or {}).get("URL") != f"https://github.com/{REPO}" or
        (stack.get("GitConfig") or {}).get("ReferenceName") != "refs/heads/main"):
        raise ValueError("stack fora do destino permitido")
    items = stack.get("Env")
    if not isinstance(items, list) or not all(isinstance(e, dict) for e in items):
        raise ValueError("variaveis da stack ausentes")
    names = [e.get("name") for e in items]
    if len(names) != len(set(names)):
        raise ValueError("variaveis duplicadas")
    by_name = {e.get("name"): e.get("value") for e in items}
    versions = set()
    for var, package, _ in SERVICES:
        pin = by_name.get(var)
        pattern = rf"^{re.escape(IMAGE_NS)}/{re.escape(package)}:([0-9]+\.[0-9]+\.[0-9]+)@sha256:[a-f0-9]{{64}}$"
        match = re.fullmatch(pattern, pin) if isinstance(pin, str) else None
        if match is None:
            raise ValueError("pin de imagem ausente ou invalido")
        versions.add(match.group(1))
    if len(versions) != 1:
        raise ValueError("versoes de imagem divergentes")
    return "v" + versions.pop()


def operator_secret(name: str) -> str:
    """Allow root-provisioned systemd credentials without exporting token values."""
    file_name = os.environ.get(name + "_FILE", "")
    if file_name:
        if not os.path.isabs(file_name):
            raise ValueError("caminho de credencial deve ser absoluto")
        value = Path(file_name).read_text(encoding="utf-8").strip()
    else:
        value = os.environ.get(name, "").strip()
    if not value or len(value) > 4096 or any(c in value for c in "\r\n"):
        raise ValueError("credencial ausente ou invalida")
    return value


def send_runtime_heartbeat(key: str, tag: str) -> None:
    secret = operator_secret("ELUS360_HEARTBEAT_SECRET")
    if tag == "auto":
        tag = observed_portainer_release(key)
    refs, sha = official_release(tag, require_current_main=False)
    snapshot = observe_runtime(key, tag, refs, sha)
    payload = dict(kind="runtime_observation", runtime_confirmation=snapshot)
    req = Request("https://elus.wandora.com.br/api/v1/system/agent",
                  headers={"Authorization": "Bearer " + secret, "Content-Type": "application/json"},
                  data=json.dumps(payload).encode(), method="POST")
    with build_opener(NoRedirect()).open(req, timeout=25) as response:
        if response.status != 200 or json.load(response).get("data", {}).get("runtime_confirmed") is not True:
            raise ValueError("heartbeat nao confirmado pelo CRM")
    # Never consume update_requested or execute an update.
    print("ELUS360_HEARTBEAT_ACCEPTED")



DOCKER = "/usr/bin/docker"
CONTAINER_FIELDS = ("Id", "Name", "Image", "Config.Image", "Config.Labels", "State.Running", "State.Health")
IMAGE_FIELDS = ("Id", "RepoDigests", "Config.Labels")


def local_inspect(kind: str, name: str, fields: tuple[str, ...]) -> dict:
    # Select only required fields; never request Config.Env or capture secrets.
    template = "\t".join("{{json ." + field + "}}" for field in fields)
    result = subprocess.run(
        [DOCKER, "--host", "unix:///var/run/docker.sock", kind, "inspect", "--format", template, name],
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True,
        check=False, timeout=8,
    )
    if result.returncode:
        raise ValueError("Docker inspect falhou")
    values = result.stdout.strip().split("\t")
    if len(values) != len(fields):
        raise ValueError("Docker inspect invalido")
    try:
        return dict(zip(fields, map(json.loads, values)))
    except (ValueError, TypeError):
        raise ValueError("Docker inspect invalido") from None


def local_containers() -> dict:
    rows = {}
    for var, package, name in SERVICES:
        c = local_inspect("container", name, CONTAINER_FIELDS)
        labels = c["Config.Labels"] or {}
        role = var.removesuffix("_IMAGE").lower()
        if (c["Name"] != "/" + name or labels.get("com.docker.compose.project") != "elus"
                or labels.get("com.docker.compose.service") != role
                or not re.fullmatch(r"[a-f0-9]{64}", c["Id"] or "")
                or not DIGEST.fullmatch(c["Image"] or "")):
            raise ValueError("identidade Docker invalida")
        # Only the observations, not arbitrary labels or full State, are compared.
        rows[role] = dict(id=c["Id"], image=c["Image"], pin=c["Config.Image"],
                          running=c["State.Running"] is True,
                          healthy=(c["State.Health"] or {}).get("Status") == "healthy")
    if len({c["id"] for c in rows.values()}) != len(SERVICES):
        raise ValueError("containers duplicados")
    return rows


def local_release(rows: dict) -> str:
    versions = set()
    for var, package, _ in SERVICES:
        role = var.removesuffix("_IMAGE").lower()
        pin = rows[role]["pin"]
        pattern = rf"{re.escape(IMAGE_NS)}/{re.escape(package)}:([0-9]+\.[0-9]+\.[0-9]+)@sha256:[a-f0-9]{{64}}"
        match = re.fullmatch(pattern, pin or "")
        if match is None:
            raise ValueError("pin Docker invalido")
        versions.add(match.group(1))
    if len(versions) != 1:
        raise ValueError("versoes Docker divergentes")
    return "v" + versions.pop()


def observe_local(rows: dict, tag: str, refs: dict[str, str], sha: str) -> dict:
    services = []
    for var, package, _ in SERVICES:
        role = var.removesuffix("_IMAGE").lower()
        c = rows[role]
        image = local_inspect("image", c["image"], IMAGE_FIELDS)
        meta = image["Config.Labels"] or {}
        expected = f"{IMAGE_NS}/{package}@{refs[package].split('@', 1)[1]}"
        if (c["pin"] != refs[package] or image["Id"] != c["image"]
                or expected not in (image["RepoDigests"] or [])
                or meta.get("org.opencontainers.image.source") != f"https://github.com/{REPO}"
                or meta.get("org.opencontainers.image.revision") != sha
                or not c["running"] or not c["healthy"]):
            raise ValueError("runtime Docker sem evidencia completa")
        services.append(dict(role=role, container_id=c["id"], image_id=c["image"],
                             revision=sha, base_version=tag[1:], base_revision=sha,
                             source_verified=True, running=True, healthy=True))
    health = http_json("https://elus.wandora.com.br/api/v1/health", timeout=15).get("data", {})
    if health.get("version") != sha or health.get("status") != "healthy":
        raise ValueError("health publica diverge da release")
    if rows != local_containers():
        raise ValueError("runtime mudou durante coleta")
    return dict(schema=1, collected_at=datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
                project="elus", published_release=tag, observer_only=True,
                supports_forced_update=False, services=services, issues=[])


# The secret remains inside the already authenticated app container. No socket
# is mounted into the app, no credential is returned, and the destination is fixed.
LOCAL_PUBLISH = """
(async () => {
  const input = [];
  for await (const chunk of process.stdin) input.push(chunk);
  const payload = JSON.parse(Buffer.concat(input).toString("utf8"));
  const secret = process.env.INTERNAL_CRON_SECRET || process.env.INTERNAL_SECRET;
  if (!secret || payload.kind !== "runtime_observation") process.exit(2);
  const options = { redirect: "error", signal: AbortSignal.timeout(12000) };
  const base = "http://127.0.0.1:3000/api/v1/";
  const health = await fetch(base + "health", options);
  const current = (await health.json()).data;
  if (!health.ok || current?.status !== "healthy" ||
      current?.version !== payload.runtime_confirmation.services[0].revision) process.exit(3);
  const result = await fetch(base + "system/agent", {
    ...options, method: "POST",
    headers: { Authorization: "Bearer " + secret, "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  if (result.status !== 200 || (await result.json()).data?.runtime_confirmed !== true)
    process.exit(4);
  console.log("ELUS360_HEARTBEAT_ACCEPTED");
})().catch(() => process.exit(5));
"""


def local_heartbeat(tag: str) -> None:
    rows = local_containers()
    candidate = local_release(rows)
    if tag != "auto" and tag != candidate:
        raise ValueError("release solicitada diverge do Docker")
    refs, sha = official_release(candidate, require_current_main=False)
    snapshot = observe_local(rows, candidate, refs, sha)
    payload = json.dumps(dict(kind="runtime_observation", runtime_confirmation=snapshot))
    result = subprocess.run(
        [DOCKER, "--host", "unix:///var/run/docker.sock", "exec", "-i", rows["app"]["id"], "node", "-e", LOCAL_PUBLISH],
        input=payload, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        text=True, check=False, timeout=35,
    )
    if result.returncode or result.stdout.strip() != "ELUS360_HEARTBEAT_ACCEPTED":
        raise ValueError(f"heartbeat interno nao confirmado (exit {result.returncode})")
    print(f"ELUS360_HEARTBEAT_ACCEPTED: {candidate} SHA {sha}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--release", required=True)
    parser.add_argument("--execute", action="store_true", help="Mutacao protegida; exige aprovacao exata")
    parser.add_argument("--pre-migration", action="store_true", help="Somente release+Portainer; sem schema, sem mutacao")
    parser.add_argument("--heartbeat", action="store_true", help="Observacao e heartbeat; nunca redeploy")
    parser.add_argument("--local-heartbeat", action="store_true", help="Docker local, sem credencial Portainer")
    args = parser.parse_args(argv)
    try:
        if args.local_heartbeat:
            if args.heartbeat or args.execute or args.pre_migration:
                raise ValueError("observador local nao pode combinar com deploy")
            local_heartbeat(args.release)
            return 0
        if Path(__file__).resolve() == Path("/usr/local/sbin/elus360-runtime-observer.py"):
            raise ValueError("instalacao privilegiada permite apenas observador local")
        if args.heartbeat:
            if args.execute or args.pre_migration:
                raise ValueError("heartbeat nao pode combinar com deploy")
            key = operator_secret("ELUS360_PORTAINER_API_KEY")
            send_runtime_heartbeat(key, args.release)
            return 0
        if args.execute and args.pre_migration:
            raise ValueError("nao e permitido pular schema gate durante redeploy")
        refs, sha = official_release(args.release)
        if not args.pre_migration:
            schema_gate(args.release)
        key = os.environ.get("ELUS360_PORTAINER_API_KEY", "")
        if not key:
            raise ValueError("ELUS360_PORTAINER_API_KEY ausente")
        stack = http_json(f"{PORTAINER}/api/stacks/{STACK_ID}", key=key)
        env, previous = stack_environment(stack, refs)
        actual_db = next((e["value"] for e in stack["Env"] if e["name"] == "NEXT_PUBLIC_SUPABASE_URL"), "")
        if actual_db.rstrip("/") != os.environ.get("ELUS360_SUPABASE_URL", "").rstrip("/"):
            raise ValueError("gate de schema aponta a banco diferente da stack")
        # The old deployed SHA must be valid, but naturally differs on an upgrade.
        # The target SHA is checked against GitHub main before mutation and
        # against Portainer AFTER its Git redeploy finishes.
        deployed_before = deployed_commit_hash(stack)
        print(f"ELUS360_PREFLIGHT: {args.release} SHA {sha[:12]}" if args.pre_migration else f"ELUS360_SCHEMA_GREEN: {args.release} SHA {sha[:12]}")
        for name, old in previous.items():
            # Image digests are public; never print any other Portainer variable.
            print(f"rollback {name}={old}")
        if not args.execute:
            print("PREFLIGHT_ONLY: nenhuma alteracao no Portainer")
            return 0
        if os.environ.get("ELUS360_DEPLOY_APPROVAL") != f"DEPLOY-ELUS360:{args.release}":
            raise ValueError("aprovacao exata do redeploy ausente")
        # Recheck the public main SHA immediately before changing Portainer.
        current_main = http_json(f"https://api.github.com/repos/{REPO}/branches/main")["commit"]["sha"]
        if current_main != sha:
            raise ValueError("main mudou durante o preflight; redeploy recusado")
        latest_stack = http_json(f"{PORTAINER}/api/stacks/{STACK_ID}", key=key)
        assert_stack_unchanged(stack, latest_stack)
        if deployed_commit_hash(latest_stack) != deployed_before:
            raise ValueError("SHA da stack alterado; reconciliar antes de atualizar")
        print("Atualizacao autorizada; Git redeploy Prune=false")
        http_json(f"{PORTAINER}/api/stacks/{STACK_ID}/git/redeploy?endpointId={ENDPOINT_ID}",
                  key=key, method="PUT",
                  payload={"Env": env, "PullImage": False, "Prune": False},
                  timeout=180)
        # Limited runtime verification. Never retry the mutation after a timeout.
        for _ in range(15):
            if inspect_containers(key, refs):
                deployed_after = http_json(f"{PORTAINER}/api/stacks/{STACK_ID}", key=key)
                if deployed_commit_hash(deployed_after) != sha:
                    # Portainer may accept the request before finishing the deploy.
                    # A healthy old container is not proof of the target commit.
                    time.sleep(12)
                    continue
                public_health = http_json("https://elus.wandora.com.br/api/v1/health", timeout=15)
                health = public_health.get("data", {})
                if health.get("version") != sha or health.get("status") != "healthy":
                    raise ValueError("health/version publica nao confirma SHA da release")
                print("ELUS360_IMAGES_HEALTHY: app, worker, scheduler; health/version confirmada")
                return 0
            time.sleep(12)
        raise ValueError("redeploy foi aceito, mas runtime nao convergiu; reconciliar antes de repetir")
    except HTTPError as err:
        print(f"ELUS_DISTRIBUTION_NO_GO: API HTTP {err.code}; nao repetir deploy cegamente",
              file=sys.stderr)
    except (URLError, TimeoutError, OSError, ValueError, subprocess.TimeoutExpired) as err:
        # Never print raw HTTP bodies, tokens, credentials or connection strings.
        safe = str(err) if isinstance(err, ValueError) else "erro de transporte ou timeout"
        print(f"ELUS_DISTRIBUTION_NO_GO: {safe}", file=sys.stderr)
    return 3


if __name__ == "__main__":
    raise SystemExit(main())
