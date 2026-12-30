/**
 * v2_api_settings.js — Unified /settings GET/POST route.
 * Consumes SETTINGS_BOUNDS & config bridge directly from @resido/core/config.
 */
import fs from "node:fs";
import { resolveDataRoot } from "../core/paths.js";
import { SETTINGS_BOUNDS, writeConfigSection, detectLegacyConfigFiles, migrateLegacyConfigs } from "@resido/core/config";
import { gateState, observeMode } from "../core/tools.js";
import { effectiveV2Switch } from "./store.js";
import { DEFAULT_LLM_DISTILL_CONFIG, readLlmDistillConfig, writeLlmDistillConfig, listAvailableModels } from "./llm_distill.js";
import {
  DEFAULT_STORAGE_CONFIG,
  readCadenceConfig,
  readStorageConfig,
  writeStorageConfig,
  inspectSnapshotsUsage,
} from "./distill.js";
import { DEFAULT_SNR_CONFIG, readTriggerConfig, writeTriggerConfig } from "./snr.js";
import { DEFAULT_RECALL_CONFIG, readRecallConfig, writeRecallConfig } from "./recall.js";
import { DEFAULT_PRUNER_CONFIG, readPrunerConfig, writePrunerConfig } from "./pruner.js";
import {
  DEFAULT_EMBEDDING_CONFIG,
  readEmbeddingConfig,
  writeEmbeddingConfig,
  createHttpEmbeddingPort,
} from "@resido/core/embedding-http";

