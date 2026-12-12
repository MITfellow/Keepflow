"""``agentstore`` console CLI for the Python portal client (PyPI: agentstore-sdk).

Portal verbs mirror the TypeScript CLI (ADR-0012 arbitration: top-level
``test`` is the remote playground dry-run, never a local emulator;
agent-authoring verbs live in the TS CLI / ``agentstore-agent`` SDK):

- ``agentstore --version``
- Local checks: ``validate <manifestPath>``, ``pack <dir|zip> [--out FILE]``
- Portal (remote /dev/v1): ``submit <zip>``, ``status [slug]``,
  ``preview-link <slug>``, ``test <slug>`` (playground dry-run),
  ``releases list|submit``, ``agents list|get|package``,
  ``evals list|run``, ``playground list|get``
- Cloud threads/devices (/v1, bearer token; no ``--org`` — the server
  resolves the token creator's newest workspace):
  ``threads list|create|show|append``, ``devices list|revoke``
- Local Core (ADR-0017): ``local status``, ``local pair``
- ``agentstore doctor [--json] [--strict]``

Environment: ``AGENTSTORE_API_URL`` (default ``http://127.0.0.1:8080``,
override with ``--api-url``), ``AGENTSTORE_TOKEN`` (or ``--token-env <VAR>``;
never printed), ``LOCAL_CORE_URL`` (default ``http://127.0.0.1:4317``).
Signing stays with the caller: ``submit``/``releases submit`` take an
``--envelope <file.json>`` with ``{"keyId": ..., "alg": "ed25519", "sig": ...}``.

Exit codes: 0 ok, 1 check/request failure, 2 usage or missing env var,
3 Local Core not running (``local`` verbs only).
"""

from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.request
import zipfile
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

from .client import AgentStoreDevClient, PortalClientError, redact_secret

DEFAULT_API_URL = "http://127.0.0.1:8080"
DEFAULT_CORE_URL = "http://127.0.0.1:4317"
CORE_START_HINT = (
    "pnpm --filter @agentstore/local-core build; "
    "pnpm --filter @agentstore/local-core start"
)
USAGE = """Usage:
  agentstore --version
  agentstore validate <manifestPath> [--json]            (local check only)
  agentstore pack <dir|zip> [--out FILE]                  (local ZIP)
  agentstore submit <zip> --org ID --envelope FILE [--json]
  agentstore status [slug] --org ID [--json]
  agentstore preview-link <slug> --org ID [--version V] [--ttl N] [--json]
  agentstore test <slug> --org ID [--task TEXT] [--mode dry-run|live-test]
                  [--version V] [--confirm-live-test] [--json]
  agentstore releases list --org ID [--json]
  agentstore releases submit --org ID --manifest FILE --envelope FILE [--json]
  agentstore agents list --org ID [--json]
  agentstore agents get --org ID --slug SLUG [--json]
  agentstore agents package --org ID --slug SLUG [--envelope FILE] [--json]
  agentstore evals list --org ID [--json]
  agentstore evals run --org ID --slug SLUG [--suite-id ID|--suite-slug SLUG]
                  [--version V] [--json]
  agentstore playground list --org ID --slug SLUG [--json]
  agentstore playground get --org ID --run-id ID [--json]
  agentstore threads list [--limit N] [--offset N] [--json]
  agentstore threads create [--title T] [--agent-slug S] [--json]
  agentstore threads show <id> [--json]
  agentstore threads append <id> --role user|assistant|system --body TEXT
                  [--run-id ID] [--json]
  agentstore devices list [--json]
  agentstore devices revoke <id> [--json]
  agentstore local status [--json]
  agentstore local pair --token-env <VAR> [--cloud-url <url>] [--json]
  agentstore doctor [--json] [--strict]

Portal flags (submit/status/preview-link/test/releases/agents/evals/playground):
  --org ID (required)  --api-url URL  --token-env VAR (default AGENTSTORE_TOKEN)
  --json               machine-readable output
threads/devices flags: --api-url URL  --token-env VAR (no --org)"""

