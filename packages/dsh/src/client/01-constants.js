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
