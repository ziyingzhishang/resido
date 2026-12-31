/**
 * @resido/dsh/lib/dsh_commands.js — Official `/resido` slash command via `ctx.commands`.
 *
 * Subcommands:
 *   /resido [status]     — Governance status summary
 *   /resido compact      — Manually compact/refresh the current session
 *   /resido recall <cue> — Recall matching memories from SQLite
 *   /resido lock <rule>  — Lock a hard constraint into current session memory
 */
import fs from "node:fs";
import path from "node:path";
import { executeStatus, executeRecall } from "@resido/core/tools";
import { renderWorkingSet } from "@resido/core/workset";
import { gateState } from "../core/tools.js";

const USAGE_TEXT = "用法: /resido [status | compact | recall <cue> | lock <rule> | pin [project] <rule> | forget <id|kw> | why | undo | handoff]";

function resolveLiveSession(invocation, sessionsSvc) {
  if (invocation && invocation.session && typeof invocation.session === "object") {
    return invocation.session;
  }
  if (invocation && invocation.agent && invocation.agent.session && typeof invocation.agent.session === "object") {
    return invocation.agent.session;
  }
  const sid = String((invocation && invocation.sessionId) || "").trim();
  if (!sid || !sessionsSvc) return null;
  try {
    if (typeof sessionsSvc.get === "function") return sessionsSvc.get(sid) || null;
    if (typeof sessionsSvc.find === "function") return sessionsSvc.find(sid) || null;
  } catch (_err) {
    void _err;
  }
  return null;
}

function parseInput(invocation) {
  const raw = String(
    (invocation && (invocation.rawInput ?? invocation.input ?? invocation.args ?? invocation.text)) || "",
  ).trim();
  if (!raw) return { sub: "status", rest: "" };
  const idx = raw.search(/\s/);
  if (idx < 0) return { sub: raw.toLowerCase(), rest: "" };
  return {
    sub: raw.slice(0, idx).toLowerCase(),
    rest: raw.slice(idx + 1).trim(),
  };
}

/**
 * Register the `/resido` slash command on `ctx.commands`.
 * Returns an idempotent disposer function.
 */