_VALUE_FLAGS = {
    "--org", "--slug", "--api-url", "--token-env", "--task", "--mode",
    "--version", "--ttl", "--suite-id", "--suite-slug", "--envelope",
    "--manifest", "--out", "--filename", "--run-id", "--cloud-url",
    "--title", "--agent-slug", "--role", "--body", "--limit", "--offset",
}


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


def _api_url(env: Dict[str, str], args: List[str]) -> str:
    override = _flag(args, "--api-url")
    chosen = override if (override and override != "__present__") else None
    return (chosen or env.get("AGENTSTORE_API_URL") or DEFAULT_API_URL).rstrip("/")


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


def _flag_value(args, name) -> Optional[str]:
    value = _flag(args, name)
    return value if (value and value != "__present__") else None


def _positionals(args) -> List[str]:
    out: List[str] = []
    skip_next = False
    for tok in args:
        if skip_next:
            skip_next = False
            continue
        if tok in _VALUE_FLAGS:
            skip_next = True
            continue
        if tok.startswith("--"):
            continue
        out.append(tok)
    return out


def _version() -> str:
    from . import __version__

    return __version__


# --------------------------------------------------------------------------
# shared portal plumbing
# --------------------------------------------------------------------------


ClientFactory = Callable[[str, Optional[str]], AgentStoreDevClient]


def _resolve_token(args, env) -> Tuple[Optional[str], str]:
    var = _flag_value(args, "--token-env") or "AGENTSTORE_TOKEN"
    return env.get(var), var


def _make_client(args, env, factory, err):
    """Build a portal client or write the missing-token error; None -> exit 2."""
    token, var = _resolve_token(args, env)
    if not token:
        err.write("Environment variable {} is not set or empty.\n".format(var))
        return None
    return factory(_api_url(env, args), token)


def _call(fn, err):
    """Run a portal call; on PortalClientError write the mapped line."""
    try:
        return fn(), None
    except PortalClientError as client_err:
        err.write("error[{}]: {} (HTTP {})\n".format(client_err.code, client_err.detail, client_err.status))
        return None, 1


def _require_org(args, err):
    org = _flag_value(args, "--org")
    if not org:
        err.write(USAGE + "\n")
        return None
    return org


def _read_json_file(path: str, err, label: str):
    try:
        text = Path(path).read_text(encoding="utf-8")
    except OSError as read_err:
        err.write("error: cannot read {} {} ({})\n".format(label, path, read_err))
        return None
    try:
        return json.loads(text)
    except ValueError:
        err.write("error: {} {} is not valid JSON\n".format(label, path))
        return None


def _check_envelope(envelope, err) -> bool:
    if not isinstance(envelope, dict) or not envelope.get("keyId") or not envelope.get("sig"):
        err.write("error: envelope must be a JSON object with keyId and sig fields\n")
        return False
    return True


def _print_summary(resp, out, label: str) -> None:
    parts = []
    for key in ("id", "releaseId", "runId", "status", "state"):
        if isinstance(resp, dict) and resp.get(key):
            parts.append("{}={}".format(key, resp[key]))
    out.write("{}: {}\n".format(label, ", ".join(parts) if parts else "ok"))


def _emit(resp, args, out, label: str) -> None:
    if "--json" in args:
        out.write(json.dumps(resp or {}) + "\n")
    else:
        _print_summary(resp or {}, out, label)


# --------------------------------------------------------------------------
# local checks: validate / pack
# --------------------------------------------------------------------------


