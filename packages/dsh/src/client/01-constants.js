    // ==================== i18n 运行时（简体中文 / English / 繁體中文香港 / 繁體中文台灣 / 日本語） ====================
    const CL_LOCALE_STORAGE_KEY = "resido-locale";
    const LEGACY_LOCALE_STORAGE_KEY = "cl-v2-locale";
    const CL_SUPPORTED_LOCALES = Object.freeze([
      { id: "zh-CN", nativeName: "简体中文" },
      { id: "en",    nativeName: "English" },
      { id: "zh-HK", nativeName: "繁體中文（香港）" },
      { id: "zh-TW", nativeName: "繁體中文（台灣）" },
      { id: "ja",    nativeName: "日本語" },
    ]);
    const CL_LOCALE_SET = new Set(CL_SUPPORTED_LOCALES.map((x) => x.id));
    const CL_FALLBACK_CHAIN = Object.freeze({
      "zh-CN": ["zh-CN", "en"],
      "en":    ["en", "zh-CN"],
      "zh-HK": ["zh-HK", "zh-TW", "zh-CN", "en"],
      "zh-TW": ["zh-TW", "zh-HK", "zh-CN", "en"],
      "ja":    ["ja", "en", "zh-CN"],
    });

    function normalizeLocale(raw, fallback = "zh-CN") {
      const s = String(raw || "").trim().toLowerCase().replace(/_/g, "-");
      if (!s) return fallback;
      if (s === "zh-hk" || s === "zh-mo" || s.startsWith("zh-hant-hk") || s.startsWith("zh-hant-mo")) return "zh-HK";
      if (s === "zh-tw" || s === "zh-hant" || s.startsWith("zh-hant-")) return "zh-TW";
      if (s === "zh" || s === "zh-cn" || s === "zh-sg" || s === "zh-hans" || s.startsWith("zh-")) return "zh-CN";
      if (s === "ja" || s.startsWith("ja-")) return "ja";
      if (s === "en" || s.startsWith("en-")) return "en";
      // 宿主切到其他非中文语言（如 fr/de/es/ru/pt）时，遵循 DSH 约定回退英文
      return "en";
    }

    function readSavedLocalePref() {
      try {
        if (typeof localStorage === "undefined") return "auto";
        const v = localStorage.getItem(CL_LOCALE_STORAGE_KEY) || localStorage.getItem(LEGACY_LOCALE_STORAGE_KEY);
        if (!v || v === "auto") return "auto";
        if (CL_LOCALE_SET.has(v)) return v;
        return normalizeLocale(v, "auto");
      } catch { return "auto"; }
    }

    function detectEnvLocale() {
      try {
        if (typeof document !== "undefined" && document.documentElement && document.documentElement.lang) {
          return normalizeLocale(document.documentElement.lang, "zh-CN");
        }
      } catch { /* ignore */ }
      try {
        if (typeof navigator !== "undefined") {
          const list = Array.isArray(navigator.languages) && navigator.languages.length
            ? navigator.languages
            : (navigator.language ? [navigator.language] : []);
          if (list.length) return normalizeLocale(list[0], "zh-CN");
        }
      } catch { /* ignore */ }
      return "zh-CN";
    }

    let _clLocalePref = readSavedLocalePref();
    let _clHostLocale = null; // 由 DSH ctx.locale 实时推送；未挂载时动态读环境
    const _clLocaleListeners = new Set();
    let _clStorageBound = false;

    function notifyLocaleChange() {
      for (const fn of [..._clLocaleListeners]) {
        try { fn(); } catch { /* ignore */ }
      }
    }

    function getHostLocale() {
      return _clHostLocale || detectEnvLocale();
    }

    function getLocalePref() {
      return _clLocalePref;
    }

    function getEffectiveLocale() {
      if (_clLocalePref && _clLocalePref !== "auto" && CL_LOCALE_SET.has(_clLocalePref)) {
        return _clLocalePref;
      }
      return getHostLocale();
    }

    function setLocalePref(next) {
      const clean = (!next || next === "auto") ? "auto" : (CL_LOCALE_SET.has(next) ? next : normalizeLocale(next, "auto"));
      const prevEff = getEffectiveLocale();
      const prevPref = _clLocalePref;
      _clLocalePref = clean;
      try {
        if (typeof localStorage !== "undefined") localStorage.setItem(CL_LOCALE_STORAGE_KEY, clean);
      } catch { /* ignore */ }
      if (prevPref !== clean || prevEff !== getEffectiveLocale()) notifyLocaleChange();
    }

    function setHostLocaleRaw(raw) {
      const norm = raw ? normalizeLocale(raw, "zh-CN") : null;
      if (_clHostLocale === norm) return;
      _clHostLocale = norm;
      notifyLocaleChange();
    }

    function ensureLocaleStorageSync() {
      if (_clStorageBound || typeof window === "undefined" || typeof window.addEventListener !== "function") return;
      _clStorageBound = true;
      try {
        window.addEventListener("storage", (ev) => {
          if (ev && (ev.key === CL_LOCALE_STORAGE_KEY || ev.key === LEGACY_LOCALE_STORAGE_KEY)) {
            const next = readSavedLocalePref();
            if (next !== _clLocalePref) {
              _clLocalePref = next;
              notifyLocaleChange();
            }
          }
        });
      } catch { /* ignore */ }
    }

    function localeNativeName(id) {
      const hit = CL_SUPPORTED_LOCALES.find((x) => x.id === id);
      return hit ? hit.nativeName : String(id || "");
    }

    function t(key, params) {
      const loc = getEffectiveLocale();
      const chain = CL_FALLBACK_CHAIN[loc] || CL_FALLBACK_CHAIN["zh-CN"];
      let tpl = null;
      const dicts = typeof CL_LOCALES === "object" && CL_LOCALES ? CL_LOCALES : {};
      for (const cid of chain) {
        const d = dicts[cid];
        if (d && typeof d[key] === "string") { tpl = d[key]; break; }
      }
      if (tpl == null) tpl = String(key);
      if (!params || typeof params !== "object") return tpl;
      return tpl.replace(/\{(\w+)\}/g, (m, name) => (name in params && params[name] !== undefined && params[name] !== null) ? String(params[name]) : m);
    }

    function useI18n() {
      const [, setTick] = useState(0);
      useEffect(() => {
        ensureLocaleStorageSync();
        const onChg = () => setTick((n) => n + 1);
        _clLocaleListeners.add(onChg);
        return () => { _clLocaleListeners.delete(onChg); };
      }, []);
      return {
        locale: getEffectiveLocale(),
        pref: getLocalePref(),
        hostLocale: getHostLocale(),
        setLocalePref,
        t,
      };
    }

    /** 绑定 DSH 宿主 ctx.locale：注册 5 语言字典 + 订阅实时语言切换，返回清理函数。 */
    function attachHostLocale(ctx) {
      const disposers = [];
      const dicts = typeof CL_LOCALES === "object" && CL_LOCALES ? CL_LOCALES : null;
      const bindSvc = (locSvc) => {
        if (!locSvc) return;
        try {
          if (dicts && typeof locSvc.register === "function") {
            const dReg = locSvc.register("resido", {
              zh: dicts["zh-CN"] || {},
              en: dicts.en || {},
              "zh-HK": dicts["zh-HK"] || {},
              "zh-TW": dicts["zh-TW"] || {},
              ja: dicts.ja || {},
            });
            if (typeof dReg === "function") disposers.push(dReg);
          }
        } catch { /* ignore duplicate or incompatible host locale */ }
        const readActive = () => {
          try {
            if (typeof locSvc.getLocale === "function") {
              const snap = locSvc.getLocale();
              if (snap && snap.active) return snap.active;
            }
            if (typeof locSvc.getSnapshot === "function") {
              const snap = locSvc.getSnapshot();
              if (snap && snap.active) return snap.active;
            }
            if (typeof locSvc.active === "string") return locSvc.active;
            if (typeof locSvc.locale === "string") return locSvc.locale;
          } catch { /* ignore */ }
          return null;
        };
        const initial = readActive();
        if (initial) setHostLocaleRaw(initial);
        try {
          if (typeof locSvc.subscribe === "function") {
            const unsub = locSvc.subscribe(() => {
              const act = readActive();
              if (act) setHostLocaleRaw(act);
            });
            if (typeof unsub === "function") disposers.push(unsub);
          }
        } catch { /* ignore */ }
      };

      try {
        const direct = ctx && (ctx.locale ?? (typeof ctx.get === "function" ? ctx.get("locale") : null));
        if (direct) bindSvc(direct);
        else if (ctx && typeof ctx.inject === "function") {
          const dInj = ctx.inject(["locale"], (scope) => {
            if (scope && scope.locale) bindSvc(scope.locale);
          });
          if (typeof dInj === "function") disposers.push(dInj);
        }
      } catch { /* ignore */ }

      try {
        if (ctx && typeof ctx.on === "function") {
          const dEv = ctx.on("locale/change", (snap) => {
            if (snap && snap.active) setHostLocaleRaw(snap.active);
          });
          if (typeof dEv === "function") disposers.push(dEv);
        }
      } catch { /* ignore */ }

      return () => {
        for (const fn of disposers) { try { fn(); } catch {} }
        _clHostLocale = null;
      };
    }

    /** 将后端中文错误消息/提示优雅映射为当前语言（保留原文本兜底，绝不破坏既有后端契约）。 */
    function localizeApiText(msg) {
      const s = String(msg || "").trim();
      if (!s) return "";
      if (s === "拒绝跨站写请求（CSRF 保护）") return t("api.csrfBlocked");
      if (s === "记忆内容不能为空") return t("api.emptyContent");
      if (s === "id 必填") return t("api.idRequired");
      if (s.startsWith("记忆条目不存在:")) return t("api.memoryNotFound", { id: s.slice("记忆条目不存在:".length).trim() });
      if (s === "替代记忆内容不能为空") return t("api.emptySupersede");
      if (s === "scope 非法") return t("api.invalidScope");
      if (s.startsWith("不支持的操作:")) return t("api.unsupportedOp", { op: s.slice("不支持的操作:".length).trim() });
      if (s.includes("该会话当前未在内存中打开，打开该会话后即可直接查看原文片段")) return t("api.sessionNotLiveNote");
      if (s.includes("该会话当前未在内存中打开，无法直接写入上下文")) return t("api.sessionNotLiveErr");
      if (s === "换页器未就绪") return t("api.distillerNotReady");
      if (s === "checkpointId 必填") return t("api.cpIdRequired");
      if (s === "回滚器未就绪") return t("api.rollbackNotReady");
      if (s.startsWith("未找到指定的历史会话文件:")) return t("api.coldFileNotFound", { target: s.slice("未找到指定的历史会话文件:".length).trim() });
      if (s === "会话文件路径越界，拒绝读取") return t("api.pathOutOfBounds");
      if (s.startsWith("不支持的动作:")) return t("api.unsupportedAction", { action: s.slice("不支持的动作:".length).trim() });
      if (s.includes("守门/召回日志滚动保留 7 天")) return t("api.retention7d");
      return s;
    }

    function localizeGranLabel(id, fallback) {
      const key = "api.gran." + String(id || "");
      const out = t(key);
      return out === key ? (fallback || String(id || "")) : out;
    }

    function localizeBucketUnit(granularity, fallback) {
      if (granularity) {
        const key = "api.gran." + String(granularity);
        const lbl = t(key);
        if (lbl !== key) return t("api.bucketUnit", { label: lbl });
      }
      return fallback || t("api.bucketUnit", { label: t("api.gran.30m") });
    }

    // ==================== 领域常量与本地化标签查询 ====================
    const SLOT_KEYS = [
      { key: "constraint", color: "var(--cl-warn)" },
      { key: "decision",   color: "var(--cl-ok)" },
      { key: "goal",       color: "var(--cl-acc)" },
      { key: "progress",   color: "var(--cl-cyan)" },
      { key: "open_issue", color: "var(--cl-crit)" },
      { key: "next_step",  color: "var(--cl-purple)" },
      { key: "note",       color: "var(--cl-ink3)" },
    ];
    const SLOT_COLOR = Object.fromEntries(SLOT_KEYS.map((s) => [s.key, s.color]));
    function getSlotDefs() {
      return SLOT_KEYS.map((s) => ({ key: s.key, label: t("slot." + s.key), color: s.color }));
    }
    function slotLabel(k) {
      if (!k) return "";
      const key = "slot." + k;
      const out = t(key);
      return out === key ? String(k) : out;
    }
    function scopeLabel(k) {
      if (!k) return "";
      const key = "scope." + k;
      const out = t(key);
      return out === key ? String(k) : out;
    }
    function originLabel(k) {
      if (!k) return "";
      const key = "origin." + k;
      const out = t(key);
      return out === key ? String(k) : out;
    }
    function triggerLabel(k) {
      if (!k) return "";
      const key = "trigger." + k;
      const out = t(key);
      return out === key ? String(k) : out;
    }
    const TRIGGER_COLOR = {
      "snr-degraded": "var(--cl-acc)",
      "sub-turn": "var(--cl-cyan)",
      "intra-turn-prune": "var(--cl-cyan)",
      "image-offload": "var(--cl-cyan)",
      "snr-coldstart": "var(--cl-purple)",
      "capacity-ceiling": "var(--cl-warn)",
      panel: "var(--cl-ok)",
      gate: "var(--cl-crit)",
      cadence: "var(--cl-ink2)",
      auto: "var(--cl-ink3)",
    };
    const DISTILL_MODE_COLOR = {
      llm: "var(--cl-acc)",
      "llm-delta": "var(--cl-ok)",
      "llm-predistill": "var(--cl-purple)",
      "tool-prune": "var(--cl-cyan)",
      "image-offload": "var(--cl-cyan)",
      rules: "var(--cl-warn)",
      "sqlite-fallback": "var(--cl-warn)",
      "manual-apply": "var(--cl-ok)",
    };
    function distillModeMeta(k) {
      const key = "mode." + k;
      const lbl = t(key);
      return {
        label: lbl === key ? String(k || "") : lbl,
        color: DISTILL_MODE_COLOR[k] || "var(--cl-ink3)",
      };
    }
    function skipReasonLabel(k) {
      const base = String(k || "").split(":")[0];
      const key = "skip." + base;
      const out = t(key);
      return out === key ? String(k || "") : out;
    }
    function recallSkipLabel(k) {
      const key = "recallSkip." + String(k || "");
      const out = t(key);
      return out === key ? String(k || "") : out;
    }
    function curationOpLabel(op) {
      const low = String(op || "").toLowerCase();
      const key = "curation." + low;
      const out = t(key);
      return out === key ? t("curation.fallback", { op: op || "" }) : out;
    }
    function snrReasonLabel(k) {
      if (!k) return "—";
      const key = "snr." + k;
      const out = t(key);
      return out === key ? String(k) : out;
    }
    const CRITERIA_KEYS = ["constitution", "mustKeep", "budget", "focus", "redundancy", "recent"];
    function getCriteriaMeta() {
      return CRITERIA_KEYS.map((k) => [k, t("criteria." + k)]);
    }

    /** 将守门英文告警码翻译为当前语言的标题、原因说明与处置建议（原始码仅留底供排查）。 */
    function explainGateReason(raw) {
      const s = String(raw || "").trim();
      if (!s) return { title: t("gate.unknownTitle"), desc: "", advice: "", raw: s };
      if (s.startsWith("mustkeep-missing:")) {
        const rest = s.slice("mustkeep-missing:".length);
        if (rest.startsWith("section:")) {
          return {
            title: t("gate.mustkeepSectionTitle"),
            desc: t("gate.mustkeepSectionDesc"),
            advice: t("gate.mustkeepSectionAdvice"),
            raw: s,
          };
        }
        const m = rest.match(/^\[([^|\]]+)\|([^\]]+)\]/);
        const target = m ? `${m[1]} (${m[2]})` : rest;
        return {
          title: t("gate.mustkeepItemTitle", { target }),
          desc: t("gate.mustkeepItemDesc", { target }),
          advice: t("gate.mustkeepItemAdvice"),
          raw: s,
        };
      }
      if (s.startsWith("constitution-missing:")) {
        const snippet = s.slice("constitution-missing:".length).trim();
        return {
          title: t("gate.constTitle", { snippet }),
          desc: t("gate.constDesc"),
          advice: t("gate.constAdvice"),
          raw: s,
        };
      }
      if (s.startsWith("focus-mismatch:")) {
        const rest = s.slice("focus-mismatch:".length);
        const m = rest.match(/^([0-9.]+)<([0-9.]+)$/);
        const pct = m ? Math.round(Number(m[1]) * 100) : null;
        const thPct = m ? Math.round(Number(m[2]) * 100) : null;
        return {
          title: pct !== null ? t("gate.focusTitlePct", { pct, thPct }) : t("gate.focusTitle"),
          desc: t("gate.focusDesc"),
          advice: t("gate.focusAdvice"),
          raw: s,
        };
      }
      if (s.startsWith("budget-high:")) {
        const rest = s.slice("budget-high:".length);
        const m = rest.match(/^(\d+)>(\d+)$/);
        return {
          title: m ? t("gate.budgetHighTitlePair", { cur: fmtNum(m[1]), cap: fmtNum(m[2]) }) : t("gate.budgetHighTitle", { rest }),
          desc: t("gate.budgetHighDesc"),
          advice: t("gate.budgetHighAdvice"),
          raw: s,
        };
      }
      if (s.startsWith("budget-low:")) {
        const rest = s.slice("budget-low:".length);
        return {
          title: t("gate.budgetLowTitle", { rest }),
          desc: t("gate.budgetLowDesc"),
          advice: t("gate.budgetLowAdvice"),
          raw: s,
        };
      }
      if (s.startsWith("duplicate:")) {
        return {
          title: t("gate.dupTitle"),
          desc: t("gate.dupDesc"),
          advice: t("gate.dupAdvice"),
          raw: s,
        };
      }
      if (s.startsWith("recent-stale:") || s.startsWith("recent-")) {
        return {
          title: t("gate.recentTitle"),
          desc: t("gate.recentDesc"),
          advice: t("gate.recentAdvice"),
          raw: s,
        };
      }
      return { title: s, desc: t("gate.genericDesc"), advice: t("gate.genericAdvice"), raw: s };
    }

    function explainGateEvent(d) {
      if (!d) return { headline: t("gate.evRecord"), items: [] };
      if (d.verdict === "optimal" || d.verdict === "optimal_agg") {
        return { headline: t("gate.evOptimal"), items: [] };
      }
      if (d.verdict === "timeout") {
        return {
          headline: t("gate.evTimeoutHead"),
          items: [{
            title: t("gate.evTimeoutTitle"),
            desc: t("gate.evTimeoutDesc"),
            advice: t("gate.evTimeoutAdvice"),
            raw: "verdict=timeout",
          }],
        };
      }
      const rawReasons = Array.isArray(d.reasons) ? d.reasons.filter(Boolean) : [];
      if (!rawReasons.length) {
        return { headline: t("gate.evHintFallback", { verdict: d.verdict || "suboptimal" }), items: [] };
      }
      const items = rawReasons.map(explainGateReason);
      return {
        headline: items.map((x) => x.title).join(t("gate.sep")),
        items,
      };
    }

    // ==================== v2.9 工作台图标与布局偏好常量 ====================
    const CL_ASIDE_WIDTH_KEY = "resido-aside-width";
    const CL_ASIDE_OPEN_KEY = "resido-aside-open";
    const CL_ROI_MODE_KEY = "resido-roi-mode";
    /** 前端统一兜底常量（仅当后端 engineStatus 尚未返回或旧桩缺失字段时使用，消灭全前端散落魔数）。 */
    const CLIENT_FALLBACKS = Object.freeze({
      softCeiling: 0.42,
      hardCeiling: 0.50,
      snrThreshold: 0.35,
      contextWindow: 128000,
    });

    const ICON_PATHS = Object.freeze({
      back: ["M19 12H5", "M12 19l-7-7 7-7"],
      export: ["M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4", "M7 10l5 5 5-5", "M12 15V3"],
      sidebar: ["M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5z", "M15 3v18"],
      settings: ["M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z", "M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"],
      pulse: ["M22 12h-4l-3 9L9 3l-3 9H2"],
      pin: ["M12 17v5", "M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1v3.76z"],
      chat: ["M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"],
      play: ["M6 4l14 8-14 8V4z"],
      pause: ["M6 4h4v16H6z", "M14 4h4v16h-4z"],
      expand: ["M15 3h6v6", "M9 21H3v-6", "M21 3l-7 7", "M3 21l7-7"],
      close: ["M18 6L6 18", "M6 6l12 12"],
      refresh: ["M23 4v6h-6", "M20.49 15a9 9 0 1 1-2.12-9.36L23 10"],
      arrowRight: ["M5 12h14", "M12 5l7 7-7 7"],
      sparkles: ["M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3z"],
      lock: ["M5 11h14a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2z", "M7 11V7a5 5 0 0 1 10 0v4"],
      unlock: ["M5 11h14a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2z", "M7 11V7a5 5 0 0 1 9.9-1"],
      shield: ["M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"],
      shieldOff: ["M19.69 14a6.9 6.9 0 0 0 .31-2V5l-8-3-3.16 1.18", "M4.73 4.73L4 5v7c0 6 8 10 8 10a20.29 20.29 0 0 0 5.62-4.38", "M1 1l22 22"],
      replace: ["M17 1l4 4-4 4", "M3 11V9a4 4 0 0 1 4-4h14", "M7 23l-4-4 4-4", "M21 13v2a4 4 0 0 1-4 4H3"],
      check: ["M20 6L9 17l-5-5"],
      rotateCcw: ["M1 4v6h6", "M3.51 15a9 9 0 1 0 2.13-9.36L1 10"],
      link: ["M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71", "M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"],
      edit: ["M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7", "M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"],
      trash: ["M3 6h18", "M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2", "M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"],
      zap: ["M13 2L3 14h9l-1 8 10-12h-9l1-8z"],
      list: ["M8 6h13", "M8 12h13", "M8 18h13", "M3 6h.01", "M3 12h.01", "M3 18h.01"],
      search: ["M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z", "M21 21l-4.35-4.35"],
    });

    function Icon({ name, size = 15, strokeWidth = 1.75, className = "" }) {
      const paths = ICON_PATHS[name] || ICON_PATHS.sparkles;
      return h("svg", {
        width: size,
        height: size,
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        strokeWidth,
        strokeLinecap: "round",
        strokeLinejoin: "round",
        className: "clv2-ico" + (className ? " " + className : ""),
        "aria-hidden": "true",
      }, paths.map((d, i) => h("path", { key: i, d })));
    }

    function IconBtn({ icon, title, active, ok, sm, danger, dot, dotColor, onClick, disabled, className = "" }) {
      return h("button", {
        type: "button",
        className: "clv2-ibtn" + (sm ? " sm" : "") + (active ? " on" : "") + (ok ? " ok" : "") + (danger ? " danger" : "") + (className ? " " + className : ""),
        title: title || "",
        "aria-label": title || icon,
        disabled: !!disabled,
        onClick,
      },
        h(Icon, { name: icon, size: sm ? 13 : 15 }),
        dot ? h("span", { className: "clv2-ibtn-dot", style: dotColor ? { background: dotColor } : undefined }) : null);
    }
