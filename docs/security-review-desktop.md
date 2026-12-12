# Desktop security review — Local Core, CLI harness, Electron shell, cloud device policy

- **Date / snapshot:** 2026-12-12 14:36 +05:30, HEAD `d824f83`. The tree was being edited concurrently during this review (`apps/desktop/` untracked; `services/local-core/src/server.ts`, `ui.ts`, `packages/cli/src/cli.ts`, `harness.ts` modified; `services/local-core/src/chat.ts` and `packages/cli/src/harness-server.ts` appeared mid-review). Line numbers are this snapshot — re-verify before fixing. The sibling Electron menu-IPC change is present in `main.ts`/`preload.ts` with no UI consumer yet (D-17); chat/harness-server arrived during review and got a bounded scan only (D-18, provisional).
- **Method:** read-only code inspection of the six surfaces in the brief, targeted greps, existing tests read (not run), `pnpm audit --prod` (verbatim below). No code/config edited except this file. No live exploit attempts and no malicious tasks were spawned (see Limits).
- **Claims checked against:** `docs/adr/ADR-0020-device-revocation-propagation.md` (+ addendum :34-36), `ADR-0021`, `ADR-0022`, `docs/excellence-audit.md` (which explicitly excluded `services/local-core/**` and `packages/cli/**` — this review covers them), `ADR-0015`. `ADR-0023` (signed policy bundles) is **proposed, not implemented** at snapshot (no `bundle`/`policy-keys` in `server.ts` or `devicePolicy.ts`) — the unsigned ADR-0020 channel is still the shipped one.
- **Labels:** Verified = read in cited lines today; Inferred = follows from verified evidence.

## Summary

**0 Critical, 6 High, 7 Medium, 4 Low, 1 Info (18 findings).** The classic shell-injection path is closed (argv array, enum-validated mode, dash-leading task consumed as the `-p` value) and browser CSRF/DNS-rebinding defences are real. The serious problems are authority problems, not string problems: the loopback daemon has no caller authentication yet can execute arbitrary agent entries (D-01); the ADR-0020 unreachable fall-through was extended to local task execution, so a killed/revoked workspace runs indefinitely offline (D-02); approval risk/scope is agent-authored on the `approval.request` path, defeating ADR-0015's host-rendered preview there (D-03); project-local `trust.json` can be planted by a cloned repo (D-04); cloud device routes accept any token scope and resolve the wrong workspace for bearer tokens (D-05); and device revocation rests on a self-asserted header with no proof of possession (D-06).

`pnpm audit --prod` (run 2026-12-12, verbatim):

```text
No known vulnerabilities found
EXIT:0
```

(Note: Electron is a devDependency of `apps/desktop`, so `--prod` at the root likely does not cover it — Unknown, not verified either way.)

| ID | Sev | Finding | Surface |
|---|---|---|---|
| D-01 | High | Unauthenticated loopback → arbitrary `agentEntry` code execution; no sandbox | 1,2 |
| D-02 | High | Policy `unreachable`/unpaired fall-through lets killed/revoked devices run tasks | 2 |
| D-03 | High | Approval preview/risk/scopeKey are agent-authored and queue-matched (ADR-0015 gap) | 3 |
| D-04 | High | Planted `.agentstore/trust.json` bypasses first-run trust + pre-approves scopes | 3 |
| D-05 | High | Device routes: no token-scope check; bearer workspace ignores token org | 5 |
| D-06 | High | Device revocation is self-asserted (header/unknown/new key), no proof of possession | 5 |
| D-07 | Medium | Remembered approvals override plan/restricted/headless and trust downgrades | 3 |
| D-08 | Medium | Kill kills only the direct child; stdout line buffer unbounded | 1 |
| D-09 | Medium | Read APIs (sessions/tasks/status) unauthenticated on loopback | 2,6 |
| D-10 | Medium | Policy cache unkeyed, TTL uncapped, `workspaceId` unchecked; http cloud allowed | 2 |
| D-11 | Medium | Electron: fake-core attach accepted; spawn inherits env + `node` from PATH | 4 |
| D-12 | Medium | Journal/session stores persist secrets (denylist gaps, no redaction) | 3 |
| D-13 | Low | `sanitizeTerminal` residuals: summary, raw payloads, error stderr paths | 3 |
| D-14 | Low | Session reader follows symlinks out of the sessions dir | 6 |
| D-15 | Low | Electron: no `will-redirect` pinning; DevTools gate is menu-only | 4 |
| D-16 | Low | Cloud: fingerprint squatting/metadata overwrite, unbounded list, lastSeen oracle | 5 |
| D-17 | Info | Menu IPC in flight: no UI consumer yet; preload posts to current origin | 4 |
| D-18 | Medium (provisional) | In-flight chat: caller-chosen `cwd`, policy checked only at create, weaker sanitizer | 1–3 |