def _cmd_validate(args, out, err) -> int:
    pos = _positionals(args)
    if not pos:
        err.write(USAGE + "\n")
        return 2
    path = pos[0]
    as_json = "--json" in args
    try:
        text = Path(path).read_text(encoding="utf-8")
    except OSError as read_err:
        err.write("error: cannot read manifest {} ({})\n".format(path, read_err))
        return 1
    try:
        data = json.loads(text)
    except ValueError:
        err.write("error: {} is not valid JSON\n".format(path))
        return 1
    if not isinstance(data, dict):
        err.write("error: {} top level must be a JSON object\n".format(path))
        return 1
    warnings = []
    for key in ("slug", "name", "version"):
        if key not in data:
            warnings.append("missing top-level '{}' (manifest-shaped files normally carry it)".format(key))
    if as_json:
        out.write(json.dumps({"valid": True, "path": path, "warnings": warnings}) + "\n")
    else:
        out.write("ok (local check only - not server validation): {}\n".format(path))
        for warning in warnings:
            out.write("warn: {}\n".format(warning))
    return 0


_SKIP_DIRS = {"node_modules", ".next", "dist", "__pycache__", ".git"}


def _cmd_pack(args, out, err) -> int:
    pos = _positionals(args)
    if not pos:
        err.write(USAGE + "\n")
        return 2
    src = Path(pos[0])
    out_flag = _flag_value(args, "--out")
    if src.is_dir():
        files: List[Path] = []
        for root, dirs, names in os.walk(src):
            dirs[:] = sorted(d for d in dirs if d not in _SKIP_DIRS)
            for name in sorted(names):
                files.append(Path(root) / name)
        out_path = Path(out_flag) if out_flag else Path.cwd() / (src.name + ".zip")
        try:
            with zipfile.ZipFile(out_path, "w", zipfile.ZIP_DEFLATED) as zf:
                for file_path in files:
                    zf.write(file_path, str(file_path.relative_to(src)))
                names = zf.namelist()
                if "agent.json" not in names and "manifest.json" in names:
                    zf.write(src / "manifest.json", "agent.json")
                    names.append("agent.json")
        except OSError as write_err:
            err.write("error: cannot write {} ({})\n".format(out_path, write_err))
            return 1
        out.write("Packed {} ({} entries)\n".format(out_path, len(names)))
        if "agent.json" not in names:
            out.write("warn: no agent.json or manifest.json at the package root\n")
        return 0
    if src.is_file() and src.suffix == ".zip":
        try:
            with zipfile.ZipFile(src) as zf:
                names = zf.namelist()
        except (OSError, zipfile.BadZipFile) as zip_err:
            err.write("error: {} is not a readable ZIP ({})\n".format(src, zip_err))
            return 1
        if out_flag:
            try:
                Path(out_flag).write_bytes(src.read_bytes())
            except OSError as write_err:
                err.write("error: cannot write {} ({})\n".format(out_flag, write_err))
                return 1
            out.write("Packed {} ({} entries)\n".format(out_flag, len(names)))
        else:
            out.write("ok (ZIP readable, {} entries): {}\n".format(len(names), src))
        return 0
    err.write("error: {} is neither a directory nor a .zip file\n".format(src))
    return 1


# --------------------------------------------------------------------------
# portal verbs
# --------------------------------------------------------------------------


def _cmd_submit_zip(args, env, out, err, factory) -> int:
    pos = _positionals(args)
    org = _require_org(args, err)
    envelope_path = _flag_value(args, "--envelope")
    if not pos or not org or not envelope_path:
        err.write(USAGE + "\n")
        return 2
    envelope = _read_json_file(envelope_path, err, "envelope")
    if envelope is None or not _check_envelope(envelope, err):
        return 1
    try:
        data = Path(pos[0]).read_bytes()
    except OSError as read_err:
        err.write("error: cannot read zip {} ({})\n".format(pos[0], read_err))
        return 1
    if not data:
        err.write("error: zip {} is empty\n".format(pos[0]))
        return 1
    client = _make_client(args, env, factory, err)
    if client is None:
        return 2
    filename = _flag_value(args, "--filename") or Path(pos[0]).name
    resp, code = _call(lambda: client.upload_and_complete(org, data, envelope, filename=filename), err)
    if code is not None:
        return code
    _emit(resp, args, out, "Submitted")
    return 0


