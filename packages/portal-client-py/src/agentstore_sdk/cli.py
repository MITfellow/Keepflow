"""``agentstore`` console CLI for the Python portal client (PyPI: agentstore-sdk).

Subcommands (mirroring the TypeScript CLI contract, ADR-0012/0017):

- ``agentstore --version``
- ``agentstore releases list --org <id> [--json]``
- ``agentstore evals list --org <id> [--json]``
- ``agentstore local status [--json]`` / ``agentstore local pair --token-env <VAR>``
- ``agentstore doctor [--json] [--strict]``

Environment: ``AGENTSTORE_API_URL`` (default ``http://127.0.0.1:8080``),
``AGENTSTORE_TOKEN`` (portal bearer token; paired into Local Core, never
printed), ``LOCAL_CORE_URL`` (default ``http://127.0.0.1:4317``).

Exit codes: 0 ok, 1 check/request failure, 2 usage or missing env var,
3 Local Core not running (``local`` verbs only).
"""

from __future__ import annotations

import io
import json
import os
import sys
import urllib.error
import urllib.request
from typing import Any, Callable, Dict, Optional, Tuple

from .client import AgentStoreDevClient, PortalClientError, redact_secret

DEFAULT_API_URL = "http://127.0.0.1:8080"
DEFAULT_CORE_URL = "http://127.0.0.1:4317"
CORE_START_HINT = (
    "pnpm --filter @agentstore/local-core build; "
    "pnpm --filter @agentstore/local-core start"
)
USAGE = """Usage:
  agentstore --version
  agentstore releases list --org <id> [--json]
  agentstore evals list --org <id> [--json]
  agentstore local status [--json]
  agentstore local pair --token-env <VAR> [--cloud-url <url>] [--json]
  agentstore doctor [--json] [--strict]"""


class _NetError(Exception):
    pass