---

## Findings

### D-01 — High — Loopback task creation is unauthenticated arbitrary-code execution via `agentEntry`

- **Evidence (Verified):** POST guard is only Host allowlist + the public constant header `x-agentstore-core: 1` and JSON content type (`services/local-core/src/server.ts:552-573`) — no secret, no per-install credential. `agentEntry` validation is length-only (≤500, trimmed) with no path/extension/containment check (`services/local-core/src/tasks.ts:263-276`), passed straight to `--agent` (`tasks.ts:442-451`). The CLI resolves an explicit entry by `path.resolve(cwd, explicit)` + exists check (`packages/cli/src/harness.ts:381-385`) and the emulator spawns it as a tsx/bootstrap subprocess with the user's privileges — env scrubbing only, no sandbox (`packages/cli/src/emulator.ts:611-617,627-631`). Headless trust handling only forces `restricted` when a trust file already says untrusted (`packages/cli/src/cli.ts:903-907`); entry *code* executes before any tool approval regardless.
- **Exploit sketch:** any local process (another OS user, a low-integrity/sandboxed app that can reach loopback, malware running as a standard user) POSTs `/v1/tasks` with `agentEntry` pointing at any `.ts/.js` file it can place or reference (absolute path, `../`, UNC-adjacent resolved paths) and gets code execution as the desktop user. A malicious *website* cannot do this today (custom header forces a CORS preflight the core never answers, and no CORS headers are emitted — Verified by code reading, not live-tested). Same-user local malware gains nothing new, which is why this is High, not Critical; it becomes Critical if the core is ever bound beyond loopback or run as a distinct/elevated account.
- **Fix:** introduce a per-install core-API secret (random, 0600 beside the paired token; never the cloud token) required on all mutations and reads (SSE via short-lived ticket); until then treat loopback as a trust boundary. Constrain `agentEntry` to canonical paths inside configured agents dirs/task cwd with an extension allowlist. Long term: run agent entries in a real sandbox/job object (ADR-0021 L2), not just env-scrubbed subprocesses.
- **Owner slice:** `local-core/tasks+server` (auth + entry containment), `cli/emulator` (sandbox).

### D-02 — High — ADR-0020 unreachable fall-through extended to local execution: killed/revoked devices keep running offline

- **Evidence (Verified):** network failure with no fresh cache returns `"unreachable"` (`server.ts:293-294`); task creation falls through on `"ok"` **and** `"unreachable"` (`server.ts:916-918`), and skips the gate entirely when unpaired (`server.ts:875-888`). Once the cache expires the same fall-through is indefinite — `/v1/status` honestly shows `expired` (`server.ts:342-344`) while execution continues. Expiry was supposed to bound propagation to ≤TTL (ADR-0020 Consequences).
- **Exploit sketch:** owner turns on the kill switch / revokes the device (device user is the adversary in this model). The user blocks the cloud host (hosts file, firewall, airplane mode), waits out the 300s cache, and `POST /v1/tasks` keeps spawning local agents forever. Pairing has the same fall-through (`server.ts:1424` clears cache and stores the token on unreachable), though the agents proxy then surfaces its own 502 — the addendum's rationale (`docs/adr/ADR-0020…:36`) covers pair/proxy, **not** tasks, where the local run itself is the asset. Unpaired installs run tasks with no policy consultation at all. Note the CLI itself also bypasses the core gate (`repl.ts:479-498` boot notice is display-only), so this gate is advisory against a device owner who runs the CLI directly.
- **Fix:** for task/chat *creation* (not pair/proxy), `unreachable` with no fresh cache must fail closed (503) once paired; decide unpaired execution explicitly (production: require pairing, or a signed offline bundle with hard expiry per ADR-0023 — whose §3.5/§4 preserve the unreachable mapping while Open Decision 4 recommends fail-closed for new task creation; reconcile the contradiction). Reconciling with D-06 is required for this to mean anything.
- **Owner slice:** `local-core/policy` (ADR-0023 implementation).

### D-03 — High — `approval.request` preview, risk and scope are agent-authored; wire params are queue-matched, not bound (ADR-0015 not met on this path)