def _cmd_releases_submit(args, env, out, err, factory) -> int:
    org = _require_org(args, err)
    manifest_path = _flag_value(args, "--manifest")
    envelope_path = _flag_value(args, "--envelope")
    if not org or not manifest_path or not envelope_path:
        err.write(USAGE + "\n")
        return 2
    manifest = _read_json_file(manifest_path, err, "manifest")
    if manifest is None:
        return 1
    envelope = _read_json_file(envelope_path, err, "envelope")
    if envelope is None or not _check_envelope(envelope, err):
        return 1
    client = _make_client(args, env, factory, err)
    if client is None:
        return 2
    resp, code = _call(lambda: client.submit_release_manifest(org, manifest, envelope), err)
    if code is not None:
        return code
    _emit(resp, args, out, "Submitted")
    return 0


def _list_release_lines(items, out) -> None:
    if not items:
        out.write("No releases.\n")
        return
    for item in items:
        out.write("{} {} {}\n".format(item.get("slug", "?"), item.get("version", "?"), item.get("state", "?")))


def _cmd_releases_list(args, env, out, err, factory, slug_filter=None) -> int:
    org = _require_org(args, err)
    if not org:
        return 2
    client = _make_client(args, env, factory, err)
    if client is None:
        return 2
    result, code = _call(lambda: client.list_releases(org), err)
    if code is not None:
        return code
    items = result.get("items", [])
    if slug_filter:
        items = [i for i in items if i.get("slug") == slug_filter]
    if "--json" in args:
        out.write(json.dumps({"items": items}) + "\n")
    else:
        _list_release_lines(items, out)
    return 0


def _cmd_status(args, env, out, err, factory) -> int:
    pos = _positionals(args)
    return _cmd_releases_list(args, env, out, err, factory, slug_filter=pos[0] if pos else None)


def _cmd_preview_link(args, env, out, err, factory) -> int:
    pos = _positionals(args)
    org = _require_org(args, err)
    if not pos or not org:
        err.write(USAGE + "\n")
        return 2
    ttl_raw = _flag_value(args, "--ttl")
    ttl = None
    if ttl_raw is not None:
        try:
            ttl = int(ttl_raw)
        except ValueError:
            err.write("error: --ttl must be an integer number of minutes\n")
            return 2
    client = _make_client(args, env, factory, err)
    if client is None:
        return 2
    resp, code = _call(
        lambda: client.create_preview_token(org, pos[0], version=_flag_value(args, "--version"), ttl_minutes=ttl),
        err,
    )
    if code is not None:
        return code
    if "--json" in args:
        out.write(json.dumps(resp or {}) + "\n")
        return 0
    token = (resp or {}).get("token") or (resp or {}).get("previewToken")
    if token:
        out.write("Preview token: {}\n".format(token))
        out.write("Preview URL: {}/dev/v1/preview/{}\n".format(_api_url(env, args), token))
    else:
        _print_summary(resp or {}, out, "Preview created")
    return 0


def _cmd_test_playground(args, env, out, err, factory) -> int:
    pos = _positionals(args)
    org = _require_org(args, err)
    if not pos or not org:
        err.write(USAGE + "\n")
        return 2
    mode = _flag_value(args, "--mode") or "dry-run"
    if mode not in ("dry-run", "live-test"):
        err.write("error: --mode must be dry-run or live-test\n")
        return 2
    confirm = "--confirm-live-test" in args
    if mode == "live-test" and not confirm:
        err.write("error: refusing live-test without --confirm-live-test (server also gates live-test)\n")
        return 2
    task = _flag_value(args, "--task") or "Hello, run a quick smoke task."
    client = _make_client(args, env, factory, err)
    if client is None:
        return 2
    resp, code = _call(
        lambda: client.create_playground_run(
            org, pos[0], task, mode=mode, version=_flag_value(args, "--version"), confirm_live_test=confirm
        ),
        err,
    )
    if code is not None:
        return code
    _emit(resp, args, out, "Playground run")
    return 0


