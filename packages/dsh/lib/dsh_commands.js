/**
 * @resido/dsh/lib/dsh_commands.js — Official `/resido` slash command via `ctx.commands`.
 *
 * Subcommands:
 *   /resido [status]     — Governance status summary
 *   /resido compact      — Manually compact/refresh the current session
 *   /resido recall <cue> — Recall matching memories from SQLite
 *   /resido lock <rule>  — Lock a hard constraint into current session memory
 */
import { executeStatus, executeRecall } from "@resido/core/tools";
import { gateState } from "../core/tools.js";

const USAGE_TEXT = "用法: /resido [status | compact | recall <cue> | lock <rule>]";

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
        description: "Resido 上下文治理：状态、换页、记忆召回与硬约束锁定",
        input: { hint: "[status | compact | recall <cue> | lock <rule>]" },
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

            if (sub === "lock") {
              if (!rest) {
                return { kind: "error", text: "请提供要锁定的约束内容：/resido lock <rule>" };
              }
              const targetSid = sid || "project";
              const rec = store.createMemory({
                sessionId: targetSid,
                scope: targetSid === "project" ? "project" : "session",
                projectKey: cwd || undefined,
                slot: "constraint",
                content: rest,
                userLocked: true,
                origin: "user",
              });
              return {
                kind: "success",
                text: `已锁定硬约束（id=${rec.id}, session=${rec.sessionId}）：${rec.content}`,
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
