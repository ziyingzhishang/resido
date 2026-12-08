# `@resido/core`

Host-agnostic attention-budget context governance kernel for long-running AI agents.

- **Pure Node.js ≥ 24** + built-in `node:sqlite` (Schema v10, `WAL + FTS5`)
- **Zero external runtime dependencies**
- Foldable-span SNR & 3-arm cold-start trigger (`@resido/core/snr`)
- Tier-0a/0b constitutional invariants & Delta v2 lineage store (`@resido/core/store`)
- Deterministic budget-capped working-set renderer (`@resido/core/workset`)
- Hybrid FTS5 + CJK + Bayesian citation-feedback recall (`@resido/core/recall`)
- Language-aware token metering & KV-cache ROI (`@resido/core/tokens`)

## Install

```bash
npm install @resido/core
```

## Quick Usage

```js
import { openStore, renderWorkingSet, evaluateSnrTrigger } from "@resido/core";

const store = openStore(null, { dataRoot: "/tmp/resido-demo", dbPath: "/tmp/resido-demo/resido.db" });
store.createMemory({
  sessionId: "ses_1",
  projectKey: process.cwd(),
  slot: "constraint",
  scope: "project",
  content: "Never introduce Python subprocesses on the hot path.",
  userLocked: true,
});
const ws = renderWorkingSet({ memories: store.listMemories({ sessionId: "ses_1", projectKey: process.cwd() }), maxTokens: 2500 });
console.log(ws.text);
store.close();
```

See the full documentation and benchmarks at [github.com/ziyingzhishang/resido](https://github.com/ziyingzhishang/resido).