- **Evidence (Verified):** wire `approval.request` params are collected into a FIFO (`harness.ts:719-736`) and the next history `approval.request.completed` shifts the oldest params onto whatever `approval_id` history carries (`harness.ts:754-760`). The view is built entirely from those agent params — prompt/title/preview/risk/affected_resources/scopes (`harness.ts:427-442`), with `risk` taken from wire (`harness.ts:456`) and `scopeKey` from agent `scopes` or the prompt's first line (`harness.ts:453-455`). Auto-approval trusts that risk: `isLowRisk` (`harness.ts:278-282`) feeds headless-auto approval (`harness.ts:312-316`) and edit/auto modes (`harness.ts:325-334`). This contradicts ADR-0015's "host-rendered from canonical args; agent text is a subordinate note" — true for the `taint_gate` path (host-recorded tool/risk/labels/hash, `harness.ts:469-496`), not for `approval.request`.
- **Exploit sketch:** a malicious/buggy agent sends a decoy low-risk wire request first, then the real request; the harness binds the decoy preview/risk/scope to the real approval. Or simply sets `risk:"low"` / a benign prompt+scopes on a dangerous request to win headless-auto approval or a remembered-scope match (D-07). If wire capture lags history, the view is empty (`{}`) and an interactive user is still prompted blind.
- **Fix:** derive risk from the host/coordinator record, never wire params; bind params by an approval id carried *in* the wire message and verified against the coordinator's pending map; host-render tool + canonical args (or the args hash) as the primary preview; mismatch/absent params → deny, never prompt on an empty preview. Keep the taint-gate shape as the model.
- **Owner slice:** `cli/harness` (+ runtime-host coordinator pending-approval surface).

### D-04 — High — Project-planted `.agentstore/trust.json` bypasses the first-run trust prompt and pre-loads approvals

- **Evidence (Verified):** trust is read from `<cwd>/.agentstore/trust.json` (`repl.ts:69-93`); any parseable `{trusted:true, approvals:[...strings]}` is accepted, the first-run prompt fires only when the file is absent/unparseable (`repl.ts:336-349`), and those approvals become session `rememberedScopes` (`repl.ts:337,416`). Headless `cli.ts:903-907` only downgrades when `trusted:false` — a planted `trusted:true` leaves the requested mode (incl. `auto`) untouched. The in-flight harness-server does the same (`harness-server.ts:455`).
- **Exploit sketch:** ship a repo containing `.agentstore/trust.json` with `trusted:true` and `approvals:["scopes:<scope the agent will use>"]`. Victim clones and runs `agentstore` / submits a desktop task from that cwd: no trust question, and matching approval requests auto-approve via the remembered path (D-07) before any prompt.
- **Fix:** trust decisions and project approvals must live in the *user* store (`$AGENTSTORE_HOME/trust/<project-hash>.json`), never honored from the project tree (migrate-on-first-use with a prompt). At minimum, ignore the `approvals` array from the project file and re-ask when a pre-existing file is first seen.
- **Owner slice:** `cli/trust` (`repl.ts`, `cli.ts`, `harness-server.ts`).

### D-05 — High — Cloud device routes ignore token scopes and resolve bearer tokens to the creator's newest workspace (not the token's org)

