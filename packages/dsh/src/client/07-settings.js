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

    function SettingsView(props) {
      const { locale } = useI18n();
      const { onNotify, onSessionsChanged, modalMode = false, onSaved, onDirtyChange } = props;
      const [cfg, setCfg] = useState(null);
      const [form, setForm] = useState(() => ({ ...SETTINGS_DEFAULTS }));
      const [savedForm, setSavedForm] = useState(() => ({ ...SETTINGS_DEFAULTS }));
      const [activePane, setActivePane] = useState("trigger");
      const [saving, setSaving] = useState(false);
      const [snrAdvOpen, setSnrAdvOpen] = useState(false);
      const [manualModelOpen, setManualModelOpen] = useState(false);
      const [engAdvOpen, setEngAdvOpen] = useState(false);
      const [diffOpen, setDiffOpen] = useState(false);
      const [advDrawerOpen, setAdvDrawerOpen] = useState(() => { try { return localStorage.getItem("resido-settings-adv-open") === "1"; } catch (_e) { void _e; return false; } });
      const [confirmPrune, setConfirmPrune] = useState(false);
      const [confirmSnapPrune, setConfirmSnapPrune] = useState(false);
      const [modelQ, setModelQ] = useState("");
      const [coldSessions, setColdSessions] = useState([]);
      const [coldQ, setColdQ] = useState("");
      const [coldPage, setColdPage] = useState(1);
      const [adoptingSid, setAdoptingSid] = useState("");
      const [loadErr, setLoadErr] = useState("");
      const pruneTimerRef = useRef(null);
      const snapPruneTimerRef = useRef(null);
      const serverBounds = (cfg && cfg.bounds && typeof cfg.bounds === "object") ? cfg.bounds : null;
      const effectiveDefaults = useMemo(() => (
        cfg && cfg.defaults ? parseSettingsForm(cfg.defaults, SETTINGS_DEFAULTS, serverBounds) : SETTINGS_DEFAULTS
      ), [cfg, serverBounds]);
      const effectivePresets = useMemo(() => buildEffectivePresets(effectiveDefaults), [effectiveDefaults]);
      const load = useCallback(async () => {
        setLoadErr("");
        try {
          const j = await apiJson("/api/resido/v2/settings");
          setCfg(j);
          const defs = j && j.defaults ? parseSettingsForm(j.defaults, SETTINGS_DEFAULTS, j.bounds || null) : SETTINGS_DEFAULTS;
          const next = parseSettingsForm(j, defs, j && j.bounds ? j.bounds : null);
          setForm(next);
          setSavedForm(next);
          try {
            const sj = await apiJson("/api/resido/v2/sessions");
            setColdSessions(Array.isArray(sj.coldSessions) ? sj.coldSessions : []);
          } catch { /* ignore */ }
        } catch (e) {
          const msg = String((e && e.message) || e);
          setLoadErr(msg);
          onNotify("err", msg);
        }
      }, [onNotify]);

      useEffect(() => { load(); }, [load]);
      useEffect(() => () => {
        if (pruneTimerRef.current) clearTimeout(pruneTimerRef.current);
        if (snapPruneTimerRef.current) clearTimeout(snapPruneTimerRef.current);
      }, []);

      const setField = useCallback((key, val) => {
        setForm((prev) => {
          if (prev[key] === val) return prev;
          // 保持前端滞回水线不变式与后端一致：高价值水线 >= BULK 水线
          if (key === "waterlineBulkPct" && Number(val) > Number(prev.waterlineHighPct)) {
            return { ...prev, waterlineBulkPct: val, waterlineHighPct: val };
          }
          if (key === "waterlineHighPct" && Number(val) < Number(prev.waterlineBulkPct)) {
            return { ...prev, waterlineHighPct: val, waterlineBulkPct: val };
          }
          return { ...prev, [key]: val };
        });
      }, []);

      const presetList = useMemo(() => getPresetList(), [locale]);
      const fieldMeta = useMemo(() => getSettingsFieldMeta(), [locale]);
      const activePreset = useMemo(() => {
        for (const p of presetList) {
          const ref = effectivePresets[p.key];
          if (ref && Object.keys(ref).every((k) => form[k] === ref[k])) return p.key;
        }
        return "custom";
      }, [form, presetList, effectivePresets]);
      const diffs = useMemo(() => {
        const out = [];
        for (const [key, meta] of Object.entries(fieldMeta)) {
          if (form[key] !== savedForm[key]) {
            out.push({ key, ...meta, oldVal: savedForm[key], newVal: form[key] });
          }
        }
        return out;
      }, [form, savedForm, fieldMeta]);

      const changedKeys = useMemo(() => new Set(diffs.map((d) => d.key)), [diffs]);
      const diffByPane = useMemo(() => {
        const m = { trigger: 0, llm: 0, pruner: 0, recall: 0, scope: 0, data: 0 };
        for (const d of diffs) m[d.pane] = (m[d.pane] || 0) + 1;
        return m;
      }, [diffs]);

      const hasCustomModel = Boolean(String(form.llmProv || "").trim() && String(form.llmModel || "").trim());
      const isCustomInvalid = form.llmEnabled && form.llmMode === "custom" && !hasCustomModel;

      useEffect(() => {
        if (typeof onDirtyChange === "function") onDirtyChange(diffs.length > 0);
      }, [diffs.length, onDirtyChange]);

      const save = async () => {
        if (isCustomInvalid) {
          onNotify("err", t("st.customModelErr"));
          setActivePane("llm");
          return;
        }
        setSaving(true);
        const cb = (key, raw, lo, hi) => clampSettingBound(serverBounds, key, raw, effectiveDefaults[key], lo, hi);
        try {
          const auditBytes = cb("auditMaxMb", form.auditMaxMb, 1, 20) * 1024 * 1024;
          await apiJson("/api/resido/v2/settings", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              gateMode: form.gateMode,
              observeMode: form.obsMode,
              trigger: {
                enabled: form.trigEnabled,
                mode: form.trigMode,
                turns: cb("cadTurns", form.cadTurns, 1, 50),
                snrThreshold: cb("snrPct", form.snrPct, 5, 90) / 100,
                minNoiseTokens: cb("minNoise", form.minNoise, 500, 100000),
                coldStartNoiseTokens: cb("coldNoise", form.coldNoise, 500, 100000),
                maxFoldTokens: cb("maxFold", form.maxFold, 2000, 200000),
                pressureRatioCeiling: cb("capPct", form.capPct, 15, 85) / 100,
                earlyTurnStormNoiseTokens: cb("stormNoise", form.stormNoise, 3000, 150000),
                minIntervalSec: cb("minGapSec", form.minGapSec, 0, 3600),
                keepRecentTurns: cb("keepRecentTurns", form.keepRecentTurns, 1, 6),
                preDistillEnabled: form.preDistillEnabled,
                subTurnEnabled: form.subTurnEnabled,
                maxShadowImages: cb("maxShadowImages", form.maxShadowImages, 1, 32),
                protectUserTurnImages: form.protectUserTurnImages,
                elasticWindowEnabled: !!form.elasticWindowEnabled,
                tailTokenBudget: cb("tailTokenBudget", form.tailTokenBudget, 0, 150000),
              },
              recall: {
                enabled: form.recEnabled,
                maxItems: cb("recMaxItems", form.recMaxItems, 1, 10),
                maxTokens: cb("recMaxTok", form.recMaxTok, 100, 2000),
                minScore: cb("recMinScore", form.recMinScore, 10, 90) / 100,
              },
              pruner: {
                enabled: form.pruneEnabled,
                keepRecentToolResults: cb("pruneKeep", form.pruneKeep, 1, 16),
                triggerNoiseTokens: cb("pruneNoise", form.pruneNoise, 2000, 80000),
                thresholdTokens: cb("pruneThresh", form.pruneThresh, 400, 15000),
                executionPlanProtect: !!form.executionPlanProtect,
                kvGateEnabled: !!form.pruneKvGate,
                waterlineBulkRatio: cb("waterlineBulkPct", form.waterlineBulkPct, 15, 70) / 100,
                waterlineHighValueRatio: cb("waterlineHighPct", form.waterlineHighPct, 25, 85) / 100,
                toolClassOverrides: String(form.toolClassOverridesText || "").trim(),
                imageOffloadEnabled: form.imgOffloadEnabled,
                keepRecentToolImages: cb("imgKeepRecent", form.imgKeepRecent, 0, 16),
                imageOffloadMinTokens: cb("imgMinTokens", form.imgMinTokens, 500, 50000),
                imageOffloadMinCount: cb("imgMinCount", form.imgMinCount, 1, 32),
              },
              storage: {
                rollbackMode: form.rollbackMode === "cow-snapshot" ? "cow-snapshot" : "zero-copy",
                tailBackupMaxTotalMb: cb("tailMaxMb", form.tailMaxMb, 4, 512),
                tailBackupMaxPerSession: cb("tailMaxPerSess", form.tailMaxPerSess, 1, 20),
                auditMaxBytes: auditBytes,
                auditKeepBytes: Math.min(512 * 1024, Math.floor(auditBytes / 2)),
              },
              llmDistill: {
                enabled: form.llmEnabled,
                mode: form.llmMode,
                provider: String(form.llmProv || "").trim(),
                model: String(form.llmModel || "").trim(),
                timeoutMs: cb("llmTimeout", form.llmTimeout, 5, 120) * 1000,
                maxTokens: cb("llmMaxTok", form.llmMaxTok, 400, 4096),
              },
            }),
          });
          setDiffOpen(false);
          onNotify("ok", t("st.savedOk"));
          await load();
          if (typeof onSaved === "function") onSaved();
          try {
            if (typeof window !== "undefined" && typeof window.dispatchEvent === "function" && typeof CustomEvent === "function") {
              window.dispatchEvent(new CustomEvent("resido:settings-changed"));
            }
          } catch { /* vm fail-soft */ }
        } catch (e) {
          onNotify("err", String((e && e.message) || e));
        } finally {
          setSaving(false);
        }
      };

      const onPruneClick = async () => {
        if (!confirmPrune) {
          setConfirmPrune(true);
          if (pruneTimerRef.current) clearTimeout(pruneTimerRef.current);
          pruneTimerRef.current = setTimeout(() => setConfirmPrune(false), 4500);
          return;
        }
        setConfirmPrune(false);
        if (pruneTimerRef.current) clearTimeout(pruneTimerRef.current);
        setSaving(true);
        try {
          await apiJson("/api/resido/v2/actions", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ action: "prune" }),
          });
          onNotify("ok", t("st.prunedOk"));
          await load();
        } catch (e) {
          onNotify("err", String((e && e.message) || e));
        } finally {
          setSaving(false);
        }
      };

      const onPruneSnapshotsClick = async () => {
        if (!confirmSnapPrune) {
          setConfirmSnapPrune(true);
          if (snapPruneTimerRef.current) clearTimeout(snapPruneTimerRef.current);
          snapPruneTimerRef.current = setTimeout(() => setConfirmSnapPrune(false), 4500);
          return;
        }
        setConfirmSnapPrune(false);
        if (snapPruneTimerRef.current) clearTimeout(snapPruneTimerRef.current);
        setSaving(true);
        try {
          const r = await apiJson("/api/resido/v2/actions", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ action: "prune-snapshots" }),
          });
          onNotify("ok", t("st.data.pruneSnapOk", {
            files: fmtNum(r.totalDeleted || 0),
            kb: ((Number(r.freedBytes) || 0) / 1024).toFixed(1),
          }));
          await load();
        } catch (e) {
          onNotify("err", String((e && e.message) || e));
        } finally {
          setSaving(false);
        }
      };

      const adoptCold = async (cs) => {
        if (!cs || !cs.sessionId) return;
        setAdoptingSid(cs.sessionId);
        try {
          const r = await apiJson("/api/resido/v2/actions", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              action: "adopt-cold",
              sessionId: cs.sessionId,
              filePath: cs.filePath,
              promoteProject: true,
            }),
          });
          onNotify("ok", t("st.adoptedOk", { title: cs.title || shortSid(cs.sessionId), imported: r.importedCount || 0, skipped: r.skippedDup || 0 }));
          await load();
          if (typeof onSessionsChanged === "function") onSessionsChanged();
        } catch (e) {
          onNotify("err", String((e && e.message) || e));
        } finally {
          setAdoptingSid("");
        }
      };

      if (!cfg) return h(SettingsLoadState, { error: loadErr, onRetry: load });
      const models = Array.isArray(cfg.models) ? cfg.models : [];
      const st = cfg.dbStats || {};
      const enabledCount = [form.trigEnabled, form.llmEnabled, form.pruneEnabled, form.recEnabled, form.gateMode !== "off"].filter(Boolean).length;
      const dirty = diffs.length > 0;

      // 左侧导航项配置
      const gateModeLabel = (m) => ({ act: t("st.val.gateAct"), check: t("st.val.gateCheck"), off: t("common.disabled") }[m] || t("st.val.gateAct"));
      const railItems = [
        {
          id: "trigger", label: t("st.rail.trigger"), stage: t("st.rail.triggerStage"),
          dot: form.trigEnabled ? "on" : "off",
          sub: !form.trigEnabled ? t("common.disabled") : (form.trigMode === "snr" ? t("st.rail.triggerSubSnr", { snr: form.snrPct, cap: form.capPct }) : t("st.rail.triggerSubTurns", { n: form.cadTurns })),
        },
        {
          id: "llm", label: t("st.rail.llm"), stage: t("st.rail.llmStage"),
          dot: form.llmEnabled ? "on" : "off",
          sub: !form.llmEnabled ? t("mode.rules") : (form.llmMode === "custom" ? (form.llmModel || t("st.val.llmPickPending")) : t("st.val.llmInherit")),
        },
        {
          id: "pruner", label: t("st.rail.pruner"), stage: t("st.rail.prunerStage"),
          dot: form.pruneEnabled ? "on" : "off",
          sub: form.pruneEnabled ? t("st.rail.prunerSub", { n: form.pruneKeep, k: settingsFmtK(form.pruneNoise) }) : t("common.disabled"),
        },
        {
          id: "recall", label: t("st.rail.recall"), stage: t("st.rail.recallStage"),
          dot: form.recEnabled ? "on" : "off",
          sub: form.recEnabled ? t("st.rail.recallSub", { n: form.recMaxItems, tok: form.recMaxTok }) : t("common.disabled"),
        },
        {
          id: "scope", label: t("st.rail.scope"), stage: t("st.rail.scopeStage"),
          dot: form.gateMode === "act" ? "on" : (form.gateMode === "check" ? "warn" : "off"),
          sub: `${gateModeLabel(form.gateMode)} · ${form.obsMode === "global" ? t("st.val.obsGlobalShort") : t("st.val.obsAllowlistShort")}`,
        },
      ];

      // 渲染右侧当前激活面板
      const renderActivePane = () => {
        if (activePane === "trigger") {
          const noisePct = 100 - form.snrPct;
          const margin = 50 - form.capPct;
          const snrBadge = form.snrPct <= 27
            ? h("span", { className: "clst-badge acc" }, t("st.trig.badgeCons"))
            : (form.snrPct <= 40 ? h("span", { className: "clst-badge ok" }, t("st.trig.badgeBal")) : h("span", { className: "clst-badge warn" }, t("st.trig.badgeAggr")));
          const snrThumb = form.snrPct <= 27 ? "" : (form.snrPct <= 40 ? "ok" : "warn");
          const capBadge = margin > 0
            ? h("span", { className: "clst-badge ok" }, t("st.trig.capAhead", { n: margin }))
            : (margin === 0 ? h("span", { className: "clst-badge warn" }, t("st.trig.capEqual")) : h("span", { className: "clst-badge crit" }, t("st.trig.capOver", { n: -margin })));
          const capThumb = margin > 0 ? "" : (margin === 0 ? "warn" : "crit");

          return h("section", { className: "clst-pane", role: "tabpanel" },
            h("div", { className: "clst-pane-hd" },
              h("div", { className: "clst-pane-hd-l" },
                h("h3", { className: "clst-pane-t" },
                  h("span", { className: "clst-pane-tag" }, t("st.trig.tag")),
                  t("st.trig.title"),
                  h("span", { className: "clv2-pill" + (form.trigEnabled ? " acc" : "") },
                    !form.trigEnabled ? t("common.disabled") : (form.trigMode === "snr" ? t("st.trig.pillSnr") : t("st.rail.triggerSubTurns", { n: form.cadTurns })))),
                h("div", { className: "clst-pane-d" }, t("st.trig.desc"))),
              h("div", { className: "clst-pane-hd-r" },
                h("span", { className: "clv2-muted" }, form.trigEnabled ? t("common.enabled") : t("common.disabled")),
                h(ToggleSwitch, { checked: form.trigEnabled, onChange: (v) => setField("trigEnabled", v), title: t("st.trig.switchTip") }))),
            h("div", { className: "clst-pane-bd" + (form.trigEnabled ? "" : " is-off") },
              !form.trigEnabled ? h("div", { className: "clst-off-notice" },
                h("span", null, t("st.trig.offNotice")),
                h("button", { className: "clv2-btn sm pri", onClick: () => setField("trigEnabled", true) }, t("st.trig.enableNow"))) : null,
              h("div", { className: "clst-off-dim" },
                h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" } },
                  h("div", null,
                    h("div", { style: { fontSize: 12, fontWeight: 600 } }, t("st.trig.algoTitle")),
                    h("div", { className: "clst-hint" }, t("st.trig.algoHint"))),
                  h("div", { className: "ck-seg" },
                    h("button", { className: form.trigMode === "snr" ? "on" : "", onClick: () => setField("trigMode", "snr") }, t("st.trig.algoSnr")),
                    h("button", { className: form.trigMode === "turns" ? "on" : "", onClick: () => setField("trigMode", "turns") }, t("st.trig.algoTurns")))),

                form.trigMode === "snr"
                  ? [
                      h("div", { key: "snr2", className: "clst-grid" },
                        h(SliderCard, { bounds: serverBounds,
                          specKey: "snrPct",
                          title: t("st.trig.snrTitle"),
                          badge: snrBadge,
                          hint: h("span", null, t("st.trig.snrHintPre"), h("b", { className: "ck-mono" }, noisePct + "%"), t("st.trig.snrHintPost")),
                          unit: "%",
                          value: form.snrPct,
                          changed: changedKeys.has("snrPct"),
                          onChange: (v) => setField("snrPct", v),
                          variant: "snr",
                          thumbTone: snrThumb,
                          footer: h("div", { className: "clst-card-ft" },
                            h("span", { className: "clst-leg" }, h("i", { className: "clst-leg-sw", style: { background: "var(--cl-ok)" } }), t("st.trig.legSig")),
                            h("span", { className: "clst-leg" }, h("i", { className: "clst-leg-sw", style: { background: "var(--cl-warn)" } }), t("st.trig.legNoi"))),
                        }),
                        h(SliderCard, { bounds: serverBounds,
                          specKey: "capPct",
                          title: t("st.trig.capTitle"),
                          badge: capBadge,
                          hint: t("st.trig.capHint"),
                          unit: "%",
                          value: form.capPct,
                          changed: changedKeys.has("capPct"),
                          onChange: (v) => setField("capPct", v),
                          variant: "cap",
                          thumbTone: capThumb,
                          footer: h("div", { className: "clst-card-ft" },
                            h("span", { className: "clst-leg" }, h("i", { className: "clst-leg-sw", style: { background: "var(--cl-acc)" } }), t("st.trig.legPagePre"), h("b", { className: "ck-mono" }, form.capPct + "%"), t("st.trig.legPagePost")),
                            h("span", { className: "clst-leg" }, h("i", { className: "clst-leg-sw", style: { background: "var(--cl-crit)" } }), t("st.trig.legWall"))),
                        })),
                      h("div", { key: "rule", className: "clst-rule-bar" },
                        t("st.trig.rule1"), h("b", null, noisePct + "%"),
                        t("st.trig.rule2"), h("b", null, fmtNum(form.minNoise) + " tok"),
                        t("st.trig.rule3"), h("b", null, form.capPct + "%"),
                        t("st.trig.rule4"), h("b", null, form.minGapSec + " " + t("common.unitSec")), t("st.trig.rule5"),
                        form.elasticWindowEnabled ? h("span", { style: { marginLeft: 6, color: "var(--cl-acc)" } }, t("st.trig.ruleElastic")) : null),
                      h(SliderCard, { bounds: serverBounds,
                        key: "gap",
                        specKey: "minGapSec",
                        title: t("st.trig.gapTitle"),
                        hint: t("st.trig.gapHint"),
                        unit: t("common.unitSec"),
                        value: form.minGapSec,
                        changed: changedKeys.has("minGapSec"),
                        onChange: (v) => setField("minGapSec", v),
                        compactHeader: true,
                      }),
                      h("div", { key: "feats", className: "clst-feat-list" },
                        h("div", { className: "clst-feat-row" },
                          h("div", null,
                            h("div", { className: "clst-feat-t" }, t("st.trig.preDistillTitle"), h("span", { className: "clv2-pill", style: { color: "var(--cl-purple)" } }, t("st.trig.preDistillPill"))),
                            h("div", { className: "clst-feat-d" }, t("st.trig.preDistillDesc"))),
                          h(ToggleSwitch, { checked: form.preDistillEnabled, onChange: (v) => setField("preDistillEnabled", v), tone: "acc" })),
                        h("div", { className: "clst-feat-row" },
                          h("div", null,
                            h("div", { className: "clst-feat-t" }, t("st.trig.subTurnTitle"), h("span", { className: "clv2-pill", style: { color: "var(--cl-cyan)" } }, "Sub-Turn")),
                            h("div", { className: "clst-feat-d" }, t("st.trig.subTurnDesc"))),
                          h(ToggleSwitch, { checked: form.subTurnEnabled, onChange: (v) => setField("subTurnEnabled", v), tone: "acc" })),
                        h("div", { className: "clst-feat-row" },
                          h("div", null,
                            h("div", { className: "clst-feat-t" }, t("st.trig.protectImgTitle"), h("span", { className: "clv2-pill ok" }, t("st.trig.protectImgPill"))),
                            h("div", { className: "clst-feat-d" }, t("st.trig.protectImgDesc"))),
                          h(ToggleSwitch, { checked: form.protectUserTurnImages, onChange: (v) => setField("protectUserTurnImages", v), tone: "acc" })),
                        h("div", { className: "clst-feat-row" },
                          h("div", null,
                            h("div", { className: "clst-feat-t" }, t("st.trig.elasticTitle"), h("span", { className: "clv2-pill", style: { color: "var(--cl-acc)" } }, t("st.trig.elasticPill"))),
                            h("div", { className: "clst-feat-d" }, t("st.trig.elasticDesc"))),
                          h(ToggleSwitch, { checked: form.elasticWindowEnabled, onChange: (v) => setField("elasticWindowEnabled", v), tone: "acc" }))),
                      h("div", { key: "adv", className: "clst-adv" },
                        h("button", { type: "button", className: "clst-adv-btn", onClick: () => setSnrAdvOpen(!snrAdvOpen) },
                          h("span", null, (snrAdvOpen ? "▾ " : "▸ ") + t("st.trig.advTitle")),
                          h("span", { style: { display: "inline-flex", gap: 4, flexWrap: "wrap", fontWeight: 400 } },
                            h("span", { className: "clv2-pill ck-mono" }, t("st.trig.advMinNoise", { k: settingsFmtK(form.minNoise) })),
                            h("span", { className: "clv2-pill ck-mono" }, t("st.trig.advCold", { k: settingsFmtK(form.coldNoise) })),
                            h("span", { className: "clv2-pill ck-mono" }, t("st.trig.advMaxFold", { k: settingsFmtK(form.maxFold) })),
                            h("span", { className: "clv2-pill ck-mono" }, t("st.trig.advStorm", { k: settingsFmtK(form.stormNoise) })),
                            h("span", { className: "clv2-pill ck-mono" }, t("st.trig.advMaxImg", { n: form.maxShadowImages })),
                            h("span", { className: "clv2-pill ck-mono" }, t("st.trig.advTailBudget", { v: form.tailTokenBudget > 0 ? settingsFmtK(form.tailTokenBudget) : t("common.off") })))),
                        snrAdvOpen ? h("div", { className: "clst-adv-bd" },
                          h("div", { className: "clst-grid" },
                            h(SliderCard, { bounds: serverBounds, specKey: "minNoise", title: t("st.field.minNoise"), hint: t("st.trig.minNoiseHint"), unit: "tok", value: form.minNoise, changed: changedKeys.has("minNoise"), onChange: (v) => setField("minNoise", v) }),
                            h(SliderCard, { bounds: serverBounds, specKey: "coldNoise", title: t("st.field.coldNoise"), hint: t("st.trig.coldNoiseHint"), unit: "tok", value: form.coldNoise, changed: changedKeys.has("coldNoise"), onChange: (v) => setField("coldNoise", v) }),
                            h(SliderCard, { bounds: serverBounds, specKey: "maxFold", title: t("st.field.maxFold"), hint: t("st.trig.maxFoldHint"), unit: "tok", value: form.maxFold, changed: changedKeys.has("maxFold"), onChange: (v) => setField("maxFold", v) }),
                            h(SliderCard, { bounds: serverBounds, specKey: "stormNoise", title: t("st.field.stormNoise"), hint: t("st.trig.stormNoiseHint"), unit: "tok", value: form.stormNoise, changed: changedKeys.has("stormNoise"), onChange: (v) => setField("stormNoise", v) }),
                            h(SliderCard, { bounds: serverBounds, specKey: "maxShadowImages", title: t("st.field.maxShadowImages"), hint: t("st.trig.maxImgHint"), unit: t("common.unitItemShort"), value: form.maxShadowImages, changed: changedKeys.has("maxShadowImages"), onChange: (v) => setField("maxShadowImages", v) }),
                            h(SliderCard, { bounds: serverBounds, specKey: "tailTokenBudget", title: t("st.field.tailTokenBudget"), hint: t("st.trig.tailBudgetHint"), unit: "tok", value: form.tailTokenBudget, changed: changedKeys.has("tailTokenBudget"), onChange: (v) => setField("tailTokenBudget", v) }),
                            h(SliderCard, { bounds: serverBounds, specKey: "keepRecentTurns", title: t("st.field.keepRecentTurns"), hint: t("st.trig.keepRecentHint"), unit: t("common.unitTurnShort"), value: form.keepRecentTurns, changed: changedKeys.has("keepRecentTurns"), onChange: (v) => setField("keepRecentTurns", v) }))) : null),
                    ]
                  : [
                      h(SliderCard, { bounds: serverBounds,
                        key: "turns",
                        specKey: "cadTurns",
                        title: t("st.trig.cadTitle"),
                        badge: h("span", { className: "clst-badge" }, t("st.trig.cadBadge")),
                        hint: t("st.trig.cadHint"),
                        unit: t("common.unitTurnShort"),
                        value: form.cadTurns,
                        changed: changedKeys.has("cadTurns"),
                        onChange: (v) => setField("cadTurns", v),
                      }),
                      h("div", { key: "thint", className: "clst-rule-bar", style: { borderLeftColor: "var(--cl-warn)" } }, t("st.trig.cadWarn")),
                    ])));
        }

        if (activePane === "llm") {
          const mq = modelQ.trim().toLowerCase();
          const filteredModels = models.filter((m) =>
            !mq
            || String(m.label || "").toLowerCase().includes(mq)
            || String(m.model || "").toLowerCase().includes(mq)
            || String(m.provider || "").toLowerCase().includes(mq));

          return h("section", { className: "clst-pane", role: "tabpanel" },
            h("div", { className: "clst-pane-hd" },
              h("div", { className: "clst-pane-hd-l" },
                h("h3", { className: "clst-pane-t" },
                  h("span", { className: "clst-pane-tag" }, t("st.llm.tag")),
                  t("st.llm.title"),
                  h("span", { className: "clv2-pill" + (form.llmEnabled ? " acc" : "") },
                    !form.llmEnabled ? t("mode.rules") : (form.llmMode === "custom" ? (form.llmModel || t("st.val.llmPickPending")) : t("st.val.llmInherit")))),
                h("div", { className: "clst-pane-d" }, t("st.llm.desc"))),
              h("div", { className: "clst-pane-hd-r" },
                h("span", { className: "clv2-muted" }, form.llmEnabled ? t("common.enabled") : t("common.disabled")),
                h(ToggleSwitch, { checked: form.llmEnabled, onChange: (v) => setField("llmEnabled", v), title: t("st.llm.switchTip") }))),
            h("div", { className: "clst-pane-bd" + (form.llmEnabled ? "" : " is-off") },
              !form.llmEnabled ? h("div", { className: "clst-off-notice" },
                h("span", null, t("st.llm.offNotice")),
                h("button", { className: "clv2-btn sm pri", onClick: () => setField("llmEnabled", true) }, t("st.llm.enableAgain"))) : null,
              h("div", { className: "clst-off-dim" },
                h("div", null,
                  h("div", { className: "clst-field-lbl" }, h("span", null, t("st.llm.routeLabel"))),
                  h("div", { className: "clst-rcards cols-2" },
                    h("button", { type: "button", className: "clst-rcard" + (form.llmMode === "inherit" ? " on" : ""), onClick: () => setField("llmMode", "inherit") },
                      h("span", { className: "clst-rcard-dot" }),
                      h("div", null,
                        h("div", { className: "clst-rcard-t" }, t("st.llm.inheritTitle"), h("span", { className: "clv2-pill ok" }, t("st.llm.inheritPill"))),
                        h("div", { className: "clst-rcard-d" }, t("st.llm.inheritDesc")))),
                    h("button", { type: "button", className: "clst-rcard" + (form.llmMode === "custom" ? " on" : ""), onClick: () => setField("llmMode", "custom") },
                      h("span", { className: "clst-rcard-dot" }),
                      h("div", null,
                        h("div", { className: "clst-rcard-t" }, t("st.llm.customTitle"), h("span", { className: "clv2-pill acc" }, t("st.llm.customPill"))),
                        h("div", { className: "clst-rcard-d" }, t("st.llm.customDesc")))))),

                form.llmMode === "inherit"
                  ? h("div", { className: "clst-rule-bar" },
                      t("st.llm.inheritBar1"), h("b", null, t("st.llm.inheritBarBold")), t("st.llm.inheritBar2"),
                      h("b", null, "ctx.llm.stream"), t("st.llm.inheritBar3"))
                  : h("div", { className: "clst-mpick" },
                      h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" } },
                        h("span", { style: { fontSize: 12, fontWeight: 600 } }, t("st.llm.pickTitle")),
                        h("span", { className: "clv2-pill ck-mono " + (hasCustomModel ? "ok" : "warn") },
                          hasCustomModel ? `${form.llmProv} / ${form.llmModel}` : t("st.llm.pickNone"))),
                      models.length ? h("input", {
                        className: "clv2-input",
                        style: { width: "100%" },
                        placeholder: t("st.llm.searchPh"),
                        value: modelQ,
                        onChange: (e) => setModelQ(e.target.value),
                      }) : null,
                      models.length
                        ? (filteredModels.length
                            ? h("div", { className: "clst-mlist" },
                                filteredModels.map((m, i) => {
                                  const on = form.llmProv === m.provider && form.llmModel === m.model;
                                  return h("button", {
                                    key: m.provider + "\u0000" + m.model + "\u0000" + i,
                                    type: "button",
                                    className: "clst-mopt" + (on ? " on" : ""),
                                    onClick: () => setForm((prev) => ({ ...prev, llmProv: m.provider, llmModel: m.model })),
                                  },
                                    h("div", { style: { minWidth: 0 } },
                                      h("div", { className: "clst-mopt-n" }, m.label || m.model),
                                      h("div", { className: "clst-mopt-p" }, `${m.provider} / ${m.model}`)),
                                    on ? h("span", { className: "clv2-pill ok" }, t("st.llm.selected")) : null);
                                }))
                            : h("div", { className: "clst-hint", style: { textAlign: "center", padding: 8 } }, t("st.llm.noMatch")))
                        : h("div", { className: "clst-hint" }, t("st.llm.noModels")),
                      !hasCustomModel ? h("div", { className: "clst-val-err" }, t("st.llm.valErr")) : null,
                      h("div", { style: { borderTop: "1px solid var(--cl-line)", paddingTop: 7, display: "flex", flexDirection: "column", gap: 6 } },
                        h("button", {
                          type: "button",
                          className: "clv2-btn sm",
                          style: { alignSelf: "flex-start" },
                          onClick: () => setManualModelOpen(!manualModelOpen),
                        }, (manualModelOpen ? "▾ " + t("common.collapse") + " " : "▸ ") + t("st.llm.manualToggle")),
                        (manualModelOpen || !models.length) ? h("div", { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 } },
                          h("div", null,
                            h("div", { className: "clst-hint", style: { marginBottom: 3 } }, "Provider ID"),
                            h("input", { className: "clv2-input ck-mono", style: { width: "100%" }, placeholder: t("st.llm.provPh"), value: form.llmProv, onChange: (e) => setField("llmProv", e.target.value) })),
                          h("div", null,
                            h("div", { className: "clst-hint", style: { marginBottom: 3 } }, "Model ID"),
                            h("input", { className: "clv2-input ck-mono", style: { width: "100%" }, placeholder: t("st.llm.modelPh"), value: form.llmModel, onChange: (e) => setField("llmModel", e.target.value) }))) : null)),

                h("div", { className: "clst-grid" },
                  h(SliderCard, { bounds: serverBounds, specKey: "llmTimeout", title: t("st.llm.timeoutTitle"), hint: t("st.llm.timeoutHint"), unit: t("common.unitSec"), value: form.llmTimeout, changed: changedKeys.has("llmTimeout"), onChange: (v) => setField("llmTimeout", v) }),
                  h(SliderCard, { bounds: serverBounds, specKey: "llmMaxTok", title: t("st.llm.maxTokTitle"), hint: t("st.llm.maxTokHint"), unit: "tok", value: form.llmMaxTok, changed: changedKeys.has("llmMaxTok"), onChange: (v) => setField("llmMaxTok", v) })),

                h("div", { style: { display: "flex", gap: 6, flexWrap: "wrap" } },
                  h("span", { className: "clv2-pill ok" }, t("st.llm.guard1")),
                  h("span", { className: "clv2-pill" }, t("st.llm.guard2")),
                  h("span", { className: "clv2-pill" }, t("st.llm.guard3"))))));
        }

        if (activePane === "pruner") {
          const protectStart = Math.max(0, PRUNER_SAMPLE_TOOLS.length - form.pruneKeep);
          const classifySampleSlot = (it, idx) => {
            if (idx >= protectStart) return { cls: "kept", stLbl: t("st.prune.slotKept") };
            if (form.executionPlanProtect) {
              if (it.kind === "exec") return { cls: "kept", stLbl: t("st.prune.slotPlanProtected") };
              if (it.kind === "superseded") return { cls: "pruned", stLbl: t("st.prune.slotSuperseded") };
              if (it.kind === "plan" && it.tokens >= form.pruneThresh) return { cls: "pruned", stLbl: t("st.prune.slotOutline") };
            }
            if (it.tokens >= form.pruneThresh) return { cls: "pruned", stLbl: t("st.prune.slotPruned") };
            return { cls: "small", stLbl: t("st.prune.slotShort") };
          };
          const prunedCnt = PRUNER_SAMPLE_TOOLS.filter((it, i) => classifySampleSlot(it, i).cls === "pruned").length;

          return h("section", { className: "clst-pane", role: "tabpanel" },
            h("div", { className: "clst-pane-hd" },
              h("div", { className: "clst-pane-hd-l" },
                h("h3", { className: "clst-pane-t" },
                  h("span", { className: "clst-pane-tag" }, t("st.prune.tag")),
                  t("st.prune.title"),
                  h("span", { className: "clv2-pill", style: form.pruneEnabled ? { color: "var(--cl-cyan)" } : undefined },
                    form.pruneEnabled ? t("st.prune.pillOn", { n: form.pruneKeep }) : t("common.disabled"))),
                h("div", { className: "clst-pane-d" }, t("st.prune.desc"))),
              h("div", { className: "clst-pane-hd-r" },
                h("span", { className: "clv2-muted" }, form.pruneEnabled ? t("common.enabled") : t("common.disabled")),
                h(ToggleSwitch, { checked: form.pruneEnabled, onChange: (v) => setField("pruneEnabled", v), title: t("st.prune.switchTip") }))),
            h("div", { className: "clst-pane-bd" + (form.pruneEnabled ? "" : " is-off") },
              !form.pruneEnabled ? h("div", { className: "clst-off-notice" },
                h("span", null, t("st.prune.offNotice")),
                h("button", { className: "clv2-btn sm pri", onClick: () => setField("pruneEnabled", true) }, t("st.trig.enableNow"))) : null,
              h("div", { className: "clst-off-dim" },
                h(SliderCard, { bounds: serverBounds,
                  specKey: "pruneKeep",
                  title: t("st.prune.keepTitle"),
                  badge: h("span", { className: "clst-badge ok" }, t("st.prune.keepBadge")),
                  hint: h("span", null, t("st.prune.keepHint1"), h("b", { className: "ck-mono", style: { color: "var(--cl-cyan)" } }, String(prunedCnt)), t("st.prune.keepHint2")),
                  unit: t("common.unitItemShort"),
                  value: form.pruneKeep,
                  changed: changedKeys.has("pruneKeep"),
                  onChange: (v) => setField("pruneKeep", v),
                  variant: "ok",
                  thumbTone: "ok",
                  extraBody: h("div", { className: "clst-pstrip" },
                    PRUNER_SAMPLE_TOOLS.map((it, idx) => {
                      const { cls, stLbl } = classifySampleSlot(it, idx);
                      const keepIfClick = PRUNER_SAMPLE_TOOLS.length - idx;
                      const slotTag = it.kind === "exec" ? "todo*"
                        : it.kind === "superseded" ? t("st.todoOld")
                          : it.kind === "plan" ? "plan.md"
                            : it.id;
                      return h("button", {
                        key: it.id,
                        type: "button",
                        className: "clst-pslot " + cls,
                        title: t("st.prune.slotTip", { n: keepIfClick }),
                        onClick: () => setField("pruneKeep", keepIfClick),
                      },
                        h("span", { className: "clst-pslot-id" }, slotTag),
                        h("span", { className: "clst-pslot-sz" }, t("st.prune.slotTokens", { k: (it.tokens / 1000).toFixed(1) })),
                        h("span", { className: "clst-pslot-st" }, stLbl));
                    })),
                }),

                h("div", { className: "clst-grid" },
                  h(SliderCard, { bounds: serverBounds, specKey: "pruneNoise", title: t("st.prune.noiseTitle"), hint: t("st.prune.noiseHint"), unit: "tok", value: form.pruneNoise, changed: changedKeys.has("pruneNoise"), onChange: (v) => setField("pruneNoise", v) }),
                  h(SliderCard, { bounds: serverBounds, specKey: "pruneThresh", title: t("st.prune.threshTitle"), hint: t("st.prune.threshHint", { k: settingsFmtK(form.pruneThresh) }), unit: "tok", value: form.pruneThresh, changed: changedKeys.has("pruneThresh"), onChange: (v) => setField("pruneThresh", v) })),

                h("div", { className: "clst-feat-row", style: { marginTop: 4 } },
                  h("div", null,
                    h("div", { className: "clst-feat-t" },
                      t("st.prune.execTitle"),
                      h("span", { className: "clv2-pill", style: form.executionPlanProtect ? { color: "var(--cl-ok)" } : undefined },
                        form.executionPlanProtect ? t("st.prune.execPillOn") : t("common.disabled"))),
                    h("div", { className: "clst-feat-d" }, t("st.prune.execDesc"))),
                  h(ToggleSwitch, { checked: form.executionPlanProtect, onChange: (v) => setField("executionPlanProtect", v), tone: "ok", title: t("st.prune.execSwitchTip") })),

                h("div", { className: "clst-feat-row", style: { marginTop: 4 } },
                  h("div", null,
                    h("div", { className: "clst-feat-t" },
                      t("st.prune.kvGateTitle"),
                      h("span", { className: "clv2-pill", style: form.pruneKvGate ? { color: "var(--cl-cyan)" } : undefined },
                        form.pruneKvGate ? t("st.prune.kvGatePillOn") : t("common.disabled"))),
                    h("div", { className: "clst-feat-d" }, t("st.prune.kvGateDesc"))),
                  h(ToggleSwitch, { checked: form.pruneKvGate, onChange: (v) => setField("pruneKvGate", v), tone: "ok", title: t("st.prune.kvGateSwitchTip") })),

                h("div", { style: { display: "flex", gap: 6, flexWrap: "wrap" } },
                  h("span", { className: "clv2-pill ok" }, t("st.prune.guard1")),
                  h("span", { className: "clv2-pill" }, t("st.prune.guard2")),
                  h("span", { className: "clv2-pill" }, t("st.prune.guard3"))),

                h("div", { style: { borderTop: "1px solid var(--cl-line)", paddingTop: 10, marginTop: 4, display: "flex", flexDirection: "column", gap: 10 } },
                  h("div", { className: "clst-grid" },
                    h(SliderCard, { bounds: serverBounds, specKey: "waterlineBulkPct", title: t("st.field.waterlineBulkPct"), hint: t("st.prune.wlBulkHint"), unit: "%", value: form.waterlineBulkPct, changed: changedKeys.has("waterlineBulkPct"), onChange: (v) => setField("waterlineBulkPct", v) }),
                    h(SliderCard, { bounds: serverBounds, specKey: "waterlineHighPct", title: t("st.field.waterlineHighPct"), hint: t("st.prune.wlHighHint"), unit: "%", value: form.waterlineHighPct, changed: changedKeys.has("waterlineHighPct"), onChange: (v) => setField("waterlineHighPct", v) })),
                  h("div", { style: { display: "flex", flexDirection: "column", gap: 5 } },
                    h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 } },
                      h("span", { style: { fontSize: 12, fontWeight: 600 } }, t("st.field.toolClassOverrides")),
                      h("span", { className: "clv2-muted ck-mono", style: { fontSize: 11 } }, "EXECUTION_STATE / PLAN_ARTIFACT / HIGH_SIGNAL / BULK")),
                    h("input", {
                      type: "text",
                      className: "clv2-input ck-mono",
                      style: { width: "100%" },
                      value: form.toolClassOverridesText,
                      placeholder: t("st.prune.overridesPlaceholder"),
                      onChange: (e) => setField("toolClassOverridesText", e.target.value),
                    }),
                    h("div", { className: "clst-hint" }, t("st.prune.overridesHint")))),

                h("div", { style: { borderTop: "1px solid var(--cl-line)", paddingTop: 12, marginTop: 6, display: "flex", flexDirection: "column", gap: 10 } },
                  h("div", { className: "clst-feat-row" },
                    h("div", null,
                      h("div", { className: "clst-feat-t" },
                        t("st.prune.imgTitle"),
                        h("span", { className: "clv2-pill", style: form.imgOffloadEnabled ? { color: "var(--cl-cyan)" } : undefined },
                          form.imgOffloadEnabled ? t("st.prune.imgPillOn", { n: form.imgKeepRecent }) : t("common.disabled"))),
                      h("div", { className: "clst-feat-d" }, t("st.prune.imgDesc"))),
                    h(ToggleSwitch, { checked: form.imgOffloadEnabled, onChange: (v) => setField("imgOffloadEnabled", v), tone: "acc", title: t("st.prune.imgSwitchTip") })),
                  form.imgOffloadEnabled ? [
                    h("div", { key: "img-grid", className: "clst-grid" },
                      h(SliderCard, { bounds: serverBounds, specKey: "imgKeepRecent", title: t("st.field.imgKeepRecent"), hint: t("st.prune.imgKeepHint"), unit: t("common.unitItemShort"), value: form.imgKeepRecent, changed: changedKeys.has("imgKeepRecent"), onChange: (v) => setField("imgKeepRecent", v), variant: "ok", thumbTone: "ok" }),
                      h(SliderCard, { bounds: serverBounds, specKey: "imgMinTokens", title: t("st.field.imgMinTokens"), hint: t("st.prune.imgTokHint"), unit: "tok", value: form.imgMinTokens, changed: changedKeys.has("imgMinTokens"), onChange: (v) => setField("imgMinTokens", v) }),
                      h(SliderCard, { bounds: serverBounds, specKey: "imgMinCount", title: t("st.field.imgMinCount"), hint: t("st.prune.imgCntHint"), unit: t("common.unitItemShort"), value: form.imgMinCount, changed: changedKeys.has("imgMinCount"), onChange: (v) => setField("imgMinCount", v) })),
                    h("div", { key: "img-guards", style: { display: "flex", gap: 6, flexWrap: "wrap" } },
                      h("span", { className: "clv2-pill ok" }, t("st.prune.imgGuard1")),
                      h("span", { className: "clv2-pill" }, t("st.prune.imgGuard2")),
                      h("span", { className: "clv2-pill" }, t("st.prune.imgGuard3"))),
                  ] : null))));
        }

        if (activePane === "recall") {
          const recBadge = form.recMinScore < 28
            ? h("span", { className: "clst-badge warn" }, t("st.rec.badgeLoose"))
            : (form.recMinScore <= 48 ? h("span", { className: "clst-badge ok" }, t("st.rec.badgeBal")) : h("span", { className: "clst-badge acc" }, t("st.rec.badgeStrict")));
          const recThumb = form.recMinScore < 28 ? "warn" : (form.recMinScore <= 48 ? "ok" : "");

          return h("section", { className: "clst-pane", role: "tabpanel" },
            h("div", { className: "clst-pane-hd" },
              h("div", { className: "clst-pane-hd-l" },
                h("h3", { className: "clst-pane-t" },
                  h("span", { className: "clst-pane-tag" }, t("st.rec.tag")),
                  t("st.rec.title"),
                  h("span", { className: "clv2-pill", style: form.recEnabled ? { color: "var(--cl-purple)" } : undefined },
                    form.recEnabled ? t("st.rail.recallSub", { n: form.recMaxItems, tok: form.recMaxTok }) : t("common.disabled"))),
                h("div", { className: "clst-pane-d" }, t("st.rec.desc"))),
              h("div", { className: "clst-pane-hd-r" },
                h("span", { className: "clv2-muted" }, form.recEnabled ? t("common.enabled") : t("common.disabled")),
                h(ToggleSwitch, { checked: form.recEnabled, onChange: (v) => setField("recEnabled", v), title: t("st.rec.switchTip") }))),
            h("div", { className: "clst-pane-bd" + (form.recEnabled ? "" : " is-off") },
              !form.recEnabled ? h("div", { className: "clst-off-notice" },
                h("span", null, t("st.rec.offNotice")),
                h("button", { className: "clv2-btn sm pri", onClick: () => setField("recEnabled", true) }, t("st.trig.enableNow"))) : null,
              h("div", { className: "clst-off-dim" },
                h(SliderCard, { bounds: serverBounds,
                  specKey: "recMinScore",
                  title: t("st.rec.scoreTitle"),
                  badge: recBadge,
                  hint: t("st.rec.scoreHint"),
                  unit: "%",
                  value: form.recMinScore,
                  changed: changedKeys.has("recMinScore"),
                  onChange: (v) => setField("recMinScore", v),
                  variant: "recall",
                  thumbTone: recThumb,
                  footer: h("div", { className: "clst-card-ft" },
                    h("span", { className: "clst-leg" }, h("i", { className: "clst-leg-sw", style: { background: "var(--cl-warn)" } }), t("st.rec.legLoose")),
                    h("span", { className: "clst-leg" }, h("i", { className: "clst-leg-sw", style: { background: "var(--cl-ok)" } }), t("st.rec.legBal")),
                    h("span", { className: "clst-leg" }, h("i", { className: "clst-leg-sw", style: { background: "var(--cl-acc)" } }), t("st.rec.legStrict"))),
                }),

                h("div", { className: "clst-grid" },
                  h(SliderCard, { bounds: serverBounds, specKey: "recMaxItems", title: t("st.rec.maxItemsTitle"), hint: t("st.rec.maxItemsHint"), unit: t("common.unitItemShort"), value: form.recMaxItems, changed: changedKeys.has("recMaxItems"), onChange: (v) => setField("recMaxItems", v) }),
                  h(SliderCard, { bounds: serverBounds, specKey: "recMaxTok", title: t("st.rec.maxTokTitle"), hint: t("st.rec.maxTokHint"), unit: "tok", value: form.recMaxTok, changed: changedKeys.has("recMaxTok"), onChange: (v) => setField("recMaxTok", v) })),

                h("div", { className: "clst-rule-bar" },
                  t("st.rec.rule1"), h("b", null, form.recMaxItems + " " + t("common.unitItemShort")),
                  t("st.rec.rule2"), h("b", null, form.recMaxTok + " tok"),
                  t("st.rec.rule3"), h("b", null, form.recMinScore + "%"),
                  t("st.rec.rule4")))));
        }

        if (activePane === "scope") {
          const gateTone = form.gateMode === "act" ? "ok" : (form.gateMode === "check" ? "warn" : "crit");
          return h("section", { className: "clst-pane", role: "tabpanel" },
            h("div", { className: "clst-pane-hd" },
              h("div", { className: "clst-pane-hd-l" },
                h("h3", { className: "clst-pane-t" },
                  h("span", { className: "clst-pane-tag" }, t("st.scope.tag")),
                  t("st.scope.title"),
                  h("span", { className: "clv2-pill " + gateTone }, gateModeLabel(form.gateMode))),
                h("div", { className: "clst-pane-d" }, t("st.scope.desc")))),
            h("div", { className: "clst-pane-bd" },
              h("div", null,
                h("div", { className: "clst-field-lbl" },
                  h("span", null, t("st.field.gateMode")),
                  h("span", { className: "clv2-pill" }, t("st.scope.gatePerf"))),
                h("div", { className: "clst-rcards cols-3" },
                  h("button", { type: "button", className: "clst-rcard" + (form.gateMode === "act" ? " on" : ""), onClick: () => setField("gateMode", "act") },
                    h("span", { className: "clst-rcard-dot" }),
                    h("div", null,
                      h("div", { className: "clst-rcard-t" }, t("st.scope.gateActTitle"), h("span", { className: "clv2-pill ok" }, t("common.recommended"))),
                      h("div", { className: "clst-rcard-d" }, t("st.scope.gateActDesc")))),
                  h("button", { type: "button", className: "clst-rcard warn" + (form.gateMode === "check" ? " on" : ""), onClick: () => setField("gateMode", "check") },
                    h("span", { className: "clst-rcard-dot" }),
                    h("div", null,
                      h("div", { className: "clst-rcard-t" }, t("st.scope.gateCheckTitle")),
                      h("div", { className: "clst-rcard-d" }, t("st.scope.gateCheckDesc")))),
                  h("button", { type: "button", className: "clst-rcard crit" + (form.gateMode === "off" ? " on" : ""), onClick: () => setField("gateMode", "off") },
                    h("span", { className: "clst-rcard-dot" }),
                    h("div", null,
                      h("div", { className: "clst-rcard-t" }, t("st.scope.gateOffTitle")),
                      h("div", { className: "clst-rcard-d" }, t("st.scope.gateOffDesc")))))),

              h("div", { className: "clst-card", style: { gap: 6 } },
                h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 11.5, fontWeight: 600, color: "var(--cl-ink2)" } },
                  h("span", null, t("st.scope.crit6Title")),
                  h("span", { style: { fontSize: 10.5, color: "var(--cl-ink3)", fontWeight: 400 } }, t("st.scope.crit6Sub"))),
                h("div", { style: { display: "flex", gap: 6, flexWrap: "wrap" } },
                  h("span", { className: "clv2-pill warn" }, t("st.scope.crit1")),
                  h("span", { className: "clv2-pill warn" }, t("st.scope.crit6")),
                  h("span", { className: "clv2-pill" }, t("st.scope.crit2")),
                  h("span", { className: "clv2-pill" }, t("st.scope.crit3")),
                  h("span", { className: "clv2-pill" }, t("st.scope.crit4")),
                  h("span", { className: "clv2-pill" }, t("st.scope.crit5")))),

              h("div", null,
                h("div", { className: "clst-field-lbl" },
                  h("span", null, t("st.field.obsMode")),
                  h("span", { style: { fontSize: 10.5, color: "var(--cl-ink3)", fontWeight: 400 } }, t("st.scope.obsSub"))),
                h("div", { className: "clst-rcards cols-2" },
                  h("button", { type: "button", className: "clst-rcard" + (form.obsMode === "global" ? " on" : ""), onClick: () => setField("obsMode", "global") },
                    h("span", { className: "clst-rcard-dot" }),
                    h("div", null,
                      h("div", { className: "clst-rcard-t" }, t("st.scope.obsGlobalTitle"), h("span", { className: "clv2-pill acc" }, t("common.default"))),
                      h("div", { className: "clst-rcard-d" }, t("st.scope.obsGlobalDesc")))),
                  h("button", { type: "button", className: "clst-rcard" + (form.obsMode === "allowlist" ? " on" : ""), onClick: () => setField("obsMode", "allowlist") },
                    h("span", { className: "clst-rcard-dot" }),
                    h("div", null,
                      h("div", { className: "clst-rcard-t" }, t("st.scope.obsAllowTitle")),
                      h("div", { className: "clst-rcard-d" }, t("st.scope.obsAllowDesc"))))))));
        }

        // activePane === "data"
        const snapSum = (cfg && cfg.snapshotsSummary) || {};
        const snapFull = snapSum.fullSnapshots || { count: 0, bytes: 0 };
        const snapTail = snapSum.tailBackups || { count: 0, bytes: 0 };
        const snapOrphanCnt = Number(snapSum.orphanMetaCount || 0) + Number(snapSum.legacyFilesCount || 0);
        const auditKb = ((Number(snapSum.auditBytes) || 0) / 1024).toFixed(1);
        const cq = coldQ.trim().toLowerCase();
        const filteredCold = cq
          ? coldSessions.filter((cs) => String(cs.title || "").toLowerCase().includes(cq) || String(cs.sessionId || "").toLowerCase().includes(cq))
          : coldSessions;
        const cPageSize = 5;
        const cPages = Math.max(1, Math.ceil(filteredCold.length / cPageSize));
        const safeColdPage = Math.max(1, Math.min(coldPage, cPages));
        const cSlice = filteredCold.slice((safeColdPage - 1) * cPageSize, safeColdPage * cPageSize);

        return h("section", { className: "clst-pane", role: "tabpanel" },
          h("div", { className: "clst-pane-hd" },
            h("div", { className: "clst-pane-hd-l" },
              h("h3", { className: "clst-pane-t" },
                h("span", { className: "clst-pane-tag" }, t("st.data.tag")),
                t("st.data.title")),
              h("div", { className: "clst-pane-d" }, t("st.data.desc")))),
          h("div", { className: "clst-pane-bd" },
            h("div", { className: "clst-kpi4" },
              h("div", { className: "clst-kpic" },
                h("span", { className: "clst-kpik" }, t("st.data.kpiSize")),
                h("span", { className: "clst-kpiv" }, `${((Number(st.dbBytes) || 0) / 1024).toFixed(1)} KB`),
                h("span", { className: "clst-kpis ck-mono", title: String(st.dbPath || "ledger.db") }, String(st.dbPath || "ledger.db"))),
              h("div", { className: "clst-kpic" },
                h("span", { className: "clst-kpik" }, t("st.data.kpiMem")),
                h("span", { className: "clst-kpiv", style: { color: "var(--cl-ok)" } }, fmtNum(st.activeMemories)),
                h("span", { className: "clst-kpis" }, t("st.data.kpiLocked", { n: fmtNum(st.lockedMemories) }))),
              h("div", { className: "clst-kpic" },
                h("span", { className: "clst-kpik" }, t("st.data.kpiCk")),
                h("span", { className: "clst-kpiv" }, fmtNum(st.checkpoints), " ", h("span", { style: { fontSize: 11.5, color: "var(--cl-ink3)" } }, "/ " + fmtNum(st.recallEvents || 0))),
                h("span", { className: "clst-kpis" }, t("st.data.kpiRev"))),
              h("div", { className: "clst-kpic" },
                h("span", { className: "clst-kpik" }, t("st.data.kpiGate")),
                h("span", { className: "clst-kpiv" }, fmtNum(st.gateEvents)),
                h("span", { className: "clst-kpis" }, t("st.data.kpiPrunable")))),

            h("div", { style: { borderTop: "1px solid var(--cl-line)", paddingTop: 10, display: "flex", flexDirection: "column", gap: 10 } },
              h("div", null,
                h("div", { className: "clst-field-lbl" },
                  h("span", null, t("st.data.rbTitle")),
                  h("span", { className: "clv2-pill " + (form.rollbackMode === "zero-copy" ? "ok" : "acc") },
                    form.rollbackMode === "zero-copy" ? t("st.val.rbZeroCopy") : t("st.val.rbCow"))),
                h("div", { className: "clst-rcards cols-2" },
                  h("button", { type: "button", className: "clst-rcard" + (form.rollbackMode === "zero-copy" ? " on" : ""), onClick: () => setField("rollbackMode", "zero-copy") },
                    h("span", { className: "clst-rcard-dot" }),
                    h("div", null,
                      h("div", { className: "clst-rcard-t" }, t("st.data.rbZeroTitle"), h("span", { className: "clv2-pill ok" }, t("common.recommended"))),
                      h("div", { className: "clst-rcard-d" }, t("st.data.rbZeroDesc")))),
                  h("button", { type: "button", className: "clst-rcard" + (form.rollbackMode === "cow-snapshot" ? " on" : ""), onClick: () => setField("rollbackMode", "cow-snapshot") },
                    h("span", { className: "clst-rcard-dot" }),
                    h("div", null,
                      h("div", { className: "clst-rcard-t" }, t("st.data.rbCowTitle")),
                      h("div", { className: "clst-rcard-d" }, t("st.data.rbCowDesc")))))),
              h("div", { className: "clst-grid" },
                h(SliderCard, { bounds: serverBounds, specKey: "tailMaxMb", title: t("st.field.tailMaxMb"), hint: t("st.data.tailMbHint"), unit: "MB", value: form.tailMaxMb, changed: changedKeys.has("tailMaxMb"), onChange: (v) => setField("tailMaxMb", v) }),
                h(SliderCard, { bounds: serverBounds, specKey: "tailMaxPerSess", title: t("st.field.tailMaxPerSess"), hint: t("st.data.tailSessHint"), unit: t("common.unitItemShort"), value: form.tailMaxPerSess, changed: changedKeys.has("tailMaxPerSess"), onChange: (v) => setField("tailMaxPerSess", v) }),
                h(SliderCard, { bounds: serverBounds, specKey: "auditMaxMb", title: t("st.field.auditMaxMb"), hint: t("st.data.auditMbHint"), unit: "MB", value: form.auditMaxMb, changed: changedKeys.has("auditMaxMb"), onChange: (v) => setField("auditMaxMb", v) })),
              h("div", { className: "clst-feat-row" },
                h("div", null,
                  h("div", { className: "clst-feat-t" }, t("st.data.pruneSnapTitle")),
                  h("div", { className: "clst-feat-d ck-mono" },
                    t("st.data.pruneSnapDesc", {
                      fullCnt: fmtNum(snapFull.count),
                      fullMb: ((Number(snapFull.bytes) || 0) / (1024 * 1024)).toFixed(1),
                      tailCnt: fmtNum(snapTail.count),
                      tailKb: ((Number(snapTail.bytes) || 0) / 1024).toFixed(1),
                      orphanCnt: fmtNum(snapOrphanCnt),
                      auditKb,
                    }))),
                h("button", {
                  type: "button",
                  className: "clv2-btn sm " + (confirmSnapPrune ? "clst-save-btn" : "warn"),
                  disabled: saving,
                  onClick: onPruneSnapshotsClick,
                }, confirmSnapPrune ? t("st.data.pruneSnapConfirm") : t("st.data.pruneSnapBtn")))),

            h("div", { className: "clst-feat-row" },
              h("div", null,
                h("div", { className: "clst-feat-t" }, t("st.data.pruneTitle")),
                h("div", { className: "clst-feat-d" }, t("st.data.pruneDesc"))),
              h("button", {
                type: "button",
                className: "clv2-btn sm " + (confirmPrune ? "clst-save-btn" : "warn"),
                disabled: saving,
                onClick: onPruneClick,
              }, confirmPrune ? t("st.data.pruneConfirm") : t("st.data.pruneBtn"))),

            h("div", { style: { display: "flex", flexDirection: "column", gap: 8, borderTop: "1px solid var(--cl-line)", paddingTop: 10 } },
              h("div", null,
                h("div", { style: { fontSize: 12.5, fontWeight: 700 } }, t("st.data.coldTitle", { n: coldSessions.length })),
                h("div", { className: "clst-hint" }, t("st.data.coldDesc"))),
              coldSessions.length === 0
                ? h("div", { className: "clv2-muted" }, t("st.data.coldEmpty"))
                : [
                    coldSessions.length > 5 ? h("input", {
                      key: "cs-q",
                      className: "clv2-input",
                      style: { width: "100%" },
                      placeholder: t("st.data.coldSearch"),
                      value: coldQ,
                      onChange: (e) => { setColdQ(e.target.value); setColdPage(1); },
                    }) : null,
                    h("div", { key: "cs-list", style: { display: "flex", flexDirection: "column", gap: 5 } },
                      cSlice.length === 0
                        ? h("div", { className: "clv2-muted", style: { textAlign: "center", padding: 10 } }, t("st.data.coldNoMatch"))
                        : cSlice.map((cs) => h("div", { key: cs.sessionId, className: "clst-cold" },
                            h("div", { style: { minWidth: 0, flex: 1 } },
                              h("div", { className: "clst-cold-t" }, cs.title || shortSid(cs.sessionId)),
                              h("div", { className: "clst-cold-m" }, `${shortSid(cs.sessionId)} · ${cs.sizeKb} KB · ${fmtTime(cs.mtimeMs)}`)),
                            h("button", {
                              type: "button",
                              className: "clv2-btn sm pri",
                              disabled: !!adoptingSid || saving,
                              onClick: () => adoptCold(cs),
                            }, adoptingSid === cs.sessionId ? t("st.data.adopting") : t("st.data.adoptBtn"))))),
                    h(PaginationBar, {
                      key: "cs-pg",
                      compact: true,
                      page: safeColdPage,
                      total: filteredCold.length,
                      pageSize: cPageSize,
                      unitLabel: t("common.unitCount"),
                      onPageChange: setColdPage,
                    }),
                  ]),

            h("div", { className: "clst-adv" },
              h("button", { type: "button", className: "clst-adv-btn", onClick: () => setEngAdvOpen(!engAdvOpen) },
                h("span", null, (engAdvOpen ? "▾ " : "▸ ") + t("st.data.engTitle")),
                h("span", { className: "clv2-pill ck-mono" }, "Node 24 · node:sqlite")),
              engAdvOpen ? h("div", { className: "clst-adv-bd", style: { fontSize: 11.5, color: "var(--cl-ink2)" } }, t("st.data.engDesc")) : null)));
      };

      return h("div", { className: "clst-app" },
        // 1. 顶部紧凑条：状态徽章 + 一键快捷预设
        h("header", { className: "clst-topbar" },
          h("div", { className: "clst-top-l" },
            h("span", { className: "clv2-pill " + (cfg.pluginGate === "on" ? "ok" : "warn") }, t("st.topGate", { state: cfg.pluginGate === "on" ? t("common.on") : t("common.off") })),
            h("span", { className: "clv2-pill acc" }, t("st.topEngine")),
            h("span", { className: "clv2-pill" }, t("st.topModules", { n: enabledCount }))),
          h("div", { className: "clst-top-r" },
            h("span", { className: "clst-top-lbl" }, t("st.topPresets")),
            h("div", { className: "ck-seg" }, presetList.map((p) => h("button", { key: p.key, type: "button", className: activePreset === p.key ? "on" : "", title: p.title, onClick: () => { setForm((prev) => ({ ...prev, ...(effectivePresets[p.key] || effectiveDefaults) })); onNotify("ok", t("st.presetApplied", { label: p.label })); } }, p.label))),
            activePreset === "custom" ? h("span", { className: "clv2-pill warn" }, t("st.topCustom")) : null)),
        h("div", { className: "clst-scroll" },
          h(LegacyConfigBanner, { files: cfg.legacyConfigFiles, onMigrated: load, onNotify }),
          h(SettingsPresetHero, { presetList, activePreset, onSelect: (p) => { setForm((prev) => ({ ...prev, ...(effectivePresets[p.key] || effectiveDefaults) })); onNotify("ok", t("st.presetApplied", { label: p.label })); } }),
          h(AdvancedSettingsDrawer, { open: advDrawerOpen, changedCount: diffs.length, onToggle: () => setAdvDrawerOpen((v) => { const n = !v; try { localStorage.setItem("resido-settings-adv-open", n ? "1" : "0"); } catch (_e) { void _e; } return n; }) },
        h("div", { className: "clst-workspace" },
          h("aside", { className: "clst-rail", role: "tablist", "aria-label": t("st.rail.aria") },
            h("div", { className: "clst-rail-hd" },
              h("span", null, t("st.rail.hdCore")),
              h("span", { style: { fontWeight: 500 } }, t("st.rail.hdClick"))),
            railItems.map((it) => {
              const on = activePane === it.id;
              const chg = diffByPane[it.id] || 0;
              return h("button", {
                key: it.id,
                type: "button",
                role: "tab",
                "aria-selected": on ? "true" : "false",
                className: "clst-rail-btn" + (on ? " on" : ""),
                onClick: () => setActivePane(it.id),
              },
                h("div", { className: "clst-rail-top" },
                  h("span", { className: "clst-rail-t" },
                    h("span", { className: "clst-dot " + it.dot }),
                    h("span", null, it.label)),
                  chg > 0 ? h("span", { className: "clst-chg" }, String(chg)) : null),
                h("div", { className: "clst-rail-sub" },
                  h("span", { className: "clst-rail-sub-txt ck-mono" }, it.sub),
                  h("span", { className: "clst-rail-stage" }, it.stage)));
            }),
            h("div", { className: "clst-rail-sep" }),
            h("div", { className: "clst-rail-hd" }, h("span", null, t("st.rail.hdData"))),
            h("button", {
              type: "button",
              role: "tab",
              "aria-selected": activePane === "data" ? "true" : "false",
              className: "clst-rail-btn" + (activePane === "data" ? " on" : ""),
              onClick: () => setActivePane("data"),
            },
              h("div", { className: "clst-rail-top" },
                h("span", { className: "clst-rail-t" },
                  h("span", { className: "clst-dot acc" }),
                  h("span", null, t("st.rail.data"))),
                diffByPane.data > 0
                  ? h("span", { className: "clst-chg" }, String(diffByPane.data))
                  : (coldSessions.length > 0 ? h("span", { className: "clv2-pill", style: { padding: "0 5px", fontSize: 9.5 } }, String(coldSessions.length)) : null)),
              h("div", { className: "clst-rail-sub" },
                h("span", { className: "clst-rail-sub-txt ck-mono" }, t("st.rail.dataSub", { kb: ((Number(st.dbBytes) || 0) / 1024).toFixed(1), mem: fmtNum(st.activeMemories) })),
                h("span", { className: "clst-rail-stage" }, t("st.rail.dataStage")))),
            h("div", { className: "clst-rail-foot" },
              h("div", null, h("b", { style: { color: "var(--cl-ink2)" } }, t("st.rail.orderTitle"))),
              h("div", { style: { marginTop: 2 } }, t("st.rail.orderDesc")))),

          h("main", { className: "clst-stage" }, renderActivePane())))),

        // 3. 底部固定变更与保存栏
        h("div", { className: "clst-foot-wrap" },
          (diffOpen && dirty) ? h("div", { className: "clst-diff-pop" },
            h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between" } },
              h("strong", { style: { fontSize: 12 } }, t("st.foot.diffTitle")),
              h("button", { type: "button", className: "clv2-btn sm", onClick: () => setDiffOpen(false) }, t("common.collapse"))),
            h("div", { style: { display: "flex", flexDirection: "column", gap: 4, maxHeight: 190, overflow: "auto" } },
              diffs.map((d) => h("div", {
                key: d.key,
                className: "clst-diff-row",
                onClick: () => { setActivePane(d.pane); setDiffOpen(false); },
              },
                h("span", null, d.label),
                h("span", null,
                  h("span", { className: "clst-diff-old" }, d.fmt(d.oldVal)),
                  " → ",
                  h("span", { className: "clst-diff-new" }, d.fmt(d.newVal))))))) : null,
          h("footer", { className: "clst-footer" + (dirty ? " dirty" : "") },
            h("div", { style: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" } },
              isCustomInvalid
                ? h("span", { className: "clv2-pill crit" }, t("st.foot.invalidCustom"))
                : dirty
                  ? h("span", { className: "clv2-pill warn" }, t("st.foot.dirty", { n: diffs.length }))
                  : h("span", { className: "clv2-pill ok" }, t("st.foot.clean")),
              dirty ? h("button", { type: "button", className: "clv2-btn sm", onClick: () => setDiffOpen(!diffOpen) }, diffOpen ? t("st.foot.hideDiff") : t("st.foot.showDiff")) : null),
            h("div", { style: { display: "inline-flex", alignItems: "center", gap: 7 } },
              h("button", {
                type: "button",
                className: "clv2-btn sm",
                disabled: saving,
                onClick: () => {
                  setForm({ ...effectiveDefaults });
                  onNotify("ok", t("st.foot.resetOk"));
                },
              }, t("st.foot.resetBtn")),
              dirty ? h("button", {
                type: "button",
                className: "clv2-btn sm",
                disabled: saving,
                onClick: () => {
                  setForm({ ...savedForm });
                  setDiffOpen(false);
                  onNotify("ok", t("st.foot.discardOk"));
                },
              }, t("st.foot.discardBtn")) : null,
              h("button", {
                type: "button",
                className: "clv2-btn clst-save-btn",
                disabled: saving || !dirty || isCustomInvalid,
                onClick: save,
              }, saving ? t("common.saving") : t("st.foot.saveBtn"))))));
    }
