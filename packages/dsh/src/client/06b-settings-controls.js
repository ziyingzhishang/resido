    // ==================== 视图 3：策略与模型配置（单屏左导右切 + 所见即所拖刻度滑块） ====================
    // 离线首帧占位默认值（加载 /api/resido/v2/settings 后即刻以后端下发 defaults + bounds 为唯一真源）
    const SETTINGS_DEFAULTS = Object.freeze({
      gateMode: "act",
      obsMode: "global",
      trigEnabled: true,
      trigMode: "snr",
      cadTurns: 6,
      snrPct: 35,
      minNoise: 5000,
      coldNoise: 3500,
      maxFold: 18000,
      capPct: 42,
      stormNoise: 15000,
      minGapSec: 60,
      keepRecentTurns: 2,
      preDistillEnabled: true,
      subTurnEnabled: true,
      maxShadowImages: 4,
      protectUserTurnImages: true,
      elasticWindowEnabled: true,
      tailTokenBudget: 24000,
      llmEnabled: true,
      llmMode: "inherit",
      llmProv: "",
      llmModel: "",
      llmTimeout: 25,
      llmMaxTok: 2400,
      pruneEnabled: true,
      pruneKeep: 4,
      pruneNoise: 12000,
      pruneThresh: 1500,
      executionPlanProtect: true,
      pruneKvGate: true,
      waterlineBulkPct: 35,
      waterlineHighPct: 55,
      toolClassOverridesText: "",
      imgOffloadEnabled: true,
      imgKeepRecent: 2,
      imgMinTokens: 3000,
      imgMinCount: 3,
      recEnabled: true,
      recMaxItems: 4,
      recMaxTok: 500,
      recMinScore: 32,
      embEnabled: false,
      embBaseUrl: "",
      embModel: "text-embedding-3-small",
      embApiKeyEnv: "RESIDO_EMBEDDING_API_KEY",
      embTimeoutMs: 2500,
      embCacheEnabled: true,
      rollbackMode: "zero-copy",
      tailMaxMb: 32,
      tailMaxPerSess: 5,
      auditMaxMb: 2,
    });

    const SETTINGS_PRESET_OVERRIDES = Object.freeze({
      balanced: {},
      aggressive: {
        snrPct: 42, minNoise: 3500, coldNoise: 2500, maxFold: 12000, capPct: 35, stormNoise: 10000, minGapSec: 40,
        keepRecentTurns: 1, maxShadowImages: 3, tailTokenBudget: 16000,
        pruneKeep: 3, pruneNoise: 8000, pruneThresh: 1000, pruneKvGate: false, waterlineBulkPct: 25, waterlineHighPct: 45,
        imgKeepRecent: 1, imgMinTokens: 1500, imgMinCount: 2,
        recMaxItems: 5, recMaxTok: 650, recMinScore: 28,
      },
      conservative: {
        snrPct: 25, minNoise: 8000, coldNoise: 5000, maxFold: 28000, capPct: 46, stormNoise: 22000, minGapSec: 120,
        keepRecentTurns: 3, maxShadowImages: 8, tailTokenBudget: 36000,
        pruneKeep: 6, pruneNoise: 20000, pruneThresh: 2500, pruneKvGate: true, waterlineBulkPct: 45, waterlineHighPct: 65,
        imgKeepRecent: 4, imgMinTokens: 6000, imgMinCount: 4,
        recMaxItems: 3, recMaxTok: 400, recMinScore: 42,
      },
      observe: {
        gateMode: "check",
        trigEnabled: false,
        pruneEnabled: false,
        imgOffloadEnabled: false,
        recEnabled: true,
      },
    });

    function buildEffectivePresets(baseDefs) {
      const base = baseDefs || SETTINGS_DEFAULTS;
      return {
        balanced: { ...base, ...SETTINGS_PRESET_OVERRIDES.balanced },
        aggressive: { ...base, ...SETTINGS_PRESET_OVERRIDES.aggressive },
        conservative: { ...base, ...SETTINGS_PRESET_OVERRIDES.conservative },
        observe: { ...base, ...SETTINGS_PRESET_OVERRIDES.observe },
      };
    }

    function clampSettingBound(bounds, key, rawVal, fbVal, fbMin, fbMax) {
      const pair = bounds && Array.isArray(bounds[key]) ? bounds[key] : null;
      const lo = pair && Number.isFinite(Number(pair[0])) ? Number(pair[0]) : fbMin;
      const hi = pair && Number.isFinite(Number(pair[1])) ? Number(pair[1]) : fbMax;
      const n = Number(rawVal);
      const eff = Number.isFinite(n) ? n : fbVal;
      return Math.max(lo, Math.min(hi, Math.round(eff)));
    }

    function getPresetList() {
      return [
        { key: "balanced", label: t("st.presetBalanced"), title: t("st.presetBalancedTip") },
        { key: "aggressive", label: t("st.presetAggressive"), title: t("st.presetAggressiveTip") },
        { key: "conservative", label: t("st.presetConservative"), title: t("st.presetConservativeTip") },
        { key: "observe", label: t("st.presetObserve"), title: t("st.presetObserveTip") },
      ];
    }

    function getSliderSpec(specKey, boundsOverride = null) {
      const rec = (v) => t("st.tickRec", { val: v });
      const turns = (n) => t("st.tickTurns", { n });
      const items = (n) => t("st.tickItems", { n });
      const map = {
        snrPct: {
          vMin: 0, vMax: 100, cMin: 5, cMax: 90, step: 1,
          ticks: [
            { v: 5, l: "5%" }, { v: 20, l: "20%" }, { v: 35, l: rec("35%"), rec: true },
            { v: 55, l: "55%" }, { v: 75, l: "75%" }, { v: 90, l: "90%" },
          ],
        },
        capPct: {
          vMin: 0, vMax: 100, cMin: 15, cMax: 85, step: 1,
          ticks: [
            { v: 15, l: "15%" }, { v: 35, l: "35%" },
            { v: 50, l: t("st.tickOfficialWall"), crit: true, ref: true }, { v: 70, l: "70%" }, { v: 85, l: "85%" },
          ],
        },
        minGapSec: {
          vMin: 0, vMax: 600, cMin: 0, cMax: 3600, step: 10,
          ticks: [
            { v: 0, l: "0s" }, { v: 60, l: rec("60s"), rec: true }, { v: 180, l: "3m" },
            { v: 300, l: "5m" }, { v: 450, l: "7.5m" }, { v: 600, l: "10m" },
          ],
        },
        minNoise: {
          vMin: 500, vMax: 30000, cMin: 500, cMax: 100000, step: 500,
          ticks: [{ v: 500, l: "0.5k" }, { v: 5000, l: "5k", rec: true }, { v: 15000, l: "15k" }, { v: 30000, l: "30k" }],
        },
        coldNoise: {
          vMin: 500, vMax: 20000, cMin: 500, cMax: 100000, step: 500,
          ticks: [{ v: 500, l: "0.5k" }, { v: 3500, l: "3.5k", rec: true }, { v: 10000, l: "10k" }, { v: 20000, l: "20k" }],
        },
        maxFold: {
          vMin: 4000, vMax: 60000, cMin: 2000, cMax: 200000, step: 1000,
          ticks: [{ v: 4000, l: "4k" }, { v: 18000, l: rec("18k"), rec: true }, { v: 36000, l: "36k" }, { v: 60000, l: "60k" }],
        },
        stormNoise: {
          vMin: 3000, vMax: 50000, cMin: 3000, cMax: 150000, step: 1000,
          ticks: [{ v: 3000, l: "3k" }, { v: 15000, l: rec("15k"), rec: true }, { v: 30000, l: "30k" }, { v: 50000, l: "50k" }],
        },
        cadTurns: {
          vMin: 1, vMax: 24, cMin: 1, cMax: 50, step: 1,
          ticks: [{ v: 1, l: turns(1) }, { v: 6, l: rec(turns(6)), rec: true }, { v: 12, l: turns(12) }, { v: 18, l: turns(18) }, { v: 24, l: turns(24) }],
        },
        llmTimeout: {
          vMin: 5, vMax: 120, cMin: 5, cMax: 120, step: 5,
          ticks: [{ v: 5, l: "5s" }, { v: 25, l: rec("25s"), rec: true }, { v: 60, l: "60s" }, { v: 90, l: "90s" }, { v: 120, l: "120s" }],
        },
        llmMaxTok: {
          vMin: 400, vMax: 4096, cMin: 400, cMax: 4096, step: 100,
          ticks: [{ v: 400, l: "400" }, { v: 1600, l: "1.6k" }, { v: 2400, l: rec("2.4k"), rec: true }, { v: 4096, l: "4k" }],
        },
        pruneKeep: {
          vMin: 1, vMax: 12, cMin: 1, cMax: 16, step: 1,
          ticks: [{ v: 1, l: items(1) }, { v: 4, l: rec(items(4)), rec: true }, { v: 6, l: items(6) }, { v: 9, l: items(9) }, { v: 12, l: items(12) }],
        },
        pruneNoise: {
          vMin: 2000, vMax: 40000, cMin: 2000, cMax: 80000, step: 2000,
          ticks: [{ v: 2000, l: "2k" }, { v: 12000, l: rec("12k"), rec: true }, { v: 24000, l: "24k" }, { v: 40000, l: "40k" }],
        },
        pruneThresh: {
          vMin: 600, vMax: 6000, cMin: 400, cMax: 15000, step: 150,
          ticks: [{ v: 600, l: "0.6k" }, { v: 1500, l: rec("1.5k"), rec: true }, { v: 3000, l: "3k" }, { v: 4500, l: "4.5k" }, { v: 6000, l: "6k" }],
        },
        recMinScore: {
          vMin: 10, vMax: 90, cMin: 10, cMax: 90, step: 1,
          ticks: [
            { v: 10, l: "10%" }, { v: 32, l: rec("32%"), rec: true },
            { v: 50, l: "50%" }, { v: 70, l: "70%" }, { v: 90, l: "90%" },
          ],
        },
        recMaxItems: {
          vMin: 1, vMax: 10, cMin: 1, cMax: 10, step: 1,
          ticks: [{ v: 1, l: items(1) }, { v: 4, l: rec(items(4)), rec: true }, { v: 7, l: items(7) }, { v: 10, l: items(10) }],
        },
        recMaxTok: {
          vMin: 100, vMax: 2000, cMin: 100, cMax: 2000, step: 50,
          ticks: [{ v: 100, l: "100" }, { v: 500, l: rec("500"), rec: true }, { v: 1000, l: "1k" }, { v: 1500, l: "1.5k" }, { v: 2000, l: "2k" }],
        },
        maxShadowImages: {
          vMin: 1, vMax: 12, cMin: 1, cMax: 32, step: 1,
          ticks: [{ v: 1, l: "1" }, { v: 4, l: rec("4"), rec: true }, { v: 8, l: "8" }, { v: 12, l: "12" }],
        },
        imgKeepRecent: {
          vMin: 0, vMax: 8, cMin: 0, cMax: 16, step: 1,
          ticks: [{ v: 0, l: "0" }, { v: 2, l: rec("2"), rec: true }, { v: 4, l: "4" }, { v: 8, l: "8" }],
        },
        imgMinTokens: {
          vMin: 500, vMax: 12000, cMin: 500, cMax: 50000, step: 500,
          ticks: [{ v: 500, l: "0.5k" }, { v: 3000, l: rec("3k"), rec: true }, { v: 6000, l: "6k" }, { v: 12000, l: "12k" }],
        },
        imgMinCount: {
          vMin: 1, vMax: 8, cMin: 1, cMax: 32, step: 1,
          ticks: [{ v: 1, l: "1" }, { v: 3, l: rec("3"), rec: true }, { v: 5, l: "5" }, { v: 8, l: "8" }],
        },
        tailMaxMb: {
          vMin: 4, vMax: 128, cMin: 4, cMax: 512, step: 4,
          ticks: [{ v: 4, l: "4MB" }, { v: 32, l: rec("32MB"), rec: true }, { v: 64, l: "64MB" }, { v: 128, l: "128MB" }],
        },
        tailMaxPerSess: {
          vMin: 1, vMax: 15, cMin: 1, cMax: 20, step: 1,
          ticks: [{ v: 1, l: "1" }, { v: 5, l: rec("5"), rec: true }, { v: 10, l: "10" }, { v: 15, l: "15" }],
        },
        auditMaxMb: {
          vMin: 1, vMax: 10, cMin: 1, cMax: 20, step: 1,
          ticks: [{ v: 1, l: "1MB" }, { v: 2, l: rec("2MB"), rec: true }, { v: 5, l: "5MB" }, { v: 10, l: "10MB" }],
        },
        keepRecentTurns: {
          vMin: 1, vMax: 6, cMin: 1, cMax: 6, step: 1,
          ticks: [{ v: 1, l: turns(1) }, { v: 2, l: rec(turns(2)), rec: true }, { v: 4, l: turns(4) }, { v: 6, l: turns(6) }],
        },
        tailTokenBudget: {
          vMin: 0, vMax: 80000, cMin: 0, cMax: 150000, step: 2000,
          ticks: [{ v: 0, l: "0" }, { v: 12000, l: "12k" }, { v: 24000, l: rec("24k"), rec: true }, { v: 48000, l: "48k" }, { v: 80000, l: "80k" }],
        },
        waterlineBulkPct: {
          vMin: 15, vMax: 70, cMin: 15, cMax: 70, step: 5,
          ticks: [{ v: 15, l: "15%" }, { v: 35, l: rec("35%"), rec: true }, { v: 50, l: "50%" }, { v: 70, l: "70%" }],
        },
        waterlineHighPct: {
          vMin: 25, vMax: 85, cMin: 25, cMax: 85, step: 5,
          ticks: [{ v: 25, l: "25%" }, { v: 55, l: rec("55%"), rec: true }, { v: 70, l: "70%" }, { v: 85, l: "85%" }],
        },
      };
      const base = map[specKey];
      const b = boundsOverride;
      if (!base || !b || !Array.isArray(b[specKey])) return base;
      const bLo = Number(b[specKey][0]);
      const bHi = Number(b[specKey][1]);
      if (!Number.isFinite(bLo) || !Number.isFinite(bHi)) return base;
      return {
        ...base,
        cMin: bLo,
        cMax: bHi,
        vMin: Math.min(base.vMin, bLo),
      };
    }

    function getSettingsFieldMeta() {
      const gateFmt = (v) => ({ act: t("st.val.gateAct"), check: t("st.val.gateCheck"), off: t("st.val.gateOff") }[v] || String(v));
      const onOff = (v) => (v ? t("common.on") : t("common.off"));
      return {
        gateMode: { label: t("st.field.gateMode"), pane: "scope", fmt: gateFmt },
        obsMode: { label: t("st.field.obsMode"), pane: "scope", fmt: (v) => (v === "global" ? t("st.val.obsGlobal") : t("st.val.obsAllowlist")) },
        trigEnabled: { label: t("st.field.trigEnabled"), pane: "trigger", fmt: onOff },
        trigMode: { label: t("st.field.trigMode"), pane: "trigger", fmt: (v) => (v === "snr" ? t("st.val.trigSnr") : t("st.val.trigTurns")) },
        cadTurns: { label: t("st.field.cadTurns"), pane: "trigger", fmt: (v) => t("common.unitTurns", { n: v }) },
        snrPct: { label: t("st.field.snrPct"), pane: "trigger", fmt: (v) => v + "%" },
        minNoise: { label: t("st.field.minNoise"), pane: "trigger", fmt: (v) => fmtNum(v) + " tok" },
        coldNoise: { label: t("st.field.coldNoise"), pane: "trigger", fmt: (v) => fmtNum(v) + " tok" },
        maxFold: { label: t("st.field.maxFold"), pane: "trigger", fmt: (v) => fmtNum(v) + " tok" },
        capPct: { label: t("st.field.capPct"), pane: "trigger", fmt: (v) => v + "%" },
        stormNoise: { label: t("st.field.stormNoise"), pane: "trigger", fmt: (v) => fmtNum(v) + " tok" },
        minGapSec: { label: t("st.field.minGapSec"), pane: "trigger", fmt: (v) => v + " " + t("common.unitSec") },
        keepRecentTurns: { label: t("st.field.keepRecentTurns"), pane: "trigger", fmt: (v) => t("common.unitTurns", { n: v }) },
        preDistillEnabled: { label: t("st.field.preDistillEnabled"), pane: "trigger", fmt: onOff },
        subTurnEnabled: { label: t("st.field.subTurnEnabled"), pane: "trigger", fmt: onOff },
        maxShadowImages: { label: t("st.field.maxShadowImages"), pane: "trigger", fmt: (v) => String(v) },
        protectUserTurnImages: { label: t("st.field.protectUserTurnImages"), pane: "trigger", fmt: onOff },
        elasticWindowEnabled: { label: t("st.field.elasticWindowEnabled"), pane: "trigger", fmt: onOff },
        tailTokenBudget: { label: t("st.field.tailTokenBudget"), pane: "trigger", fmt: (v) => (Number(v) > 0 ? fmtNum(v) + " tok" : t("common.disabled")) },
        llmEnabled: { label: t("st.field.llmEnabled"), pane: "llm", fmt: onOff },
        llmMode: { label: t("st.field.llmMode"), pane: "llm", fmt: (v) => (v === "custom" ? t("st.val.llmCustom") : t("st.val.llmInherit")) },
        llmProv: { label: t("st.field.llmProv"), pane: "llm", fmt: (v) => v || t("common.unfilled") },
        llmModel: { label: t("st.field.llmModel"), pane: "llm", fmt: (v) => v || t("common.unfilled") },
        llmTimeout: { label: t("st.field.llmTimeout"), pane: "llm", fmt: (v) => v + " " + t("common.unitSec") },
        llmMaxTok: { label: t("st.field.llmMaxTok"), pane: "llm", fmt: (v) => v + " tok" },
        pruneEnabled: { label: t("st.field.pruneEnabled"), pane: "pruner", fmt: onOff },
        pruneKeep: { label: t("st.field.pruneKeep"), pane: "pruner", fmt: (v) => v + " " + t("common.unitItemShort") },
        pruneNoise: { label: t("st.field.pruneNoise"), pane: "pruner", fmt: (v) => fmtNum(v) + " tok" },
        pruneThresh: { label: t("st.field.pruneThresh"), pane: "pruner", fmt: (v) => fmtNum(v) + " tok" },
        executionPlanProtect: { label: t("st.field.executionPlanProtect"), pane: "pruner", fmt: onOff },
        pruneKvGate: { label: t("st.field.pruneKvGate"), pane: "pruner", fmt: onOff },
        waterlineBulkPct: { label: t("st.field.waterlineBulkPct"), pane: "pruner", fmt: (v) => v + "%" },
        waterlineHighPct: { label: t("st.field.waterlineHighPct"), pane: "pruner", fmt: (v) => v + "%" },
        toolClassOverridesText: { label: t("st.field.toolClassOverrides"), pane: "pruner", fmt: (v) => String(v || "").trim() || t("common.unfilled") },
        imgOffloadEnabled: { label: t("st.field.imgOffloadEnabled"), pane: "pruner", fmt: onOff },
        imgKeepRecent: { label: t("st.field.imgKeepRecent"), pane: "pruner", fmt: (v) => String(v) },
        imgMinTokens: { label: t("st.field.imgMinTokens"), pane: "pruner", fmt: (v) => fmtNum(v) + " tok" },
        imgMinCount: { label: t("st.field.imgMinCount"), pane: "pruner", fmt: (v) => String(v) },
        recEnabled: { label: t("st.field.recEnabled"), pane: "recall", fmt: onOff },
        recMaxItems: { label: t("st.field.recMaxItems"), pane: "recall", fmt: (v) => v + " " + t("common.unitItemShort") },
        recMaxTok: { label: t("st.field.recMaxTok"), pane: "recall", fmt: (v) => v + " tok" },
        recMinScore: { label: t("st.field.recMinScore"), pane: "recall", fmt: (v) => v + "%" },
        embEnabled: { label: t("st.field.embEnabled"), pane: "recall", fmt: onOff },
        embBaseUrl: { label: t("st.field.embBaseUrl"), pane: "recall", fmt: (v) => v || t("common.unfilled") },
        embModel: { label: t("st.field.embModel"), pane: "recall", fmt: (v) => v || t("common.unfilled") },
        embApiKeyEnv: { label: t("st.field.embApiKeyEnv"), pane: "recall", fmt: (v) => v || t("common.unfilled") },
        embTimeoutMs: { label: t("st.field.embTimeoutMs"), pane: "recall", fmt: (v) => v + " ms" },
        embCacheEnabled: { label: t("st.field.embCacheEnabled"), pane: "recall", fmt: onOff },
        rollbackMode: { label: t("st.field.rollbackMode"), pane: "data", fmt: (v) => (v === "cow-snapshot" ? t("st.val.rbCow") : t("st.val.rbZeroCopy")) },
        tailMaxMb: { label: t("st.field.tailMaxMb"), pane: "data", fmt: (v) => v + " MB" },
        tailMaxPerSess: { label: t("st.field.tailMaxPerSess"), pane: "data", fmt: (v) => String(v) },
        auditMaxMb: { label: t("st.field.auditMaxMb"), pane: "data", fmt: (v) => v + " MB" },
      };
    }

    const PRUNER_SAMPLE_TOOLS = [
      { id: "T1", tokens: 3200, kind: "bulk" },
      { id: "T2", tokens: 900, kind: "superseded" },
      { id: "T3", tokens: 4200, kind: "plan" },
      { id: "T4", tokens: 2400, kind: "bulk" },
      { id: "T5", tokens: 3800, kind: "bulk" },
      { id: "T6", tokens: 1200, kind: "exec" },
      { id: "T7", tokens: 2800, kind: "bulk" },
      { id: "T8", tokens: 950, kind: "bulk" },
    ];

    function settingsFmtK(n) {
      const x = Number(n) || 0;
      return x >= 1000 ? (x % 1000 === 0 ? (x / 1000) + "k" : (x / 1000).toFixed(1) + "k") : String(x);
    }

    function settingsPctOf(val, min, max) {
      if (max <= min) return 0;
      return Math.max(0, Math.min(100, ((val - min) / (max - min)) * 100));
    }

    function parseSettingsForm(j, fallbackDefs = SETTINGS_DEFAULTS, bounds = null) {
      const fb = fallbackDefs || SETTINGS_DEFAULTS;
      const b = bounds || (j && j.bounds) || null;
      const tr = (j && (j.trigger || j.cadence)) || {};
      const rc = (j && j.recall) || {};
      const emb = (j && j.embedding) || {};
      const pr = (j && j.pruner) || {};
      const ld = (j && j.llmDistill) || {};
      const sg = (j && j.storage) || {};
      return {
        gateMode: (j && (j.gateMode === "off" || j.gateMode === "check" || j.gateMode === "act")) ? j.gateMode : fb.gateMode,
        obsMode: (j && j.observeMode === "allowlist") ? "allowlist" : fb.obsMode,
        trigEnabled: tr.enabled !== undefined ? tr.enabled !== false : fb.trigEnabled,
        trigMode: tr.mode === "turns" ? "turns" : (tr.mode === "snr" ? "snr" : fb.trigMode),
        cadTurns: clampSettingBound(b, "cadTurns", tr.turns, fb.cadTurns, 1, 50),
        snrPct: clampSettingBound(b, "snrPct", tr.snrThreshold !== undefined ? Number(tr.snrThreshold) * 100 : fb.snrPct, fb.snrPct, 5, 90),
        minNoise: clampSettingBound(b, "minNoise", tr.minNoiseTokens, fb.minNoise, 500, 100000),
        coldNoise: clampSettingBound(b, "coldNoise", tr.coldStartNoiseTokens, fb.coldNoise, 500, 100000),
        maxFold: clampSettingBound(b, "maxFold", tr.maxFoldTokens, fb.maxFold, 2000, 200000),
        capPct: clampSettingBound(b, "capPct", tr.pressureRatioCeiling !== undefined ? Number(tr.pressureRatioCeiling) * 100 : fb.capPct, fb.capPct, 15, 85),
        stormNoise: clampSettingBound(b, "stormNoise", tr.earlyTurnStormNoiseTokens, fb.stormNoise, 3000, 150000),
        minGapSec: clampSettingBound(b, "minGapSec", tr.minIntervalSec, fb.minGapSec, 0, 3600),
        keepRecentTurns: clampSettingBound(b, "keepRecentTurns", tr.keepRecentTurns, fb.keepRecentTurns, 1, 6),
        preDistillEnabled: tr.preDistillEnabled !== undefined ? tr.preDistillEnabled !== false : fb.preDistillEnabled,
        subTurnEnabled: tr.subTurnEnabled !== undefined ? tr.subTurnEnabled !== false : fb.subTurnEnabled,
        maxShadowImages: clampSettingBound(b, "maxShadowImages", tr.maxShadowImages, fb.maxShadowImages, 1, 32),
        protectUserTurnImages: tr.protectUserTurnImages !== undefined ? tr.protectUserTurnImages !== false : fb.protectUserTurnImages,
        elasticWindowEnabled: tr.elasticWindowEnabled !== undefined ? tr.elasticWindowEnabled !== false : fb.elasticWindowEnabled,
        tailTokenBudget: clampSettingBound(b, "tailTokenBudget", tr.tailTokenBudget, fb.tailTokenBudget, 0, 150000),
        llmEnabled: ld.enabled !== undefined ? ld.enabled !== false : fb.llmEnabled,
        llmMode: ld.mode === "custom" ? "custom" : (ld.mode === "inherit" ? "inherit" : fb.llmMode),
        llmProv: String(ld.provider !== undefined ? ld.provider : fb.llmProv),
        llmModel: String(ld.model !== undefined ? ld.model : fb.llmModel),
        llmTimeout: clampSettingBound(b, "llmTimeout", ld.timeoutMs !== undefined ? Number(ld.timeoutMs) / 1000 : fb.llmTimeout, fb.llmTimeout, 5, 120),
        llmMaxTok: clampSettingBound(b, "llmMaxTok", ld.maxTokens, fb.llmMaxTok, 400, 4096),
        pruneEnabled: pr.enabled !== undefined ? pr.enabled !== false : fb.pruneEnabled,
        pruneKeep: clampSettingBound(b, "pruneKeep", pr.keepRecentToolResults, fb.pruneKeep, 1, 16),
        pruneNoise: clampSettingBound(b, "pruneNoise", pr.triggerNoiseTokens, fb.pruneNoise, 2000, 80000),
        pruneThresh: clampSettingBound(
          b, "pruneThresh",
          pr.thresholdTokens !== undefined && Number.isFinite(Number(pr.thresholdTokens))
            ? Number(pr.thresholdTokens)
            : (pr.thresholdChars !== undefined ? Number(pr.thresholdChars) / 2 : fb.pruneThresh),
          fb.pruneThresh, 400, 15000
        ),
        executionPlanProtect: pr.executionPlanProtect !== undefined ? pr.executionPlanProtect !== false : fb.executionPlanProtect,
        pruneKvGate: pr.kvGateEnabled !== undefined ? pr.kvGateEnabled !== false : fb.pruneKvGate,
        waterlineBulkPct: clampSettingBound(b, "waterlineBulkPct", pr.waterlineBulkRatio !== undefined ? Number(pr.waterlineBulkRatio) * 100 : fb.waterlineBulkPct, fb.waterlineBulkPct, 15, 70),
        waterlineHighPct: clampSettingBound(b, "waterlineHighPct", pr.waterlineHighValueRatio !== undefined ? Number(pr.waterlineHighValueRatio) * 100 : fb.waterlineHighPct, fb.waterlineHighPct, 25, 85),
        toolClassOverridesText: (pr.toolClassOverrides && typeof pr.toolClassOverrides === "object")
          ? Object.entries(pr.toolClassOverrides).map(([k, v]) => `${k}=${v}`).join(", ")
          : fb.toolClassOverridesText,
        imgOffloadEnabled: pr.imageOffloadEnabled !== undefined ? pr.imageOffloadEnabled !== false : fb.imgOffloadEnabled,
        imgKeepRecent: clampSettingBound(b, "imgKeepRecent", pr.keepRecentToolImages, fb.imgKeepRecent, 0, 16),
        imgMinTokens: clampSettingBound(b, "imgMinTokens", pr.imageOffloadMinTokens, fb.imgMinTokens, 500, 50000),
        imgMinCount: clampSettingBound(b, "imgMinCount", pr.imageOffloadMinCount, fb.imgMinCount, 1, 32),
        recEnabled: rc.enabled !== undefined ? rc.enabled !== false : fb.recEnabled,
        recMaxItems: clampSettingBound(b, "recMaxItems", rc.maxItems, fb.recMaxItems, 1, 10),
        recMaxTok: clampSettingBound(b, "recMaxTok", rc.maxTokens, fb.recMaxTok, 100, 2000),
        recMinScore: clampSettingBound(b, "recMinScore", rc.minScore !== undefined ? Number(rc.minScore) * 100 : fb.recMinScore, fb.recMinScore, 10, 90),
        embEnabled: emb.enabled !== undefined ? !!emb.enabled : fb.embEnabled,
        embBaseUrl: String(emb.baseUrl !== undefined ? emb.baseUrl : fb.embBaseUrl),
        embModel: String(emb.model !== undefined ? emb.model : fb.embModel),
        embApiKeyEnv: String(emb.apiKeyEnv !== undefined ? emb.apiKeyEnv : fb.embApiKeyEnv),
        embTimeoutMs: clampSettingBound(b, "embTimeoutMs", emb.timeoutMs, fb.embTimeoutMs, 200, 30000),
        embCacheEnabled: emb.cacheEnabled !== undefined ? emb.cacheEnabled !== false : fb.embCacheEnabled,
        rollbackMode: sg.rollbackMode === "cow-snapshot" ? "cow-snapshot" : (sg.rollbackMode === "zero-copy" ? "zero-copy" : fb.rollbackMode),
        tailMaxMb: clampSettingBound(b, "tailMaxMb", sg.tailBackupMaxTotalMb, fb.tailMaxMb, 4, 512),
        tailMaxPerSess: clampSettingBound(b, "tailMaxPerSess", sg.tailBackupMaxPerSession, fb.tailMaxPerSess, 1, 20),
        auditMaxMb: clampSettingBound(b, "auditMaxMb", sg.auditMaxBytes !== undefined ? Number(sg.auditMaxBytes) / (1024 * 1024) : fb.auditMaxMb, fb.auditMaxMb, 1, 20),
      };
    }

    function ToggleSwitch(props) {
      const { checked, onChange, tone = "", title = "" } = props;
      return h("label", { className: "clst-sw" + (tone ? " " + tone : ""), title },
        h("input", { type: "checkbox", checked: !!checked, onChange: (e) => onChange(!!e.target.checked) }),
        h("span", { className: "clst-sw-trk" }));
    }

    function TickSlider(props) {
      const {
        specKey, value, onChange,
        variant = "default", // "default" | "ok" | "snr" | "cap" | "recall"
        thumbTone = "",
        ariaLabel = "",
        bounds = null,
      } = props;
      const spec = getSliderSpec(specKey, bounds);
      const numVal = Number(value);
      const pct = settingsPctOf(numVal, spec.vMin, spec.vMax);
      const clampedRange = Math.max(spec.vMin, Math.min(spec.vMax, numVal));
      const isVisual = variant === "snr" || variant === "cap" || variant === "recall";

      let railChildren = null;
      if (variant === "snr") {
        railChildren = [
          h("div", { key: "sig", className: "clst-ts-sig", style: { width: pct.toFixed(2) + "%" } }),
          h("div", { key: "noi", className: "clst-ts-noi", style: { width: (100 - pct).toFixed(2) + "%" } }),
          h("div", { key: "cl", className: "clst-ts-clamp", style: { left: 0, width: "5%" } }),
          h("div", { key: "cr", className: "clst-ts-clamp", style: { right: 0, width: "10%" } }),
        ];
      } else if (variant === "cap") {
        railChildren = [
          h("div", { key: "dg", className: "clst-ts-danger" }),
          h("div", { key: "wn", className: "clst-ts-win", style: { width: pct.toFixed(2) + "%" } }),
          h("div", { key: "cl", className: "clst-ts-clamp", style: { left: 0, width: "15%" } }),
          h("div", { key: "cr", className: "clst-ts-clamp", style: { right: 0, width: "15%" } }),
        ];
      } else if (variant === "recall") {
        railChildren = [
          h("div", { key: "zn", className: "clst-ts-zones" },
            h("div", { className: "clst-ts-z1" }),
            h("div", { className: "clst-ts-z2" }),
            h("div", { className: "clst-ts-z3" })),
        ];
      } else {
        railChildren = [
          h("div", {
            key: "fl",
            className: "clst-ts-fill" + (variant === "ok" ? " ok" : ""),
            style: { width: pct.toFixed(2) + "%" },
          }),
        ];
      }

      return h("div", { className: "clst-ts" + (isVisual ? " visual" : "") },
        h("div", { className: "clst-ts-stage" },
          h("div", { className: "clst-ts-rail" },
            railChildren,
            h("div", { className: "clst-ts-notches" },
              spec.ticks.map((t) => {
                const tp = settingsPctOf(t.v, spec.vMin, spec.vMax);
                if (tp <= 1 || tp >= 99) return null;
                return h("span", {
                  key: String(t.v),
                  className: "clst-ts-notch" + (t.ref ? " ref" : ""),
                  style: { left: tp.toFixed(2) + "%" },
                });
              }))),
          h("input", {
            className: "clst-ts-input",
            type: "range",
            min: spec.vMin,
            max: spec.vMax,
            step: spec.step || 1,
            value: clampedRange,
            "aria-label": ariaLabel || specKey,
            onChange: (e) => {
              const raw = Number(e.target.value);
              if (!Number.isFinite(raw)) return;
              onChange(Math.max(spec.cMin, Math.min(spec.cMax, raw)));
            },
          }),
          h("div", {
            className: "clst-ts-thumb" + (thumbTone ? " " + thumbTone : ""),
            style: { left: pct.toFixed(2) + "%" },
          })),
        h("div", { className: "clst-ts-ticks" },
          spec.ticks.map((tk) => {
            const tp = settingsPctOf(tk.v, spec.vMin, spec.vMax);
            const edge = tp <= 4 ? " edge-l" : (tp >= 96 ? " edge-r" : "");
            const cls = "clst-ts-tick"
              + (tk.crit ? " crit" : (tk.rec ? " rec" : ""))
              + (numVal === tk.v ? " active" : "")
              + edge;
            return h("button", {
              key: String(tk.v),
              type: "button",
              className: cls,
              style: { left: tp.toFixed(2) + "%" },
              title: t("st.tickSetTip", { val: tk.l }),
              onClick: () => onChange(tk.v),
            }, tk.l);
          })));
    }

    function SliderCard(props) {
      const {
        specKey, title, badge = null, hint, unit, value, changed = false,
        onChange, variant = "default", thumbTone = "", footer = null, extraBody = null,
        compactHeader = false, bounds = null,
      } = props;
      const spec = getSliderSpec(specKey, bounds);
      return h("div", { className: "clst-card" + (changed ? " changed" : "") },
        h("div", { className: "clst-card-hd", style: compactHeader ? { minHeight: "auto" } : undefined },
          h("div", { className: "clst-card-hd-l" },
            h("div", { className: "clst-k" }, title, badge),
            hint ? h("div", { className: "clst-hint" }, hint) : null),
          h("div", { className: "clst-num-wrap" },
            h("input", {
              className: "clst-num",
              type: "number",
              min: spec.cMin,
              max: spec.cMax,
              step: spec.step || 1,
              value: value,
              onChange: (e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v)) onChange(Math.max(spec.cMin, Math.min(spec.cMax, v)));
              },
            }),
            h("span", { className: "clst-unit" }, unit))),
        extraBody,
        h(TickSlider, { specKey, value, onChange, variant, thumbTone, ariaLabel: title, bounds }),
        footer);
    }