export function registerV2SettingsRoutes(deps) {
  const {
    ctx, reg, json, bridgeDir, config, store, cockpitCache, gateRef, getLlm = null,
    readSessionsAllowFile, writeSessionsAllowFile, readGateModeFile,
  } = deps;

  const resolveLlm = () => {
    try {
      if (typeof getLlm === "function") {
        const svc = getLlm();
        if (svc) return svc;
      }
    } catch (_err) {
      void _err;
    }
    try {
      return (ctx && (ctx.llm ?? (typeof ctx.get === "function" ? ctx.get("llm") : null))) || null;
    } catch (_err) {
      void _err;
      return null;
    }
  };

  // 9. GET/POST /api/contextledger/v2/settings — 统一策略与模型配置
  reg({
    path: "/api/resido/v2/settings",
    methods: ["GET", "HEAD", "POST"],
    requestBody: "buffered",
    fetch: async (request) => {
      try {
        const m = (request && request.method) || "GET";
        const root = resolveDataRoot(bridgeDir);
        const llm = resolveLlm();
        if (m === "GET" || m === "HEAD") {
          let avail = { ok: false, models: [] };
          try {
            avail = await listAvailableModels(llm, { timeoutMs: 2000 });
          } catch (_err) {
            void _err;
          }
          let snapshotsSummary = null;
          try {
            snapshotsSummary = inspectSnapshotsUsage(bridgeDir);
          } catch (_err) {
            void _err;
          }
          let legacyConfigFiles = [];
          try {
            legacyConfigFiles = detectLegacyConfigFiles(bridgeDir);
          } catch (_err) {
            void _err;
          }
          let hygieneSummary = null;
          try {
            if (typeof store.diagnoseMemoryHygiene === "function") {
              hygieneSummary = store.diagnoseMemoryHygiene({ summaryOnly: false, limit: 20 });
            }
          } catch (_err) {
            void _err;
          }
          return json({
            ok: true,
            pluginGate: gateState(bridgeDir),
            engineV2: effectiveV2Switch(bridgeDir, config),
            gateMode: readGateModeFile(bridgeDir),
            trigger: readTriggerConfig(bridgeDir, { defaultMode: "snr" }),
            recall: readRecallConfig(bridgeDir),
            embedding: readEmbeddingConfig(bridgeDir),
            pruner: readPrunerConfig(bridgeDir),
            storage: readStorageConfig(bridgeDir),
            snapshotsSummary,
            cadence: readCadenceConfig(bridgeDir),
            llmDistill: readLlmDistillConfig(bridgeDir, config),
            // 单一真源元数据：后端下发全部默认值与合法钳制边界，消灭前端双写漂移
            defaults: {
              gateMode: "act",
              observeMode: "global",
              trigger: DEFAULT_SNR_CONFIG,
              recall: DEFAULT_RECALL_CONFIG,
              embedding: DEFAULT_EMBEDDING_CONFIG,
              pruner: DEFAULT_PRUNER_CONFIG,
              storage: DEFAULT_STORAGE_CONFIG,
              llmDistill: DEFAULT_LLM_DISTILL_CONFIG,
            },
            bounds: SETTINGS_BOUNDS,
            models: avail.models || [],
            llmAvailable: !!(llm && (typeof llm.stream === "function" || typeof llm.prepareCall === "function")),
            observeMode: observeMode(bridgeDir),
            sessionRules: readSessionsAllowFile(bridgeDir),
            legacyConfigFiles,
            hygieneSummary,
            dbStats: store.stats(),
          });
        }
        const body = await request.json();
        fs.mkdirSync(root, { recursive: true });
        if (body && body.action === "test-embedding") {
          const savedEmb = readEmbeddingConfig(bridgeDir);
          const raw = (body.embedding && typeof body.embedding === "object") ? body.embedding : {};
          const probeCfg = {
            enabled: true,
            baseUrl: String(raw.baseUrl !== undefined ? raw.baseUrl : savedEmb.baseUrl).trim(),
            model: String(raw.model !== undefined ? raw.model : savedEmb.model).trim() || DEFAULT_EMBEDDING_CONFIG.model,
            apiKeyEnv: String(raw.apiKeyEnv !== undefined ? raw.apiKeyEnv : savedEmb.apiKeyEnv).trim() || DEFAULT_EMBEDDING_CONFIG.apiKeyEnv,
            timeoutMs: Math.min(2500, Math.max(200, Number(raw.timeoutMs || savedEmb.timeoutMs || 2500))),
            maxBatch: 1,
            cacheEnabled: false,
          };
          if (!/^https?:\/\//i.test(probeCfg.baseUrl)) {
            return json({ ok: false, reachable: false, ms: 0, dimensions: 0, model: probeCfg.model, error: "Invalid baseUrl protocol (only http:// and https:// allowed)" }, 400);
          }
          const t0 = Date.now();
          try {
            const port = createHttpEmbeddingPort({ ...probeCfg, store: null });
            const vecs = await port.embed(["resido embedding connectivity probe"]);
            const ms = Date.now() - t0;
            if (Array.isArray(vecs) && Array.isArray(vecs[0]) && vecs[0].length > 0) {
              return json({ ok: true, reachable: true, ms, dimensions: vecs[0].length, model: probeCfg.model, error: null });
            }
            return json({ ok: false, reachable: false, ms, dimensions: 0, model: probeCfg.model, error: "Endpoint returned empty embedding vector" });
          } catch (e) {
            return json({ ok: false, reachable: false, ms: Date.now() - t0, dimensions: 0, model: probeCfg.model, error: String((e && e.message) || e).slice(0, 160) });
          }
        }
        if (body && body.action === "migrate-legacy-configs") {
          const res = migrateLegacyConfigs(bridgeDir, { archive: true });
          cockpitCache.clear();
          const g = typeof gateRef === "function" ? gateRef() : null;
          if (g && typeof g.invalidateCache === "function") g.invalidateCache();
          return json({
            ok: true,
            action: "migrate-legacy-configs",
            migrated: res.migrated,
            archived: res.archived,
            settingsPath: res.settingsPath,
            legacyConfigFiles: detectLegacyConfigFiles(bridgeDir),
          });
        }
        if (body.gateMode === "off" || body.gateMode === "check" || body.gateMode === "act") {
          writeConfigSection(bridgeDir, "gateMode", body.gateMode, {
            legacyFile: "gate_switch",
            legacyKind: "text",
            legacyText: body.gateMode + "\n",
          });
        }
        // Phase 2：v2 SQLite 为唯一生产引擎，不再允许在线写 engine_v2_switch 制造半 v1/半 v2 脑裂
        if (body.trigger && typeof body.trigger === "object") {
          writeTriggerConfig(bridgeDir, body.trigger);
        } else if (body.cadence && typeof body.cadence === "object") {
          const cur = readCadenceConfig(bridgeDir);
          const B = SETTINGS_BOUNDS.cadTurns;
          const next = {
            enabled: body.cadence.enabled !== undefined ? !!body.cadence.enabled : cur.enabled,
            turns: Number.isInteger(Number(body.cadence.turns)) && Number(body.cadence.turns) >= B[0] && Number(body.cadence.turns) <= B[1]
              ? Number(body.cadence.turns) : cur.turns,
          };
          writeTriggerConfig(bridgeDir, next);
        }
        if (body.recall && typeof body.recall === "object") {
          writeRecallConfig(bridgeDir, body.recall);
        }
        if (body.embedding && typeof body.embedding === "object") {
          writeEmbeddingConfig(bridgeDir, body.embedding);
        }
        if (body.pruner && typeof body.pruner === "object") {
          writePrunerConfig(bridgeDir, body.pruner);
        }
        if (body.storage && typeof body.storage === "object") {
          writeStorageConfig(bridgeDir, body.storage);
        }
        if (body.llmDistill && typeof body.llmDistill === "object") {
          writeLlmDistillConfig(bridgeDir, body.llmDistill);
        }
        if (body.observeMode === "global" || body.observeMode === "allowlist") {
          writeConfigSection(bridgeDir, "observe", { mode: body.observeMode }, { legacyFile: "observe.json" });
        }
        if (body.sessionToggle && body.sessionToggle.id) {
          const cur = readSessionsAllowFile(bridgeDir);
          const id = String(body.sessionToggle.id).trim();
          const act = String(body.sessionToggle.action || "");
          if (id && id !== "__proto__" && id !== "constructor" && id !== "prototype") {
            if (act === "on" || act === "off") cur.sessions[id] = act;
            else if (act === "clear") delete cur.sessions[id];
            writeSessionsAllowFile(bridgeDir, cur);
          }
        }
        cockpitCache.clear();
        const g = typeof gateRef === "function" ? gateRef() : null;
        if (g && typeof g.invalidateCache === "function") g.invalidateCache();
        return json({
          ok: true,
          engineV2: effectiveV2Switch(bridgeDir, config),
          gateMode: readGateModeFile(bridgeDir),
          trigger: readTriggerConfig(bridgeDir, { defaultMode: "snr" }),
          recall: readRecallConfig(bridgeDir),
          embedding: readEmbeddingConfig(bridgeDir),
          pruner: readPrunerConfig(bridgeDir),
          storage: readStorageConfig(bridgeDir),
          snapshotsSummary: inspectSnapshotsUsage(bridgeDir),
          cadence: readCadenceConfig(bridgeDir),
          llmDistill: readLlmDistillConfig(bridgeDir, config),
          observeMode: observeMode(bridgeDir),
          sessionRules: readSessionsAllowFile(bridgeDir),
          legacyConfigFiles: detectLegacyConfigFiles(bridgeDir),
        });
      } catch (e) {
        return json({ ok: false, error: String((e && e.message) || e) }, 400);
      }
    },
  });

}
