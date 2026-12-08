## Summary / 变更摘要

<!-- Describe what changed and why. Link related issues if applicable. -->

## Type of Change / 变更类型

- [ ] Bug fix (`fix`)
- [ ] New feature (`feat`)
- [ ] Refactor / cleanup (`refactor`)
- [ ] Documentation / i18n / paper (`docs`)
- [ ] Evaluation / benchmark (`eval`)

## Verification Checklist / 验证清单

- [ ] `npm run check` passes (syntax + `client.js` sync + Markdown link check)
- [ ] `npm test` passes (all 25 regression suites)
- [ ] `npm run pack:verify` passes (if `package.json`, `exports`, `files`, or runtime code changed)
- [ ] Zero new external runtime dependencies added
- [ ] Backward compatibility preserved (SQLite schema, `ledger.db`, `CL_*` env vars, `/api/contextledger/v2/*` routes)
- [ ] English & Simplified Chinese docs updated together (if user-facing)