export function registerResidoCommands(ctx, opts = {}) {
  const {
    bridgeDir,
    store,
    distillerRef = () => null,
    sessionContextPort = null,
    readMustKeep = () => ({ status: "no-source", total: 0 }),
    sessionsSvc = null,
    gateStateFn = gateState,
    log = () => {},
  } = opts || {};

  let commandsSvc = opts.commands || null;
  if (!commandsSvc && ctx) {
    try {
      commandsSvc = ctx.commands ?? (typeof ctx.get === "function" ? ctx.get("commands") : null);
    } catch (_err) {
      void _err;
      commandsSvc = null;
    }
  }
  let disposed = false;
  let rawDisposer = null;
  let injectDispose = null;

  const registerOn = (svc) => {
    if (disposed || rawDisposer || !svc || typeof svc.register !== "function") return null;
    try {
      const d = svc.register({
        name: "resido",
        description: "Resido 上下文治理：状态、换页、召回、锁定/遗忘、原因解释、撤销与交接导出",
        input: { hint: "[status | compact | recall <cue> | lock|pin [project] <rule> | forget <id|kw> | why | undo | handoff]" },
        handler: async (invocation) => {
          try {
            if (!store) {
              return { kind: "error", text: "Resido 记忆库未就绪" };
            }
            const { sub, rest } = parseInput(invocation);
            const liveSess = resolveLiveSession(invocation, sessionsSvc);
            const sid = String(
              (liveSess && (liveSess.id || liveSess.sessionId))
              || (invocation && invocation.sessionId)
              || "",
            ).trim();
            const cwd = (sessionContextPort && typeof sessionContextPort.resolveSessionCwd === "function")
              ? (sessionContextPort.resolveSessionCwd(liveSess || sid) || null)
              : ((liveSess && liveSess.header && liveSess.header.cwd) || (liveSess && liveSess.cwd) || null);

            if (sub === "status") {
              const res = executeStatus({
                store,
                gateState: gateStateFn(bridgeDir),
                readMustKeep,
              });
              return { kind: "success", text: res.text };
            }

            if (gateStateFn(bridgeDir) !== "on") {
              return { kind: "error", text: "Resido 插件总闸已关闭（plugin_gate=off）" };
            }

            if (sub === "compact") {
              if (!liveSess) {
                return { kind: "error", text: "当前无可用活会话，无法执行换页" };
              }
              const dist = typeof distillerRef === "function" ? distillerRef() : distillerRef;
              if (!dist || typeof dist.manualRefresh !== "function") {
                return { kind: "error", text: "换页器未就绪" };
              }
              const r = await dist.manualRefresh(liveSess, { mode: "distill" });
              if (r && r.applied) {
                const before = Number(r.beforeTokens || 0);
                const after = Number(r.afterTokens || 0);
                return {
                  kind: "success",
                  text: `已完成手动换页：${before} → ${after} tok（compactionId=${r.compactionId || "-"}）`,
                };
              }
              return {
                kind: "error",
                text: `换页未执行：${(r && r.reason) || "no-foldable-span"}`,
              };
            }

            if (sub === "recall") {
              if (!rest) {
                return { kind: "error", text: "请提供检索线索：/resido recall <cue>" };
              }
              const res = executeRecall({
                store,
                args: { cue: rest },
                sessionId: sid,
                cwd,
              });
              return { kind: "success", text: res.text };
            }

            if (sub === "lock" || sub === "pin") {
              if (!rest) {
                return { kind: "error", text: `请提供要锁定的约束内容：/resido ${sub} [project] <rule>` };
              }
              const isProject = /^project\s+/i.test(rest);
              const ruleText = isProject ? rest.replace(/^project\s+/i, "").trim() : rest;
              if (!ruleText) {
                return { kind: "error", text: `请提供要锁定的约束内容：/resido ${sub} [project] <rule>` };
              }
              const targetSid = sid || "project";
              const scope = (isProject || targetSid === "project") ? "project" : "session";
              const rec = store.createMemory({
                sessionId: targetSid,
                scope,
                projectKey: cwd || undefined,
                slot: "constraint",
                content: ruleText,
                userLocked: true,
                origin: "user",
              });
              return {
                kind: "success",
                text: `已锁定硬约束（id=${rec.id}, scope=${rec.scope}）：${rec.content}`,
              };
            }

            if (sub === "forget") {
              if (!rest) {
                return { kind: "error", text: "请提供要遗忘的记忆 ID 或关键词：/resido forget <id|keyword>" };
              }
              let target = typeof store.getMemory === "function" ? store.getMemory(rest) : null;
              if (!target && typeof store.listMemories === "function") {
                const qLow = rest.toLowerCase();
                const list = store.listMemories({ sessionId: sid || undefined, projectKey: cwd || undefined, status: "active", includeShared: true, limit: 120 });
                target = list.find((m) => m && String(m.content || "").toLowerCase().includes(qLow)) || null;
              }
              if (!target) {
                return { kind: "error", text: `未找到匹配的活跃记忆：${rest}` };
              }
              store.updateMemory(target.id, { status: "archived", userLocked: false, recordLog: true });
              return {
                kind: "success",
                text: `已退役记忆（id=${target.id}）：${String(target.content || "").slice(0, 80)} — 可用 /resido undo 撤销`,
              };
            }

            if (sub === "undo") {
              if (typeof store.undoLastCuration !== "function") {
                return { kind: "error", text: "当前存储未支持撤销操作" };
              }
              const u = store.undoLastCuration(sid || null);
              if (u && u.ok) {
                return { kind: "success", text: `已撤销最近一次记忆操作（op=${u.op || "-"}, id=${u.memoryId || "-"}）` };
              }
              return { kind: "error", text: "没有可撤销的人工修订记录" };
            }

            if (sub === "why") {
              const lines = [];
              try {
                const sp = bridgeDir ? path.join(bridgeDir, "distill_status.json") : "";
                if (sp && fs.existsSync(sp)) {
                  const st = JSON.parse(fs.readFileSync(sp, "utf8"));
                  if (st.lastSnrEval) {
                    const se = st.lastSnrEval;
                    const kvParts = [];
                    if (se.kvProfile) kvParts.push(`kvProfile=${se.kvProfile}`);
                    if (se.changePointScore != null) kvParts.push(`cp=${se.changePointScore}`);
                    if (se.thrashingDetected) kvParts.push("thrashing=true");
                    const kvSuffix = kvParts.length ? `, ${kvParts.join(", ")}` : "";
                    lines.push(`• 最近 SNR 评估：reason=${se.reason || "-"}, snr=${se.snr ?? "-"}, noise=${se.noiseTokens ?? "-"} tok${kvSuffix}`);
                  }
                  if (st.lastSubTurn) {
                    const lt = st.lastSubTurn;
                    const ltParts = [];
                    if (lt.kvProfile) ltParts.push(`kvProfile=${lt.kvProfile}`);
                    if (lt.changePointScore != null) ltParts.push(`cp=${lt.changePointScore}`);
                    if (lt.thrashingDetected) ltParts.push("thrashing=true");
                    if (lt.eta != null) ltParts.push(`eta=${lt.eta}`);
                    const ltSuffix = ltParts.length ? `, ${ltParts.join(", ")}` : "";
                    lines.push(`• 最近 sub-turn：decision=${lt.decision || "-"}, basis=${lt.triggerBasis || "-"}${ltSuffix}`);
                  }
                  if (st.lastPreDistill) {
                    const lp = st.lastPreDistill;
                    lines.push(`• 最近后台预蒸馏：status=${lp.status || "-"}, kind=${lp.kind || "cross-turn"}${lp.ms != null ? `, ${lp.ms}ms` : ""}${lp.reason ? `, reason=${lp.reason}` : ""}`);
                  }
                  if (st.lastGateCheck) {
                    lines.push(`• 最近守门：verdict=${st.lastGateCheck.verdict || "-"}, checkMs=${st.lastGateCheck.checkMs ?? "-"}ms`);
                  }
                }
              } catch (_err) { void _err; }
              try {
                if (typeof store.listCheckpoints === "function") {
                  const cks = store.listCheckpoints({ sessionId: sid || undefined, limit: 1 });
                  const ck = cks && cks[0];
                  if (ck) {
                    lines.push(`• 最近 Checkpoint：${ck.triggerSource}/${ck.distillMode} status=${ck.status} (${ck.beforeTokens || 0}→${ck.afterTokens || 0} tok)`);
                  }
                }
              } catch (_err) { void _err; }
              return {
                kind: "success",
                text: lines.length ? `Resido 最近治理决策：\n${lines.join("\n")}` : "暂无最近的治理决策记录",
              };
            }

            if (sub === "handoff") {
              const mems = typeof store.listMemories === "function"
                ? store.listMemories({ sessionId: sid || undefined, projectKey: cwd || undefined, status: "active", includeShared: true, limit: 60 })
                : [];
              const ws = renderWorkingSet({ memories: mems, maxTokens: 900 });
              const body = (ws && ws.text) ? ws.text.trim() : "（当前无活跃约束或决策）";
              return {
                kind: "success",
                text: `### Resido 会话交接简报（session=${sid || "global"}）\n\n${body}`,
              };
            }

            return { kind: "error", text: USAGE_TEXT };
          } catch (err) {
            return { kind: "error", text: `命令执行失败：${String((err && err.message) || err)}` };
          }
        },
      });
      rawDisposer = typeof d === "function" ? d : null;
      log("commands: registered /resido");
      return () => {
        if (rawDisposer) {
          const fn = rawDisposer;
          rawDisposer = null;
          try { fn(); } catch (_err) { void _err; }
        }
      };
    } catch (_err) {
      void _err;
      return null;
    }
  };

  if (commandsSvc && typeof commandsSvc.register === "function") {
    registerOn(commandsSvc);
  } else if (ctx && typeof ctx.inject === "function") {
    try {
      injectDispose = ctx.inject(["commands"], (scope) => registerOn(scope && scope.commands));
    } catch (_err) {
      void _err;
      injectDispose = null;
    }
  } else {
    return () => {};
  }

  return () => {
    if (disposed) return;
    disposed = true;
    try {
      if (typeof injectDispose === "function") injectDispose();
      else if (injectDispose && typeof injectDispose.dispose === "function") injectDispose.dispose();
    } catch (_err) {
      void _err;
    }
    injectDispose = null;
    if (rawDisposer) {
      const fn = rawDisposer;
      rawDisposer = null;
      try { fn(); } catch (_err) { void _err; }
    }
  };
}

export default { registerResidoCommands };