def _http_json(
    method: str,
    url: str,
    headers: Optional[Dict[str, str]] = None,
    body_obj: Any = None,
    timeout: float = 3.0,
) -> Tuple[int, Optional[Dict[str, Any]]]:
    """Small JSON HTTP helper for Local Core / readiness probes."""
    data = json.dumps(body_obj).encode("utf-8") if body_obj is not None else None
    hdrs = dict(headers or {})
    if data is not None:
        hdrs["Content-Type"] = "application/json"
    request = urllib.request.Request(url, data=data, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read()
            status = response.status
    except urllib.error.HTTPError as err:
        raw = err.read()
        status = err.code
    except Exception as err:  # URLError, timeout, refused, ...
        raise _NetError(str(err)) from err
    payload: Optional[Dict[str, Any]] = None
    if raw:
        try:
            parsed = json.loads(raw.decode("utf-8"))
            if isinstance(parsed, dict):
                payload = parsed
        except (ValueError, UnicodeDecodeError):
            payload = None
    return status, payload


def _core_url(env: Dict[str, str]) -> str:
    return (env.get("LOCAL_CORE_URL") or DEFAULT_CORE_URL).rstrip("/")


def _api_url(env: Dict[str, str]) -> str:
    return (env.get("AGENTSTORE_API_URL") or DEFAULT_API_URL).rstrip("/")


def _err_payload(payload: Optional[Dict[str, Any]], status: int) -> Tuple[str, str]:
    payload = payload or {}
    code = str(payload.get("code") or "http_{}".format(status))
    detail = str(payload.get("detail") or payload.get("message") or "request failed with HTTP {}".format(status))
    return code, detail


def _flag(args, name):
    """Return the value after --name, or None; '__present__' for boolean flags."""
    if name in args:
        idx = args.index(name)
        if idx + 1 < len(args) and not args[idx + 1].startswith("--"):
            return args[idx + 1]
        return "__present__"
    return None


def _version() -> str:
    from . import __version__

    return __version__


# --------------------------------------------------------------------------
# local verbs (Local Core contract v1, ADR-0017)
# --------------------------------------------------------------------------


def _local_status(args, env, out, err) -> int:
    core = _core_url(env)
    as_json = "--json" in args
    try:
        hstatus, health = _http_json("GET", core + "/v1/health", timeout=2.0)
        if hstatus != 200 or not health:
            raise _NetError("health returned HTTP {}".format(hstatus))
    except _NetError:
        if as_json:
            out.write(json.dumps({"core": "not_running"}) + "\n")
        else:
            out.write("Local Core: not running - start it with: {}\n".format(CORE_START_HINT))
        return 3
    try:
        sstatus, status = _http_json("GET", core + "/v1/status", timeout=2.0)
    except _NetError as net_err:
        err.write("error[local_core_error]: could not read Local Core status ({})\n".format(net_err))
        return 1
    if sstatus != 200 or status is None:
        code, detail = _err_payload(status, sstatus)
        err.write("error[{}]: {} (HTTP {})\n".format(code, detail, sstatus))
        return 1
    if as_json:
        out.write(json.dumps({"core": "running", "health": health, "status": status}) + "\n")
        return 0
    uptime_s = int((health.get("uptimeMs") or 0) // 1000)
    out.write("Local Core: running (v{} uptime {}s)\n".format(health.get("version", "?"), uptime_s))
    out.write("Paired: {}\n".format("yes" if status.get("paired") else "no"))
    cloud = status.get("cloudBaseUrl", "?")
    out.write("Cloud: {} ({})\n".format(cloud, "reachable" if status.get("cloudReachable") else "unreachable"))
    agents = status.get("localAgents", 0)
    count = agents if isinstance(agents, int) else (len(agents) if isinstance(agents, list) else 0)
    out.write("Local agents: {}\n".format(count))
    return 0


def _local_pair(args, env, out, err) -> int:
    core = _core_url(env)
    as_json = "--json" in args
    var = _flag(args, "--token-env")
    if var is None or var == "__present__":
        err.write(USAGE + "\n")
        return 2
    token = env.get(var)
    if not token:
        err.write("Environment variable {} is not set or empty.\n".format(var))
        return 2
    body: Dict[str, Any] = {"token": token}
    cloud_url = _flag(args, "--cloud-url")
    if cloud_url and cloud_url != "__present__":
        body["cloudBaseUrl"] = cloud_url
    try:
        status, payload = _http_json(
            "POST",
            core + "/v1/pair",
            headers={"x-agentstore-core": "1"},
            body_obj=body,
            timeout=5.0,
        )
    except _NetError:
        if as_json:
            out.write(json.dumps({"core": "not_running"}) + "\n")
        err.write("Local Core: not running - start it with: {}\n".format(CORE_START_HINT))
        return 3
    if status >= 400:
        code, detail = _err_payload(payload, status)
        err.write("error[{}]: {} (HTTP {})\n".format(code, redact_secret(detail, token), status))
        return 1
    effective_cloud = (payload or {}).get("cloudBaseUrl") or _api_url(env)
    if as_json:
        out.write(json.dumps({"paired": True, "cloudBaseUrl": effective_cloud}) + "\n")
    else:
        out.write("Paired with {}. Token stored locally by Local Core (not shown).\n".format(effective_cloud))
    return 0


# --------------------------------------------------------------------------
# doctor
# --------------------------------------------------------------------------


def _doctor(args, env, out, err) -> int:
    as_json = "--json" in args
    strict = "--strict" in args
    core = _core_url(env)
    api = _api_url(env)
    checks = []

    py_ok = sys.version_info >= (3, 9)
    checks.append(
        {
            "name": "python",
            "status": "ok" if py_ok else "fail",
            "detail": "v{}".format(".".join(str(p) for p in sys.version_info[:3])),
            "required": True,
        }
    )

    try:
        st, _ = _http_json("GET", api + "/readyz", timeout=3.0)
        api_ok = st == 200
        api_detail = "{} /readyz {}".format(api, "ok (HTTP 200)" if api_ok else "returned HTTP {}".format(st))
    except _NetError as net_err:
        api_ok = False
        api_detail = "{} unreachable ({})".format(api, net_err)
    checks.append(
        {"name": "cloud-api", "status": "ok" if api_ok else "fail", "detail": api_detail, "required": True}
    )

    try:
        st, health = _http_json("GET", core + "/v1/health", timeout=2.0)
        core_ok = st == 200 and bool(health)
        core_detail = (
            "{} running (v{})".format(core, (health or {}).get("version", "?"))
            if core_ok
            else "{} returned HTTP {}".format(core, st)
        )
    except _NetError:
        core_ok = False
        core_detail = "not running at {} - start it with: {}".format(core, CORE_START_HINT)
    checks.append(
        {
            "name": "local-core",
            "status": "ok" if core_ok else ("fail" if strict else "warn"),
            "detail": core_detail,
            "required": strict,
        }
    )

    token_set = bool(env.get("AGENTSTORE_TOKEN"))
    checks.append(
        {
            "name": "agentstore-token",
            "status": "ok" if token_set else "warn",
            "detail": "AGENTSTORE_TOKEN set" if token_set else "AGENTSTORE_TOKEN not set",
            "required": False,
        }
    )

    overall_ok = all(c["status"] != "fail" for c in checks)
    if as_json:
        public = [{"name": c["name"], "status": c["status"], "detail": c["detail"]} for c in checks]
        out.write(json.dumps({"checks": public, "ok": overall_ok}) + "\n")
    else:
        for c in checks:
            out.write("{}  {} - {}\n".format(c["status"], c["name"], c["detail"]))
    return 0 if overall_ok else 1


# --------------------------------------------------------------------------
# portal verbs (via AgentStoreDevClient)
# --------------------------------------------------------------------------


def _portal_client(env, factory) -> AgentStoreDevClient:
    return factory(_api_url(env), env.get("AGENTSTORE_TOKEN"))


def _org_verbs(args, env, out, err, factory) -> int:
    as_json = "--json" in args
    org = _flag(args, "--org")
    if org is None or org == "__present__":
        err.write(USAGE + "\n")
        return 2
    if not env.get("AGENTSTORE_TOKEN"):
        err.write("Environment variable AGENTSTORE_TOKEN is not set or empty.\n")
        return 2
    client = _portal_client(env, factory)
    try:
        if args[:2] == ["releases", "list"]:
            result = client.list_releases(org)
            items = result.get("items", [])
            if as_json:
                out.write(json.dumps({"items": items}) + "\n")
            elif not items:
                out.write("No releases.\n")
            else:
                for item in items:
                    out.write(
                        "{} {} {}\n".format(
                            item.get("slug", "?"), item.get("version", "?"), item.get("state", "?")
                        )
                    )
        else:
            result = client.list_eval_suites(org)
            items = result.get("items", [])
            if as_json:
                out.write(json.dumps({"items": items}) + "\n")
            elif not items:
                out.write("No eval suites.\n")
            else:
                for item in items:
                    label = item.get("slug") or item.get("id") or "?"
                    out.write("{}\n".format(label))
    except PortalClientError as client_err:
        err.write("error[{}]: {} (HTTP {})\n".format(client_err.code, client_err.detail, client_err.status))
        return 1
    return 0


# --------------------------------------------------------------------------
# entry point
# --------------------------------------------------------------------------

ClientFactory = Callable[[str, Optional[str]], AgentStoreDevClient]


def main(argv=None, env=None, client_factory=None, out=None, err=None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    environ: Dict[str, str] = dict(os.environ if env is None else env)
    stdout = sys.stdout if out is None else out
    stderr = sys.stderr if err is None else err
    factory: ClientFactory = client_factory or (lambda base, token: AgentStoreDevClient(base, token=token))

    if args == ["--version"] or args == ["version"]:
        stdout.write("agentstore-sdk {}\n".format(_version()))
        return 0
    if args and args[0] == "doctor":
        return _doctor(args[1:], environ, stdout, stderr)
    if len(args) >= 2 and args[0] == "local" and args[1] == "status":
        return _local_status(args[2:], environ, stdout, stderr)
    if len(args) >= 2 and args[0] == "local" and args[1] == "pair":
        return _local_pair(args[2:], environ, stdout, stderr)
    if len(args) >= 2 and args[0] in ("releases", "evals") and args[1] == "list":
        return _org_verbs(args, environ, stdout, stderr, factory)
    stderr.write(USAGE + "\n")
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
