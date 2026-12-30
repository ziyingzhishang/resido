    // ==================== 视图 1：全局驾驶舱 & 单会话驾驶舱（v2.9 1:1 对齐 v5 原型） ====================
    const CK_RANGE_STORAGE_KEY = "resido-ck-range";
    const CK_VALID_RANGES = new Set(["24h", "7d", "30d", "all"]);

    function readSavedCkRange() {
      try {
        if (typeof localStorage !== "undefined") {
          const v = localStorage.getItem(CK_RANGE_STORAGE_KEY);
          if (v && CK_VALID_RANGES.has(v)) return v;
        }
      } catch { /* ignore */ }
      return "24h";
    }

    function readSavedRoiMode() {
      try {
        if (typeof localStorage !== "undefined") {
          const v = localStorage.getItem(CL_ROI_MODE_KEY);
          if (v === "kv" || v === "prompt") return v;
        }
      } catch { /* ignore */ }
      return "prompt";
    }
    const isCockpitQuietDefer = (r) => r === "low-pressure-deadzone" || r === "kv-roi-deferred";
    const isCockpitWarnSession = (s, ceilRatio, snrThresh) => (
      (Number(s.pressureRatio) || 0) >= ceilRatio
      || !!s.shouldTrigger
      || (s.stateKind !== "live" && s.snr != null && Number(s.snr) < snrThresh && !isCockpitQuietDefer(s.snrReason))
    );

    function readSavedAsideWidth() {
      try {
        if (typeof localStorage !== "undefined") {
          const n = Number(localStorage.getItem(CL_ASIDE_WIDTH_KEY));
          if (Number.isFinite(n) && n >= 300 && n <= 680) return Math.round(n);
        }
      } catch { /* ignore */ }
      return 356;
    }

    function criteriaHumanName(key) {
      const map = {
        constitution: t("criteria.constitution"),
        mustKeep: t("criteria.mustKeep"),
        budget: t("criteria.budget"),
        focus: t("criteria.focus"),
        redundancy: t("criteria.redundancy"),
        recent: t("criteria.recent"),
      };
      return map[key] || key;
    }

    function rangeLabelText(r) {
      if (r === "24h") return t("sc.range24h");
      if (r === "7d") return t("sc.range7d");
      if (r === "30d") return "30D";
      return t("sc.rangeAll");
    }

    /** 左主图：1:1 动态像素宽 SVG 主会话健康分布（三色语义分区 + 12px 刻度 + 三层发光脉冲点 + 精致悬浮卡 + 双击进单会话） */
    function CockpitView(props) {
      useI18n();
      const {
        scopeSid = "", asideOpen = true, onToggleAside, refreshNonce = 0, warnInspectNonce = 0,
        onHeaderMeta, onRegisterExport, onSelectSid, onNotify, openSession, openSessionSidebar,
      } = props;

      const [range, setRangeState] = useState(readSavedCkRange);
      const [roiMode, setRoiModeState] = useState(readSavedRoiMode);
      const [data, setData] = useState(null);
      const [loading, setLoading] = useState(true);
      const [asideTab, setAsideTab] = useState("log"); // "log" | "inspect"
      const [inspect, setInspect] = useState({ kind: "metric", metricKind: "savings", session: null, backMetric: null });
      const [sessFilter, setSessFilter] = useState("all"); // all | live | warn | snap
      const [sessQ, setSessQ] = useState("");
      const [sessPage, setSessPage] = useState(1);
      const [sessPageSize, setSessPageSize] = useState(10);
      const [dragging, setDragging] = useState(false);
      const [dragBadge, setDragBadge] = useState(null);

      const splitRef = useRef(null);
      const asideWidthRef = useRef(readSavedAsideWidth());
      const abortRef = useRef(null);

      const setRange = useCallback((r) => {
        const next = CK_VALID_RANGES.has(r) ? r : "24h";
        setRangeState(next);
        try { if (typeof localStorage !== "undefined") localStorage.setItem(CK_RANGE_STORAGE_KEY, next); } catch {}
      }, []);

      const setRoiMode = useCallback((m) => {
        const next = m === "kv" ? "kv" : "prompt";
        setRoiModeState(next);
        try { if (typeof localStorage !== "undefined") localStorage.setItem(CL_ROI_MODE_KEY, next); } catch {}
      }, []);

      const loadCockpit = useCallback(async () => {
        if (abortRef.current) { try { abortRef.current.abort(); } catch {} }
        const ac = typeof AbortController === "function" ? new AbortController() : null;
        abortRef.current = ac;
        setLoading((prev) => (data ? prev : true));
        try {
          const qs = [`range=${encodeURIComponent(range)}`];
          if (scopeSid) qs.push(`sessionId=${encodeURIComponent(scopeSid)}`);
          const j = await apiJson("/api/resido/v2/cockpit?" + qs.join("&"), ac ? { signal: ac.signal } : undefined);
          setData(j);
          if (typeof onHeaderMeta === "function") {
            const engS = j.engineStatus || {};
            const ceil = Number(engS.pressureCeiling) || CLIENT_FALLBACKS.softCeiling;
            const snrT = Number(engS.snrThreshold) || CLIENT_FALLBACKS.snrThreshold;
            const firstWarn = (j.sessions || []).find((s) => isCockpitWarnSession(s, ceil, snrT));
            onHeaderMeta({
              warnCount: Number((j.liveSummary && j.liveSummary.warnCount) || 0),
              warnSid: firstWarn ? firstWarn.sessionId : "",
              engineOn: engS.pluginGate !== "off",
              dbBytes: Number((j.selfObs && j.selfObs.dbBytes) || 0),
              gateMode: engS.gateMode || "act",
              snrThreshold: snrT,
              pressureCeiling: ceil,
              prunerEnabled: engS.prunerEnabled !== false,
              recallEnabled: engS.recallEnabled !== false,
              rollbackMode: engS.rollbackMode || "zero-copy",
              llmP50: Number((j.selfObs && j.selfObs.llmP50) || 0),
              llmP95: Number((j.selfObs && j.selfObs.llmP95) || 0),
            });
          }
        } catch (e) {
          if (e && e.name === "AbortError") return;
          if (typeof onNotify === "function") onNotify("err", String((e && e.message) || e));
        } finally {
          setLoading(false);
        }
      }, [range, scopeSid, onHeaderMeta, onNotify]);

      useEffect(() => {
        loadCockpit();
        return () => { if (abortRef.current) { try { abortRef.current.abort(); } catch {} } };
      }, [loadCockpit, refreshNonce]);

      useEffect(() => {
        if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
        const onSettingsChanged = () => { loadCockpit(); };
        window.addEventListener("resido:settings-changed", onSettingsChanged);
        return () => { try { window.removeEventListener("resido:settings-changed", onSettingsChanged); } catch {} };
      }, [loadCockpit]);

      useEffect(() => {
        if (splitRef.current && splitRef.current.style) {
          splitRef.current.style.setProperty("--cl-aside-w", asideWidthRef.current + "px");
        }
      }, []);

      useEffect(() => {
        if (typeof onRegisterExport !== "function") return;
        onRegisterExport(() => {
          if (!data) return;
          try {
            const text = JSON.stringify(data, null, 2);
            const filename = `resido-cockpit-${range}-${Date.now()}.json`;
            const blob = new Blob([text], { type: "application/json" });
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = filename;
            a.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
            if (onNotify) onNotify("ok", t("cockpit.exportOk", { filename, kb: (text.length / 1024).toFixed(1) }));
          } catch (e) {
            if (onNotify) onNotify("err", String((e && e.message) || e));
          }
        });
      }, [data, range, onRegisterExport, onNotify]);

      const onStartDrag = (e) => {
        if (typeof window === "undefined" || !splitRef.current) return;
        e.preventDefault();
        setDragging(true);
        const startX = e.clientX;
        const startW = asideWidthRef.current;
        const maxW = Math.min(680, Math.round((window.innerWidth || 1280) * 0.54));
        const onMove = (ev) => {
          const nextW = Math.round(clampNum(startW - (ev.clientX - startX), 300, maxW));
          asideWidthRef.current = nextW;
          if (splitRef.current && splitRef.current.style) {
            splitRef.current.style.setProperty("--cl-aside-w", nextW + "px");
          }
          setDragBadge({ w: nextW, x: Math.max(12, ev.clientX - 34), y: Math.max(58, ev.clientY - 34) });
        };
        const onUp = () => {
          setDragging(false);
          setDragBadge(null);
          try { if (typeof localStorage !== "undefined") localStorage.setItem(CL_ASIDE_WIDTH_KEY, String(asideWidthRef.current)); } catch {}
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onUp);
        };
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
      };

      const resetAsideWidth = () => {
        asideWidthRef.current = 356;
        if (splitRef.current && splitRef.current.style) {
          splitRef.current.style.setProperty("--cl-aside-w", "356px");
        }
        try { if (typeof localStorage !== "undefined") localStorage.setItem(CL_ASIDE_WIDTH_KEY, "356"); } catch {}
      };

      const sessions = (data && data.sessions) || [];
      const eng = (data && data.engineStatus) || {};
      const pressureCeiling = Number(eng.pressureCeiling) || CLIENT_FALLBACKS.softCeiling;
      const hardCeiling = Number(eng.hardCeiling) || CLIENT_FALLBACKS.hardCeiling;
      const snrThreshold = Number(eng.snrThreshold) || CLIENT_FALLBACKS.snrThreshold;
      const isWarnSess = useCallback((s) => isCockpitWarnSession(s, pressureCeiling, snrThreshold), [pressureCeiling, snrThreshold]);

      const openInspectSession = useCallback((sid, backMetric = null) => {
        const hit = sessions.find((s) => s.sessionId === sid) || { sessionId: sid };
        setInspect({ kind: "session", metricKind: null, session: hit, backMetric });
        setAsideTab("inspect");
        if (!asideOpen && typeof onToggleAside === "function") onToggleAside(true);
      }, [sessions, asideOpen, onToggleAside]);

      const openInspectMetric = useCallback((metricKind = "savings") => {
        setInspect({ kind: "metric", metricKind, session: null, backMetric: null });
        setAsideTab("inspect");
        if (!asideOpen && typeof onToggleAside === "function") onToggleAside(true);
      }, [asideOpen, onToggleAside]);

      const prevWarnNonceRef = useRef(warnInspectNonce);
      useEffect(() => {
        if (warnInspectNonce > prevWarnNonceRef.current) {
          prevWarnNonceRef.current = warnInspectNonce;
          openInspectMetric("warn");
        }
      }, [warnInspectNonce, openInspectMetric]);

      const countsByFilter = useMemo(() => {
        let live = 0, warn = 0, snap = 0;
        for (const s of sessions) {
          if (s.stateKind === "live") live += 1;
          else snap += 1;
          if (isWarnSess(s)) warn += 1;
        }
        return { all: sessions.length, live, warn, snap };
      }, [sessions, isWarnSess]);

      const filteredSessions = useMemo(() => {
        const q = sessQ.trim().toLowerCase();
        return sessions.filter((s) => {
          if (sessFilter === "live" && s.stateKind !== "live") return false;
          if (sessFilter === "warn" && !isWarnSess(s)) return false;
          if (sessFilter === "snap" && s.stateKind === "live") return false;
          if (q) {
            const hay = `${s.title || ""} ${s.sessionId || ""} ${s.model || ""}`.toLowerCase();
            if (!hay.includes(q)) return false;
          }
          return true;
        });
      }, [sessions, sessFilter, sessQ, isWarnSess]);

      useEffect(() => { setSessPage(1); }, [sessFilter, sessQ, sessPageSize, range]);

      const totalPages = Math.max(1, Math.ceil(filteredSessions.length / sessPageSize));
      const safePage = Math.max(1, Math.min(sessPage, totalPages));
      const pageStart = (safePage - 1) * sessPageSize;
      const pageSessions = filteredSessions.slice(pageStart, pageStart + sessPageSize);

      // 派生聚合
      const ck = (data && data.checkpoints) || {};
      const mt = (data && data.multiTurn) || ck.multiTurn || {};
      const liveSum = (data && data.liveSummary) || {};
      const gateSum = (data && data.gate && data.gate.summary) || {};
      const gateLat = (data && data.gate && data.gate.latency) || {};
      const criteriaFail = (data && data.gate && data.gate.criteriaFail) || {};
      const recallFun = (data && data.recall && data.recall.funnel) || {};
      const memStats = (data && data.memories) || {};

      const mainNetSaved = roiMode === "kv"
        ? (mt.realKvNetSaved != null ? mt.realKvNetSaved : (Number(ck.netSaved3Steps) || 0))
        : (mt.realPromptNetSaved != null ? mt.realPromptNetSaved : (Number(ck.totalSavedTokens) || 0));
      const rawReleased = Number(mt.rawReleasedTokens) || Number(ck.totalSavedTokens) || 0;
      const directCost = (Number(ck.distillWeightedCost) || Number(mt.distillCostWeighted) || 0) + (Number(ck.kvCachePenaltyEst) || Number(mt.kvRebuildEst) || 0);
      const roiX = mt.effectiveRoiMultiple != null ? mt.effectiveRoiMultiple : (directCost > 0 && mainNetSaved > 0 ? Number((mainNetSaved / directCost).toFixed(1)) : null);
      const totalEvs = (Number(mt.totalAppliedPages) || Number(ck.appliedPages) || 0) + (Number(mt.totalPrunes) || Number(ck.prunePasses) || 0);
      const paidCnt = Number(mt.paidBackCount) || 0;
      const appliedPages = Number(ck.appliedPages) || 0;
      const deltaPct = appliedPages > 0 ? Math.round(((Number(ck.deltaPages) || 0) / appliedPages) * 100) : 0;

      const warnN = Number(liveSum.warnCount) || countsByFilter.warn;
      const totalN = Number(liveSum.totalSessions) || sessions.length;
      const liveN = Number(liveSum.liveCount) || countsByFilter.live;
      const snapN = Number(liveSum.snapCount) || countsByFilter.snap;
      const okN = Math.max(0, totalN - warnN);
      const peakP = Number(liveSum.maxPressureRatio) || 0;

      const gatePassPct = gateSum.passRate != null ? fmtPct(gateSum.passRate, 1) : "—";
      const hardRedlineFails = (Number(criteriaFail.constitution) || 0) + (Number(criteriaFail.mustKeep) || 0);
      const citePct = recallFun.citationRate != null ? Math.round(recallFun.citationRate * 100) + "%" : "—";

      // Layer 3.1 换页与瘦身触发分布（真实 triggerDist，最多 4 条）
      const trigColors = ["var(--cl-acc)", "var(--cl-cyan)", "var(--cl-warn)", "var(--cl-ok)"];
      const trigRows = ((data && data.triggerDist) || []).slice(0, 4);
      const trigMax = Math.max(1, ...trigRows.map((x) => Number(x.savedTokens) || 0));

      // Layer 3.2 守门 6 判据逐行状态
      const critRows = [
        { k: "constitution", name: criteriaHumanName("constitution"), fails: Number(criteriaFail.constitution) || 0 },
        { k: "mustKeep", name: criteriaHumanName("mustKeep"), fails: Number(criteriaFail.mustKeep) || 0 },
        { k: "budget", name: criteriaHumanName("budget"), fails: Number(criteriaFail.budget) || 0 },
        { k: "focus", name: criteriaHumanName("focus"), fails: Number(criteriaFail.focus) || 0 },
        { k: "redundancy", name: criteriaHumanName("redundancy"), fails: (Number(criteriaFail.redundancy) || 0) + (Number(criteriaFail.recent) || 0) },
      ];

      // Layer 3.3 自动召回 4 级漏斗
      const recChecks = Number(recallFun.checks) || 0;
      const funnelRows = [
        { step: t("ck3.fun1"), n: recChecks, pct: 100, col: "var(--cl-ink3)" },
        { step: t("ck3.fun2"), n: Number(recallFun.candidates) || 0, pct: recChecks > 0 ? Math.round(((Number(recallFun.candidates) || 0) / recChecks) * 100) : 0, col: "var(--cl-acc)" },
        { step: t("ck3.fun3"), n: Number(recallFun.injected) || 0, pct: recChecks > 0 ? Math.round(((Number(recallFun.injected) || 0) / recChecks) * 100) : 0, col: "var(--cl-cyan)" },
        { step: t("ck3.fun4"), n: Number(recallFun.cited) || 0, pct: recChecks > 0 ? Math.round(((Number(recallFun.cited) || 0) / recChecks) * 100) : 0, col: "var(--cl-ok)" },
      ];

      // Layer 3.4 记忆资产 5 槽位堆叠构成
      const slotMap = new Map(((memStats && memStats.slots) || []).map((x) => [x.key, x]));
      const slotKeys = ["constraint", "decision", "progress", "open_issue", "next_step"];
      const slotTotals = slotKeys.map((k) => {
        const row = slotMap.get(k);
        const lk = Number(row && row.locked) || 0;
        const tot = lk + (Number(row && row.llm) || 0) + (Number(row && row.other) || 0);
        return { key: k, label: slotLabel(k), color: SLOT_COLOR[k] || "var(--cl-acc)", total: tot, locked: lk };
      });
      const maxSlotTot = Math.max(4, ...slotTotals.map((x) => x.total));
      const sharedPct = (memStats.active || 0) > 0 ? Math.round(((Number(memStats.shared) || 0) / memStats.active) * 100) : 0;

      if (loading && !data) {
        return h("div", { className: "clv2-muted", style: { padding: 36, textAlign: "center" } }, t("cockpit.loading"));
      }

      return h("div", { className: "ck2-split" + (dragging ? " dragging" : ""), ref: splitRef },
        dragBadge ? h("div", { className: "ck2-drag-badge ck-mono", style: { left: dragBadge.x, top: dragBadge.y } }, `${dragBadge.w} px`) : null,

        // 左侧主驾驶舱画布（4 层结构，1:1 对齐 v5 原型）
        h("div", { className: "ck2-main" },
          // 顶部全局运行摘要 + 时间窗切换
          h("div", { className: "ck2-sum-strip" },
            h("div", { style: { display: "flex", alignItems: "center", gap: 10, minWidth: 0, flexWrap: "wrap", fontSize: 12.5, color: "var(--cl-ink)" } },
              h("span", { className: "clv2-pill " + (range === "24h" ? "ok" : "acc"), style: { flex: "none" } },
                range === "24h" ? t("ck3.range24hLive") : rangeLabelText(range)),
              h("span", null,
                t("ck3.cover"), h("b", null, t("ck3.sessCount", { n: totalN })),
                t("ck3.freedWin"), h("b", { className: "ck-mono" }, fmtTok(rawReleased)),
                t("ck3.obsAvg"), h("b", { className: "ck-mono" }, t("ui.stepsUnit", { n: mt.observedAvgSteps != null ? mt.observedAvgSteps : "0" })),
                t("ck3.netSavedLead"),
                h("b", { className: "ck-mono", style: { color: mainNetSaved < 0 ? "var(--cl-warn)" : "var(--cl-ok)" } }, `${fmtSignedTok(mainNetSaved)} tok`),
                appliedPages > 0 ? t("ck3.paidRatio", { paid: paidCnt, all: appliedPages }) : ""),
              ck.realUsagePages > 0 ? h("span", { className: "clv2-muted ck-mono", style: { fontSize: 11 } },
                `· Usage ${ck.realUsagePages}/${ck.llmPages || ck.realUsagePages} · KV -${fmtTok(ck.kvCachePenaltyEst || 0)} · ${ck.avgBreakEvenSteps != null ? t("ck3.beSteps", { n: ck.avgBreakEvenSteps }) : ""}`) : null),
            h("div", { className: "ck2-seg", role: "tablist" },
              [["24h", "24H"], ["7d", t("sc.range7d")], ["30d", t("ck3.range30d")], ["all", t("sc.rangeAll")]].map(([k, lbl]) =>
                h("button", {
                  key: k,
                  type: "button",
                  role: "tab",
                  "aria-selected": range === k ? "true" : "false",
                  className: "ck2-seg-btn" + (range === k ? " on" : ""),
                  onClick: () => setRange(k),
                }, lbl)))),

          // 第 1 层：4 张高信息密度 Hero KPI 卡
          h("div", { className: "ck2-kpi-grid" },
            // KPI 1: 多轮真实净节约（少发 / KV 切换 + ROI 胶囊 + 2 行明细）
            h("div", { className: "ck2-kpi", onClick: () => openInspectMetric("savings") },
              h("div", { className: "ck2-kpi-top" },
                h("span", null, t("ck2.heroSaved")),
                h("div", { className: "ck2-seg sm", onClick: (e) => e.stopPropagation() },
                  h("button", { type: "button", className: "ck2-seg-btn" + (roiMode === "prompt" ? " on" : ""), onClick: () => setRoiMode("prompt") }, t("ck2.heroSavedPrompt")),
                  h("button", { type: "button", className: "ck2-seg-btn" + (roiMode === "kv" ? " on" : ""), onClick: () => setRoiMode("kv") }, t("ck2.heroSavedKv")))),
              h("div", { className: "ck2-kpi-mid" },
                h("div", { style: { display: "inline-flex", alignItems: "baseline", gap: 4 } },
                  h("span", { className: "ck2-kpi-val " + (mainNetSaved < 0 ? "neg" : "ok") }, fmtSignedTok(mainNetSaved)),
                  h("span", { className: "clv2-muted", style: { fontSize: 11.5 } }, "tok")),
                roiX != null ? h("span", { className: "clv2-pill ok ck-mono", style: { padding: "0 6px", fontSize: 11 } }, `ROI ${roiX}×`) : null),
              h("div", { className: "ck2-kpi-foot" },
                h("div", { className: "ck2-kpi-row" },
                  h("span", null, t("ck3.heroFormula")),
                  h("span", { className: "ck-mono", style: { color: "var(--cl-ink)" } }, `${fmtTok(rawReleased)} × ${t("ui.stepsUnit", { n: mt.observedAvgSteps != null ? mt.observedAvgSteps : 0 })}`)),
                h("div", { className: "ck2-kpi-row" },
                  h("span", null, mt.tailUnpaidCount > 0 ? t("ck2.heroSavedUnpaid", { n: mt.tailUnpaidCount }) : t("ck3.costPayback")),
                  h("span", { className: "ck-mono" },
                    h("span", { style: { color: "var(--cl-warn)" } }, `-${fmtTok(directCost)}`),
                    ` · ${paidCnt}/${Math.max(appliedPages, totalEvs)}`)))),

            // KPI 2: 会话健康度（警示顶边 + 双色健康条 + 快照/峰值）
            h("div", { className: "ck2-kpi" + (warnN > 0 ? " warn-top" : ""), onClick: () => openInspectMetric("health") },
              h("div", { className: "ck2-kpi-top" },
                h("span", null, t("ck3.sessHealth")),
                warnN > 0 ? h("span", { className: "clv2-pill warn", style: { padding: "0 6px", fontSize: 11 } }, t("ck3.warnCount", { n: warnN })) : h("span", { className: "clv2-pill ok", style: { padding: "0 6px", fontSize: 11 } }, t("ui.healthy"))),
              h("div", { className: "ck2-kpi-mid" },
                h("span", { className: "ck2-kpi-val" },
                  String(liveN),
                  h("span", { style: { fontSize: 13, fontWeight: 400, color: "var(--cl-ink3)", marginLeft: 5 } }, t("ck3.activeOfTotal", { n: totalN })))),
              h("div", { className: "ck2-kpi-foot", style: { gap: 6 } },
                h("div", { className: "ck2-bar lg" },
                  h("div", { className: "ck2-bar-fill", style: { width: `${(okN / Math.max(1, totalN)) * 100}%`, background: "var(--cl-ok)" } }),
                  h("div", { className: "ck2-bar-fill", style: { width: `${(warnN / Math.max(1, totalN)) * 100}%`, background: "var(--cl-warn)" } })),
                h("div", { className: "ck2-kpi-row" },
                  h("span", null, t("ck3.snapCount", { n: snapN })),
                  h("span", { className: "ck-mono", style: { color: peakP >= pressureCeiling ? "var(--cl-warn)" : "var(--cl-ink2)", fontWeight: 600 } },
                    t("ck3.peakLabel", { v: liveSum.observedCount > 0 ? Math.round(peakP * 100) + "%" : "—" }))))),

            // KPI 3: 守门可靠性
            h("div", { className: "ck2-kpi", onClick: () => openInspectMetric("gate") },
              h("div", { className: "ck2-kpi-top" },
                h("span", null, t("ck3.gateRel")),
                h("span", { className: "clv2-pill " + (hardRedlineFails === 0 ? "ok" : "crit"), style: { padding: "0 6px", fontSize: 11 } },
                  hardRedlineFails === 0 ? t("ck3.redlineZero") : t("ck3.redlineWarn", { n: hardRedlineFails }))),
              h("div", { className: "ck2-kpi-mid" },
                h("div", { style: { display: "inline-flex", alignItems: "baseline", gap: 6 } },
                  h("span", { className: "ck2-kpi-val ok" }, gatePassPct),
                  h("span", { className: "clv2-muted", style: { fontSize: 11.5 } }, t("ck3.overallPass")))),
              h("div", { className: "ck2-kpi-foot" },
                h("div", { className: "ck2-kpi-row" },
                  h("span", null, t("ck3.checksSoft")),
                  h("span", { className: "ck-mono", style: { color: "var(--cl-ink)" } }, t("ck3.checksSoftVal", { c: fmtNum(gateSum.checks || 0), h: fmtNum(gateSum.suboptimal || 0) }))),
                h("div", { className: "ck2-kpi-row" },
                  h("span", null, t("ck3.latencyLim")),
                  h("span", { className: "ck-mono", style: { color: "var(--cl-ok)" } }, t("ck3.latencyVal", { avg: gateSum.avgMs || 0, to: gateSum.timeouts || 0 }))))),

            // KPI 4: 记忆与自动召回
            h("div", { className: "ck2-kpi", onClick: () => openInspectMetric("memory") },
              h("div", { className: "ck2-kpi-top" },
                h("span", null, t("ck3.memRecall")),
                h("span", { className: "clv2-pill acc ck-mono", style: { padding: "0 6px", fontSize: 11 } }, t("ck3.citeBadge", { pct: citePct }))),
              h("div", { className: "ck2-kpi-mid" },
                h("div", { style: { display: "inline-flex", alignItems: "baseline", gap: 6 } },
                  h("span", { className: "ck2-kpi-val" }, fmtNum(memStats.active || 0)),
                  h("span", { className: "clv2-muted", style: { fontSize: 11.5 } }, t("ck3.activeMemLbl")))),
              h("div", { className: "ck2-kpi-foot" },
                h("div", { className: "ck2-kpi-row" },
                  h("span", null, t("ck3.lockedRules")),
                  h("span", { className: "ck-mono", style: { color: "var(--cl-ink)" } }, `🔒 ${t("ui.itemsCount", { n: fmtNum(memStats.locked || 0) })}`)),
                h("div", { className: "ck2-kpi-row" },
                  h("span", null, t("ck3.injCiteLbl")),
                  h("span", { className: "ck-mono", style: { color: "var(--cl-ink)" } }, t("ck3.injCiteVal", { inj: fmtNum(recallFun.injected || 0), cite: fmtNum(recallFun.cited || 0) })))))),

          // 第 2 层：严格等高双主图（左 1:1 三色分区动态象限 + 右 24H 股票级实时分时 Canvas）
          h("div", { className: "ck2-dual" },
            h(RiskQuadrantCard, {
              sessions,
              pressureCeiling,
              hardCeiling,
              snrThreshold,
              roiMode,
              selectedSid: inspect && inspect.session ? inspect.session.sessionId : "",
              onInspectSession: (sid) => openInspectSession(sid, null),
              onOpenSessionCockpit: (sid) => onSelectSid && onSelectSid(sid),
            }),
            h(TrendPulseCard, {
              range,
              timeline: data && data.timeline,
              pressureCeiling,
              refreshNonce,
            })),

          // 第 3 层：4 张机制归因微图表卡（全宽并列一行 4 列，1:1 对齐 v5 原型）
          h("div", { className: "ck2-diag-grid" },
            // 3.1 换页与瘦身归因（4 条彩色进度条）
            h("div", { className: "ck2-diag" },
              h("div", { className: "ck2-diag-hd" },
                h("span", null, t("ck3.attrTitle")),
                h("span", { className: "ck-mono clv2-muted", style: { fontSize: 11.5 } }, t("ui.timesSp", { n: totalEvs }))),
              h("div", { className: "ck2-diag-list" },
                trigRows.length === 0
                  ? h("div", { className: "clv2-muted", style: { padding: "12px 0", textAlign: "center" } }, t("ck2.heroSavedZero"))
                  : trigRows.map((tr, i) => h("div", { key: tr.key, className: "ck2-diag-item", onClick: () => openInspectMetric("savings") },
                      h("div", { className: "ck2-diag-row" },
                        h("span", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, triggerLabel(tr.key)),
                        h("span", { className: "ck-mono", style: { fontWeight: 600, color: "var(--cl-ink)", flex: "none" } }, fmtTok(tr.savedTokens))),
                      h("div", { className: "ck2-bar" },
                        h("div", { className: "ck2-bar-fill", style: { width: `${Math.max(6, Math.round((tr.savedTokens / trigMax) * 100))}%`, background: trigColors[i % trigColors.length] } }))))),
              (() => {
                const snrAfter = (data && data.snrAfterStats) || {};
                const snrDeltaStr = snrAfter.avgDelta != null ? `${snrAfter.avgDelta >= 0 ? "+" : ""}${Math.round(Number(snrAfter.avgDelta) * 100)}pp` : "—";
                const rrGlobal = Number(ck.reReadMisses) || 0;
                const kvDef = (data && data.kvDeferred) || {};
                const kvDefN = Number(kvDef.total) || 0;
                return h("div", { className: "ck2-diag-ft" },
                  h("span", null, "Delta ", h("b", { style: { color: "var(--cl-ink)" } }, `${deltaPct}%`)),
                  h("span", { title: t("ck2.snrLiftLabel") }, t("ck2.snrLiftLabel") + " ", h("b", { className: "ck-mono", style: { color: snrAfter.avgDelta != null && snrAfter.avgDelta > 0 ? "var(--cl-ok)" : "var(--cl-ink)" } }, snrDeltaStr)),
                  rrGlobal > 0 ? h("span", { style: { color: "var(--cl-warn)" } }, `⚠ ${t("sc.reReadMissPill", { n: rrGlobal })}`)
                    : kvDefN > 0 ? h("span", { style: { color: "var(--cl-acc)" }, title: t("ck3.kvGuardTip", { p: kvDef.pruner || 0, s: (kvDef.snr || 0) + (kvDef.subTurn || 0), i: kvDef.imageOffload || 0 }) }, t("ck3.kvGuard", { n: fmtNum(kvDefN) }))
                    : h("span", null, t("ui.skip"), h("b", { style: { color: "var(--cl-ink)" } }, fmtNum(ck.skipped || 0))));
              })()),

            // 3.2 守门 6 判据（逐行绿/橙圆点清单）
            h("div", { className: "ck2-diag" },
              h("div", { className: "ck2-diag-hd" },
                h("span", null, t("ck2.diagGateTitle")),
                h("span", { className: "clv2-pill " + (hardRedlineFails === 0 ? "ok" : "warn"), style: { padding: "0 6px", fontSize: 10.5 } }, hardRedlineFails === 0 ? t("ck3.zeroViol") : t("ck3.warnShort", { n: hardRedlineFails }))),
              h("div", { className: "ck2-diag-list", style: { gap: 6 } },
                critRows.map((c) => h("div", { key: c.k, className: "ck2-diag-row", style: { cursor: "pointer" }, onClick: () => openInspectMetric("gate") },
                  h("span", { style: { display: "inline-flex", alignItems: "center", gap: 6, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } },
                    h("span", { className: "clv2-dot", style: { width: 6, height: 6, background: c.fails === 0 ? "var(--cl-ok)" : "var(--cl-warn)" } }),
                    c.name),
                  h("span", { className: "ck-mono", style: { fontWeight: 600, flex: "none", color: c.fails === 0 ? "var(--cl-ok)" : "var(--cl-warn)" } },
                    c.fails === 0 ? "✓ 0" : t("ck3.hintCount", { n: c.fails }))))),
              h("div", { className: "ck2-diag-ft ck-mono" },
                h("span", null, `P95 ${gateLat.p95 || gateSum.avgMs || 0}ms`),
                h("span", { style: { color: (gateSum.timeouts || 0) === 0 ? "var(--cl-ok)" : "var(--cl-crit)" } }, t("ck3.timeoutCount", { n: gateSum.timeouts || 0 })))),

            // 3.3 自动召回转化（4 级转化漏斗进度条）
            h("div", { className: "ck2-diag" },
              h("div", { className: "ck2-diag-hd" },
                h("span", null, t("ck3.recallFunTitle")),
                h("span", { className: "ck-mono", style: { fontSize: 11.5, fontWeight: 600, color: "var(--cl-ok)" } }, t("ck3.citePct", { pct: citePct }))),
              h("div", { className: "ck2-diag-list" },
                funnelRows.map((f) => h("div", { key: f.step, className: "ck2-diag-item", onClick: () => openInspectMetric("memory") },
                  h("div", { className: "ck2-diag-row" },
                    h("span", null, f.step),
                    h("span", { className: "ck-mono", style: { fontWeight: 600, color: "var(--cl-ink)" } }, fmtNum(f.n))),
                  h("div", { className: "ck2-bar" },
                    h("div", { className: "ck2-bar-fill", style: { width: `${f.n > 0 ? Math.max(8, f.pct) : 0}%`, background: f.col } }))))),
              h("div", { className: "ck2-diag-ft" },
                h("span", null, t("ui.avgInj"), h("b", { className: "ck-mono", style: { color: "var(--cl-ink)" } }, `${recallFun.avgInjectedTokens || 0} tok`)),
                h("span", null, t("ui.skip"), h("b", { className: "ck-mono", style: { color: "var(--cl-ink)" } }, fmtNum(Math.max(0, recChecks - (recallFun.injected || 0))))))),

            // 3.4 记忆资产构成（5 语义槽位双色堆叠细条）
            h("div", { className: "ck2-diag" },
              h("div", { className: "ck2-diag-hd" },
                h("span", null, t("ck3.memCompTitle")),
                h("span", { className: "ck-mono clv2-muted", style: { fontSize: 11.5 } }, t("ui.itemsCount", { n: fmtNum(memStats.active || 0) }))),
              h("div", { className: "ck2-diag-list", style: { gap: 6 } },
                slotTotals.map((sl) => h("div", {
                  key: sl.key,
                  style: { display: "grid", gridTemplateColumns: "minmax(0, 5fr) minmax(0, 4fr) minmax(0, 3fr)", alignItems: "center", gap: 6, cursor: "pointer" },
                  onClick: () => openInspectMetric("memory"),
                },
                  h("span", { style: { display: "inline-flex", alignItems: "center", gap: 5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--cl-ink2)" } },
                    h("span", { className: "clv2-dot", style: { width: 6, height: 6, background: sl.color } }),
                    sl.label),
                  h("div", { className: "ck2-bar" },
                    h("div", { className: "ck2-bar-fill", style: { width: `${Math.min(100, (sl.locked / maxSlotTot) * 100)}%`, background: "var(--cl-warn)" } }),
                    h("div", { className: "ck2-bar-fill", style: { width: `${Math.min(100, (Math.max(0, sl.total - sl.locked) / maxSlotTot) * 100)}%`, background: sl.color, opacity: 0.8 } })),
                  h("span", { className: "ck-mono", style: { textAlign: "right", color: "var(--cl-ink)" } },
                    String(sl.total),
                    sl.locked > 0 ? h("span", { style: { color: "var(--cl-warn)", marginLeft: 2 } }, "🔒") : null)))),
              h("div", { className: "ck2-diag-ft" },
                h("span", null, t("ui.shared"), h("b", { style: { color: "var(--cl-ink)" } }, `${sharedPct}%`)),
                h("span", null, t("ui.locked"), h("b", { style: { color: "var(--cl-ink)" } }, fmtNum(memStats.locked || 0)))))),

          // 第 4 层：主会话监控清单（置底真实分页，7 列高可读表格 + 右上角同行过滤器与搜索框）
          h("div", { className: "ck2-sess-card" },
            h("div", { className: "ck2-sess-bar" },
              h("div", { className: "ck2-sess-hd" },
                h("h2", { style: { margin: 0, fontSize: 13.5, fontWeight: 600, color: "var(--cl-ink)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" } }, t("ck3.sessTableMeta", { title: t("ck2.sessTableTitle"), range: rangeLabelText(range), n: sessions.length })),
                h("div", { className: "clv2-muted ck2-sess-sub", title: t("ck3.sessSubTitle") }, t("ck3.sessSubShort"))),
              h("div", { className: "ck2-sess-tools" },
                h("div", { className: "ck2-seg sm" },
                  [
                    ["all", `${t("ck2.sessFilterAll")} (${countsByFilter.all})`],
                    ["live", `${t("ck2.sessFilterLive")} (${countsByFilter.live})`],
                    ["warn", `${t("ck2.sessFilterWarn")} (${countsByFilter.warn})`],
                    ["snap", `${t("ck2.sessFilterSnap")} (${countsByFilter.snap})`],
                  ].map(([k, l]) =>
                    h("button", { key: k, type: "button", className: "ck2-seg-btn" + (sessFilter === k ? " on" : ""), onClick: () => setSessFilter(k) }, l))),
                h("input", {
                  className: "ck2-sess-search",
                  placeholder: t("ck2.sessSearchPh"),
                  value: sessQ,
                  onChange: (e) => setSessQ(e.target.value),
                }))),

            h("div", { style: { overflowX: "auto" } },
              h("table", { className: "ck2-tbl" },
                h("thead", null,
                  h("tr", null,
                    h("th", null, t("ck3.colSess")),
                    h("th", null, t("ck3.colPress")),
                    h("th", null, t("ck3.colSnr")),
                    h("th", null, t("ck3.colNet", { range: rangeLabelText(range) })),
                    h("th", null, t("ck3.colDelta")),
                    h("th", null, t("ck3.colGateRec")),
                    h("th", { style: { textAlign: "right" } }, t("ck3.colAct")))),
                h("tbody", null,
                  pageSessions.length === 0
                    ? h("tr", null, h("td", { colSpan: 7, className: "clv2-muted", style: { textAlign: "center", padding: 22 } }, t("ck2.quadEmpty")))
                    : pageSessions.map((s) => {
                        const smt = s.multiTurn || null;
                        const netVal = smt ? (roiMode === "kv" ? smt.kvNet : smt.promptNet) : (Number(s.totalSavedTokens) || 0);
                        const pPct = s.pressureRatio != null ? Math.round(Number(s.pressureRatio) * 100) : null;
                        const pCol = pPct == null ? "var(--cl-ink3)" : pPct >= 50 ? "var(--cl-crit)" : pPct >= Math.round(pressureCeiling * 100) ? "var(--cl-warn)" : "var(--cl-ok)";
                        const snrPct = s.snr != null ? Math.round(Number(s.snr) * 100) : null;
                        const quietDefer = !s.shouldTrigger && isCockpitQuietDefer(s.snrReason);
                        const snrCol = snrPct == null ? "var(--cl-ink3)"
                          : quietDefer ? "var(--cl-acc)"
                          : snrPct < Math.round(snrThreshold * 100) ? "var(--cl-warn)"
                          : "var(--cl-ok)";
                        const isSel = inspect && inspect.session && inspect.session.sessionId === s.sessionId;
                        const warn = isWarnSess(s);
                        return h("tr", {
                          key: s.sessionId,
                          className: isSel ? "sel" : "",
                          onClick: () => openInspectSession(s.sessionId, null),
                        },
                          h("td", null,
                            h("div", { style: { display: "flex", alignItems: "flex-start", gap: 8 } },
                              h("span", {
                                className: s.stateKind === "live" ? "ck2-pdot" : "clv2-dot",
                                style: {
                                  marginTop: 5,
                                  background: s.stateKind === "live" ? pCol : "transparent",
                                  color: pCol,
                                  border: s.stateKind === "live" ? "none" : `1.5px dashed ${pCol}`,
                                },
                              }),
                              h("div", { style: { minWidth: 0 } },
                                h("div", { style: { fontWeight: 500, display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" } },
                                  h("span", { style: { maxWidth: 260, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }, title: s.title || s.sessionId }, s.title || shortSid(s.sessionId)),
                                  warn ? h("span", { className: "clv2-pill warn", style: { padding: "0 6px", fontSize: 10.5 } }, t("ui.pendingPage")) : null),
                                h("div", { className: "ck-mono clv2-muted", style: { fontSize: 11, marginTop: 2 } },
                                  `${s.model || "—"} · ${t("ui.turnsSp", { n: s.turns || 0 })} · ${fmtAgo(s.lastActivityAt || s.sampledAt)}`)))),
                          h("td", { className: "ck-mono", style: { fontWeight: 600, color: pCol } }, pPct == null ? "—" : pPct + "%"),
                          h("td", { className: "ck-mono", style: { fontWeight: 600, color: snrCol }, title: quietDefer ? snrReasonLabel(s.snrReason) : undefined }, snrPct == null ? "—" : snrPct + "%"),
                          h("td", null,
                            (smt || netVal !== 0)
                              ? h("div", null,
                                  h("div", { className: "ck-mono", style: { fontWeight: 600, color: netVal >= 0 ? "var(--cl-ok)" : "var(--cl-crit)" } }, fmtSignedTok(netVal)),
                                  h("div", { className: "clv2-muted", style: { fontSize: 11 } },
                                    netVal <= 0 ? t("ck3.unpaid") : (smt && smt.avgSteps != null ? t("ui.stepsAvg", { n: smt.avgSteps }) : t("ck3.freed"))))
                              : h("span", { className: "ck-mono clv2-muted" }, "—")),
                          h("td", { className: "ck-mono clv2-muted" }, (s.totalSavedTokens || 0) > 0 ? fmtTok(s.totalSavedTokens) : "—"),
                          h("td", { className: "ck-mono", style: { fontSize: 11.5 } },
                            h("span", { style: { color: "var(--cl-ok)" } }, s.gatePassRate != null ? fmtPct(s.gatePassRate, 1) : "—"),
                            t("ck3.citeTiny", { c: s.recallCited || 0, i: s.recallInjected || 0 })),
                          h("td", { style: { textAlign: "right" }, onClick: (e) => e.stopPropagation() },
                            h("button", {
                              type: "button",
                              className: "clv2-btn sm pri",
                              onClick: () => onSelectSid && onSelectSid(s.sessionId),
                            }, t("ck3.openCockpit"))));
                      })))),

            h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap", paddingTop: 8, borderTop: "1px solid var(--cl-line)", fontSize: 12, color: "var(--cl-ink3)" } },
              h("div", { style: { display: "inline-flex", alignItems: "center", gap: 8 } },
                h("span", { className: "ck-mono" }, t("ck3.pageSummary", { from: filteredSessions.length ? pageStart + 1 : 0, to: Math.min(filteredSessions.length, pageStart + sessPageSize), total: filteredSessions.length })),
                h("div", { className: "ck2-seg sm" },
                  [5, 10, 20].map((sz) => h("button", {
                    key: sz,
                    type: "button",
                    className: "ck2-seg-btn" + (sessPageSize === sz ? " on" : ""),
                    onClick: () => setSessPageSize(sz),
                  }, t("ui.itemsCount", { n: sz }))))),
              h("div", { style: { display: "inline-flex", alignItems: "center", gap: 6 } },
                h("button", { type: "button", className: "clv2-btn sm", disabled: safePage <= 1, onClick: () => setSessPage(safePage - 1) }, t("ck3.prevPage")),
                h("span", { className: "ck-mono", style: { padding: "0 4px" } }, `${safePage}/${totalPages}`),
                h("button", { type: "button", className: "clv2-btn sm", disabled: safePage >= totalPages, onClick: () => setSessPage(safePage + 1) }, t("ck3.nextPage")))))),

        // 拖拽分界线（含中央抓手） + 右侧可调宽分栏（默认展示紧凑卡片式全局运作记录）
        asideOpen ? h("div", {
          className: "ck2-splitter",
          title: t("wb2.asideDragTip"),
          onPointerDown: onStartDrag,
          onDoubleClick: resetAsideWidth,
        }, h("div", { className: "ck2-grip" })) : null,
        asideOpen ? h("aside", { className: "ck2-aside" },
          h("div", { className: "ck2-aside-hd" },
            h("div", { className: "ck2-seg sm", role: "tablist" },
              h("button", {
                type: "button", role: "tab", "aria-selected": asideTab === "log" ? "true" : "false",
                className: "ck2-seg-btn" + (asideTab === "log" ? " on" : ""),
                onClick: () => setAsideTab("log"),
              }, h(Icon, { name: "list", size: 12 }), " " + t("wb2.asideLog")),
              h("button", {
                type: "button", role: "tab", "aria-selected": asideTab === "inspect" ? "true" : "false",
                className: "ck2-seg-btn" + (asideTab === "inspect" ? " on" : ""),
                onClick: () => setAsideTab("inspect"),
              }, h(Icon, { name: "search", size: 12 }), " " + t("wb2.asideInspect"))),
            h("div", { style: { display: "inline-flex", alignItems: "center", gap: 5 } },
              h(IconBtn, { icon: "close", sm: true, title: t("wb2.sidebarToggleTip"), onClick: () => onToggleAside && onToggleAside(false) }))),
          h("div", { className: "ck2-aside-bd" },
            asideTab === "log"
              ? h(TimelineView, {
                  compact: true,
                  lockSession: false,
                  externalRange: "all",
                  onNotify,
                  onSelectSession: (sid) => openInspectSession(sid, null),
                })
              : h(AsideInspectorPane, {
                  inspect,
                  data,
                  roiMode,
                  range,
                  onInspectSession: (sid, backMetric) => openInspectSession(sid, backMetric),
                  onBackToMetric: (mk) => openInspectMetric(mk),
                  onOpenSessionCockpit: (sid) => onSelectSid && onSelectSid(sid),
                  openSession,
                  openSessionSidebar,
                })),
          asideTab === "log" ? h("div", { className: "ck2-aside-ft" },
            h("span", null, t("ck3.dragResize")),
            h("span", { className: "ck-mono" }, t("sc.rangeAll"))) : null) : null);
    }