def _cmd_agents(args, env, out, err, factory) -> int:
    sub = args[0]
    org = _require_org(args, err)
    if not org:
        return 2
    client = _make_client(args, env, factory, err)
    if client is None:
        return 2
    if sub == "list":
        result, code = _call(lambda: client.list_agents(org), err)
        if code is not None:
            return code
        items = result.get("items", [])
        if "--json" in args:
            out.write(json.dumps({"items": items}) + "\n")
        elif not items:
            out.write("No agents.\n")
        else:
            for item in items:
                slug = item.get("slug", "?")
                name = item.get("name")
                out.write("{} {}\n".format(slug, name) if name else "{}\n".format(slug))
        return 0
    slug = _flag_value(args, "--slug")
    if not slug:
        err.write(USAGE + "\n")
        return 2
    if sub == "get":
        resp, code = _call(lambda: client.get_agent(org, slug), err)
        if code is not None:
            return code
        if "--json" in args:
            out.write(json.dumps(resp or {}) + "\n")
        else:
            shown = False
            for key in ("slug", "name", "version", "state"):
                if resp.get(key):
                    out.write("{}: {}\n".format(key, resp[key]))
                    shown = True
            if not shown:
                out.write(json.dumps(resp or {}) + "\n")
        return 0
    # package
    envelope = None
    envelope_path = _flag_value(args, "--envelope")
    if envelope_path:
        envelope = _read_json_file(envelope_path, err, "envelope")
        if envelope is None or not _check_envelope(envelope, err):
            return 1
    resp, code = _call(lambda: client.package_agent(org, slug, envelope), err)
    if code is not None:
        return code
    _emit(resp, args, out, "Packaged")
    return 0


def _cmd_evals_list(args, env, out, err, factory) -> int:
    org = _require_org(args, err)
    if not org:
        return 2
    client = _make_client(args, env, factory, err)
    if client is None:
        return 2
    result, code = _call(lambda: client.list_eval_suites(org), err)
    if code is not None:
        return code
    items = result.get("items", [])
    if "--json" in args:
        out.write(json.dumps({"items": items}) + "\n")
    elif not items:
        out.write("No eval suites.\n")
    else:
        for item in items:
            out.write("{}\n".format(item.get("slug") or item.get("id") or "?"))
    return 0


def _cmd_evals_run(args, env, out, err, factory) -> int:
    org = _require_org(args, err)
    slug = _flag_value(args, "--slug")
    suite_id = _flag_value(args, "--suite-id")
    suite_slug = _flag_value(args, "--suite-slug")
    if not org or not slug or (suite_id and suite_slug):
        err.write(USAGE + "\n")
        return 2
    client = _make_client(args, env, factory, err)
    if client is None:
        return 2
    resp, code = _call(
        lambda: client.run_eval_suite(
            org, slug, suite_id=suite_id, suite_slug=suite_slug, version=_flag_value(args, "--version")
        ),
        err,
    )
    if code is not None:
        return code
    _emit(resp, args, out, "Eval run")
    return 0


def _cmd_playground(args, env, out, err, factory) -> int:
    sub = args[0]
    org = _require_org(args, err)
    if not org:
        return 2
    client = _make_client(args, env, factory, err)
    if client is None:
        return 2
    if sub == "list":
        slug = _flag_value(args, "--slug")
        if not slug:
            err.write(USAGE + "\n")
            return 2
        result, code = _call(lambda: client.list_playground_runs(org, slug), err)
        if code is not None:
            return code
        items = result.get("items", [])
        if "--json" in args:
            out.write(json.dumps({"items": items}) + "\n")
        elif not items:
            out.write("No playground runs.\n")
        else:
            for item in items:
                run_id = item.get("id") or item.get("runId") or "?"
                state = item.get("state") or item.get("status") or "?"
                out.write("{} {}\n".format(run_id, state))
        return 0
    run_id = _flag_value(args, "--run-id")
    if not run_id:
        err.write(USAGE + "\n")
        return 2
    resp, code = _call(lambda: client.get_playground_run(org, run_id), err)
    if code is not None:
        return code
    _emit(resp, args, out, "Playground run")
    return 0


