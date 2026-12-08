# 参与 Resido 贡献指南

[English](./CONTRIBUTING.md) | **简体中文**

欢迎参与 **Resido** 开源共建！无论是修复 Bug、完善中英双语文档与翻译、补充评测场景，还是扩展 `@resido/core` / `@resido/mcp` / `@resido/dsh`，请先花 2 分钟了解以下工程约定与验证门禁。

---

## 1. 环境准备与本地验证

- **Node.js ≥ 24.0.0**（使用内置 `node:sqlite` WAL + FTS5，运行时零第三方依赖）。
- **pnpm ≥ 10**（用于三包 monorepo 工作区软链）。

```bash
git clone https://github.com/ziyingzhishang/resido.git
cd resido
pnpm install --offline

# 运行完整本地验证门禁
npm run check         # 全量 JS/MJS 语法 + client.js 同步 + Markdown 内部链接校验
npm test              # 全部 25 套回归套件（24 套核心/DSH + 1 套 MCP Stdio 端到端）
npm run pack:verify   # 打包全部 3 个 @resido/* tarball 并在隔离 /tmp 验证安装与运行
npm run eval:offline  # 零 API 成本离线问答与护栏消融基准
```

---

## 2. 仓库结构与工程红线

完整架构图与模块映射见 [docs/architecture.zh-CN.md](./docs/architecture.zh-CN.md)。提交代码时请严格遵守以下 **5 条红线**：

1. **运行时零第三方 npm 依赖**：`@resido/core`、`@resido/mcp`、`@resido/dsh` 仅允许使用 Node.js 24 原生模块与 `@resido/*` 工作区依赖，严禁引入外部运行时依赖。
2. **禁止直接手改 `packages/dsh/client.js`**：
   - 前端源码位于 `packages/dsh/src/client/01-constants.js`–`08-workbench.js`，5 语言字典位于 `packages/dsh/src/client/locales/{zh-CN,en,zh-HK,zh-TW,ja}.json`；
   - 修改后运行 `npm run build:client` 重新生成 `client.js`（写入 SHA-256 `src-manifest`）；
   - 构建脚本会强制校验 5 套语言字典拥有**完全一致的键集合与 `{placeholder}` 占位符**。
3. **严守数据与协议向后兼容**：
   - SQLite Schema 演进必须在线幂等、零数据丢失；
   - 新装默认落库 `~/.dsh/resido/data/resido.db`，但必须持续自动无损兼容存量 `~/.dsh/contextledger/data/ledger.db`；
   - 解析器与去重器需持续识别历史 `contextledger` / `cl-` / `/api/contextledger/v2/*` / `CL_*` 兼容形态。
4. **严禁提交密钥与个人路径**：
   - 源码与测试中不得硬编码个人目录（如 `/Users/<name>`）或真实令牌（脱敏单测须使用拼接合成字符串，避免触发 Secret Scanning）。
5. **评测与生产解耦**：离线回放与真网评测脚本统一放在 `eval/`，严禁被生产运行时模块反向引用。

---

## 3. 提交 Pull Request 流程

1. Fork 仓库并基于 `main` 创建语义化分支（`feat/...`、`fix/...`、`docs/...`、`refactor/...`）。
2. 提交信息遵循 [Conventional Commits](https://www.conventionalcommits.org/zh-hans/)（如 `feat(core): ...`、`fix(dsh): ...`、`docs: ...`）。
3. 为改动补充或更新对应的回归测试（位于 `packages/dsh/tests/` 或 `packages/mcp/tests/`），测试必须使用 `fs.mkdtempSync` 临时目录，严禁读写用户真实 `~/.dsh` 或 `~/.resido`。
4. 涉及用户可见行为、接口或配置的改动，请同步更新 **English** 与 **简体中文** 文档，并在 PR 描述中写清变更与验证结果。
5. 提交前确认 `npm run check`、`npm test`、`npm run pack:verify`、`npm run eval:offline` 四项门禁全绿。

---

## 4. 缺陷反馈与安全漏洞报告

- 常规 Bug 反馈与功能建议请直接通过 [GitHub Issue 模板](https://github.com/ziyingzhishang/resido/issues/new/choose) 提交。
- 安全漏洞（如密钥脱敏绕过、CSRF/Origin 守卫绕过、路径穿越等）请勿公开建 Issue，请按 [SECURITY.md](./SECURITY.md) 指引私密报告。
