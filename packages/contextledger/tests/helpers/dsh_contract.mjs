/**
 * dsh_contract.mjs — 真实 DSH 宿主契约测试夹具（单一真源）。
 *
 * 严格对齐真实 DeepSeek Harness (DSH) 运行时行为，消除假 Mock 掩盖的契约漂移：
 *   1. `session.surface.nodes` 为当前活跃可见节点的 seq 数组（`number[]`），通过 `session.eventAt(seq)` 读取事件；
 *   2. `session.append(type, data, meta)` 支持 `meta.surfaceOp = { op: "replace", startSeq, endSeq }` 原子换页；
 *   3. `agent/pre-step` 回调中的 `decision` 为 `{ kind: "enter", messages }`（本步认领批次 claimed-batch）：
 *      - `step === 1`：`decision.messages` 仅含本轮新的 `user/message`（不含历史轮，历史在 `session.surface.nodes`）；
 *      - `step >= 2`：`decision.messages` 默认为 `[]`（工具调用与 `tool/result` 已落入 `session.surface.nodes`）；
 *   4. 可选同步写入磁盘 JSONL，支持守门 Criterion ⑤ 与换页回放验证。
 */
import fs from "node:fs";

export function createDshContractSession(opts = {}) {
  const id = String(opts.id || `ses_contract_${Date.now()}`);
  const cwd = opts.cwd || opts.workspace || "/tmp/cl-contract-ws";
  const title = opts.title || "Contract Test Session";
  const logFile = opts.logFile || null;
  const provider = opts.provider || "deepseek";
  const model = opts.model || "deepseek-chat";
  const contextWindow = Number(opts.contextWindow) || 128000;

  let nextSeq = Number(opts.startSeq) || 1;
  let clock = Number(opts.startTime) || 1730000000000;
  const visibleSeqs = [];
  const eventsBySeq = new Map();

  function persistEvent(ev) {
    if (!logFile) return;
    fs.appendFileSync(logFile, JSON.stringify(ev) + "\n", "utf8");
  }

  function append(type, data, meta = undefined) {
    const seq = nextSeq++;
    const time = (clock += 1000);
    const ev = meta !== undefined ? { type, seq, time, data, meta } : { type, seq, time, data };
    eventsBySeq.set(seq, ev);
    const op = meta && meta.surfaceOp;
    if (op && op.op === "replace") {
      const i = visibleSeqs.indexOf(op.startSeq);
      const j = visibleSeqs.indexOf(op.endSeq);
      if (i >= 0 && j >= i) {
        visibleSeqs.splice(i, j - i + 1, seq);
      } else {
        visibleSeqs.push(seq);
      }
    } else if (!op || op.op !== "hidden") {
      visibleSeqs.push(seq);
    }
    persistEvent(ev);
    return ev;
  }

  const session = {
    id,
    cwd,
    workspace: cwd,
    meta: { title, cwd, workspace: cwd, ...(opts.meta || {}) },
    metadata: { title, cwd, workspace: cwd, ...(opts.metadata || {}) },
    get surface() {
      return { nodes: visibleSeqs.slice() };
    },
    eventAt(seq) {
      return eventsBySeq.get(Number(seq));
    },
    append,
    events: {
      list: () => Array.from(eventsBySeq.values()),
      get: (seq) => eventsBySeq.get(Number(seq)) || null,
    },
    requestHeader() {
      return opts.noRequestHeader
        ? {}
        : { provider, model, contextWindow };
    },
    // 便捷构建器
    pushUserTurn(content, extra = {}) {
      const text = typeof content === "string" ? content : String(content || "");
      return append("user/message", {
        source: extra.source || { kind: "user" },
        content: [{ type: "text", text }],
        ...(extra.data || {}),
      });
    },
    pushAssistantTurn(text, toolCalls = []) {
      const parts = [];
      if (text) parts.push({ type: "text", text });
      for (const tc of toolCalls) {
        parts.push({
          type: "tool-call",
          id: tc.id || `tc_${nextSeq}`,
          name: tc.name || "read_file",
          input: tc.input || tc.arguments || {},
        });
      }
      return append("assistant/message", {
        message: { role: "assistant", content: parts },
      });
    },
    pushToolResult(toolCallId, name, content) {
      const str = typeof content === "string" ? content : JSON.stringify(content);
      return append("tool/result", {
        toolCallId,
        name: name || "read_file",
        output: str,
        content: [{ type: "text", text: str }],
      });
    },
    /**
     * 按真实 DSH `agent/pre-step` 语义构造 decision：
     * - step=1：decision.messages 仅含本轮最新 user/message（不含历史）
     * - step>=2：decision.messages 为空数组（工具调用与结果位于 session.surface.nodes）
     */
    buildPreStepDecision({ step = 1, currentUserText = null, messages = null } = {}) {
      let claimed = [];
      if (Array.isArray(messages)) {
        claimed = messages.slice();
      } else if (step === 1) {
        if (currentUserText != null) {
          claimed = [{
            role: "user",
            source: { kind: "user" },
            content: [{ type: "text", text: currentUserText }],
          }];
        } else {
          for (let i = visibleSeqs.length - 1; i >= 0; i--) {
            const ev = eventsBySeq.get(visibleSeqs[i]);
            if (ev && ev.type === "user/message" && ev.data?.source?.kind === "user") {
              claimed = [{
                role: "user",
                source: ev.data.source,
                content: ev.data.content,
              }];
              break;
            }
          }
        }
      }
      return {
        kind: "enter",
        messages: claimed,
      };
    },
  };

  return session;
}

export default { createDshContractSession };
