# Security Policy

## Supported Versions

| Version | Supported |
|---|---|
| `0.2.x` | ✅ Active support |
| `0.1.x` | ⚠️ Upgrade to `0.2.x` |

---

## Built-In Security Boundaries

Resido is designed to run locally on developer machines and agent hosts with strict defense-in-depth defaults:

1. **Automatic Secret Redaction**: `@resido/core` (`redactSecrets`) strips common credential patterns (`Bearer`, `ghp_`, `npm_`, `sk-`, `AIza`, `AKIA`, etc.) as `[REDACTED]` before persisting memories, cues, or recall logs to SQLite.
2. **Workspace Isolation (`project_key`)**: Project-scoped memories are strictly isolated by normalized workspace paths (`0.0%` cross-project leakage).
3. **HTTP CSRF & Origin Guard (`@resido/dsh`)**: All mutating `POST /api/resido/v2/*` routes reject cross-site external browser origins (`HTTP 403`) while permitting internal IPC, loopback (`127.0.0.1`/`localhost`), and Electron app origins.
4. **Filesystem Path Fencing**: Cold-session ingestion (`adopt-cold`) rejects paths outside the configured sessions root (`HTTP 403`), and transcript rollback refuses to overwrite live in-memory sessions (`HTTP 409`).
5. **Zero External Runtime Dependencies**: No third-party npm packages on the runtime path reduces supply-chain attack surface.

---

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues.**

Instead, please use GitHub's private **Security Advisories** workflow:

1. Open [github.com/ziyingzhishang/resido/security/advisories/new](https://github.com/ziyingzhishang/resido/security/advisories/new).
2. Include the affected package (`@resido/core`, `@resido/mcp`, or `@resido/dsh`), version, reproduction steps, and impact assessment.

We aim to acknowledge reports within **72 hours** and coordinate a fix and disclosure timeline with you.
