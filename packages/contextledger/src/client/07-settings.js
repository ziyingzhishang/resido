    // ==================== 视图 3：策略与模型配置（单屏左导右切 + 所见即所拖刻度滑块） ====================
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
      preDistillEnabled: true,
      subTurnEnabled: true,
      llmEnabled: true,
      llmMode: "inherit",
      llmProv: "",
      llmModel: "",
      llmTimeout: 25,
      llmMaxTok: 1600,
      pruneEnabled: true,
      pruneKeep: 4,
      pruneNoise: 12000,
      pruneThresh: 3000,
      recEnabled: true,
      recMaxItems: 4,
      recMaxTok: 500,
      recMinScore: 32,
    });

    const SETTINGS_PRESETS = Object.freeze({
      balanced: { ...SETTINGS_DEFAULTS },
      aggressive: {
        ...SETTINGS_DEFAULTS,
        snrPct: 42, minNoise: 3500, coldNoise: 2500, maxFold: 12000, capPct: 35, stormNoise: 10000, minGapSec: 40,
        pruneKeep: 3, pruneNoise: 8000, pruneThresh: 2000,
        recMaxItems: 5, recMaxTok: 650, recMinScore: 28,
      },
      conservative: {
        ...SETTINGS_DEFAULTS,
        snrPct: 25, minNoise: 8000, coldNoise: 5000, maxFold: 28000, capPct: 46, stormNoise: 22000, minGapSec: 120,
        pruneKeep: 6, pruneNoise: 20000, pruneThresh: 5000,
        recMaxItems: 3, recMaxTok: 400, recMinScore: 42,
      },
      observe: {
        ...SETTINGS_DEFAULTS,
        gateMode: "check",
        trigEnabled: false,
        pruneEnabled: false,
        recEnabled: true,
      },
    });

    const PRESET_LIST = [
      { key: "balanced", label: "⚖️ 均衡推荐", title: "信噪比 <35% 换页、42% 兜底、保近 4 条工具原文（推荐）" },
      { key: "aggressive", label: "⚡ 激进省流", title: "更早瘦身（≥8k）与换页（SNR <42% / 35% 兜底），适合重型重构" },
      { key: "conservative", label: "🛡️ 保守保原文", title: "保近 6 条工具原文，SNR <25% 才换页，冷却 120s" },
      { key: "observe", label: "👁️ 仅观测", title: "守门仅记录不自动修复，关闭自动换页与轮内瘦身" },
    ];

    const SLIDER_SPECS = Object.freeze({
      snrPct: {
        vMin: 0, vMax: 100, cMin: 5, cMax: 90, step: 1,
        ticks: [
          { v: 5, l: "5%" }, { v: 20, l: "20%" }, { v: 35, l: "35%·推荐", rec: true },
          { v: 55, l: "55%" }, { v: 75, l: "75%" }, { v: 90, l: "90%" },
        ],
      },
      capPct: {
        vMin: 0, vMax: 100, cMin: 15, cMax: 85, step: 1,
        ticks: [
          { v: 15, l: "15%" }, { v: 35, l: "35%" },
          { v: 50, l: "50%·官方墙", crit: true, ref: true }, { v: 70, l: "70%" }, { v: 85, l: "85%" },
        ],
      },
      minGapSec: {
        vMin: 0, vMax: 600, cMin: 0, cMax: 3600, step: 10,
        ticks: [
          { v: 0, l: "0s" }, { v: 60, l: "60s·推荐", rec: true }, { v: 180, l: "3m" },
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
        ticks: [{ v: 4000, l: "4k" }, { v: 18000, l: "18k·推荐", rec: true }, { v: 36000, l: "36k" }, { v: 60000, l: "60k" }],
      },
      stormNoise: {
        vMin: 3000, vMax: 50000, cMin: 3000, cMax: 150000, step: 1000,
        ticks: [{ v: 3000, l: "3k" }, { v: 15000, l: "15k·推荐", rec: true }, { v: 30000, l: "30k" }, { v: 50000, l: "50k" }],
      },
      cadTurns: {
        vMin: 1, vMax: 24, cMin: 1, cMax: 50, step: 1,
        ticks: [{ v: 1, l: "1轮" }, { v: 6, l: "6轮·推荐", rec: true }, { v: 12, l: "12轮" }, { v: 18, l: "18轮" }, { v: 24, l: "24轮" }],
      },
      llmTimeout: {
        vMin: 5, vMax: 120, cMin: 5, cMax: 120, step: 5,
        ticks: [{ v: 5, l: "5s" }, { v: 25, l: "25s·推荐", rec: true }, { v: 60, l: "60s" }, { v: 90, l: "90s" }, { v: 120, l: "120s" }],
      },
      llmMaxTok: {
        vMin: 400, vMax: 4096, cMin: 400, cMax: 4096, step: 100,
        ticks: [{ v: 400, l: "400" }, { v: 1600, l: "1.6k·推荐", rec: true }, { v: 2800, l: "2.8k" }, { v: 4096, l: "4k" }],
      },
      pruneKeep: {
        vMin: 1, vMax: 12, cMin: 1, cMax: 16, step: 1,
        ticks: [{ v: 1, l: "1条" }, { v: 4, l: "4条·推荐", rec: true }, { v: 6, l: "6条" }, { v: 9, l: "9条" }, { v: 12, l: "12条" }],
      },
      pruneNoise: {
        vMin: 2000, vMax: 40000, cMin: 2000, cMax: 80000, step: 2000,
        ticks: [{ v: 2000, l: "2k" }, { v: 12000, l: "12k·推荐", rec: true }, { v: 24000, l: "24k" }, { v: 40000, l: "40k" }],
      },
      pruneThresh: {
        vMin: 1200, vMax: 15000, cMin: 1200, cMax: 30000, step: 300,
        ticks: [{ v: 1200, l: "1.2k" }, { v: 3000, l: "3k", rec: true }, { v: 7000, l: "7k" }, { v: 11000, l: "11k" }, { v: 15000, l: "15k" }],
      },
      recMinScore: {
        vMin: 10, vMax: 90, cMin: 10, cMax: 90, step: 1,
        ticks: [
          { v: 10, l: "10%" }, { v: 32, l: "32%·推荐", rec: true },
          { v: 50, l: "50%" }, { v: 70, l: "70%" }, { v: 90, l: "90%" },
        ],
      },
      recMaxItems: {
        vMin: 1, vMax: 10, cMin: 1, cMax: 10, step: 1,
        ticks: [{ v: 1, l: "1条" }, { v: 4, l: "4条·推荐", rec: true }, { v: 7, l: "7条" }, { v: 10, l: "10条" }],
      },
      recMaxTok: {
        vMin: 100, vMax: 2000, cMin: 100, cMax: 2000, step: 50,
        ticks: [{ v: 100, l: "100" }, { v: 500, l: "500·推荐", rec: true }, { v: 1000, l: "1k" }, { v: 1500, l: "1.5k" }, { v: 2000, l: "2k" }],
      },
    });

    const SETTINGS_FIELD_META = Object.freeze({
      gateMode: { label: "守门工作档位", pane: "scope", fmt: (v) => ({ act: "自动修复", check: "仅观测", off: "关闭" }[v] || String(v)) },
      obsMode: { label: "会话作用范围", pane: "scope", fmt: (v) => (v === "global" ? "全局默认开启" : "仅白名单开启") },
      trigEnabled: { label: "自动主动换页", pane: "trigger", fmt: (v) => (v ? "开启" : "关闭") },
      trigMode: { label: "触发判定算法", pane: "trigger", fmt: (v) => (v === "snr" ? "信噪比自适应" : "固定轮次") },
      cadTurns: { label: "固定换页周期", pane: "trigger", fmt: (v) => v + " 轮" },
      snrPct: { label: "SNR 劣化阈值", pane: "trigger", fmt: (v) => v + "%" },
      minNoise: { label: "最小噪声底线", pane: "trigger", fmt: (v) => fmtNum(v) + " tok" },
      coldNoise: { label: "冷启引导噪声", pane: "trigger", fmt: (v) => fmtNum(v) + " tok" },
      maxFold: { label: "高 SNR 体量兜底", pane: "trigger", fmt: (v) => fmtNum(v) + " tok" },
      capPct: { label: "窗口占用兜底", pane: "trigger", fmt: (v) => v + "%" },
      stormNoise: { label: "早轮风暴收缩阈值", pane: "trigger", fmt: (v) => fmtNum(v) + " tok" },
      minGapSec: { label: "最小换页冷却", pane: "trigger", fmt: (v) => v + " 秒" },
      preDistillEnabled: { label: "空窗后台预蒸馏", pane: "trigger", fmt: (v) => (v ? "开启" : "关闭") },
      subTurnEnabled: { label: "超长单轮分段换页", pane: "trigger", fmt: (v) => (v ? "开启" : "关闭") },
      llmEnabled: { label: "换页期 LLM 蒸馏", pane: "llm", fmt: (v) => (v ? "开启" : "关闭") },
      llmMode: { label: "蒸馏模型路由", pane: "llm", fmt: (v) => (v === "custom" ? "指定专用模型" : "继承当前会话") },
      llmProv: { label: "蒸馏 Provider", pane: "llm", fmt: (v) => v || "(未填)" },
      llmModel: { label: "蒸馏 Model", pane: "llm", fmt: (v) => v || "(未填)" },
      llmTimeout: { label: "蒸馏超时", pane: "llm", fmt: (v) => v + " 秒" },
      llmMaxTok: { label: "蒸馏最大输出", pane: "llm", fmt: (v) => v + " tok" },
      pruneEnabled: { label: "轮内大工具瘦身", pane: "pruner", fmt: (v) => (v ? "开启" : "关闭") },
      pruneKeep: { label: "保底最近工具条数", pane: "pruner", fmt: (v) => v + " 条" },
      pruneNoise: { label: "瘦身批量触发噪声", pane: "pruner", fmt: (v) => fmtNum(v) + " tok" },
      pruneThresh: { label: "单条瘦身字符阈值", pane: "pruner", fmt: (v) => fmtNum(v) + " 字" },
      recEnabled: { label: "Push 自动召回", pane: "recall", fmt: (v) => (v ? "开启" : "关闭") },
      recMaxItems: { label: "最大召回条数", pane: "recall", fmt: (v) => v + " 条" },
      recMaxTok: { label: "召回预算帽", pane: "recall", fmt: (v) => v + " tok" },
      recMinScore: { label: "召回相关性门槛", pane: "recall", fmt: (v) => v + "%" },
    });

    const PRUNER_SAMPLE_TOOLS = [
      { id: "T1", chars: 8400 }, { id: "T2", chars: 1800 }, { id: "T3", chars: 12600 }, { id: "T4", chars: 5200 },
      { id: "T5", chars: 9100 }, { id: "T6", chars: 4400 }, { id: "T7", chars: 6800 }, { id: "T8", chars: 2100 },
    ];

    function settingsFmtK(n) {
      const x = Number(n) || 0;
      return x >= 1000 ? (x % 1000 === 0 ? (x / 1000) + "k" : (x / 1000).toFixed(1) + "k") : String(x);
    }

    function settingsPctOf(val, min, max) {
      if (max <= min) return 0;
      return Math.max(0, Math.min(100, ((val - min) / (max - min)) * 100));
    }

    function parseSettingsForm(j) {
      const tr = (j && (j.trigger || j.cadence)) || {};
      const rc = (j && j.recall) || {};
      const pr = (j && j.pruner) || {};
      const ld = (j && j.llmDistill) || {};
      return {
        gateMode: (j && (j.gateMode === "off" || j.gateMode === "check" || j.gateMode === "act")) ? j.gateMode : "act",
        obsMode: (j && j.observeMode === "allowlist") ? "allowlist" : "global",
        trigEnabled: tr.enabled !== false,
        trigMode: tr.mode === "turns" ? "turns" : "snr",
        cadTurns: Math.max(1, Math.min(50, Math.round(Number(tr.turns) || 6))),
        snrPct: Math.max(5, Math.min(90, Math.round((Number(tr.snrThreshold) || 0.35) * 100))),
        minNoise: Math.max(500, Math.round(Number(tr.minNoiseTokens) || 5000)),
        coldNoise: Math.max(500, Math.round(Number(tr.coldStartNoiseTokens) || 3500)),
        maxFold: Math.max(2000, Math.round(Number(tr.maxFoldTokens) || 18000)),
        capPct: Math.max(15, Math.min(85, Math.round((Number(tr.pressureRatioCeiling) || 0.42) * 100))),
        stormNoise: Math.max(3000, Math.round(Number(tr.earlyTurnStormNoiseTokens) || 15000)),
        minGapSec: Math.max(0, Math.min(3600, Math.round(tr.minIntervalSec !== undefined ? Number(tr.minIntervalSec) : 60))),
        preDistillEnabled: tr.preDistillEnabled !== false,
        subTurnEnabled: tr.subTurnEnabled !== false,
        llmEnabled: ld.enabled !== false,
        llmMode: ld.mode === "custom" ? "custom" : "inherit",
        llmProv: String(ld.provider || ""),
        llmModel: String(ld.model || ""),
        llmTimeout: Math.max(5, Math.min(120, Math.round((Number(ld.timeoutMs) || 25000) / 1000))),
        llmMaxTok: Math.max(400, Math.min(4096, Math.round(Number(ld.maxTokens) || 1600))),
        pruneEnabled: pr.enabled !== false,
        pruneKeep: Math.max(1, Math.min(16, Math.round(Number(pr.keepRecentToolResults) || 4))),
        pruneNoise: Math.max(2000, Math.min(80000, Math.round(Number(pr.triggerNoiseTokens) || 12000))),
        pruneThresh: Math.max(1200, Math.min(30000, Math.round(Number(pr.thresholdChars) || 3000))),
        recEnabled: rc.enabled !== false,
        recMaxItems: Math.max(1, Math.min(10, Math.round(Number(rc.maxItems) || 4))),
        recMaxTok: Math.max(100, Math.min(2000, Math.round(Number(rc.maxTokens) || 500))),
        recMinScore: Math.max(10, Math.min(90, Math.round((Number(rc.minScore) || 0.32) * 100))),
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
      } = props;
      const spec = SLIDER_SPECS[specKey];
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
          spec.ticks.map((t) => {
            const tp = settingsPctOf(t.v, spec.vMin, spec.vMax);
            const edge = tp <= 4 ? " edge-l" : (tp >= 96 ? " edge-r" : "");
            const cls = "clst-ts-tick"
              + (t.crit ? " crit" : (t.rec ? " rec" : ""))
              + (numVal === t.v ? " active" : "")
              + edge;
            return h("button", {
              key: String(t.v),
              type: "button",
              className: cls,
              style: { left: tp.toFixed(2) + "%" },
              title: "点击快速设为 " + t.l,
              onClick: () => onChange(t.v),
            }, t.l);
          })));
    }

    function SliderCard(props) {
      const {
        specKey, title, badge = null, hint, unit, value, changed = false,
        onChange, variant = "default", thumbTone = "", footer = null, extraBody = null,
        compactHeader = false,
      } = props;
      const spec = SLIDER_SPECS[specKey];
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
        h(TickSlider, { specKey, value, onChange, variant, thumbTone, ariaLabel: title }),
        footer);
    }

    function SettingsView(props) {
      const { onNotify, onSessionsChanged } = props;
      const [cfg, setCfg] = useState(null);
      const [form, setForm] = useState(() => ({ ...SETTINGS_DEFAULTS }));
      const [savedForm, setSavedForm] = useState(() => ({ ...SETTINGS_DEFAULTS }));
      const [activePane, setActivePane] = useState("trigger");
      const [saving, setSaving] = useState(false);
      const [snrAdvOpen, setSnrAdvOpen] = useState(false);
      const [manualModelOpen, setManualModelOpen] = useState(false);
      const [engAdvOpen, setEngAdvOpen] = useState(false);
      const [diffOpen, setDiffOpen] = useState(false);
      const [confirmPrune, setConfirmPrune] = useState(false);
      const [modelQ, setModelQ] = useState("");
      const [coldSessions, setColdSessions] = useState([]);
      const [coldQ, setColdQ] = useState("");
      const [coldPage, setColdPage] = useState(1);
      const [adoptingSid, setAdoptingSid] = useState("");
      const pruneTimerRef = useRef(null);

      const load = useCallback(async () => {
        try {
          const j = await apiJson("/api/contextledger/v2/settings");
          setCfg(j);
          const next = parseSettingsForm(j);
          setForm(next);
          setSavedForm(next);
          try {
            const sj = await apiJson("/api/contextledger/v2/sessions");
            setColdSessions(Array.isArray(sj.coldSessions) ? sj.coldSessions : []);
          } catch { /* ignore */ }
        } catch (e) {
          onNotify("err", String((e && e.message) || e));
        }
      }, [onNotify]);

      useEffect(() => { load(); }, [load]);
      useEffect(() => () => {
        if (pruneTimerRef.current) clearTimeout(pruneTimerRef.current);
      }, []);

      const setField = useCallback((key, val) => {
        setForm((prev) => (prev[key] === val ? prev : { ...prev, [key]: val }));
      }, []);

      const activePreset = useMemo(() => {
        for (const p of PRESET_LIST) {
          const ref = SETTINGS_PRESETS[p.key];
          if (Object.keys(ref).every((k) => form[k] === ref[k])) return p.key;
        }
        return "custom";
      }, [form]);

      const diffs = useMemo(() => {
        const out = [];
        for (const [key, meta] of Object.entries(SETTINGS_FIELD_META)) {
          if (form[key] !== savedForm[key]) {
            out.push({ key, ...meta, oldVal: savedForm[key], newVal: form[key] });
          }
        }
        return out;
      }, [form, savedForm]);

      const changedKeys = useMemo(() => new Set(diffs.map((d) => d.key)), [diffs]);
      const diffByPane = useMemo(() => {
        const m = { trigger: 0, llm: 0, pruner: 0, recall: 0, scope: 0 };
        for (const d of diffs) m[d.pane] = (m[d.pane] || 0) + 1;
        return m;
      }, [diffs]);

      const hasCustomModel = Boolean(String(form.llmProv || "").trim() && String(form.llmModel || "").trim());
      const isCustomInvalid = form.llmEnabled && form.llmMode === "custom" && !hasCustomModel;

      const save = async () => {
        if (isCustomInvalid) {
          onNotify("err", "指定专用模型模式需同时填写 Provider 与 Model");
          setActivePane("llm");
          return;
        }
        setSaving(true);
        try {
          await apiJson("/api/contextledger/v2/settings", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              gateMode: form.gateMode,
              observeMode: form.obsMode,
              trigger: {
                enabled: form.trigEnabled,
                mode: form.trigMode,
                turns: Math.max(1, Math.min(50, Number(form.cadTurns) || 6)),
                snrThreshold: Math.max(5, Math.min(90, Number(form.snrPct) || 35)) / 100,
                minNoiseTokens: Math.max(500, Number(form.minNoise) || 5000),
                coldStartNoiseTokens: Math.max(500, Number(form.coldNoise) || 3500),
                maxFoldTokens: Math.max(2000, Number(form.maxFold) || 18000),
                pressureRatioCeiling: Math.max(15, Math.min(85, Number(form.capPct) || 42)) / 100,
                earlyTurnStormNoiseTokens: Math.max(3000, Number(form.stormNoise) || 15000),
                minIntervalSec: Math.max(0, Math.min(3600, Number(form.minGapSec) || 60)),
                preDistillEnabled: form.preDistillEnabled,
                subTurnEnabled: form.subTurnEnabled,
              },
              recall: {
                enabled: form.recEnabled,
                maxItems: Math.max(1, Math.min(10, Number(form.recMaxItems) || 4)),
                maxTokens: Math.max(100, Math.min(2000, Number(form.recMaxTok) || 500)),
                minScore: Math.max(10, Math.min(90, Number(form.recMinScore) || 32)) / 100,
              },
              pruner: {
                enabled: form.pruneEnabled,
                keepRecentToolResults: Math.max(1, Math.min(16, Number(form.pruneKeep) || 4)),
                triggerNoiseTokens: Math.max(2000, Math.min(80000, Number(form.pruneNoise) || 12000)),
                thresholdChars: Math.max(1200, Math.min(30000, Number(form.pruneThresh) || 3000)),
              },
              llmDistill: {
                enabled: form.llmEnabled,
                mode: form.llmMode,
                provider: String(form.llmProv || "").trim(),
                model: String(form.llmModel || "").trim(),
                timeoutMs: Math.max(5, Math.min(120, Number(form.llmTimeout) || 25)) * 1000,
                maxTokens: Math.max(400, Math.min(4096, Number(form.llmMaxTok) || 1600)),
              },
            }),
          });
          setDiffOpen(false);
          onNotify("ok", "策略与模型配置已保存（即时生效）");
          await load();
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
          await apiJson("/api/contextledger/v2/actions", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ action: "prune" }),
          });
          onNotify("ok", "已完成 SQLite 过期日志清理");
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
          const r = await apiJson("/api/contextledger/v2/actions", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              action: "adopt-cold",
              sessionId: cs.sessionId,
              filePath: cs.filePath,
              promoteProject: true,
            }),
          });
          onNotify("ok", `已导入历史会话 ${cs.title || shortSid(cs.sessionId)}：新入库 ${r.importedCount || 0} 条高价值约束/决策（去重跳过 ${r.skippedDup || 0} 条，原日志只读未改）`);
          await load();
          if (typeof onSessionsChanged === "function") onSessionsChanged();
        } catch (e) {
          onNotify("err", String((e && e.message) || e));
        } finally {
          setAdoptingSid("");
        }
      };

      if (!cfg) return h("div", { className: "clv2-muted", style: { padding: 20 } }, "正在加载配置…");
      const models = Array.isArray(cfg.models) ? cfg.models : [];
      const st = cfg.dbStats || {};
      const enabledCount = [form.trigEnabled, form.llmEnabled, form.pruneEnabled, form.recEnabled, form.gateMode !== "off"].filter(Boolean).length;
      const dirty = diffs.length > 0;

      // 左侧导航项配置
      const railItems = [
        {
          id: "trigger", label: "自动换页触发", stage: "轮间",
          dot: form.trigEnabled ? "on" : "off",
          sub: !form.trigEnabled ? "已关闭" : (form.trigMode === "snr" ? `SNR<${form.snrPct}% · ${form.capPct}%兜底` : `每 ${form.cadTurns} 轮`),
        },
        {
          id: "llm", label: "LLM 蒸馏模型", stage: "模型",
          dot: form.llmEnabled ? "on" : "off",
          sub: !form.llmEnabled ? "规则回退" : (form.llmMode === "custom" ? (form.llmModel || "待选专用模型") : "继承当前会话"),
        },
        {
          id: "pruner", label: "轮内工具瘦身", stage: "轮内",
          dot: form.pruneEnabled ? "on" : "off",
          sub: form.pruneEnabled ? `保近 ${form.pruneKeep} 条 · ≥${settingsFmtK(form.pruneNoise)}` : "已关闭",
        },
        {
          id: "recall", label: "Push 自动召回", stage: "轮首",
          dot: form.recEnabled ? "on" : "off",
          sub: form.recEnabled ? `≤${form.recMaxItems} 条 · ${form.recMaxTok} tok` : "已关闭",
        },
        {
          id: "scope", label: "守门与作用范围", stage: "全程",
          dot: form.gateMode === "act" ? "on" : (form.gateMode === "check" ? "warn" : "off"),
          sub: `${{ act: "自动修复", check: "仅观测", off: "已关闭" }[form.gateMode] || "自动修复"} · ${form.obsMode === "global" ? "全局" : "白名单"}`,
        },
      ];

      // 渲染右侧当前激活面板
      const renderActivePane = () => {
        if (activePane === "trigger") {
          const noisePct = 100 - form.snrPct;
          const margin = 50 - form.capPct;
          const snrBadge = form.snrPct <= 27
            ? h("span", { className: "clst-badge acc" }, "保守")
            : (form.snrPct <= 40 ? h("span", { className: "clst-badge ok" }, "均衡") : h("span", { className: "clst-badge warn" }, "激进"));
          const snrThumb = form.snrPct <= 27 ? "" : (form.snrPct <= 40 ? "ok" : "warn");
          const capBadge = margin > 0
            ? h("span", { className: "clst-badge ok" }, `领先官方 ${margin}%`)
            : (margin === 0 ? h("span", { className: "clst-badge warn" }, "齐平官方墙") : h("span", { className: "clst-badge crit" }, `超官方墙 ${-margin}%`));
          const capThumb = margin > 0 ? "" : (margin === 0 ? "warn" : "crit");

          return h("section", { className: "clst-pane", role: "tabpanel" },
            h("div", { className: "clst-pane-hd" },
              h("div", { className: "clst-pane-hd-l" },
                h("h3", { className: "clst-pane-t" },
                  h("span", { className: "clst-pane-tag" }, "轮间 · PAGE-OUT"),
                  "自动主动换页触发",
                  h("span", { className: "clv2-pill" + (form.trigEnabled ? " acc" : "") },
                    !form.trigEnabled ? "已关闭" : (form.trigMode === "snr" ? "SNR 自适应" : `每 ${form.cadTurns} 轮`))),
                h("div", { className: "clst-pane-d" }, "直接拖动下方比例条上的手柄或点击刻度，设定信噪比劣化线与窗口容量兜底（零 LLM 探测成本）。")),
              h("div", { className: "clst-pane-hd-r" },
                h("span", { className: "clv2-muted" }, form.trigEnabled ? "已启用" : "已关闭"),
                h(ToggleSwitch, { checked: form.trigEnabled, onChange: (v) => setField("trigEnabled", v), title: "启用或关闭自动主动换页" }))),
            h("div", { className: "clst-pane-bd" + (form.trigEnabled ? "" : " is-off") },
              !form.trigEnabled ? h("div", { className: "clst-off-notice" },
                h("span", null, "自动主动换页已关闭，系统仅在手动触发或官方压缩时折叠历史上下文。"),
                h("button", { className: "clv2-btn sm pri", onClick: () => setField("trigEnabled", true) }, "立即开启")) : null,
              h("div", { className: "clst-off-dim" },
                h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" } },
                  h("div", null,
                    h("div", { style: { fontSize: 12, fontWeight: 600 } }, "触发判定算法"),
                    h("div", { className: "clst-hint" }, "推荐信噪比模式：短对话不误折、工具风暴早介入、绝不撞官方压缩墙。")),
                  h("div", { className: "ck-seg" },
                    h("button", { className: form.trigMode === "snr" ? "on" : "", onClick: () => setField("trigMode", "snr") }, "信噪比 + 冷启自适应（推荐）"),
                    h("button", { className: form.trigMode === "turns" ? "on" : "", onClick: () => setField("trigMode", "turns") }, "固定轮次兼容"))),

                form.trigMode === "snr"
                  ? [
                      h("div", { key: "snr2", className: "clst-grid" },
                        h(SliderCard, {
                          specKey: "snrPct",
                          title: "信噪比劣化阈值（SNR）",
                          badge: snrBadge,
                          hint: h("span", null, "拖动分界点 · 当前噪声占比 > ", h("b", { className: "ck-mono" }, noisePct + "%"), " 时触发"),
                          unit: "%",
                          value: form.snrPct,
                          changed: changedKeys.has("snrPct"),
                          onChange: (v) => setField("snrPct", v),
                          variant: "snr",
                          thumbTone: snrThumb,
                          footer: h("div", { className: "clst-card-ft" },
                            h("span", { className: "clst-leg" }, h("i", { className: "clst-leg-sw", style: { background: "var(--cl-ok)" } }), "有效信号（提问/结论）"),
                            h("span", { className: "clst-leg" }, h("i", { className: "clst-leg-sw", style: { background: "var(--cl-warn)" } }), "噪声（旧工具输出/重复）")),
                        }),
                        h(SliderCard, {
                          specKey: "capPct",
                          title: "上下文窗口容量兜底",
                          badge: capBadge,
                          hint: "拖动兜底线 · 建议保持在官方 50% 压缩墙左侧",
                          unit: "%",
                          value: form.capPct,
                          changed: changedKeys.has("capPct"),
                          onChange: (v) => setField("capPct", v),
                          variant: "cap",
                          thumbTone: capThumb,
                          footer: h("div", { className: "clst-card-ft" },
                            h("span", { className: "clst-leg" }, h("i", { className: "clst-leg-sw", style: { background: "var(--cl-acc)" } }), "主动换页区间（≤", h("b", { className: "ck-mono" }, form.capPct + "%"), "）"),
                            h("span", { className: "clst-leg" }, h("i", { className: "clst-leg-sw", style: { background: "var(--cl-crit)" } }), "官方压缩墙（50%）")),
                        })),
                      h("div", { key: "rule", className: "clst-rule-bar" },
                        "触发条件：可折叠区噪声占比 > ", h("b", null, noisePct + "%"),
                        " 且噪声 ≥ ", h("b", null, fmtNum(form.minNoise) + " tok"),
                        "，或窗口占用触及 ", h("b", null, form.capPct + "%"),
                        " 时自动换页；冷却间隔 ", h("b", null, form.minGapSec + " 秒"), "。"),
                      h(SliderCard, {
                        key: "gap",
                        specKey: "minGapSec",
                        title: "最小换页冷却间隔",
                        hint: "防止短时间连续换页击穿 KV Cache（可拖动或直接点下方刻度）",
                        unit: "秒",
                        value: form.minGapSec,
                        changed: changedKeys.has("minGapSec"),
                        onChange: (v) => setField("minGapSec", v),
                        compactHeader: true,
                      }),
                      h("div", { key: "feats", className: "clst-feat-list" },
                        h("div", { className: "clst-feat-row" },
                          h("div", null,
                            h("div", { className: "clst-feat-t" }, "⚡ 助手空窗后台预蒸馏 ", h("span", { className: "clv2-pill", style: { color: "var(--cl-purple)" } }, "零等待")),
                            h("div", { className: "clst-feat-d" }, "助手答复后后台提前蒸馏，消除换页 10~16s 等待滞后。")),
                          h(ToggleSwitch, { checked: form.preDistillEnabled, onChange: (v) => setField("preDistillEnabled", v), tone: "acc" })),
                        h("div", { className: "clst-feat-row" },
                          h("div", null,
                            h("div", { className: "clst-feat-t" }, "📉 超长单轮分段换页 ", h("span", { className: "clv2-pill", style: { color: "var(--cl-cyan)" } }, "Sub-Turn")),
                            h("div", { className: "clst-feat-d" }, "单轮工具步数过多（≥12 步）时提前分段折叠，压平单轮峰值。")),
                          h(ToggleSwitch, { checked: form.subTurnEnabled, onChange: (v) => setField("subTurnEnabled", v), tone: "acc" }))),
                      h("div", { key: "adv", className: "clst-adv" },
                        h("button", { type: "button", className: "clst-adv-btn", onClick: () => setSnrAdvOpen(!snrAdvOpen) },
                          h("span", null, (snrAdvOpen ? "▾ " : "▸ ") + "边界条件与防抖阈值（高级调优）"),
                          h("span", { style: { display: "inline-flex", gap: 4, flexWrap: "wrap", fontWeight: 400 } },
                            h("span", { className: "clv2-pill ck-mono" }, "噪声底线 " + settingsFmtK(form.minNoise)),
                            h("span", { className: "clv2-pill ck-mono" }, "冷启 " + settingsFmtK(form.coldNoise)),
                            h("span", { className: "clv2-pill ck-mono" }, "体量兜底 " + settingsFmtK(form.maxFold)),
                            h("span", { className: "clv2-pill ck-mono" }, "早轮风暴 " + settingsFmtK(form.stormNoise)))),
                        snrAdvOpen ? h("div", { className: "clst-adv-bd" },
                          h("div", { className: "clst-grid" },
                            h(SliderCard, { specKey: "minNoise", title: "最小噪声底线", hint: "避免短对话小分母误折", unit: "tok", value: form.minNoise, changed: changedKeys.has("minNoise"), onChange: (v) => setField("minNoise", v) }),
                            h(SliderCard, { specKey: "coldNoise", title: "冷启引导噪声", hint: "无换页基线旧会话建基门槛", unit: "tok", value: form.coldNoise, changed: changedKeys.has("coldNoise"), onChange: (v) => setField("coldNoise", v) }),
                            h(SliderCard, { specKey: "maxFold", title: "高 SNR 体量兜底", hint: "信噪比健康时的大体积兜底", unit: "tok", value: form.maxFold, changed: changedKeys.has("maxFold"), onChange: (v) => setField("maxFold", v) }),
                            h(SliderCard, { specKey: "stormNoise", title: "早轮风暴收缩阈值", hint: "前 2 轮暴涨时收缩保底轮数", unit: "tok", value: form.stormNoise, changed: changedKeys.has("stormNoise"), onChange: (v) => setField("stormNoise", v) }))) : null),
                    ]
                  : [
                      h(SliderCard, {
                        key: "turns",
                        specKey: "cadTurns",
                        title: "固定换页周期（真人轮数）",
                        badge: h("span", { className: "clst-badge" }, "兼容模式"),
                        hint: "每累计指定轮数的真人对话触发一次换页，忽略噪声与窗口占比",
                        unit: "轮",
                        value: form.cadTurns,
                        changed: changedKeys.has("cadTurns"),
                        onChange: (v) => setField("cadTurns", v),
                      }),
                      h("div", { key: "thint", className: "clst-rule-bar", style: { borderLeftColor: "var(--cl-warn)" } },
                        "提示：固定轮次为旧版兼容模式，无法针对单轮大工具风暴提前介入；日常建议保持「信噪比自适应」。"),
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
                  h("span", { className: "clst-pane-tag" }, "模型 · DISTILL"),
                  "LLM 结构化蒸馏",
                  h("span", { className: "clv2-pill" + (form.llmEnabled ? " acc" : "") },
                    !form.llmEnabled ? "规则回退" : (form.llmMode === "custom" ? (form.llmModel || "待选专用模型") : "继承当前会话"))),
                h("div", { className: "clst-pane-d" }, "换页时以 Delta 增量协议提炼 6 槽位结构化记忆（目标/约束/决策/进展/未决/下一步），自动关闭推理思考链防截断。")),
              h("div", { className: "clst-pane-hd-r" },
                h("span", { className: "clv2-muted" }, form.llmEnabled ? "已启用" : "已关闭"),
                h(ToggleSwitch, { checked: form.llmEnabled, onChange: (v) => setField("llmEnabled", v), title: "启用或关闭换页期 LLM 蒸馏" }))),
            h("div", { className: "clst-pane-bd" + (form.llmEnabled ? "" : " is-off") },
              !form.llmEnabled ? h("div", { className: "clst-off-notice" },
                h("span", null, "LLM 蒸馏已关闭：换页将自动回退至零 Token 消耗的确定性规则工作集。"),
                h("button", { className: "clv2-btn sm pri", onClick: () => setField("llmEnabled", true) }, "重新启用")) : null,
              h("div", { className: "clst-off-dim" },
                h("div", null,
                  h("div", { className: "clst-field-lbl" }, h("span", null, "模型路由策略")),
                  h("div", { className: "clst-rcards cols-2" },
                    h("button", { type: "button", className: "clst-rcard" + (form.llmMode === "inherit" ? " on" : ""), onClick: () => setField("llmMode", "inherit") },
                      h("span", { className: "clst-rcard-dot" }),
                      h("div", null,
                        h("div", { className: "clst-rcard-t" }, "继承当前会话模型 ", h("span", { className: "clv2-pill ok" }, "零配置 · 默认")),
                        h("div", { className: "clst-rcard-d" }, "自动复用当前对话所选模型做 Delta 增量蒸馏，无需单独维护模型名，语义最一致。"))),
                    h("button", { type: "button", className: "clst-rcard" + (form.llmMode === "custom" ? " on" : ""), onClick: () => setField("llmMode", "custom") },
                      h("span", { className: "clst-rcard-dot" }),
                      h("div", null,
                        h("div", { className: "clst-rcard-t" }, "指定专用蒸馏模型 ", h("span", { className: "clv2-pill acc" }, "省费提速")),
                        h("div", { className: "clst-rcard-d" }, "指定快模型（如 DeepSeek-Chat / Flash / Mini）承担后台蒸馏，降低换页延迟与成本。"))))),

                form.llmMode === "inherit"
                  ? h("div", { className: "clst-rule-bar" },
                      "当前处于", h("b", null, "继承模式"), "：每次换页自动复用所在会话的 Provider 与 Model，通过宿主 ",
                      h("b", null, "ctx.llm.stream"), " 通道发起增量蒸馏，不污染原会话日志，也无需额外 API Key。")
                  : h("div", { className: "clst-mpick" },
                      h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" } },
                        h("span", { style: { fontSize: 12, fontWeight: 600 } }, "从 DSH 已配置模型选择"),
                        h("span", { className: "clv2-pill ck-mono " + (hasCustomModel ? "ok" : "warn") },
                          hasCustomModel ? `${form.llmProv} / ${form.llmModel}` : "尚未选择模型")),
                      models.length ? h("input", {
                        className: "clv2-input",
                        style: { width: "100%" },
                        placeholder: "搜索模型名或 Provider…",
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
                                    on ? h("span", { className: "clv2-pill ok" }, "已选") : null);
                                }))
                            : h("div", { className: "clst-hint", style: { textAlign: "center", padding: 8 } }, "无匹配内置模型，请展开下方手动填写"))
                        : h("div", { className: "clst-hint" }, "暂未枚举到 DSH 已配置模型，请直接展开下方手动输入 Provider ID 与 Model ID。"),
                      !hasCustomModel ? h("div", { className: "clst-val-err" }, "⚠ 指定专用模型模式下，必须同时确定 Provider ID 与 Model ID 才能保存。") : null,
                      h("div", { style: { borderTop: "1px solid var(--cl-line)", paddingTop: 7, display: "flex", flexDirection: "column", gap: 6 } },
                        h("button", {
                          type: "button",
                          className: "clv2-btn sm",
                          style: { alignSelf: "flex-start" },
                          onClick: () => setManualModelOpen(!manualModelOpen),
                        }, (manualModelOpen ? "▾ 收起" : "▸ ") + "手动输入 Provider / Model ID"),
                        (manualModelOpen || !models.length) ? h("div", { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 } },
                          h("div", null,
                            h("div", { className: "clst-hint", style: { marginBottom: 3 } }, "Provider ID"),
                            h("input", { className: "clv2-input ck-mono", style: { width: "100%" }, placeholder: "例如 deepseek", value: form.llmProv, onChange: (e) => setField("llmProv", e.target.value) })),
                          h("div", null,
                            h("div", { className: "clst-hint", style: { marginBottom: 3 } }, "Model ID"),
                            h("input", { className: "clv2-input ck-mono", style: { width: "100%" }, placeholder: "例如 deepseek-chat", value: form.llmModel, onChange: (e) => setField("llmModel", e.target.value) }))) : null)),

                h("div", { className: "clst-grid" },
                  h(SliderCard, { specKey: "llmTimeout", title: "单次蒸馏超时", hint: "超时后无缝降级规则工作集，不阻断对话", unit: "秒", value: form.llmTimeout, changed: changedKeys.has("llmTimeout"), onChange: (v) => setField("llmTimeout", v) }),
                  h(SliderCard, { specKey: "llmMaxTok", title: "最大输出 Token", hint: "Delta 增量模式通常仅需 300~700 tok", unit: "tok", value: form.llmMaxTok, changed: changedKeys.has("llmMaxTok"), onChange: (v) => setField("llmMaxTok", v) })),

                h("div", { style: { display: "flex", gap: 6, flexWrap: "wrap" } },
                  h("span", { className: "clv2-pill ok" }, "✓ 永不覆盖 🔒 人工锁定项"),
                  h("span", { className: "clv2-pill" }, "✓ 自动关闭思考链防截断"),
                  h("span", { className: "clv2-pill" }, "✓ 异常自动回退确定性规则引擎")))));
        }

        if (activePane === "pruner") {
          const protectStart = Math.max(0, PRUNER_SAMPLE_TOOLS.length - form.pruneKeep);
          const prunedCnt = PRUNER_SAMPLE_TOOLS.filter((t, i) => i < protectStart && t.chars >= form.pruneThresh).length;

          return h("section", { className: "clst-pane", role: "tabpanel" },
            h("div", { className: "clst-pane-hd" },
              h("div", { className: "clst-pane-hd-l" },
                h("h3", { className: "clst-pane-t" },
                  h("span", { className: "clst-pane-tag" }, "轮内 · PRUNER"),
                  "轮内大工具输出瘦身",
                  h("span", { className: "clv2-pill", style: form.pruneEnabled ? { color: "var(--cl-cyan)" } : undefined },
                    form.pruneEnabled ? `保近 ${form.pruneKeep} 条 · 零 LLM` : "已关闭")),
                h("div", { className: "clst-pane-d" }, "直接点击下方工具块或拖动刻度滑块，设定尾窗保留条数与批量瘦身门槛（保 KV Cache，零 LLM）。")),
              h("div", { className: "clst-pane-hd-r" },
                h("span", { className: "clv2-muted" }, form.pruneEnabled ? "已启用" : "已关闭"),
                h(ToggleSwitch, { checked: form.pruneEnabled, onChange: (v) => setField("pruneEnabled", v), title: "启用或关闭轮内大工具输出批量瘦身" }))),
            h("div", { className: "clst-pane-bd" + (form.pruneEnabled ? "" : " is-off") },
              !form.pruneEnabled ? h("div", { className: "clst-off-notice" },
                h("span", null, "轮内大工具瘦身已关闭：单轮连续读取大文件或长日志时，上下文可能快速攀升。"),
                h("button", { className: "clv2-btn sm pri", onClick: () => setField("pruneEnabled", true) }, "立即开启")) : null,
              h("div", { className: "clst-off-dim" },
                h(SliderCard, {
                  specKey: "pruneKeep",
                  title: "保底最近工具条数（活跃尾窗）",
                  badge: h("span", { className: "clst-badge ok" }, "点击任意卡片可设为保底起点"),
                  hint: h("span", null, "单轮 8 次工具调用示意 · 本次可瘦身 ", h("b", { className: "ck-mono", style: { color: "var(--cl-cyan)" } }, String(prunedCnt)), " 条超大旧输出，右侧绿色尾窗完整保留原文"),
                  unit: "条",
                  value: form.pruneKeep,
                  changed: changedKeys.has("pruneKeep"),
                  onChange: (v) => setField("pruneKeep", v),
                  variant: "ok",
                  thumbTone: "ok",
                  extraBody: h("div", { className: "clst-pstrip" },
                    PRUNER_SAMPLE_TOOLS.map((t, idx) => {
                      let cls = "small";
                      let stLbl = "跳过(短)";
                      if (idx >= protectStart) { cls = "kept"; stLbl = "保底原文"; }
                      else if (t.chars >= form.pruneThresh) { cls = "pruned"; stLbl = "头尾摘要"; }
                      const keepIfClick = PRUNER_SAMPLE_TOOLS.length - idx;
                      return h("button", {
                        key: t.id,
                        type: "button",
                        className: "clst-pslot " + cls,
                        title: `点击将保底最近条数设为 ${keepIfClick} 条`,
                        onClick: () => setField("pruneKeep", keepIfClick),
                      },
                        h("span", { className: "clst-pslot-id" }, t.id),
                        h("span", { className: "clst-pslot-sz" }, (t.chars / 1000).toFixed(1) + "k字"),
                        h("span", { className: "clst-pslot-st" }, stLbl));
                    })),
                }),

                h("div", { className: "clst-grid" },
                  h(SliderCard, { specKey: "pruneNoise", title: "批量触发噪声门槛", hint: "累计可回收达此值才批量执行，避免破坏缓存", unit: "tok", value: form.pruneNoise, changed: changedKeys.has("pruneNoise"), onChange: (v) => setField("pruneNoise", v) }),
                  h(SliderCard, { specKey: "pruneThresh", title: "单条瘦身字符阈值", hint: `约 ${settingsFmtK(Math.round(form.pruneThresh / 2))} tok 以上纳入瘦身候选`, unit: "字", value: form.pruneThresh, changed: changedKeys.has("pruneThresh"), onChange: (v) => setField("pruneThresh", v) })),

                h("div", { style: { display: "flex", gap: 6, flexWrap: "wrap" } },
                  h("span", { className: "clv2-pill ok" }, "✓ 仅瘦身模型已阅读消化的旧输出"),
                  h("span", { className: "clv2-pill" }, "✓ 保留头 600 + 尾 400 字及 seq 溯源指针"),
                  h("span", { className: "clv2-pill" }, "✓ 零 LLM 成本（<2ms）")))));
        }

        if (activePane === "recall") {
          const recBadge = form.recMinScore < 28
            ? h("span", { className: "clst-badge warn" }, "宽松多召回")
            : (form.recMinScore <= 48 ? h("span", { className: "clst-badge ok" }, "平衡精准 · 推荐") : h("span", { className: "clst-badge acc" }, "严格低打扰"));
          const recThumb = form.recMinScore < 28 ? "warn" : (form.recMinScore <= 48 ? "ok" : "");

          return h("section", { className: "clst-pane", role: "tabpanel" },
            h("div", { className: "clst-pane-hd" },
              h("div", { className: "clst-pane-hd-l" },
                h("h3", { className: "clst-pane-t" },
                  h("span", { className: "clst-pane-tag" }, "轮首 · PAGE-IN"),
                  "Push 自动召回",
                  h("span", { className: "clv2-pill", style: form.recEnabled ? { color: "var(--cl-purple)" } : undefined },
                    form.recEnabled ? `≤${form.recMaxItems} 条 · ${form.recMaxTok} tok` : "已关闭")),
                h("div", { className: "clst-pane-d" }, "每轮首步（step=1）零 LLM 成本检索已折叠历史与跨会话共享记忆，去重后以原生 runtime-context 注入。")),
              h("div", { className: "clst-pane-hd-r" },
                h("span", { className: "clv2-muted" }, form.recEnabled ? "已启用" : "已关闭"),
                h(ToggleSwitch, { checked: form.recEnabled, onChange: (v) => setField("recEnabled", v), title: "启用或关闭 Push 自动召回" }))),
            h("div", { className: "clst-pane-bd" + (form.recEnabled ? "" : " is-off") },
              !form.recEnabled ? h("div", { className: "clst-off-notice" },
                h("span", null, "Push 自动召回已关闭：已折叠归档的历史细节与跨会话共享记忆不会自动注入本轮上下文。"),
                h("button", { className: "clv2-btn sm pri", onClick: () => setField("recEnabled", true) }, "立即开启")) : null,
              h("div", { className: "clst-off-dim" },
                h(SliderCard, {
                  specKey: "recMinScore",
                  title: "召回相关性门槛",
                  badge: recBadge,
                  hint: "直接在色区轨道上拖动设定召回严格度，门槛越高越克制、误报率越低",
                  unit: "%",
                  value: form.recMinScore,
                  changed: changedKeys.has("recMinScore"),
                  onChange: (v) => setField("recMinScore", v),
                  variant: "recall",
                  thumbTone: recThumb,
                  footer: h("div", { className: "clst-card-ft" },
                    h("span", { className: "clst-leg" }, h("i", { className: "clst-leg-sw", style: { background: "var(--cl-warn)" } }), "宽松多召回（10–28%）"),
                    h("span", { className: "clst-leg" }, h("i", { className: "clst-leg-sw", style: { background: "var(--cl-ok)" } }), "平衡推荐区（28–48%）"),
                    h("span", { className: "clst-leg" }, h("i", { className: "clst-leg-sw", style: { background: "var(--cl-acc)" } }), "严格低打扰（48–90%）")),
                }),

                h("div", { className: "clst-grid" },
                  h(SliderCard, { specKey: "recMaxItems", title: "单步最大召回条数", hint: "避免过多历史分散模型注意力", unit: "条", value: form.recMaxItems, changed: changedKeys.has("recMaxItems"), onChange: (v) => setField("recMaxItems", v) }),
                  h(SliderCard, { specKey: "recMaxTok", title: "单步注入预算帽", hint: "硬上限，超额自动截断不撑大窗口", unit: "tok", value: form.recMaxTok, changed: changedKeys.has("recMaxTok"), onChange: (v) => setField("recMaxTok", v) })),

                h("div", { className: "clst-rule-bar" },
                  "生效策略：每轮首步最多注入 ", h("b", null, form.recMaxItems + " 条"),
                  "高相关历史/共享记忆，预算硬帽 ", h("b", null, form.recMaxTok + " tok"),
                  "，仅放行相关性 ≥ ", h("b", null, form.recMinScore + "%"),
                  " 的条目（在屏自动去重，短确认语自动免打扰）。"))));
        }

        if (activePane === "scope") {
          const gateTone = form.gateMode === "act" ? "ok" : (form.gateMode === "check" ? "warn" : "crit");
          return h("section", { className: "clst-pane", role: "tabpanel" },
            h("div", { className: "clst-pane-hd" },
              h("div", { className: "clst-pane-hd-l" },
                h("h3", { className: "clst-pane-t" },
                  h("span", { className: "clst-pane-tag" }, "全程 · GATE"),
                  "守门与会话作用范围",
                  h("span", { className: "clv2-pill " + gateTone }, { act: "自动修复", check: "仅观测", off: "已关闭" }[form.gateMode] || "自动修复")),
                h("div", { className: "clst-pane-d" }, "控制 ContextLedger 接管哪些会话，以及守门器 6 判据对上下文质量的实时校验与自动修复力度。"))),
            h("div", { className: "clst-pane-bd" },
              h("div", null,
                h("div", { className: "clst-field-lbl" },
                  h("span", null, "守门工作档位"),
                  h("span", { className: "clv2-pill" }, "稳态耗时 0~2ms · 20ms 超时自动放行")),
                h("div", { className: "clst-rcards cols-3" },
                  h("button", { type: "button", className: "clst-rcard" + (form.gateMode === "act" ? " on" : ""), onClick: () => setField("gateMode", "act") },
                    h("span", { className: "clst-rcard-dot" }),
                    h("div", null,
                      h("div", { className: "clst-rcard-t" }, "判定 + 自动修复 ", h("span", { className: "clv2-pill ok" }, "推荐")),
                      h("div", { className: "clst-rcard-d" }, "发现锁定约束或必保留段遗漏时，自动静默补发并修正工作集。"))),
                  h("button", { type: "button", className: "clst-rcard warn" + (form.gateMode === "check" ? " on" : ""), onClick: () => setField("gateMode", "check") },
                    h("span", { className: "clst-rcard-dot" }),
                    h("div", null,
                      h("div", { className: "clst-rcard-t" }, "仅观测判定"),
                      h("div", { className: "clst-rcard-d" }, "运行 6 判据并在时间线留痕告警，绝不自动改写会话上下文。"))),
                  h("button", { type: "button", className: "clst-rcard crit" + (form.gateMode === "off" ? " on" : ""), onClick: () => setField("gateMode", "off") },
                    h("span", { className: "clst-rcard-dot" }),
                    h("div", null,
                      h("div", { className: "clst-rcard-t" }, "关闭守门"),
                      h("div", { className: "clst-rcard-d" }, "暂停上下文质量校验与告警留痕（仅排查时临时使用）。"))))),

              h("div", { className: "clst-card", style: { gap: 6 } },
                h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 11.5, fontWeight: 600, color: "var(--cl-ink2)" } },
                  h("span", null, "守门器 6 项实时把关判据"),
                  h("span", { style: { fontSize: 10.5, color: "var(--cl-ink3)", fontWeight: 400 } }, "前 2 项为零容忍红线")),
                h("div", { style: { display: "flex", gap: 6, flexWrap: "wrap" } },
                  h("span", { className: "clv2-pill warn" }, "① 锁定约束完整"),
                  h("span", { className: "clv2-pill warn" }, "⑥ 未结事项必保留"),
                  h("span", { className: "clv2-pill" }, "② 工作集预算"),
                  h("span", { className: "clv2-pill" }, "③ 焦点一致"),
                  h("span", { className: "clv2-pill" }, "④ 无大段重复"),
                  h("span", { className: "clv2-pill" }, "⑤ 近期原文鲜度"))),

              h("div", null,
                h("div", { className: "clst-field-lbl" },
                  h("span", null, "会话作用范围"),
                  h("span", { style: { fontSize: 10.5, color: "var(--cl-ink3)", fontWeight: 400 } }, "单会话仍可在记忆账本中单独开关")),
                h("div", { className: "clst-rcards cols-2" },
                  h("button", { type: "button", className: "clst-rcard" + (form.obsMode === "global" ? " on" : ""), onClick: () => setField("obsMode", "global") },
                    h("span", { className: "clst-rcard-dot" }),
                    h("div", null,
                      h("div", { className: "clst-rcard-t" }, "全局默认开启 ", h("span", { className: "clv2-pill acc" }, "默认")),
                      h("div", { className: "clst-rcard-d" }, "对所有新建与在线主会话自动启用治理（显式排除名单除外）。"))),
                  h("button", { type: "button", className: "clst-rcard" + (form.obsMode === "allowlist" ? " on" : ""), onClick: () => setField("obsMode", "allowlist") },
                    h("span", { className: "clst-rcard-dot" }),
                    h("div", null,
                      h("div", { className: "clst-rcard-t" }, "仅白名单会话开启（fail-closed）"),
                      h("div", { className: "clst-rcard-d" }, "默认静默旁观，仅对显式加入白名单的会话启用换页、瘦身与召回。")))))));
        }

        // activePane === "data"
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
                h("span", { className: "clst-pane-tag" }, "即时操作 · DATA"),
                "SQLite 存储维护与历史冷会话"),
              h("div", { className: "clst-pane-d" }, "本区操作立即生效，无需点击底部保存；历史冷会话按需只读抽取，绝不修改原会话日志。"))),
          h("div", { className: "clst-pane-bd" },
            h("div", { className: "clst-kpi4" },
              h("div", { className: "clst-kpic" },
                h("span", { className: "clst-kpik" }, "SQLite 体积"),
                h("span", { className: "clst-kpiv" }, `${((Number(st.dbBytes) || 0) / 1024).toFixed(1)} KB`),
                h("span", { className: "clst-kpis ck-mono", title: String(st.dbPath || "ledger.db") }, String(st.dbPath || "ledger.db"))),
              h("div", { className: "clst-kpic" },
                h("span", { className: "clst-kpik" }, "活跃记忆"),
                h("span", { className: "clst-kpiv", style: { color: "var(--cl-ok)" } }, fmtNum(st.activeMemories)),
                h("span", { className: "clst-kpis" }, `含 🔒 锁定 ${fmtNum(st.lockedMemories)} 条`)),
              h("div", { className: "clst-kpic" },
                h("span", { className: "clst-kpik" }, "换页 / 召回"),
                h("span", { className: "clst-kpiv" }, fmtNum(st.checkpoints), " ", h("span", { style: { fontSize: 11.5, color: "var(--cl-ink3)" } }, "/ " + fmtNum(st.recallEvents || 0))),
                h("span", { className: "clst-kpis" }, "全量可逆回滚")),
              h("div", { className: "clst-kpic" },
                h("span", { className: "clst-kpik" }, "守门记录"),
                h("span", { className: "clst-kpiv" }, fmtNum(st.gateEvents)),
                h("span", { className: "clst-kpis" }, "支持过期清理"))),

            h("div", { className: "clst-feat-row" },
              h("div", null,
                h("div", { className: "clst-feat-t" }, "清理 7 天前守门与召回诊断日志"),
                h("div", { className: "clst-feat-d" }, "仅回收过期流水空间，绝不删除任何活跃/锁定记忆与换页快照。")),
              h("button", {
                type: "button",
                className: "clv2-btn sm " + (confirmPrune ? "clst-save-btn" : "warn"),
                disabled: saving,
                onClick: onPruneClick,
              }, confirmPrune ? "确认清理 7 天前日志？" : "清理过期日志")),

            h("div", { style: { display: "flex", flexDirection: "column", gap: 8, borderTop: "1px solid var(--cl-line)", paddingTop: 10 } },
              h("div", null,
                h("div", { style: { fontSize: 12.5, fontWeight: 700 } }, `既有历史冷会话按需导入（发现 ${coldSessions.length} 个未接管）`),
                h("div", { className: "clst-hint" }, "零自动开销：不会在后台批量烧 LLM Token。仅当你需要继承某过往会话的硬约束/技术决策时，点此只读抽取并提升至项目共享域。")),
              coldSessions.length === 0
                ? h("div", { className: "clv2-muted" }, "当前工作空间下没有待导入的未接管历史冷会话。")
                : [
                    coldSessions.length > 5 ? h("input", {
                      key: "cs-q",
                      className: "clv2-input",
                      style: { width: "100%" },
                      placeholder: "按历史会话标题或 Session ID 搜索…",
                      value: coldQ,
                      onChange: (e) => { setColdQ(e.target.value); setColdPage(1); },
                    }) : null,
                    h("div", { key: "cs-list", style: { display: "flex", flexDirection: "column", gap: 5 } },
                      cSlice.length === 0
                        ? h("div", { className: "clv2-muted", style: { textAlign: "center", padding: 10 } }, "暂无匹配的历史冷会话")
                        : cSlice.map((cs) => h("div", { key: cs.sessionId, className: "clst-cold" },
                            h("div", { style: { minWidth: 0, flex: 1 } },
                              h("div", { className: "clst-cold-t" }, cs.title || shortSid(cs.sessionId)),
                              h("div", { className: "clst-cold-m" }, `${shortSid(cs.sessionId)} · ${cs.sizeKb} KB · ${fmtTime(cs.mtimeMs)}`)),
                            h("button", {
                              type: "button",
                              className: "clv2-btn sm pri",
                              disabled: !!adoptingSid || saving,
                              onClick: () => adoptCold(cs),
                            }, adoptingSid === cs.sessionId ? "抽取导入中…" : "导入约束与决策")))),
                    h(PaginationBar, {
                      key: "cs-pg",
                      compact: true,
                      page: safeColdPage,
                      total: filteredCold.length,
                      pageSize: cPageSize,
                      unitLabel: "个",
                      onPageChange: setColdPage,
                    }),
                  ]),

            h("div", { className: "clst-adv" },
              h("button", { type: "button", className: "clst-adv-btn", onClick: () => setEngAdvOpen(!engAdvOpen) },
                h("span", null, (engAdvOpen ? "▾ " : "▸ ") + "引擎架构与持久化信息"),
                h("span", { className: "clv2-pill ck-mono" }, "Node 24 · node:sqlite")),
              engAdvOpen ? h("div", { className: "clst-adv-bd", style: { fontSize: 11.5, color: "var(--cl-ink2)" } },
                "当前运行 v2 原生 SQLite 引擎（纯 Node 24 + node:sqlite，零 Python / cl.py 依赖；v1 兼容链路已正式退役）。") : null)));
      };

      return h("div", { className: "clst-app" },
        // 1. 顶部紧凑条：状态徽章 + 一键快捷预设
        h("header", { className: "clst-topbar" },
          h("div", { className: "clst-top-l" },
            h("span", { className: "clv2-pill " + (cfg.pluginGate === "on" ? "ok" : "warn") },
              "● 治理总闸：" + (cfg.pluginGate === "on" ? "开启" : "关闭")),
            h("span", { className: "clv2-pill acc" }, "引擎：v2 原生 SQLite"),
            h("span", { className: "clv2-pill" }, `${enabledCount}/5 核心模块启用`)),
          h("div", { className: "clst-top-r" },
            h("span", { className: "clst-top-lbl" }, "快捷预设"),
            h("div", { className: "ck-seg" },
              PRESET_LIST.map((p) => h("button", {
                key: p.key,
                type: "button",
                className: activePreset === p.key ? "on" : "",
                title: p.title,
                onClick: () => {
                  setForm((prev) => ({ ...prev, ...SETTINGS_PRESETS[p.key] }));
                  onNotify("ok", `已套用预设「${p.label}」（点底部保存即可生效）`);
                },
              }, p.label))),
            activePreset === "custom" ? h("span", { className: "clv2-pill warn" }, "✏️ 自定义") : null)),

        // 2. 中部左导右切主工作区
        h("div", { className: "clst-workspace" },
          h("aside", { className: "clst-rail", role: "tablist", "aria-label": "策略与模型分区" },
            h("div", { className: "clst-rail-hd" },
              h("span", null, "核心策略与模型"),
              h("span", { style: { fontWeight: 500 } }, "点击切换")),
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
            h("div", { className: "clst-rail-hd" }, h("span", null, "数据与历史")),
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
                  h("span", null, "存储与历史冷会话")),
                coldSessions.length > 0 ? h("span", { className: "clv2-pill", style: { padding: "0 5px", fontSize: 9.5 } }, String(coldSessions.length)) : null),
              h("div", { className: "clst-rail-sub" },
                h("span", { className: "clst-rail-sub-txt ck-mono" }, `${((Number(st.dbBytes) || 0) / 1024).toFixed(1)} KB · ${fmtNum(st.activeMemories)} 记忆`),
                h("span", { className: "clst-rail-stage" }, "即时"))),
            h("div", { className: "clst-rail-foot" },
              h("div", null, h("b", { style: { color: "var(--cl-ink2)" } }, "一轮执行顺序")),
              h("div", { style: { marginTop: 2 } }, "轮首召回 → 轮内瘦身 → 轮间换页蒸馏 → 全程 6 判据守门（全链路 fail-soft）。"))),

          h("main", { className: "clst-stage" }, renderActivePane())),

        // 3. 底部固定变更与保存栏
        h("div", { className: "clst-foot-wrap" },
          (diffOpen && dirty) ? h("div", { className: "clst-diff-pop" },
            h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between" } },
              h("strong", { style: { fontSize: 12 } }, "待保存变更明细（点击条目直接切到对应模块）"),
              h("button", { type: "button", className: "clv2-btn sm", onClick: () => setDiffOpen(false) }, "收起")),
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
                ? h("span", { className: "clv2-pill crit" }, "⚠ 请在「LLM 蒸馏模型」中指定专用模型")
                : dirty
                  ? h("span", { className: "clv2-pill warn" }, `● ${diffs.length} 项未保存更改`)
                  : h("span", { className: "clv2-pill ok" }, "✓ 当前与已保存配置一致"),
              dirty ? h("button", { type: "button", className: "clv2-btn sm", onClick: () => setDiffOpen(!diffOpen) }, diffOpen ? "收起变更明细" : "查看变更明细") : null),
            h("div", { style: { display: "inline-flex", alignItems: "center", gap: 7 } },
              h("button", {
                type: "button",
                className: "clv2-btn sm",
                disabled: saving,
                onClick: () => {
                  setForm({ ...SETTINGS_DEFAULTS });
                  onNotify("ok", "已恢复推荐默认参数（点「保存全部设置」生效）");
                },
              }, "恢复推荐默认"),
              dirty ? h("button", {
                type: "button",
                className: "clv2-btn sm",
                disabled: saving,
                onClick: () => {
                  setForm({ ...savedForm });
                  setDiffOpen(false);
                  onNotify("ok", "已放弃未保存修改");
                },
              }, "放弃修改") : null,
              h("button", {
                type: "button",
                className: "clv2-btn clst-save-btn",
                disabled: saving || !dirty || isCustomInvalid,
                onClick: save,
              }, saving ? "保存中…" : "保存全部设置")))));
    }
