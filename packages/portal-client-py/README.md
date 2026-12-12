# agentstore-sdk — portal client (Python)

Typed `/dev/v1` portal client (ADR-0012: this is the *portal client*, not
the agent-authoring SDK `agentstore_agent`). Stdlib only; the default
transport is `urllib` with a 30 s timeout and is injectable for tests.

```python
from agentstore_sdk import AgentStoreDevClient

client = AgentStoreDevClient(
    base_url="http://127.0.0.1:8080",          # $AGENTSTORE_API_URL
    token="ask_live_...",                      # $AGENTSTORE_TOKEN, sent as Bearer
)

client.list_releases(org_id)
client.upload_and_complete(org_id, zip_bytes, envelope)  # session -> parts -> complete
client.create_preview_token(org_id, slug, version="1.0.0")
```

Methods: `list_releases`, `submit_release_manifest`,
`create_upload_session`, `put_part`, `complete_upload`,
`upload_and_complete`, `create_preview_token`, `list_eval_suites`,
`run_eval_suite`, `list_threads`, `create_thread`, `get_thread`,
`append_message`, `list_devices`, `revoke_device`. Errors are `PortalClientError` (`status` + server
`code`); the token never appears in error messages. Mutations send
`Idempotency-Key`. Signing (Ed25519 envelope creation) stays with the
caller — see the CLI `agentstore submit --sign-key` verb. OIDC token
exchange is a separate backend slice.

Tests (no install needed — the test puts `src/` on `sys.path`):

```sh
python -m unittest discover -s packages/portal-client-py/tests
```

## CLI (`agentstore` console script)

Installing the package (`pip install agentstore-sdk`) provides an
`agentstore` command mirroring the TypeScript CLI's portal/local verbs
(top-level `test` is the remote playground dry-run, per ADR-0012):

```sh
agentstore --version
agentstore validate <manifestPath> [--json]            # local check only
agentstore pack <dir|zip> [--out FILE]                  # local ZIP (agent.json at root)
agentstore submit <zip> --org ID --envelope FILE [--json]
agentstore status [slug] --org ID [--json]
agentstore preview-link <slug> --org ID [--version V] [--ttl N] [--json]
agentstore test <slug> --org ID [--task TEXT] [--mode dry-run|live-test] [--json]
agentstore releases list --org ID [--json]
agentstore releases submit --org ID --manifest FILE --envelope FILE [--json]
agentstore agents list --org ID [--json]
agentstore agents get --org ID --slug SLUG [--json]
agentstore agents package --org ID --slug SLUG [--envelope FILE] [--json]
agentstore evals list --org ID [--json]
agentstore evals run --org ID --slug SLUG [--suite-slug SLUG] [--json]
agentstore playground list --org ID --slug SLUG [--json]
agentstore playground get --org ID --run-id ID [--json]
agentstore threads list [--limit N] [--offset N] [--json]          # /v1, no --org
agentstore threads create [--title T] [--agent-slug S] [--json]
agentstore threads show <id> [--json]
agentstore threads append <id> --role user|assistant|system --body TEXT [--run-id ID] [--json]
agentstore devices list [--json]                                    # /v1, no --org
agentstore devices revoke <id> [--json]
agentstore doctor [--json] [--strict]
agentstore local status [--json]
agentstore local pair --token-env AGENTSTORE_TOKEN [--cloud-url <url>] [--json]
```

Signing stays with the caller: `submit`/`releases submit`/
`agents package --envelope` take a JSON envelope file
(`{"keyId": ..., "alg": "ed25519", "sig": ...}`) — stdlib-only builds do
not sign locally. Agent-authoring verbs (`dev`, emulator) remain in the
TypeScript CLI; this package is the portal client (ADR-0012).

Environment: `AGENTSTORE_API_URL` (default `http://127.0.0.1:8080`, or
`--api-url`), `AGENTSTORE_TOKEN` (portal bearer token — read from env or
`--token-env`, never printed), `LOCAL_CORE_URL` (default
`http://127.0.0.1:4317`). PowerShell 5.1: `$env:AGENTSTORE_TOKEN = "..."`
in the same terminal first. Exit codes: 0 ok, 1 failure, 2
usage/missing env, 3 Local Core not running (`local`).