# --------------------------------------------------------------------------
# threads + devices (/v1; bearer token, no --org)
# --------------------------------------------------------------------------


def _cmd_threads(args, env, out, err, factory) -> int:
    sub = args[0]
    sargs = args[1:]
    pos = _positionals(sargs)
    if sub == "show" and not pos:
        err.write(USAGE + "\n")
        return 2
    if sub == "append" and not pos:
        err.write(USAGE + "\n")
        return 2
    limit = offset = None
    if sub == "list":
        for name in ("--limit", "--offset"):
            raw = _flag_value(sargs, name)
            if raw is None:
                continue
            try:
                value = int(raw)
            except ValueError:
                err.write("error: {} must be an integer\n".format(name))
                return 2
            if name == "--limit":
                limit = value
            else:
                offset = value
    role = body = None
    if sub == "append":
        role = _flag_value(sargs, "--role")
        body = _flag_value(sargs, "--body")
        if not role or body is None:
            err.write(USAGE + "\n")
            return 2
        if role not in ("user", "assistant", "system"):
            err.write("error: --role must be user, assistant or system\n")
            return 2
    client = _make_client(sargs, env, factory, err)
    if client is None:
        return 2
    if sub == "list":
        result, code = _call(lambda: client.list_threads(limit=limit, offset=offset), err)
        if code is not None:
            return code
        items = result.get("items", [])
        if "--json" in sargs:
            out.write(json.dumps({"items": items}) + "\n")
        elif not items:
            out.write("No threads.\n")
        else:
            for item in items:
                title = item.get("title") or ""
                line = "{} {}".format(item.get("id", "?"), title) if title else "{}".format(item.get("id", "?"))
                out.write(line + "\n")
        return 0
    if sub == "create":
        resp, code = _call(
            lambda: client.create_thread(
                title=_flag_value(sargs, "--title"), agent_slug=_flag_value(sargs, "--agent-slug")
            ),
            err,
        )
        if code is not None:
            return code
        if "--json" in sargs:
            out.write(json.dumps(resp or {}) + "\n")
        else:
            title = (resp or {}).get("title") or _flag_value(sargs, "--title") or ""
            thread_id = (resp or {}).get("id", "?")
            out.write("{} {}\n".format(thread_id, title) if title else "{}\n".format(thread_id))
        return 0
    if sub == "show":
        resp, code = _call(lambda: client.get_thread(pos[0]), err)
        if code is not None:
            return code
        if "--json" in sargs:
            out.write(json.dumps(resp or {}) + "\n")
            return 0
        for message in (resp or {}).get("messages") or []:
            text = str(message.get("body", ""))[:200]
            out.write("{}: {}\n".format(message.get("role", "?"), text))
        return 0
    # append
    resp, code = _call(
        lambda: client.append_message(pos[0], role, body, run_id=_flag_value(sargs, "--run-id")),
        err,
    )
    if code is not None:
        return code
    _emit(resp, sargs, out, "Message appended")
    return 0


