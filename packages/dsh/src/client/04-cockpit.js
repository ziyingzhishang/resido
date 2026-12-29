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
    function RiskQuadrantCard(props) {
      const {
        sessions, pressureCeiling = CLIENT_FALLBACKS.softCeiling, snrThreshold = CLIENT_FALLBACKS.snrThreshold,
        hardCeiling = CLIENT_FALLBACKS.hardCeiling,
        selectedSid = "", roiMode = "prompt", onInspectSession, onOpenSessionCockpit,
      } = props;
      const plotRef = useRef(null);
      const plotW = useContainerWidth(plotRef, 480);
      const [hoverItem, setHoverItem] = useState(null);
      const H = 240;
      const padL = 40, padR = 14, padT = 14, padB = 24;
      const innerW = Math.max(120, plotW - padL - padR);
      const innerH = H - padT - padB;

      const observed = useMemo(() => {
        return (sessions || []).filter((s) => s && (s.stateKind === "live" || s.stateKind === "snapshot") && s.pressureRatio != null);
      }, [sessions]);

      const liveItems = useMemo(() => observed.filter((s) => s.stateKind === "live"), [observed]);
      const snapItems = useMemo(() => observed.filter((s) => s.stateKind !== "live"), [observed]);

      const maxP = useMemo(() => {
        const peak = observed.reduce((m, s) => Math.max(m, Number(s.pressureRatio) || 0), 0);
        return Math.max(0.60, Math.min(1.0, Math.ceil(Math.max(peak, pressureCeiling + 0.12) * 10) / 10));
      }, [observed, pressureCeiling]);

      const xOf = (p) => padL + clampNum((Number(p) || 0) / maxP, 0, 1) * innerW;
      const yOf = (snr) => {
        const v = snr != null && Number.isFinite(Number(snr)) ? clampNum(Number(snr), 0, 1) : 0.55;
        return padT + (1 - v) * innerH;
      };

      const softX = xOf(pressureCeiling);
      const wallX = xOf(Math.min(maxP, hardCeiling));
      const snrY = yOf(snrThreshold);
      const xTicks = plotW < 360 ? [0, 0.2, 0.4, 0.6] : [0, 0.15, 0.30, 0.45, 0.60];

      const livePlaced = useMemo(() => {
        const raw = liveItems.map((s) => ({
          s,
          x: xOf(s.pressureRatio),
          y: yOf(s.snr),
          lbl: shortTitle(s, plotW < 390 ? 7 : 10),
        })).sort((a, b) => a.y - b.y);
        const usedY = [];
        return raw.map((it) => {
          let ly = it.y + 4;
          for (const prev of usedY) {
            if (Math.abs(prev - ly) < 15) ly = prev - 15;
          }
          ly = clampNum(ly, padT + 12, padT + innerH - 6);
          usedY.push(ly);
          const rightSide = it.x > plotW - 138;
          return { ...it, lx: rightSide ? it.x - 12 : it.x + 12, ly, anchor: rightSide ? "end" : "start" };
        });
      }, [liveItems, plotW, innerW, maxP]);

      const hasLargeWin = useMemo(() => observed.some((s) => Number(s.contextWindow) > 200000), [observed]);
      const quietX = hasLargeWin ? xOf(Math.min(maxP, 0.18)) : padL;
      const isWarnSess = (s) => isCockpitWarnSession(s, pressureCeiling, snrThreshold);
      const netOf = (s) => s.multiTurn ? (roiMode === "kv" ? s.multiTurn.kvNet : s.multiTurn.promptNet) : (Number(s.totalSavedTokens) || 0);

      return h("div", { className: "ck2-chart-card" },
        h("div", { className: "ck2-chart-hd" },
          h("div", { style: { display: "inline-flex", alignItems: "center", gap: 7, minWidth: 0 } },
            h("span", { className: "ck2-chart-t" }, t("ck2.quadTitle")),
            h("span", { className: "clv2-pill ck-mono", style: { padding: "0 7px", fontSize: 11 } }, `${liveItems.length} ${t("ck2.sessFilterLive")} / ${(sessions || []).length}`)),
          h("span", { className: "clv2-muted", style: { fontSize: 11.5, flex: "none" } }, `${t("sc.kpiPressure")} × SNR`)),
        h("div", { className: "ck2-chart-plot", ref: plotRef, onMouseLeave: () => setHoverItem(null) },
          observed.length === 0
            ? h("div", { style: { height: "100%", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 12, color: "var(--cl-ink3)" } }, t("ck2.quadEmpty"))
            : h("svg", { width: "100%", height: H, viewBox: `0 0 ${plotW} ${H}`, style: { display: "block" } },
                // 三大语义分区底色（左上绿健康区 · 左下橙低 SNR 区 · 右侧红 50% 墙 · 大窗 <18% 低水位静默带）
                h("rect", { x: padL, y: padT, width: Math.max(0, softX - padL), height: Math.max(0, snrY - padT), fill: "var(--cl-ok)", fillOpacity: 0.06 }),
                h("rect", { x: padL, y: snrY, width: Math.max(0, wallX - padL), height: Math.max(0, H - padB - snrY), fill: "var(--cl-warn)", fillOpacity: 0.07 }),
                hasLargeWin && quietX > padL + 4
                  ? h("rect", { x: padL, y: snrY, width: Math.max(0, quietX - padL), height: Math.max(0, H - padB - snrY), fill: "var(--cl-acc)", fillOpacity: 0.09 })
                  : null,
                h("rect", { x: wallX, y: padT, width: Math.max(0, plotW - padR - wallX), height: innerH, fill: "var(--cl-crit)", fillOpacity: 0.08 }),

                // Y / X 网格与 11.5px 真实像素刻度
                [0, 0.25, 0.5, 0.75, 1].map((v) => h("g", { key: "gy-" + v },
                  h("line", { x1: padL, x2: plotW - padR, y1: yOf(v), y2: yOf(v), stroke: "var(--cl-line)" }),
                  h("text", { x: padL - 7, y: yOf(v) + 4, fontSize: 11.5, fill: "var(--cl-ink3)", textAnchor: "end", fontFamily: "var(--cl-mono)" }, Math.round(v * 100) + "%"))),
                xTicks.filter((p) => p <= maxP + 0.01).map((p) => h("g", { key: "gx-" + p },
                  h("line", { x1: xOf(p), x2: xOf(p), y1: padT, y2: H - padB, stroke: "var(--cl-line)" }),
                  h("text", { x: xOf(p), y: H - 6, fontSize: 11.5, fill: "var(--cl-ink3)", textAnchor: "middle", fontFamily: "var(--cl-mono)" }, Math.round(p * 100) + "%"))),

                // 动态阈值虚线
                hasLargeWin && quietX > padL + 4
                  ? h("line", { x1: quietX, x2: quietX, y1: snrY, y2: H - padB, stroke: "var(--cl-acc)", strokeDasharray: "3 3", strokeWidth: 1.1, opacity: 0.75 })
                  : null,
                h("line", { x1: softX, x2: softX, y1: padT, y2: H - padB, stroke: "var(--cl-warn)", strokeDasharray: "4 3", strokeWidth: 1.3 }),
                wallX <= plotW - padR - 2 ? h("line", { x1: wallX, x2: wallX, y1: padT, y2: H - padB, stroke: "var(--cl-crit)", strokeDasharray: "4 3", strokeWidth: 1.3 }) : null,
                h("line", { x1: padL, x2: plotW - padR, y1: snrY, y2: snrY, stroke: "var(--cl-warn)", strokeDasharray: "4 3", strokeWidth: 1.3 }),

                // 分区清晰文字标注
                h("text", { x: padL + 7, y: padT + 15, fontSize: 11.5, fontWeight: 600, fill: "var(--cl-ok)" }, t("ck2.quadSafeZone")),
                hasLargeWin && quietX > padL + 58
                  ? h("text", { x: padL + 7, y: H - padB - 7, fontSize: 10.5, fontWeight: 600, fill: "var(--cl-acc)" }, t("ck2.quadQuietZone"))
                  : h("text", { x: padL + 7, y: H - padB - 7, fontSize: 11.5, fontWeight: 600, fill: "var(--cl-warn)" }, t("ck2.quadLowSnr")),
                hasLargeWin && quietX > padL + 58 && wallX > quietX + 68
                  ? h("text", { x: quietX + 6, y: H - padB - 7, fontSize: 11, fontWeight: 600, fill: "var(--cl-warn)" }, t("ck2.quadLowSnr"))
                  : null,
                h("text", { x: plotW - padR - 4, y: padT + 15, fontSize: 11.5, fontWeight: 600, fill: "var(--cl-crit)", textAnchor: "end" }, t("ck2.quadWall50")),

                // 非活跃历史快照：极简淡点 + 11px 隐形热区
                snapItems.map((s) => {
                  const cx = xOf(s.pressureRatio), cy = yOf(s.snr);
                  const isSel = selectedSid === s.sessionId;
                  return h("g", {
                    key: "snap-" + s.sessionId,
                    style: { cursor: "pointer" },
                    onMouseEnter: () => setHoverItem({ s, x: cx, y: cy }),
                    onClick: () => onInspectSession && onInspectSession(s.sessionId),
                    onDoubleClick: () => onOpenSessionCockpit && onOpenSessionCockpit(s.sessionId),
                  },
                    h("circle", { cx, cy, r: 11, fill: "transparent" }),
                    h("circle", {
                      className: "ck2-bg-dot",
                      cx, cy,
                      r: isSel ? 5.8 : 4.2,
                      fill: isSel ? "var(--cl-acc)" : "var(--cl-ink3)",
                      opacity: isSel ? 0.95 : 0.40,
                      stroke: isSel ? "var(--cl-card)" : "none",
                      strokeWidth: isSel ? 1.5 : 0,
                    }));
                }),

                // 活跃会话：三层同心脉动高亮 + 常驻 12px 清晰短名
                livePlaced.map(({ s, x, y, lx, ly, anchor, lbl }) => {
                  const col = isWarnSess(s) ? "var(--cl-warn)" : "var(--cl-ok)";
                  return h("g", {
                    key: "live-" + s.sessionId,
                    style: { cursor: "pointer" },
                    onMouseEnter: () => setHoverItem({ s, x, y }),
                    onClick: () => onInspectSession && onInspectSession(s.sessionId),
                    onDoubleClick: () => onOpenSessionCockpit && onOpenSessionCockpit(s.sessionId),
                  },
                    h("circle", { cx: x, cy: y, r: 10, fill: "none", stroke: col, strokeWidth: 1.8, className: "ck2-pulse-ring" }),
                    h("circle", { cx: x, cy: y, r: 8, fill: col, fillOpacity: 0.28, stroke: col, strokeWidth: 2.1 }),
                    h("circle", { cx: x, cy: y, r: 3.1, fill: col }),
                    h("text", { x: lx, y: ly, fontSize: 12, fontWeight: 600, fill: "var(--cl-ink)", textAnchor: anchor }, lbl));
                })),

          hoverItem ? (() => {
            const hs = hoverItem.s;
            const nv = netOf(hs);
            return h("div", {
              className: "ck2-quad-tip",
              style: {
                left: clampNum(hoverItem.x + 14, 8, Math.max(8, plotW - 264)),
                top: clampNum(hoverItem.y - 68, 4, H - 118),
              },
            },
              h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, paddingBottom: 6, borderBottom: "1px solid var(--cl-line)" } },
                h("strong", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, hs.title || shortSid(hs.sessionId)),
                h("span", { className: "clv2-pill " + (hs.stateKind === "live" ? "ok" : ""), style: { padding: "0 6px", fontSize: 10.5 } }, hs.stateKind === "live" ? t("ck2.quadStateLive") : t("ck2.quadStateSnap"))),
              h("div", { style: { marginTop: 6, display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5 } },
                h("div", { className: "ck2-kpi-row" },
                  h("span", { className: "clv2-muted" }, t("sc.kpiPressure")),
                  h("strong", { className: "ck-mono" },
                    fmtPct(hs.pressureRatio, 1) + (hs.pressureTokens ? ` (${fmtTok(hs.pressureTokens)})` : ""))),
                h("div", { className: "ck2-kpi-row" }, h("span", { className: "clv2-muted" }, t("sc.kpiSnr")), h("strong", { className: "ck-mono" }, hs.snr != null ? fmtPct(hs.snr, 0) : "—")),
                hs.cacheHitRatio != null
                  ? h("div", { className: "ck2-kpi-row" },
                      h("span", { className: "clv2-muted" }, "KV Cache"),
                      h("strong", { className: "ck-mono", style: { color: "var(--cl-acc)" } }, t("sc.kvHitShort", { pct: Math.round(Number(hs.cacheHitRatio) * 100) })))
                  : null,
                h("div", { className: "ck2-kpi-row" }, h("span", { className: "clv2-muted" }, t("ck2.sessColSaved")), h("strong", { className: "ck-mono", style: { color: nv < 0 ? "var(--cl-warn)" : "var(--cl-ok)" } }, fmtSignedTok(nv) + " tok"))),
              h("div", { style: { marginTop: 6, paddingTop: 5, borderTop: "1px solid var(--cl-line)", fontSize: 10.5, color: "var(--cl-ink3)" } },
                t("ck2.quadTipHint")));
          })() : null),

        h("div", { className: "ck2-chart-ft" },
          h("span", { style: { display: "inline-flex", alignItems: "center", gap: 12 } },
            h("span", { style: { display: "inline-flex", alignItems: "center", gap: 5 } },
              h("span", { className: "ck2-pdot", style: { background: "var(--cl-ok)", color: "var(--cl-ok)", width: 6, height: 6 } }),
              t("ck2.quadLiveLegend", { n: liveItems.length })),
            h("span", { style: { display: "inline-flex", alignItems: "center", gap: 5 } },
              h("span", { style: { width: 6, height: 6, borderRadius: "999px", background: "var(--cl-ink3)", opacity: 0.45, display: "inline-block" } }),
              t("ck2.quadSnapLegend", { n: snapItems.length }))),
          h("span", { className: "ck-mono", style: { flex: "none" } }, t("ck2.quadFooterCap", { pct: Math.round(pressureCeiling * 100) }))));
    }

    /** 右主图：8H 视口 × 24H 横向可滚动细粒度堆叠柱状图 ⇄ 7天/30天/全部汇总图（图例置卡片右下角） */
    function TrendPulseCard(props) {
      const { range, timeline, pressureCeiling = CLIENT_FALLBACKS.softCeiling, refreshNonce = 0 } = props;
      const plotRef = useRef(null);
      const scrollPaneRef = useRef(null);
      const mainCanvasRef = useRef(null);
      const axisCanvasRef = useRef(null);
      const histCanvasRef = useRef(null);
      const plotW = useContainerWidth(plotRef, 520);
      const docVisible = useDocumentVisible();
      const [metric, setMetric] = useState("saved"); // "saved" | "pressure"
      const [paused, setPaused] = useState(false);
      const [tickerTxt, setTickerTxt] = useState("");
      const [visWindowTxt, setVisWindowTxt] = useState("");
      const [atLiveEdge, setAtLiveEdge] = useState(true);
      const [grabbing, setGrabbing] = useState(false);
      const hoverXRef = useRef(null);
      const bucketsRef = useRef([]);
      const timelineRef = useRef(timeline);
      timelineRef.current = timeline;
      const hasServerBucketsRef = useRef(false);
      const atLiveEdgeRef = useRef(true);
      const initializedScrollRef = useRef(false);
      const dragRef = useRef(null);
      const isLiveRange = range === "24h";
      const viewportW = Math.max(200, plotW - 58);
      const canvasCssW = calcStacked24hWidth(viewportW, bucketsRef.current.length || 144);

      const fmtClockHm = (ms) => {
        const d = new Date(Number(ms) || 0), p = (x) => String(x).padStart(2, "0");
        return `${p(d.getHours())}:${p(d.getMinutes())}`;
      };

      const syncVisibleWindowLabel = useCallback(() => {
        const bs = bucketsRef.current;
        const pane = scrollPaneRef.current;
        if (!bs.length) { setVisWindowTxt(""); return; }
        const origin = Number(bs[0].startMs) || 0;
        const end = Number(bs[bs.length - 1].endMs) || origin;
        const span = Math.max(1, end - origin);
        if (!pane || !pane.scrollWidth || pane.scrollWidth <= pane.clientWidth) {
          const s8 = Math.max(origin, end - 8 * 3600 * 1000);
          setVisWindowTxt(`${fmtClockHm(s8)} – ${fmtClockHm(end)}`);
          return;
        }
        const maxScroll = Math.max(1, pane.scrollWidth - pane.clientWidth);
        const fStart = clampNum(pane.scrollLeft / pane.scrollWidth, 0, 1);
        const fEnd = clampNum((pane.scrollLeft + pane.clientWidth) / pane.scrollWidth, 0, 1);
        const nearRight = (maxScroll - pane.scrollLeft) <= 18;
        atLiveEdgeRef.current = nearRight;
        setAtLiveEdge(nearRight);
        setVisWindowTxt(`${fmtClockHm(origin + fStart * span)} – ${nearRight ? t("ck2.trendLiveBadge") : fmtClockHm(origin + fEnd * span)}`);
      }, []);

      const updateTicker = useCallback(() => {
        const bs = bucketsRef.current;
        if (!bs.length) { setTickerTxt(""); return; }
        const last8h = bs.slice(-48);
        if (metric === "pressure") {
          const ps = last8h.map((b) => (Number(b.maxPressure) || 0) * 100).filter((v) => v > 0);
          if (!ps.length) { setTickerTxt("—"); return; }
          const cur = ps[ps.length - 1];
          const hi = Math.max(...ps);
          setTickerTxt(`${cur.toFixed(1)}% · ${t("ui.peakShort", { v: hi.toFixed(1) })}`);
        } else {
          const sum8 = last8h.reduce((acc, b) => acc + (Number(b.pageTok) || 0) + (Number(b.pruneTok) || 0), 0);
          const sum24 = bs.reduce((acc, b) => acc + (Number(b.pageTok) || 0) + (Number(b.pruneTok) || 0), 0);
          setTickerTxt(`8H ${fmtTok(sum8)} · 24H ${fmtTok(sum24)}`);
        }
      }, [metric]);

      const scrollToLiveEnd = useCallback(() => {
        const pane = scrollPaneRef.current;
        if (!pane) return;
        const maxScroll = Math.max(0, pane.scrollWidth - pane.clientWidth);
        pane.scrollLeft = maxScroll;
        atLiveEdgeRef.current = true;
        setAtLiveEdge(true);
        syncVisibleWindowLabel();
      }, [syncVisibleWindowLabel]);

      const redraw = useCallback(() => {
        if (isLiveRange) {
          const cv = mainCanvasRef.current;
          if (!cv) return;
          const res = renderLiveStacked24hCanvas(cv, axisCanvasRef.current, {
            buckets: bucketsRef.current,
            metric,
            viewportW,
            height: 228,
            hoverX: hoverXRef.current,
            pressureCeiling,
            liveLabel: t("ck2.trendLiveBadge"),
            emptyLabel: t("ck2.trendNoData"),
          });
          if (!initializedScrollRef.current && bucketsRef.current.length && scrollPaneRef.current) {
            initializedScrollRef.current = true;
            const pane = scrollPaneRef.current;
            pane.scrollLeft = Math.max(0, (res ? res.totalW : pane.scrollWidth) - pane.clientWidth);
            atLiveEdgeRef.current = true;
          } else if (atLiveEdgeRef.current && scrollPaneRef.current) {
            const pane = scrollPaneRef.current;
            pane.scrollLeft = Math.max(0, pane.scrollWidth - pane.clientWidth);
          }
          syncVisibleWindowLabel();
        } else {
          const cv = histCanvasRef.current;
          if (!cv) return;
          renderTrendBarsCanvas(cv, {
            buckets: (timeline && timeline.buckets) || [],
            range,
            granularity: timeline && timeline.granularity,
            width: plotW,
            height: 240,
            hoverX: hoverXRef.current,
            emptyLabel: t("ck2.trendNoData"),
          });
        }
      }, [isLiveRange, metric, viewportW, plotW, pressureCeiling, timeline, range, syncVisibleWindowLabel]);

      const redrawRef = useRef(redraw);
      redrawRef.current = redraw;
      const updateTickerRef = useRef(updateTicker);
      updateTickerRef.current = updateTicker;

      // 首屏无闪烁：在 /live-pulse 尚未返回或旧后端无 buckets24h 时，先用 cockpit timeline 铺满 24H 网格
      useEffect(() => {
        if (!isLiveRange || hasServerBucketsRef.current) return;
        const tb = timeline && timeline.buckets;
        if (Array.isArray(tb) && tb.length) {
          bucketsRef.current = synthesize24hBucketsFallback(tb, [], Date.now());
          updateTickerRef.current();
          redrawRef.current();
        }
      }, [isLiveRange, timeline]);

      useEffect(() => {
        if (!isLiveRange) {
          initializedScrollRef.current = false;
          atLiveEdgeRef.current = true;
        }
      }, [isLiveRange]);

      // 3s 轻量轮询与画布重绘完全解耦：首次全量拉取后改传增量 sinceTs，避免后端每次同步重扫全部活会话
      const lastPulseTsRef = useRef(0);
      const fallbackGlobalPtsRef = useRef([]);
      useEffect(() => {
        if (!isLiveRange || paused || !docVisible) return;
        let cancelled = false;
        let ac = null;
        lastPulseTsRef.current = 0;
        fallbackGlobalPtsRef.current = [];
        const pull = async (initial) => {
          if (cancelled) return;
          if (!initial && (paused || !docVisible)) return;
          if (ac) { try { ac.abort(); } catch {} }
          ac = typeof AbortController === "function" ? new AbortController() : null;
          try {
            const since = initial ? 0 : (lastPulseTsRef.current || 0);
            const j = await apiJson("/api/resido/v2/live-pulse?windowHours=24&buckets=24h&sinceTs=" + since, ac ? { signal: ac.signal } : undefined);
            if (cancelled || !j || j.ok === false) return;
            if (Number(j.serverTs) > 0) lastPulseTsRef.current = Number(j.serverTs);
            else lastPulseTsRef.current = Date.now();
            const srvList = (j.buckets24h && Array.isArray(j.buckets24h.buckets)) ? j.buckets24h.buckets : [];
            if (srvList.length) {
              hasServerBucketsRef.current = true;
              bucketsRef.current = srvList;
            } else {
              const inc = Array.isArray(j.globalPoints) ? j.globalPoints : [];
              fallbackGlobalPtsRef.current = initial ? inc.slice(-288) : fallbackGlobalPtsRef.current.concat(inc).slice(-288);
              const tb = timelineRef.current && timelineRef.current.buckets;
              bucketsRef.current = synthesize24hBucketsFallback(tb, fallbackGlobalPtsRef.current, Date.now());
            }
            updateTickerRef.current();
            redrawRef.current();
          } catch { /* fail-soft */ }
        };
        pull(true);
        const iv = setInterval(() => pull(false), 3000);
        return () => {
          cancelled = true;
          clearInterval(iv);
          if (ac) { try { ac.abort(); } catch {} }
        };
      }, [isLiveRange, paused, docVisible, refreshNonce]);

      useEffect(() => { updateTicker(); redraw(); }, [updateTicker, redraw]);

      const hoverRafRef = useRef(0);
      const scheduleHoverRedraw = useCallback(() => {
        if (hoverRafRef.current) return;
        const raf = typeof requestAnimationFrame === "function"
          ? requestAnimationFrame
          : (fn) => setTimeout(fn, 16);
        hoverRafRef.current = raf(() => {
          hoverRafRef.current = 0;
          redrawRef.current();
        });
      }, []);
      useEffect(() => () => {
        if (hoverRafRef.current) {
          try {
            if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(hoverRafRef.current);
            else clearTimeout(hoverRafRef.current);
          } catch {}
          hoverRafRef.current = 0;
        }
      }, []);

      const onPanePointerDown = (e) => {
        if (!scrollPaneRef.current) return;
        dragRef.current = { startX: e.clientX, startScroll: scrollPaneRef.current.scrollLeft };
        setGrabbing(true);
      };
      const onPanePointerMove = (e) => {
        if (dragRef.current && scrollPaneRef.current) {
          const dx = e.clientX - dragRef.current.startX;
          scrollPaneRef.current.scrollLeft = dragRef.current.startScroll - dx;
          syncVisibleWindowLabel();
          return;
        }
        try {
          const cv = mainCanvasRef.current;
          if (!cv) return;
          const rect = cv.getBoundingClientRect();
          hoverXRef.current = e.clientX - rect.left;
          scheduleHoverRedraw();
        } catch { /* ignore */ }
      };
      const onPanePointerUp = () => {
        if (dragRef.current) {
          dragRef.current = null;
          setGrabbing(false);
        }
      };
      const onPaneLeave = () => {
        onPanePointerUp();
        hoverXRef.current = null;
        scheduleHoverRedraw();
      };
      const onHistMove = (e) => {
        try {
          const rect = e.currentTarget.getBoundingClientRect();
          hoverXRef.current = e.clientX - rect.left;
          scheduleHoverRedraw();
        } catch { /* ignore */ }
      };
      const onHistLeave = () => { hoverXRef.current = null; scheduleHoverRedraw(); };

      const liveActive = isLiveRange && !paused && docVisible;

      const legendItems = isLiveRange
        ? (metric === "saved"
            ? [
                { col: "var(--cl-ok)", label: t("ui.page") },
                { col: "#06b6d4", label: t("ui.prune") },
                { col: "#8b5cf6", label: t("ui.recall") },
                { col: "var(--cl-ink3)", label: t("ui.turnsLbl"), dim: true },
              ]
            : [
                { col: "var(--cl-ok)", label: t("ui.healthy") },
                { col: "var(--cl-warn)", label: t("ui.nearThresh") },
                { col: "var(--cl-crit)", label: t("ui.highPressure") },
                { col: "var(--cl-warn)", label: t("ui.softCeilLbl"), dash: true },
              ])
        : [
            { col: "var(--cl-ok)", label: t("sc.billActPage") },
            { col: "#06b6d4", label: t("sc.billActPrune") },
          ];

      return h("div", { className: "ck2-chart-card" },
        h("div", { className: "ck2-chart-hd" },
          h("div", { style: { display: "inline-flex", alignItems: "center", gap: 7, minWidth: 0 } },
            isLiveRange ? h("span", {
              className: liveActive ? "ck2-pdot" : "clv2-dot",
              style: { background: liveActive ? "var(--cl-ok)" : "var(--cl-ink3)", color: liveActive ? "var(--cl-ok)" : "var(--cl-ink3)" },
            }) : null,
            h("span", { className: "ck2-chart-t" }, isLiveRange ? t("ck2.trendLiveTitle") : t("ck2.trendHistTitle", { range: rangeLabelText(range) })),
            isLiveRange && tickerTxt
              ? h("span", { className: "ck-mono", style: { fontSize: 11.5, fontWeight: 600, color: metric === "saved" ? "var(--cl-ok)" : "var(--cl-acc)", flex: "none" } }, tickerTxt)
              : (!isLiveRange && timeline && timeline.unit
                  ? h("span", { className: "clv2-pill acc ck-mono", style: { padding: "0 6px", fontSize: 11 } }, timeline.unit)
                  : null)),
          h("div", { style: { display: "inline-flex", alignItems: "center", gap: 5, flex: "none" } },
            isLiveRange ? h("div", { className: "ck2-seg sm" },
              h("button", { type: "button", className: "ck2-seg-btn" + (metric === "saved" ? " on" : ""), onClick: () => setMetric("saved") }, t("ck2.trendMetricNet")),
              h("button", { type: "button", className: "ck2-seg-btn" + (metric === "pressure" ? " on" : ""), onClick: () => setMetric("pressure") }, t("ck2.trendMetricPressure"))) : null,
            isLiveRange ? h(IconBtn, {
              icon: paused ? "play" : "pause",
              sm: true,
              title: paused ? t("ck2.trendResumeTip") : t("ck2.trendPauseTip"),
              active: paused,
              onClick: () => setPaused((v) => !v),
            }) : null)),
        h("div", { className: "ck2-chart-plot", ref: plotRef },
          isLiveRange
            ? h("div", { className: "ck2-scroll-chart" },
                h("div", {
                  ref: scrollPaneRef,
                  className: "ck2-scroll-pane" + (grabbing ? " grabbing" : ""),
                  onScroll: syncVisibleWindowLabel,
                  onPointerDown: onPanePointerDown,
                  onPointerMove: onPanePointerMove,
                  onPointerUp: onPanePointerUp,
                  onPointerLeave: onPaneLeave,
                },
                  h("canvas", {
                    ref: mainCanvasRef,
                    style: { width: canvasCssW + "px", height: "228px", display: "block" },
                  })),
                h("div", { className: "ck2-scroll-axis" },
                  h("canvas", { ref: axisCanvasRef, style: { width: "58px", height: "228px", display: "block" } })))
            : h("div", { style: { width: "100%", height: "240px" }, onMouseMove: onHistMove, onMouseLeave: onHistLeave },
                h("canvas", { ref: histCanvasRef, style: { width: "100%", height: "240px", display: "block", cursor: "crosshair" } }))),
        h("div", { className: "ck2-chart-ft" },
          h("div", { style: { display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 } },
            isLiveRange && visWindowTxt
              ? h("span", { className: "ck-mono", style: { fontSize: 11, color: "var(--cl-ink3)" } }, `${visWindowTxt} · ⇄ 24H`)
              : null,
            isLiveRange && !atLiveEdge
              ? h("button", { type: "button", className: "clv2-btn sm", style: { padding: "0 6px", fontSize: 10.5 }, onClick: scrollToLiveEnd }, t("ui.backToLive"))
              : null),
          h("div", { className: "ck2-legend" },
            legendItems.map((it) => h("span", { key: it.label, className: "ck2-leg-item" },
              it.dash
                ? h("span", { className: "ck2-leg-dash", style: { borderTopColor: it.col } })
                : h("span", { className: "ck2-leg-sw", style: { background: it.col, opacity: it.dim ? 0.45 : 1 } }),
              h("span", null, it.label))))));
    }

    /** 右侧栏「检视」Tab：支持 KPI 指标排名下钻（含返回链 + ROI 公式）与会话速览（含活跃记忆预览 + 底部固定全宽展开主按钮） */
    function AsideInspectorPane(props) {
      const {
        inspect, data, roiMode, range, onInspectSession, onBackToMetric,
        onOpenSessionCockpit, openSession, openSessionSidebar,
      } = props;
      const [peekMems, setPeekMems] = useState([]);
      const [peekLoading, setPeekLoading] = useState(false);

      const peekSid = (inspect && inspect.kind === "session" && inspect.session && inspect.session.sessionId) || "";

      useEffect(() => {
        if (!peekSid) { setPeekMems([]); return; }
        let cancelled = false;
        setPeekLoading(true);
        apiJson("/api/resido/v2/workspace?sessionId=" + encodeURIComponent(peekSid))
          .then((j) => { if (!cancelled) setPeekMems(Array.isArray(j.memories) ? j.memories.slice(0, 5) : []); })
          .catch(() => { if (!cancelled) setPeekMems([]); })
          .finally(() => { if (!cancelled) setPeekLoading(false); });
        return () => { cancelled = true; };
      }, [peekSid]);

      const ck = (data && data.checkpoints) || {};
      const mt = (data && data.multiTurn) || ck.multiTurn || {};
      const sessions = (data && data.sessions) || [];

      if (inspect && inspect.kind === "session" && inspect.session) {
        const s = inspect.session;
        const smt = s.multiTurn || null;
        const netTok = smt ? (roiMode === "kv" ? smt.kvNet : smt.promptNet) : (Number(s.totalSavedTokens) || 0);
        return h("div", { style: { display: "flex", flexDirection: "column", height: "100%", minHeight: 0 } },
          h("div", { style: { flex: "none", paddingBottom: 10, borderBottom: "1px solid var(--cl-line)", display: "flex", flexDirection: "column", gap: 4 } },
            inspect.backMetric ? h("button", {
              type: "button",
              className: "clv2-btn sm",
              style: { alignSelf: "flex-start", marginBottom: 2 },
              onClick: () => onBackToMetric && onBackToMetric(inspect.backMetric),
            }, t("ui.backToList")) : null,
            h("div", { style: { fontWeight: 600, fontSize: 13, color: "var(--cl-ink)" } }, s.title || shortSid(s.sessionId)),
            h("div", { className: "ck-mono clv2-muted", style: { fontSize: 11 } },
              `${s.model || "—"} · ${t("ui.turnsSp", { n: s.turns || 0 })} · ${fmtAgo(s.lastActivityAt || s.sampledAt)}`)),

          h("div", { style: { flex: 1, overflowY: "auto", padding: "10px 0", display: "flex", flexDirection: "column", gap: 10 } },
            h("div", { className: "clv2-pop-grid2" },
              h("div", { className: "clv2-pop-cell" },
                h("div", { className: "clv2-pop-k" }, `${t("sc.kpiPressure")} / SNR`),
                h("div", { className: "clv2-pop-v ck-mono" }, s.pressureRatio != null ? `${Math.round(s.pressureRatio * 100)}% · ${s.snr != null ? Math.round(s.snr * 100) + "%" : "—"}` : t("ui.unsampled"))),
              h("div", { className: "clv2-pop-cell" },
                h("div", { className: "clv2-pop-k" }, t("ck2.sessColSaved")),
                h("div", { className: "clv2-pop-v ck-mono", style: { color: netTok < 0 ? "var(--cl-warn)" : "var(--cl-ok)" } }, fmtSignedTok(netTok)))),

            h("div", { style: { fontWeight: 600, fontSize: 12 } }, t("ui.memTabCount", { lbl: t("sc.tabMemory"), n: fmtNum(s.activeMemories) })),
            peekLoading
              ? h("div", { className: "clv2-muted", style: { fontSize: 11.5 } }, t("ws.loading"))
              : peekMems.length === 0
                ? h("div", { className: "clv2-muted", style: { fontSize: 11.5 } }, t("ws.memEmpty"))
                : peekMems.map((m) => h("div", {
                    key: m.id,
                    className: "ck2-op-card",
                    style: { borderLeft: `3px solid ${m.userLocked ? "var(--cl-warn)" : (SLOT_COLOR[m.slot] || "var(--cl-acc)")}` },
                  },
                    h("div", { style: { display: "flex", justifyContent: "space-between", fontSize: 11, color: "var(--cl-ink3)" } },
                      h("span", { style: { color: SLOT_COLOR[m.slot] || "var(--cl-acc)", fontWeight: 600 } }, `${slotLabel(m.slot)} ${m.userLocked ? "🔒" : ""}`),
                      h("span", null, fmtAgo(m.updatedAt))),
                    h("div", { style: { fontSize: 12, lineHeight: 1.45 } }, m.content)))),

          h("div", { style: { flex: "none", paddingTop: 10, borderTop: "1px solid var(--cl-line)", display: "flex", flexDirection: "column", gap: 6 } },
            h("button", {
              type: "button",
              className: "clv2-btn pri",
              style: { width: "100%", justifyContent: "center", padding: "7px 12px" },
              onClick: () => onOpenSessionCockpit && onOpenSessionCockpit(s.sessionId),
            }, h(Icon, { name: "expand", size: 13 }), " " + t("wb2.expandSession")),
            h("div", { style: { display: "flex", gap: 6 } },
              openSession ? h("button", { type: "button", className: "clv2-btn sm", style: { flex: 1 }, onClick: () => openSession(s.sessionId) }, t("wb2.openChatTip")) : null,
              openSessionSidebar ? h("button", { type: "button", className: "clv2-btn sm", style: { flex: 1 }, onClick: () => openSessionSidebar(s.sessionId) }, t("wb2.pinSidebarTip")) : null)));
      }

      // 指标排名下钻态（warn | savings | health | gate | memory）
      const mKind = (inspect && inspect.metricKind) || "savings";
      const engS = (data && data.engineStatus) || {};
      const ceilRatio = Number(engS.pressureCeiling) || CLIENT_FALLBACKS.softCeiling;
      const hardRatio = Number(engS.hardCeiling) || CLIENT_FALLBACKS.hardCeiling;
      const snrThresh = Number(engS.snrThreshold) || CLIENT_FALLBACKS.snrThreshold;
      const kvPenalty = Number(ck.kvCachePenaltyEst) || Number(mt.kvRebuildEst) || 0;
      const breakEven = ck.avgBreakEvenSteps;
      const realUsagePages = Number(ck.realUsagePages) || 0;
      const llmPages = Number(ck.llmPages) || 0;

      const ranked = (() => {
        if (mKind === "warn") {
          return sessions.filter((s) => isCockpitWarnSession(s, ceilRatio, snrThresh))
            .sort((a, b) => (Number(b.pressureRatio) || 0) - (Number(a.pressureRatio) || 0))
            .slice(0, 30)
            .map((s) => {
              const p = Number(s.pressureRatio) || 0;
              const reasons = [];
              if (p >= hardRatio) reasons.push(t("ui.overWall", { pct: Math.round(hardRatio * 100) }));
              else if (p >= ceilRatio) reasons.push(t("ui.overCeil", { pct: Math.round(ceilRatio * 100) }));
              if (s.snr != null && s.snr < snrThresh) reasons.push(`SNR ${Math.round(s.snr * 100)}%`);
              if (s.shouldTrigger && !reasons.length) reasons.push(t("ui.pendingPage"));
              return {
                s,
                primary: s.pressureRatio != null ? Math.round(p * 100) + "%" : t("ui.pendingPage"),
                col: p >= hardRatio ? "var(--cl-crit)" : "var(--cl-warn)",
                hint: `${reasons.join(" · ")} · ${t("ui.turnsSp", { n: s.turns || 0 })} · ${s.stateKind === "live" ? t("ui.running") : t("ui.history")}`,
              };
            });
        }
        if (mKind === "health") {
          return sessions.filter((s) => s.pressureRatio != null)
            .sort((a, b) => (Number(b.pressureRatio) || 0) - (Number(a.pressureRatio) || 0))
            .slice(0, 12)
            .map((s) => {
              const p = Number(s.pressureRatio) || 0;
              return {
                s,
                primary: Math.round(p * 100) + "%",
                col: p >= hardRatio ? "var(--cl-crit)" : p >= ceilRatio ? "var(--cl-warn)" : "var(--cl-ok)",
                hint: `SNR ${s.snr != null ? Math.round(s.snr * 100) + "%" : "—"} · ${t("ui.turnsSp", { n: s.turns || 0 })}`,
              };
            });
        }
        if (mKind === "gate") {
          return sessions.filter((s) => (s.gateChecks || 0) > 0)
            .sort((a, b) => (b.gateSuboptimal || 0) - (a.gateSuboptimal || 0))
            .slice(0, 12)
            .map((s) => ({
              s,
              primary: s.gatePassRate != null ? fmtPct(s.gatePassRate, 1) : "—",
              col: (s.gateSuboptimal || 0) > 0 ? "var(--cl-warn)" : "var(--cl-ok)",
              hint: t("ui.checksHints", { checks: s.gateChecks || 0, hints: s.gateSuboptimal || 0 }),
            }));
        }
        if (mKind === "memory") {
          return [...sessions].sort((a, b) => (b.activeMemories || 0) - (a.activeMemories || 0))
            .slice(0, 12)
            .map((s) => ({
              s,
              primary: t("ui.itemsCount", { n: fmtNum(s.activeMemories) }),
              col: "var(--cl-ink)",
              hint: `🔒${s.lockedMemories || 0} · ${t("ui.adoptedRatio", { c: s.recallCited || 0, i: s.recallInjected || 0 })}`,
            }));
        }
        return sessions.filter((s) => s.multiTurn || (s.totalSavedTokens || 0) > 0)
          .sort((a, b) => {
            const av = a.multiTurn ? (roiMode === "kv" ? a.multiTurn.kvNet : a.multiTurn.promptNet) : (a.totalSavedTokens || 0);
            const bv = b.multiTurn ? (roiMode === "kv" ? b.multiTurn.kvNet : b.multiTurn.promptNet) : (b.totalSavedTokens || 0);
            return bv - av;
          })
          .slice(0, 12)
          .map((s) => {
            const v = s.multiTurn ? (roiMode === "kv" ? s.multiTurn.kvNet : s.multiTurn.promptNet) : (s.totalSavedTokens || 0);
            return {
              s,
              primary: fmtSignedTok(v),
              col: v < 0 ? "var(--cl-warn)" : "var(--cl-ok)",
              hint: `${t("ui.released", { v: fmtTok(s.totalSavedTokens || 0) })} · ${s.multiTurn && s.multiTurn.avgSteps != null ? t("ui.stepsAvg", { n: s.multiTurn.avgSteps }) : "—"}`,
            };
          });
      })();

      const titleMap = {
        warn: t("ck3.popWarn", { n: ranked.length }),
        savings: `${t("ck2.inspectMetricTitle")}（${rangeLabelText(range)}）`,
        health: t("ck3.popHealth", { range: rangeLabelText(range) }),
        gate: t("ck3.popGate", { range: rangeLabelText(range) }),
        memory: t("ck3.popMem", { range: rangeLabelText(range) }),
      };

      return h("div", { style: { display: "flex", flexDirection: "column", gap: 10 } },
        h("div", { style: { paddingBottom: 8, borderBottom: "1px solid var(--cl-line)" } },
          h("strong", { style: { fontSize: 13 } }, titleMap[mKind] || titleMap.savings),
          h("div", { className: "clv2-muted", style: { fontSize: 11.5, marginTop: 2 } },
            mKind === "warn"
              ? t("ck3.popWarnSub", { ceil: Math.round(ceilRatio * 100), snr: Math.round(snrThresh * 100) })
              : mKind === "savings"
                ? t("ck2.heroSavedSub", { raw: fmtTok(mt.rawReleasedTokens || ck.totalSavedTokens || 0), steps: mt.observedAvgSteps != null ? mt.observedAvgSteps : "—" })
                : t("ck3.popAllSub", { n: ranked.length }))),

        mKind === "savings" ? h("div", { className: "clv2-pop-cell", style: { display: "flex", flexDirection: "column", gap: 5 } },
          h("div", { style: { fontWeight: 600, color: "var(--cl-acc)", fontSize: 11.5 } }, t("ck3.roiFormulaTitle")),
          h("div", { className: "ck-mono", style: { fontSize: 11 } }, t("ck2.inspectFormulaPrompt")),
          h("div", { className: "ck-mono clv2-muted", style: { fontSize: 11 } }, t("ck2.inspectFormulaKv", { ceff: mt.cacheEffFactor != null ? mt.cacheEffFactor : 0.37 })),
          h("div", { style: { display: "flex", justifyContent: "space-between", fontSize: 11, paddingTop: 4, borderTop: "1px solid var(--cl-line)", color: "var(--cl-ink2)" } },
            h("span", null, t("ck3.kvPenalty", { v: fmtTok(kvPenalty) })),
            h("span", { className: "ck-mono" }, t("ck3.breakEvenUsage", { be: breakEven != null ? t("ui.stepsUnit", { n: breakEven }) : "—", real: realUsagePages, all: llmPages }))),
          h("div", { style: { fontSize: 10.5, color: "var(--cl-ink3)" } }, t("ck2.inspectCapNote", { cap: mt.stepCap || 12 }))) : null,

        ranked.length === 0
          ? h("div", { className: "clv2-muted", style: { textAlign: "center", padding: 18, fontSize: 12 } }, t("ck2.quadEmpty"))
          : ranked.map(({ s, primary, col, hint }) => h("div", {
              key: s.sessionId,
              className: "ck2-op-card",
              onClick: () => onInspectSession && onInspectSession(s.sessionId, mKind),
            },
              h("div", { style: { display: "flex", justifyContent: "space-between", gap: 8 } },
                h("span", { style: { fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, s.title || shortSid(s.sessionId)),
                h("span", { className: "ck-mono", style: { fontWeight: 700, color: col, flex: "none" } }, primary)),
              h("div", { style: { display: "flex", justifyContent: "space-between", fontSize: 11, color: "var(--cl-ink3)" } },
                h("span", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, hint),
                h("span", { style: { color: "var(--cl-acc)", flex: "none" } }, t("ui.peek"))))));
    }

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