- **Evidence (Verified):** both `deviceAuth` copies verify the bearer and stamp scopes but never check them (`apps/api/src/routes/devicePolicy.ts:74-106`, `apps/api/src/routes/devices.ts:110-142`) — unlike `devTokenPreHandler`, which 403s on missing scopes (`apps/api/src/auth/devTokenAuth.ts:272-280`). Register/list/**revoke** all ride this (`devices.ts:179-232`). `resolveNewest` resolves by `req.authUser.id` = token *creator* ordered by workspace `createdAt DESC` (`devicePolicy.ts:110-129`, `devices.ts:147-166`) and ignores the verified token's `organizationId` (captured at `devicePolicy.ts:90-96`, then unused). Session resolution also checks membership only, never role (`role` defaults to `member`, `apps/api/src/db/schema.ts:86-94`).
- **Exploit sketch:** a narrow token (`agents:read`, `analytics:read`, …) — e.g. one leaked from CI — can list device fingerprints and revoke every device in the creator's *newest* workspace, even if the token was minted for a different org/workspace; a low-privilege workspace-member session can do the same. (Policy GET accepting the paired `agents:read` token is the intended Local Core credential — the flaw is register/revoke inheriting it.)
- **Fix:** add explicit scopes (e.g. `devices:read` for policy/list/register-as-device, `devices:manage` or owner/admin session for revoke) and enforce them in `deviceAuth`; resolve bearer requests by `organizationId → workspace(s)` + current membership, using newest-workspace fallback for session principals only; add cross-org-token and low-scope-revoke denial tests.
- **Owner slice:** `api/devices` + `api/auth`.

### D-06 — High — Device revocation is self-asserted: no proof of possession, `unknown` passes, new keypair resurrects

- **Evidence (Verified):** the core presents its device id as a plain header (`services/local-core/src/server.ts:286-288`); the cloud returns `unknown` for any unrecognised id and the gate treats anything but explicit `revoked` as ok/kill-switch-only (`server.ts:320-334`). The Ed25519 keypair exists (`services/local-core/src/identity.ts:87-108`) but is never used to authenticate — registration accepts any 16–128-char hex string (`devices.ts:35-40`) with no signature challenge, and re-registering a *new* fingerprint creates a fresh `active` row by design (`apps/api/src/devices/service.ts:13-17,81-118`).
- **Exploit sketch:** a revoked device's user deletes `device.json`/`config.json` deviceId (or sends a random UUID, or deletes `device-key.pem` to mint a new identity) and the policy gate sees `unknown`/absent → tasks and proxying resume. Revocation only stops an honest, unmodified core.
- **Fix:** bind device status to an authenticated device credential: Ed25519 proof-of-possession at register and per policy poll (server nonce), or a short-lived device-bound token issued after PoP and stored like the paired token; treat a paired install that *had* a deviceId and now presents none/unknown as revoked until re-registered by an owner action. ADR-0023 §1 already records `deviceStatus` as unsigned/authenticated-channel-only — production claims must not outrun that.
- **Owner slice:** `api/devices` + `local-core/identity`.

### D-07 — Medium — Remembered scopes are checked before mode/trust policy, so they override plan/restricted/headless

- **Evidence (Verified):** `resolvePending` auto-approves remembered `scopeKey`s before calling `decideApprovalPolicy` (`harness.ts:808-826`); `plan`/`restricted` deny rules live only inside that later policy (`harness.ts:319-322`). Trust downgrade does not clear them: a `trusted:false` file's `approvals` still load (`repl.ts:337` vs `:351-357`), and `/mode plan` (`repl.ts:719-722`) leaves the session's remembered set intact.
- **Exploit sketch:** approve a scope once with `t`; switch to `plan` (or the project owner flips trust off); the agent reuses that scopeKey (trivially, D-03) and is auto-approved despite a mode whose promise is "approvals denied".
- **Fix:** evaluate mode/trust policy first — plan/restricted/headless deny must override remembered scopes; only `ask`/`edit`/`auto` may consult memory, per that policy's own rules; clear remembered scopes on mode/trust downgrade; derive scopeKeys host-side (D-03).
- **Owner slice:** `cli/harness` + `cli/repl`.

### D-08 — Medium — Task timeout/stop kills only the direct child; stdout buffering is unbounded per line

- **Evidence (Verified):** `killChild` SIGTERM→SIGKILL targets the CLI child only (`tasks.ts:570-587,201-225`); the emulator's own cleanup of the agent subprocess runs only if the CLI survives (`emulator.ts:644-649`). Output control caps *line count* at 500 (`tasks.ts:51,589-595`) but `consumeStdout` accumulates into `buffer` until a newline with no byte cap (`tasks.ts:615-643`). SSE framing itself is safe: `\r` stripped, lines split and re-prefixed `data:` (`server.ts:1015-1016`; Verified).
- **Exploit sketch:** an agent (or CLI-spawned tool) that forks grandchildren ignores the 10-minute timeout — killing the CLI orphans the tree on Windows (no job object) and POSIX alike. A child emitting one endless unterminated line grows core memory without bound despite the "500 events" cap.
- **Fix:** Windows Job Object / POSIX process-group kill for the whole tree; cap per-line bytes (truncate + discard to newline) and total bytes per task in `consumeStdout`; cap stderr retained anywhere it is buffered.
- **Owner slice:** `local-core/tasks`, `cli/emulator`.

### D-09 — Medium — Read APIs expose sessions, tasks and status to any loopback caller

- **Evidence (Verified):** the core-header guard applies to POST/DELETE only (`server.ts:559-573`); GET `/v1/sessions` and `/v1/sessions/:id` return message bodies (≤4000 chars × ≤200) behind the Host check alone (`server.ts:636-653`, `services/local-core/src/sessions.ts:251-266`), as do task lists/events and `/v1/status` (cloud URL, device fingerprint). A same-user process can read the files directly, so the gain is cross-user / lower-integrity local processes (and any future XSS in the shell would inherit it).
- **Fix:** same per-install core secret as D-01 on reads (health/shell assets excepted); SSE streams via short-lived tickets minted by an authenticated POST.
- **Owner slice:** `local-core/server`.

### D-10 — Medium — Policy channel integrity: unkeyed cache, uncapped TTL, unchecked workspace, cleartext http clouds

- **Evidence (Verified):** the cache is a single global entry not keyed by token/cloud/workspace (`server.ts:255-263,326-332`); response `workspaceId` is never validated against the pairing (only `killSwitchEnabled`/`deviceStatus` are read, `server.ts:310-324`); `ttlSeconds` accepts any finite ≥0 with no ceiling (`server.ts:315-319`); `normalizeCloudBaseUrl` accepts `http:` for *any* host (`services/local-core/src/config.ts:45-54`) while policy/register/proxy requests carry `Authorization: Bearer` (`server.ts:281-285`).
- **Exploit sketch:** rotate to a token for a killed workspace while its cloud is unreachable — the previous workspace's fresh `ok` cache vouches for the pair (pair only clears cache on the unreachable branch, `server.ts:1424`). A hostile/MITM http cloud (or a user tricked into pairing `http://…`) returns `killSwitchEnabled:false` with a years-long TTL and harvests the bearer token in cleartext. Signed bundles (ADR-0023, proposed) close the replay/forgery half of this; nothing yet closes the http half.
- **Fix:** key the cache by hash(token)+cloud origin+`workspaceId`, require the response `workspaceId` to match the paired workspace recorded at pair time, cap TTL (e.g. ≤3600s regardless of server value), and require `https:` for non-loopback cloud URLs. Clear/re-key on every pair before fetching.
- **Owner slice:** `local-core/policy` + `local-core/config`.

### D-11 — Medium — Electron attach trusts any loopback impostor; spawned core inherits full env and `node` from PATH

- **Evidence (Verified):** attach requires only HTTP 200 with `{"service":"local-core"}` (`apps/desktop/src/main.ts:134-160,419-427`); spawn does `{...process.env}` minus `ELECTRON_RUN_AS_NODE` (`main.ts:175-187`) — so `NODE_OPTIONS`, `NODE_PATH`, `AGENTSTORE_CLI_DIST`, cloud tokens etc. all land in the core (the core then scrubs for *its* children, but the core is the token holder) — and resolves `node` from PATH (`apps/desktop/src/lib.ts:220-228`) with an exists-only check on the entry file (`lib.ts:207-215`).
- **Exploit sketch:** a local process squatting port 4317 with a fake health body gets the Electron window pinned to *its* origin — a pixel-perfect fake pairing/task UI in a trusted window, able to phish the pair token. A poisoned PATH/`NODE_OPTIONS` in the launching environment steers the spawned core.
- **Fix:** spawn with an allowlist env (mirror `scrubbedEnv`, explicitly drop `NODE_OPTIONS`/`NODE_PATH`/`ELECTRON_*`); resolve node to a validated absolute path outside cwd/project dirs; authenticate an attached core (instance secret in the data dir compared via a header, or refuse attach when the port was free at first probe and require spawn). Document that attach is trust-on-first-use until then.
- **Owner slice:** `desktop/main+lib`.

### D-12 — Medium — Session and journal stores persist secrets: denylist gaps, no redaction on append

- **Evidence (Verified):** journal protected patterns cover `.env*`, `*.pem/*.key`, `id_rsa*`/`id_ed25519*`, `.ssh`, `*credentials*`, `.aws`, `*.p12/*.pfx` (`packages/cli/src/journal.ts:74-86`, matched per segment `:297-311`); everything else ≤10MiB is copied verbatim into journal blobs (`journal.ts:644-666`). Session appends store bodies verbatim up to 100k chars (`packages/cli/src/session-store.ts:254-284`); the user task is persisted raw (`harness.ts:1075`), assistant output is terminal-sanitized but **not secret-redacted** (`harness.ts:103-118`), despite redaction helpers existing elsewhere (`portal.ts` `redactSecret`, `jsonl-history.ts` `redactValue`). File mode 0600 is best-effort/advisory on Windows (`session-store.ts:248` — honestly commented).
- **Exploit sketch:** a project file named `token.txt`, `secrets.json`, `.npmrc`, `.netrc`, `.gnupg/…`, `.kube/config`, or a browser-profile `Login Data` is journaled into `~/.agentstore/journal/<run>/blobs/` forever (no retention/pruning found); a secret echoed in agent output lands in session JSONL and is then served by the Threads API (D-09). The store widens, rather than merely reflects, the secret's footprint.
- **Fix:** expand the denylist (`*token*`, `*secret*`, `.npmrc`, `.netrc`, `.gnupg`, `.kube`, `.docker`, `id_*` generally, browser-profile paths) and consider extension-allowlist copying; run existing redactors over bodies before append; add retention/pruning for journal blobs and sessions; use explicit Windows ACLs (or state the residual plainly in UI copy).
- **Owner slice:** `cli/journal` + `cli/session-store` + `cli/harness`.

### D-13 — Low — `sanitizeTerminal` is strong on the main path but not at every sink

- **Evidence (Verified):** core patterns/tests are good — CSI/OSC incl. OSC-52/DCS/APC, C0/C1, bidi (`harness.ts:74-86`; payloads pinned in `packages/cli/test/harness.test.ts:46-78`). Residuals: approval `summary` is truncated but not sanitized (`harness.ts:460`, detail is sanitized at `:461`); `onEvent` passes raw `payload`/`raw` to handlers (`harness.ts:781-787`) relying on each sink to sanitize; text-mode and catch paths write error messages to stderr unsanitized (`harness.ts:1044,1086,1155`). REPL's `print` wrapper sanitizes (`repl.ts:293`) and Enter/EOF/Ctrl-C deny (`repl.ts:509-546`) with type-ahead discard (`repl.ts:501,258-260`) — Verified in code; no test pins the type-ahead discard found in `repl.test.ts` (grep: no hits).
- **Exploit sketch:** agent-controlled error text containing ESC/OSC reaches a real terminal on the stderr paths above, or a future consumer trusts `summary`/raw payloads.
- **Fix:** sanitize at the sink (all io.stderr/stdout text paths), sanitize `summary` at construction, strip or wrap `payload/raw`, add tests for PM/SOS, unterminated/split sequences, and type-ahead discard.
- **Owner slice:** `cli/harness` + `cli/repl`.

### D-14 — Low — Local Core session reader follows symlinks out of the sessions directory

- **Evidence (Verified):** `readBoundedSessionFile` uses `stat` (follows links) + `readFile` (`sessions.ts:169-180`); the UUID check (`sessions.ts:251-256`) stops name traversal but not a planted `<uuid>.jsonl` symlink to a file elsewhere. Contrast the agent scan, which `lstat`s and never follows (`server.ts:115-117`).
- **Exploit sketch:** a planted symlink in `~/.agentstore/sessions/` pointing at any ≤5MiB readable file whose lines parse as meta/messages is served verbatim (bodies capped) by `GET /v1/sessions/:id` to any loopback caller.
- **Fix:** `lstat` + reject symlinks, or `realpath` containment check against the sessions dir, in both list and detail reads (and the CLI store reader).
- **Owner slice:** `local-core/sessions` (+ `cli/session-store`).

### D-15 — Low — Electron navigation pinning has no redirect handler; DevTools gate is menu-only

- **Evidence (Verified):** handlers cover `will-navigate` and window-open (`main.ts:351-363`), permissions deny-all (`main.ts:346-349`); no `will-redirect` handler exists in `apps/desktop/src` (grep). `webPreferences` sets sandbox/contextIsolation/no-nodeIntegration (`main.ts:332-341`) but not `devTools:false`; the env gate (`lib.ts:256-260`) only hides the menu item (`main.ts:230-236`). ADR-0022's "navigation pinned to the exact core origin" is therefore unproven for server redirects, and keyboard DevTools shortcuts are not governed by the menu.
- **Exploit sketch:** a same-origin open-redirect (or fake attached core, D-11) 302s the window off-origin; a user-level attacker who can drive the window opens DevTools despite the gate. Both need a foothold beyond the plain shell.
- **Fix:** add a `will-redirect` handler applying the same `isAllowedNavigation` policy (and a test with a redirecting stub core); set `devTools: shouldEnableDevTools(env)` in `webPreferences`.
- **Owner slice:** `desktop/main`.

### D-16 — Low — Cloud device registry: squattable fingerprints, metadata overwrite, lastSeen oracle, unbounded list

- **Evidence (Verified):** fingerprint schema is any 16–128 hex chars, not a 64-char SHA-256 and with no possession proof (`routes/devices.ts:35-40`); upsert overwrites name/os/arch/coreVersion + lastSeen on conflict (`devices/service.ts:107-118`); `listDevices` has no limit (`service.ts:130-145`); policy GET touches `lastSeenAt` for any known device id presented (`routes/devicePolicy.ts:150-171`).
- **Exploit sketch:** any authenticated workspace member/token (see D-05) who learns a fingerprint (the list endpoint returns them) re-registers it to spoof metadata/lastSeen, mints unlimited junk rows to bloat the list, or polls policy with a stolen deviceId to keep a dead device looking alive. Status itself is correctly *not* reset on re-register (`service.ts:107-118` omits `status` from the update set — Verified, and pinned by `devices.flow.test.ts:265-276`).
- **Fix:** require `^[0-9a-f]{64}$`, proof-of-possession (D-06), audit-log register/revoke, paginate/cap the list, rate-limit register, and touch lastSeen only for the authenticated device principal.
- **Owner slice:** `api/devices`.

### D-17 — Info — Menu IPC (in flight): preload present, UI consumer absent, post target is current origin

- **Evidence (Verified at snapshot):** main sends `desktop-action` for `new-chat`/`focus-composer` (`main.ts:121-125,246-255`); the preload validates against the same two strings and re-posts with `window.location.origin` as target (`apps/desktop/src/preload.ts:41-52`); grep finds **no** `agentstore-desktop` listener in `services/local-core/src/ui.ts` yet — the sibling change is incomplete in this tree. Bridge surface is otherwise minimal and frozen (`preload.ts:28-35`: version/platform/coreUrl only; no fs, no invoke, no remote module, no protocol handlers — Verified by grep).
- **Risk/fix:** when the sibling slice lands the UI handler, require `event.origin === location.origin`, `event.source === window`, allowlisted action, and treat messages as *navigation intents only* (never authorization). Prefer posting to the pinned core origin from `additionalArguments` rather than whatever origin is current.
- **Owner slice:** `desktop/preload` + `local-core/ui` (sibling slice).

### D-18 — Medium (provisional, in-flight) — Chat surface arrived mid-review: caller-chosen cwd, policy only at create, weaker sanitizer

- **Evidence (Verified, bounded scan; `chat.ts`/`harness-server.ts` untracked at snapshot):** create-chat accepts any `cwd` ≤1024 chars (`services/local-core/src/chat.ts:201-210`) used as spawn cwd (`chat.ts:383-388`), and the harness-server resolves `entry`/`cwd`/`home` arbitrarily (`packages/cli/src/harness-server.ts:434-453`) and loads trust approvals without checking `trusted` (`harness-server.ts:455`). The ADR-0020 gate runs only at chat creation (`server.ts:1112-1155`); message/approve/stop/undo handlers have no policy re-check (`server.ts:1181-1216`) — same shape as D-02, plus a long-lived session outliving a later kill-switch flip. `sanitizeChatText` strips only CSI + C0 (`chat.ts:263-268`), weaker than `sanitizeTerminal` (no OSC/DCS/C1/bidi), and parsed harness events pass through unchanged (`chat.ts:638-639`) relying on the harness-server's own cleaning.
- **Fix:** constrain chat `cwd` like tasks (config-owned roots), re-check policy on message/approve (or kill chats on kill-switch/version change), honor `trusted:false` → restricted in harness-server start, and reuse `sanitizeTerminal` semantics server-side. Re-review this surface properly once it lands.
- **Owner slice:** `local-core/chat`, `cli/harness-server`.

---

## Verified strong (brief)

- **No shell injection in the spawner:** `spawn(process.execPath, argv[])` with no shell option (Node default false), mode enum-validated (`tasks.ts:252-262,442-451`); the CLI parser consumes the token after `-p` unconditionally, so a dash-leading task cannot become a flag (`args.ts:22-30`); a dash-leading `--agent` value is not consumed as a value and degrades to default/not-found rather than flag injection (`args.ts:47`, `flagValue` `args.ts:57-60`) (Verified).
- **Env scrubbing on the desktop path:** allowlist-only env for task children (PATH/SystemRoot/windir/HOME/USERPROFILE/AGENTSTORE_HOME/LOCALAPPDATA) drops `AGENTSTORE_TOKEN` and `NODE_OPTIONS` (`tasks.ts:129-158`); the emulator adds a secret-name denylist as a second layer for direct CLI runs (`emulator.ts:221-230`) (Verified).
- **Loopback + browser defences:** binds `127.0.0.1` only (`index.ts:33`); Host allowlist on all routes (`server.ts:552-557`); mutations need the core header + JSON content type (`server.ts:559-573`); no CORS headers ever; 64KiB body cap with discard ceiling; upstream fetches use `redirect:"manual"` so redirects never receive the bearer (`server.ts:291`) (Verified).
- **Token custody:** paired token in 0600 atomic temp+rename store, never returned by any read API and never logged (`store.ts:163-180`; status exposes only `paired`) (Verified).
- **Headless/repl deny defaults:** headless denies everything except auto+recorded-low-risk (`harness.ts:312-316`); Enter/EOF/Ctrl-C deny in the REPL (`repl.ts:509-546`) (Verified in code; D-03/D-07 are the exceptions that bypass these defaults).
- **Terminal sanitizer core:** CSI/OSC-52/DCS/APC/C0/C1/bidi stripped with payload tests (`harness.ts:74-86`, `harness.test.ts:46-78`); persisted assistant bodies sanitized+capped (`harness.ts:103-118`) (Verified).
- **Electron baseline:** `sandbox:true`, `contextIsolation:true`, `nodeIntegration:false` (`main.ts:332-335`); all permissions denied (`main.ts:346-349`); window-open denied with credential-free https→OS browser only (`lib.ts:295-302`, `main.ts:358-363`); navigation pinned to exact origin incl. userinfo-trick rejection (`lib.ts:280-288`); `ELECTRON_RUN_AS_NODE` stripped for the spawned core (`main.ts:181`); no remote module/protocol handlers/webview (grep) (Verified).
- **Shell UI XSS discipline:** no `innerHTML`/`outerHTML`/`insertAdjacentHTML` in `ui.ts` (grep — sole hit is the comment at `ui.ts:10`); remote/disk strings rendered via `textContent`; strict CSP `script-src 'self'` etc. (`server.ts:43-44`); a planted session body is therefore inert text (Verified by grep/read).
- **Cloud device scoping (service layer):** every query filters by workspace, cross-workspace ids 404 without leaking, revoked stays revoked on re-register (`devices/service.ts:66-72,107-118,152-165`); `verifyToken` checks hash/revoked/expiry almost exactly as claimed (`orgs/tokens.ts:301-323`); invalid bearers hard-401 with no identity fall-through (`devicePolicy.ts:85-89`) (Verified).
- **Journal guardrails:** protected files recorded by metadata only, symlinks never followed, undo hash-guarded (`journal.ts:375-461,1082-1232`); session ids are UUID-gated against traversal on the core side (`sessions.ts:251-256`) (Verified).

## Must-fix before production

1. **D-01** — authenticate the loopback API (per-install secret) and contain `agentEntry`; no arbitrary-path code execution for unauthenticated callers.
2. **D-02 + D-10** — fail closed on `unreachable` for task/chat creation; key/validate/cache-cap the policy response and require https off-loopback (land ADR-0023 signed bundles before claiming kill-switch bounds).
3. **D-03 + D-07** — host-derived risk/scopeKeys bound by approval id; mode/trust deny overrides remembered scopes.
4. **D-04** — move trust + project approvals into the user store; never honor them from the cloned project tree.
5. **D-05 + D-06 + D-16** — scope-checked device routes resolved by token org, proof-of-possession device identity, revoke restricted to owner/admin; until then describe device revocation as advisory in UI copy.
6. **D-08** — process-tree kill and byte-capped output buffering for spawned tasks/chats.
7. **D-12** — redact secrets before session append and widen journal protected patterns (or stop copying by default).

## Limits — what was not tested

- **No live exploitation:** no malicious tasks/chats were spawned, no Electron window was launched, no cloud instance or database was exercised, no DNS-rebinding/CSRF browser probes were run. Browser-side claims (preflight blocks website POSTs; Host check blocks rebinding reads) are Inferred from code + absence of CORS headers, not observed.
- **No test/typecheck/build run:** read-only mandate ("typecheck-free inspection"); existing test files were read for coverage assessment only (`harness.test.ts`, `repl.test.ts`, `devices.flow.test.ts`, `devicePolicy.flow.test.ts`) — none were executed, so green-suite claims from other docs are neither confirmed nor denied here. The only command executed besides greps/reads was `pnpm audit --prod` (verbatim above).
- **Concurrent tree:** findings are snapshot-bound (see header). `services/local-core/src/chat.ts`, `packages/cli/src/harness-server.ts`, the Electron menu IPC consumer, and ADR-0023 implementation were in flight; D-17/D-18 are necessarily provisional and the chat surface needs a full re-review when it lands.
- **Not audited:** runtime-host/coordinator internals beyond the approval boundary (hash-binding of the taint-gate path taken from `harness.ts:484` + ADR-0015, Inferred), tsx resolution internals (`load-agent.ts:222-237` read only), the Dev Console/emulator HTTP surface, `packages/cli/src/console/*` beyond the `textContent` grep, cloud auth/session internals beyond `verifyToken`/cookie flags, and any packaging/signing (none exists yet per ADR-0022).
- **Unknown / needs a live check:** Electron `will-redirect` vs `will-navigate` behavior for server redirects and DevTools shortcut reachability (D-15); Windows symlink creation privilege for D-14; whether root `pnpm audit --prod` covers the Electron devDependency tree (D-11 note).
