# ADR-0004: Sandbox isolation via WSL2 process isolation

- **Status:** accepted
- **Date:** 2026-12-08
- **Owner:** project owner (no-Docker decision implies this)
- **Related:** build brief §4 (isolation hierarchy) and §5.7 (sandbox security); `docs/06-threat-model.md` A5; requirements R-110, R-111

## Context

The brief requires "the strongest isolation available in the environment": gVisor or Firecracker if available, otherwise hardened containers. On this machine: no Docker; gVisor needs Linux host integration we do not have; Firecracker needs KVM (not available under Windows). What we **do** have: WSL2 — a lightweight VM with its own Linux kernel, plus full Linux primitives (namespaces, cgroups v2, seccomp via libseccomp, non-root users) inside the distro.

## Options considered

1. **Chosen: sandboxed processes inside WSL2** — agent code runs as a dedicated non-root user in the distro with: cgroups v2 limits (CPU, memory, pids, wall-clock), `no_new_privs`, read-only mounts for platform code, writable scratch dir per run (quota-limited), **network namespace with no external interface** — the only connectivity is a veth to the in-distro **egress policy proxy**, no ambient credentials/env, umask-locked output. The platform (api/worker) runs on Windows; the `sandbox-agent` daemon inside WSL owns spawn/limit/kill over an authenticated localhost channel.
2. Docker containers (brief's fallback) — rejected: no Docker (user decision).
3. Windows Job Objects + restricted token — weaker: no network namespace granularity, Windows-native agent code would be a different target than production Linux.
4. gVisor/Firecracker — unavailable on this host (documented honestly; not pretended; availability **to verify at M0**).

## Decision

Option 1, with an **honest guarantee statement** shipped in docs and surfaced where the UI claims "Sandboxed":

> Agent code executes in a separate Linux VM (WSL2) as an unprivileged user with resource limits and no direct network access — all egress goes through the policy proxy. This is a VM-level boundary: materially stronger than same-kernel containers against container-escape class attacks, but it is not a formally verified microVM (Firecracker) or gVisor sandbox, and the shared Windows host remains in the trust base.

Consequences:

- Positive: real kernel boundary without Docker; Linux-targeted agent code (`platforms: linux-x64` in manifests) matches future production; full control of limits and network path.
- Negative: sandbox plumbing (namespaces, cgroups, proxy wiring) is bespoke code needing its own escape/exhaustion test suite (R-110/111, threat A5); setup scripts must create user/cgroups/proxy correctly (RUNBOOK + `up.ps1` idempotent).
- Reversibility: medium — the `sandbox-agent` interface (spawn/exec/kill with limits) is container-agnostic, so Docker/gVisor can be swapped behind it later without touching the runtime protocol.
- Follow-up at M7: measure actual stop-latency bounds; record cgroup v2 availability in the distro as evidence at M0.