def _cmd_devices(args, env, out, err, factory) -> int:
    sub = args[0]
    sargs = args[1:]
    pos = _positionals(sargs)
    if sub == "revoke" and not pos:
        err.write(USAGE + "\n")
        return 2
    client = _make_client(sargs, env, factory, err)
    if client is None:
        return 2
    if sub == "list":
        result, code = _call(lambda: client.list_devices(), err)
        if code is not None:
            return code
        items = result.get("items", [])
        if "--json" in sargs:
            out.write(json.dumps({"items": items}) + "\n")
        elif not items:
            out.write("No devices.\n")
        else:
            for item in items:
                out.write(
                    "{} {}/{} {} {}\n".format(
                        item.get("name", "?"),
                        item.get("os", "?"),
                        item.get("arch", "?"),
                        item.get("status", "?"),
                        item.get("lastSeenAt") or "?",
                    )
                )
        return 0
    resp, code = _call(lambda: client.revoke_device(pos[0]), err)
    if code is not None:
        return code
    if "--json" in sargs:
        out.write(json.dumps(resp or {}) + "\n")
    else:
        device_id = (resp or {}).get("deviceId") or pos[0]
        out.write("{} {}\n".format(device_id, (resp or {}).get("status", "?")))
    return 0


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
    cloud_url = _flag_value(args, "--cloud-url")
    if cloud_url:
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
    effective_cloud = (payload or {}).get("cloudBaseUrl") or _api_url(env, args)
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
    api = _api_url(env, args)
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
# entry point
# --------------------------------------------------------------------------


def main(argv=None, env=None, client_factory=None, out=None, err=None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    environ: Dict[str, str] = dict(os.environ if env is None else env)
    stdout = sys.stdout if out is None else out
    stderr = sys.stderr if err is None else err
    factory: ClientFactory = client_factory or (lambda base, token: AgentStoreDevClient(base, token=token))

    if args == ["--version"] or args == ["version"]:
        stdout.write("agentstore-sdk {}\n".format(_version()))
        return 0
    if not args or args == ["--help"] or args == ["-h"]:
        (stdout if args else stderr).write(USAGE + "\n")
        return 0 if args else 2

    verb = args[0]
    rest = args[1:]
    if verb == "doctor":
        return _doctor(rest, environ, stdout, stderr)
    if verb == "local" and rest[:1] == ["status"]:
        return _local_status(rest[1:], environ, stdout, stderr)
    if verb == "local" and rest[:1] == ["pair"]:
        return _local_pair(rest[1:], environ, stdout, stderr)
    if verb == "validate":
        return _cmd_validate(rest, stdout, stderr)
    if verb == "pack":
        return _cmd_pack(rest, stdout, stderr)
    if verb == "submit":
        return _cmd_submit_zip(rest, environ, stdout, stderr, factory)
    if verb == "status":
        return _cmd_status(rest, environ, stdout, stderr, factory)
    if verb == "preview-link":
        return _cmd_preview_link(rest, environ, stdout, stderr, factory)
    if verb == "test":
        return _cmd_test_playground(rest, environ, stdout, stderr, factory)
    if verb == "releases" and rest[:1] == ["list"]:
        return _cmd_releases_list(rest[1:], environ, stdout, stderr, factory)
    if verb == "releases" and rest[:1] == ["submit"]:
        return _cmd_releases_submit(rest[1:], environ, stdout, stderr, factory)
    if verb == "agents" and rest[:1] in (["list"], ["get"], ["package"]):
        return _cmd_agents(rest, environ, stdout, stderr, factory)
    if verb == "evals" and rest[:1] == ["list"]:
        return _cmd_evals_list(rest[1:], environ, stdout, stderr, factory)
    if verb == "evals" and rest[:1] == ["run"]:
        return _cmd_evals_run(rest[1:], environ, stdout, stderr, factory)
    if verb == "playground" and rest[:1] in (["list"], ["get"]):
        return _cmd_playground(rest, environ, stdout, stderr, factory)
    if verb == "threads" and rest[:1] in (["list"], ["create"], ["show"], ["append"]):
        return _cmd_threads(rest, environ, stdout, stderr, factory)
    if verb == "devices" and rest[:1] in (["list"], ["revoke"]):
        return _cmd_devices(rest, environ, stdout, stderr, factory)

    stderr.write(USAGE + "\n")
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
