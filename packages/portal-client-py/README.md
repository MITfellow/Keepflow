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
`run_eval_suite`. Errors are `PortalClientError` (`status` + server
`code`); the token never appears in error messages. Mutations send
`Idempotency-Key`. Signing (Ed25519 envelope creation) stays with the
caller — see the CLI `agentstore submit --sign-key` verb. OIDC token
exchange is a separate backend slice.

Tests (no install needed — the test puts `src/` on `sys.path`):

```sh
python -m unittest discover -s packages/portal-client-py/tests
```
