# Contributing to Resido

**English** | [简体中文](./CONTRIBUTING.zh-CN.md)

Thank you for your interest in contributing to **Resido**! Whether you are fixing a bug, improving documentation or translations, adding benchmark scenarios, or extending `@resido/core` / `@resido/mcp` / `@resido/dsh`, this guide walks you through our conventions and verification gates.

---

## 1. Prerequisites & Local Setup

- **Node.js ≥ 24.0.0** (Resido uses built-in `node:sqlite` with WAL + FTS5; zero external runtime dependencies).
- **pnpm ≥ 10** (for monorepo workspace linking).

```bash
git clone https://github.com/ziyingzhishang/resido.git
cd resido
pnpm install --offline

# Run the full local verification gate
npm run check         # Syntax check all JS/MJS + client.js sync + Markdown link check
npm test              # All 25 regression suites (24 engine/DSH + 1 MCP E2E stdio suite)
npm run pack:verify   # Pack all 3 @resido/* tarballs & verify isolated /tmp consumer install
npm run eval:offline  # Zero-API offline QA & guardrail rubric oracle
```

---

## 2. Repository Structure & Key Invariants

See [docs/architecture.md](./docs/architecture.md) for the full architecture map. Keep these **non-negotiable engineering invariants** in mind when making changes:

1. **Zero external runtime dependencies**: `@resido/core`, `@resido/mcp`, and `@resido/dsh` MUST NOT add third-party `dependencies` (only Node 24 built-ins and `@resido/*` workspace packages).
2. **Never hand-edit `packages/dsh/client.js`**:
   - Edit modular frontend sources under `packages/dsh/src/client/01-constants.js`–`08-workbench.js` and locale dictionaries under `packages/dsh/src/client/locales/{zh-CN,en,zh-HK,zh-TW,ja}.json`.
   - Run `npm run build:client` to regenerate `packages/dsh/client.js` with an updated SHA-256 `src-manifest`.
   - `build-client.mjs` strictly enforces **identical key sets** and **identical `{placeholder}` tokens** across all 5 UI locales.
3. **Never break data or protocol backward compatibility**:
   - SQLite schema migrations must be online, idempotent, and zero-data-loss.
   - New installs default to `~/.dsh/resido/data/resido.db`, while existing `~/.dsh/contextledger/data/ledger.db` databases must continue opening seamlessly.
   - Parsers and deduplicators must keep recognizing legacy `contextledger` / `cl-` / `/api/contextledger/v2/*` / `CL_*` markers alongside primary `resido` forms.
4. **Never commit secrets or personal filesystem paths**:
   - Do not hardcode `/Users/<name>` or real API tokens in code or tests (use concatenated synthetic strings for secret-redaction fixtures).
5. **Decoupled benchmarks**: Evaluation harnesses belong exclusively in `eval/` and must never be imported by production runtime modules.

---

## 3. Making & Submitting a Pull Request

1. Fork the repository and create a descriptive branch (`feat/...`, `fix/...`, `docs/...`, `refactor/...`).
2. Follow [Conventional Commits](https://www.conventionalcommits.org/) (`feat(core): ...`, `fix(dsh): ...`, `docs: ...`).
3. Add or update focused regression tests under `packages/dsh/tests/` or `packages/mcp/tests/` covering your change (always using `fs.mkdtempSync` temp directories — never touch a user's `~/.dsh` or `~/.resido`).
4. If you change user-facing behavior, APIs, CLI flags, or docs, keep both **English** and **简体中文** documentation synchronized and note user-visible changes clearly in your PR description.
5. Verify all four gates pass locally (`npm run check`, `npm test`, `npm run pack:verify`, `npm run eval:offline`) before opening your PR.

---

## 4. Reporting Bugs & Security Issues

- For normal bugs and feature requests, use our [GitHub Issue Templates](https://github.com/ziyingzhishang/resido/issues/new/choose).
- For security vulnerabilities (e.g., secret-redaction bypass, CSRF/Origin guard bypass, path traversal), please follow [SECURITY.md](./SECURITY.md) instead of opening a public issue.
