# ADR-0021: Local permission taxonomy (C-4) — vocabulary, risk levels, plain language, review tier

- **Status:** proposed (vocabulary accepted for CP2 checkpoint; enforcement lands with Local Kernel L2)
- **Date:** 2026-12-11
- **Owner:** coordinator
- **Related:** ADR-0019, ADR-0020; P2 change C-4; Brief F §4.5 (rules engine), §4.4 (instruction layers); contracts token scopes (`packages/contracts/src/index.ts:500` — portal API scopes, a different axis, unchanged)

## Context

P2 C-4 requires a local permission taxonomy distinct from portal API token scopes (`agents:read`, `releases:submit`, … — those authorize API calls, not device capabilities). The Local Kernel (L2) will enforce grants like `{scope, projectId, agentSlug, pattern?, origin, expiresAt}` through the shared policy engine. This ADR freezes the vocabulary now so manifest `local` block (C-3), Permission Review sheet (web + clients), CLI modes (Brief F §4.5), and review policy all speak one language. No enforcement code lands with this ADR.

## Decision

### Scopes (closed set v1)

| Scope | Risk | Plain language (UI copy) | Pattern examples |
|---|---|---|---|
| `fs.read` | low | "Can read files in the folders you choose" | path globs / project roots |
| `fs.write` | medium | "Can change files in the project folder" | workspace_write tier |
| `fs.delete` | high | "Can delete files — asks you first, recorded in the journal" | path globs |
| `shell.exec` | high | "Can run commands you approve" | parsed command prefixes (never raw regex — F §4.5) |
| `process.manage` | high | "Can start and stop programs it started" | child processes only |
| `git.read` | low | "Can inspect repository history and status" | — |
| `git.write` | medium | "Can stage and commit in this repository — pushing asks" | branches/worktrees |
| `clipboard.read` / `clipboard.write` | medium | "Can read/write the clipboard when you paste or approve" | per-use only |
| `screen.capture` | high | "Can take screenshots when you approve each one" | per-use only |
| `app.control` | high | "Can control other apps on this device" | per-app ids |
| `network.local` | medium | "Can reach services on your local network" | host:port allowlist |

### Rules

1. **Tier mapping:** any agent requesting a local scope is **Tier 3** in review (two reviewers + security checklist + sandbox runs per declared OS) and requires a **verified publisher** (P2 C-4). `fs.read`-only agents with no other local scopes may be Tier 2 — recorded exception, reviewer confirms no exfiltration channel.
2. **Protected paths** (credentials, SSH keys, browser profiles, `.env*`, cloud credential dirs) are deny-by-default for every scope; per-use approval only, never rememberable as a broad grant (F §2.9 governed extensions).
3. **Modes map to scopes** (Brief F §4.5): `plan` = `fs.read`+`git.read` only; `ask` = grants enforced per-action; `edit` = `fs.write` auto inside workspace root, rest asks; `auto` = sandbox + rules decide, high-risk asks; `restricted` = untrusted project defaults (read-only, no shell).
4. **Manifest `local` block (C-3, reserved shape):** `{locations:["local"|"cloud"], operatingSystems:[], architectures:[], projectAccess?:{reads:[],writes:[]}, commands:[], networkDestinations:[], localTools:[], installers:[]}` — validated by the same manifest pipeline when C-3 lands; this ADR only freezes vocabulary so publisher tooling doesn't invent synonyms.
5. **Deny precedence** (F §4.5): managed policy > deny > ask > allow; narrower scope beats broader at equal rank. Approval offers the narrowest rememberable rule (exact command prefix/project), never wildcard-all.

## Consequences

- Publisher/storefront/review all share strings; no synonym drift. Enforcement cost lands once, in the shared policy engine (cloud parity tests per P2 §7.2).
- Risk: taxonomy without enforcement tempts overclaim — mitigation: manifest validation rejects `local` scopes until C-3/L2 land (fail closed), matrix tracks enforcement rows as missing until parity tests pass.

## How to revisit

Add scopes only by superseding ADR (each new scope = new risk review + plain-language copy + test vectors). Remove/rename follows the compat policy (ADR-0013 precedent).
