    // ==================== 视图 2：运作时间线与审计 ====================
    function fmtDayHeading(ms) {
      if (!ms) return "未知日期";
      try {
        const d = new Date(Number(ms));
        const now = new Date();
        const pad = (x) => String(x).padStart(2, "0");
        const key = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
        const todayKey = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
        const yest = new Date(now.getTime() - 86400000);
        const yestKey = `${yest.getFullYear()}-${pad(yest.getMonth() + 1)}-${pad(yest.getDate())}`;
        const md = `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
        if (key === todayKey) return `今天 · ${md}`;
        if (key === yestKey) return `昨天 · ${md}`;
        return key;
      } catch { return "未知日期"; }
    }

    function fmtClock(ms) {
      if (!ms) return "—";
      try {
        const d = new Date(Number(ms));
        const pad = (x) => String(x).padStart(2, "0");
        return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
      } catch { return "—"; }
    }

    function TimelineView(props) {
      const { sessionId, lockSession = false, sessionTitle = "", onClearSession, onNotify, initialFilter, initialOnlyCurrent, initialTimeRange, onClearTimeRange, onOpenWorkspace } = props;
      const [events, setEvents] = useState([]);
      const [loading, setLoading] = useState(true);
      const [hasMore, setHasMore] = useState(false);
      const [nextCursor, setNextCursor] = useState(null); // { ts, keys }
      const [cursorStack, setCursorStack] = useState([null]); // [null] = 第1页；压栈翻下一页，弹栈回上一页
      const [pageSize, setPageSizeState] = useState(() => readSavedPageSize("cl-v2-ps-timeline", 25, [25, 50, 100]));
      const [maint, setMaint] = useState(null);

      const [range, setRange] = useState(lockSession ? "all" : "24h"); // 1h | 24h | 7d | all
      const [filterType, setFilterType] = useState(initialFilter || "all");
      const [onlyCurrent, setOnlyCurrent] = useState(lockSession ? true : (initialOnlyCurrent !== undefined ? !!initialOnlyCurrent : false));
      const [hideNoise, setHideNoise] = useState(true);
      const [onlyAnomaly, setOnlyAnomaly] = useState(false);
      const [searchQ, setSearchQ] = useState("");
      const [expanded, setExpanded] = useState({});
      const [confirmRb, setConfirmRb] = useState(null);
      const [showMaint, setShowMaint] = useState(false);
      const [confirmMaint, setConfirmMaint] = useState(null); // "prune" | "prune-noise" | null
      const [busy, setBusy] = useState(false);

      const tlTopRef = useRef(null);
      const reqSeqRef = useRef(0);

      useEffect(() => { if (initialFilter) setFilterType(initialFilter); }, [initialFilter]);
      useEffect(() => { if (!lockSession && initialOnlyCurrent !== undefined) setOnlyCurrent(!!initialOnlyCurrent); }, [initialOnlyCurrent, lockSession]);

      const buildQs = useCallback((cursor = null, limOverride = null) => {
        const lim = limOverride || pageSize || 25;
        const qs = ["type=" + encodeURIComponent(filterType), "limit=" + encodeURIComponent(String(lim))];
        if ((lockSession || onlyCurrent) && sessionId) qs.push("sessionId=" + encodeURIComponent(sessionId));
        if (hideNoise) qs.push("hideNoise=1");
        if (onlyAnomaly) qs.push("onlyAnomaly=1");
        if (searchQ.trim()) qs.push("q=" + encodeURIComponent(searchQ.trim()));
        if (initialTimeRange && initialTimeRange.startMs) {
          qs.push("sinceMs=" + encodeURIComponent(String(initialTimeRange.startMs)));
          if (initialTimeRange.endMs) qs.push("untilMs=" + encodeURIComponent(String(initialTimeRange.endMs)));
        } else if (range !== "all") {
          const spanMs = range === "1h" ? 3600 * 1000 : range === "24h" ? 24 * 3600 * 1000 : 7 * 24 * 3600 * 1000;
          qs.push("sinceMs=" + encodeURIComponent(String(Date.now() - spanMs)));
        }
        const beforeTs = cursor && typeof cursor === "object" ? cursor.ts : cursor;
        const beforeKeys = cursor && typeof cursor === "object" && Array.isArray(cursor.keys) ? cursor.keys : [];
        if (beforeTs) qs.push("beforeTs=" + encodeURIComponent(String(beforeTs)));
        if (beforeKeys.length) qs.push("beforeKeys=" + encodeURIComponent(beforeKeys.join(",")));
        return qs.join("&");
      }, [filterType, onlyCurrent, sessionId, hideNoise, onlyAnomaly, searchQ, initialTimeRange, range, pageSize]);

      const loadPage = useCallback(async (cursor = null, limOverride = null) => {
        const seq = ++reqSeqRef.current;
        setLoading(true);
        try {
          const j = await apiJson("/api/contextledger/v2/timeline?" + buildQs(cursor, limOverride));
          if (seq !== reqSeqRef.current) return;
          setEvents(j.events || []);
          setHasMore(!!j.hasMore);
          setNextCursor(j.nextBeforeTs ? { ts: j.nextBeforeTs, keys: j.nextBeforeKeys || [] } : null);
          setExpanded({});
          if (j.maintenance) setMaint(j.maintenance);
        } catch (e) {
          if (seq === reqSeqRef.current) onNotify("err", String((e && e.message) || e));
        } finally {
          if (seq === reqSeqRef.current) setLoading(false);
        }
      }, [buildQs, onNotify]);

      const resetAndLoad = useCallback((limOverride = null) => {
        setCursorStack([null]);
        return loadPage(null, limOverride);
      }, [loadPage]);

      const setPageSize = useCallback((sz) => {
        setPageSizeState(sz);
        savePageSize("cl-v2-ps-timeline", sz);
        setCursorStack([null]);
        loadPage(null, sz);
        scrollAnchor(tlTopRef);
      }, [loadPage]);

      const goNext = useCallback(() => {
        if (loading || !hasMore || !nextCursor) return;
        const cur = nextCursor;
        setCursorStack((prev) => [...prev, cur]);
        loadPage(cur);
        scrollAnchor(tlTopRef);
      }, [loading, hasMore, nextCursor, loadPage]);

      const goPrev = useCallback(() => {
        if (loading || cursorStack.length <= 1) return;
        const nextStack = cursorStack.slice(0, -1);
        const prevCursor = nextStack[nextStack.length - 1] || null;
        setCursorStack(nextStack);
        loadPage(prevCursor);
        scrollAnchor(tlTopRef);
      }, [loading, cursorStack, loadPage]);

      const goFirst = useCallback(() => {
        if (loading || cursorStack.length <= 1) return;
        setCursorStack([null]);
        loadPage(null);
        scrollAnchor(tlTopRef);
      }, [loading, cursorStack, loadPage]);

      const firstSearchRef = useRef(true);
      useEffect(() => { resetAndLoad(); }, [filterType, onlyCurrent, sessionId, hideNoise, onlyAnomaly, initialTimeRange, range]);
      useEffect(() => {
        if (firstSearchRef.current) { firstSearchRef.current = false; return; }
        const t = setTimeout(() => resetAndLoad(), 240);
        return () => clearTimeout(t);
      }, [searchQ]);

      const doRollback = async (cpId) => {
        setBusy(true);
        try {
          await apiJson("/api/contextledger/v2/actions", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ action: "rollback", checkpointId: cpId }),
          });
          setConfirmRb(null);
          onNotify("ok", "已回滚到该次换页前的会话快照并同步还原记忆态（回滚前已备份，保留人工锁定项）");
          await resetAndLoad();
        } catch (e) {
          onNotify("err", String((e && e.message) || e));
        } finally {
          setBusy(false);
        }
      };

      const doMaint = async (action) => {
        setBusy(true);
        try {
          const r = await apiJson("/api/contextledger/v2/actions", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ action }),
          });
          setConfirmMaint(null);
          if (r.maintenance) setMaint(r.maintenance);
          onNotify("ok", action === "prune-noise"
            ? `已安全清理 ${fmtNum(r.totalDeleted)} 条冗余日志（心跳/旧超时 ${fmtNum(r.deletedGate)} · 跳过 ${fmtNum(r.deletedSkippedCk)}），有效快照与记忆未受影响`
            : "已清理 7 天前守门与召回过期日志");
          await resetAndLoad();
        } catch (e) {
          onNotify("err", String((e && e.message) || e));
        } finally {
          setBusy(false);
        }
      };

      const toggleExpand = (k) => setExpanded((p) => ({ ...p, [k]: !p[k] }));

      const grouped = useMemo(() => {
        const out = [];
        const map = new Map();
        for (const ev of events) {
          const day = fmtDayHeading(ev.ts);
          let g = map.get(day);
          if (!g) { g = { day, items: [] }; map.set(day, g); out.push(g); }
          g.items.push(ev);
        }
        return out;
      }, [events]);

      const noiseTotal = (maint && maint.noiseTotal) || 0;
      const expiredTotal = (maint && maint.expiredTotal) || 0;

      const pageNum = cursorStack.length;
      const curSpanLabel = events.length > 0
        ? (events.length === 1
            ? fmtTime(events[0].ts)
            : `${fmtClock(events[0].ts)} ~ ${fmtClock(events[events.length - 1].ts)}`)
        : "";

      return h("div", { className: "tl-inner", ref: tlTopRef },
        // 工具栏：时间维度 + 事件类型 + 降噪/异常聚焦 + 搜索 + 安全维护入口
        h("div", { className: "tl-toolbar" },
          h("div", { className: "ck-seg" },
            [["1h", "1h"], ["24h", "24h"], ["7d", "7d"], ["all", "全部"]].map(([k, l]) =>
              h("button", {
                key: k,
                className: (!initialTimeRange && range === k) ? "on" : "",
                onClick: () => { if (onClearTimeRange) onClearTimeRange(); setRange(k); },
              }, l))),
          h("div", { className: "ck-seg" },
            [["all", "全部"], ["checkpoint", "换页/瘦身"], ["recall", "召回"], ["gate", "守门"], ["curation", "修订"]].map(([t, l]) =>
              h("button", { key: t, className: filterType === t ? "on" : "", onClick: () => setFilterType(t) }, l))),
          h("label", { className: "tl-chk", title: "默认隐藏守门正常心跳（optimal）与常规防抖跳过（skipped），让关键事件与异常一目了然" },
            h("input", { type: "checkbox", checked: hideNoise, onChange: (e) => setHideNoise(!!e.target.checked) }),
            "隐藏常规噪声"),
          h("label", { className: "tl-chk", title: "仅显示守门告警/超时、换页回滚或失败记录" },
            h("input", { type: "checkbox", checked: onlyAnomaly, onChange: (e) => setOnlyAnomaly(!!e.target.checked) }),
            "仅看异常"),
          !lockSession && sessionId ? h("label", { className: "tl-chk" },
            h("input", { type: "checkbox", checked: onlyCurrent, onChange: (e) => setOnlyCurrent(!!e.target.checked) }),
            "仅当前会话") : null,
          h("input", {
            className: "tl-search",
            placeholder: lockSession ? "搜线索 / 模型 / 原因…" : "搜会话 / 线索 / 模型 / 原因…",
            value: searchQ,
            onChange: (e) => setSearchQ(e.target.value),
            onKeyDown: (e) => { if (e.key === "Enter") resetAndLoad(); },
          }),
          h("div", { style: { marginLeft: "auto", display: "inline-flex", gap: 6, alignItems: "center" } },
            !lockSession ? h("button", {
              className: "clv2-btn sm" + (showMaint ? " warn" : ""),
              onClick: () => { setShowMaint(!showMaint); setConfirmMaint(null); },
              title: "安全清理过期或冗余观测日志（绝不删活跃记忆、有效换页快照与撤销链）",
            }, `清理维护${(noiseTotal + expiredTotal) > 0 ? ` (${fmtNum(noiseTotal + expiredTotal)})` : ""}`) : null,
            h("button", { className: "clv2-btn sm", onClick: () => loadPage(cursorStack[cursorStack.length - 1] || null) }, "↻ 刷新"))),

        // 全局时间线按单会话筛选胶囊（不依赖全局顶栏下拉框）
        !lockSession && onlyCurrent && sessionId ? h("div", { className: "ck-scope-bar" },
          h("div", null,
            h("strong", null, "已按会话筛选："),
            sessionTitle || shortSid(sessionId)),
          h("div", { style: { display: "inline-flex", gap: 6 } },
            onOpenWorkspace ? h("button", { className: "clv2-btn sm pri", onClick: () => onOpenWorkspace(sessionId) }, "进入该会话记忆账本") : null,
            h("button", {
              className: "clv2-btn sm",
              onClick: () => { setOnlyCurrent(false); if (onClearSession) onClearSession(); },
            }, "清除会话筛选"))) : null,

        // 驾驶舱时间桶下钻精准时段胶囊
        initialTimeRange && initialTimeRange.startMs ? h("div", { className: "ck-scope-bar" },
          h("div", null,
            h("strong", null, "已锁定驾驶舱时段："),
            initialTimeRange.label || fmtTime(initialTimeRange.startMs),
            h("span", { className: "clv2-muted ck-mono", style: { marginLeft: 8 } },
              `${fmtTime(initialTimeRange.startMs)} ~ ${fmtTime(initialTimeRange.endMs)}`)),
          h("button", { className: "clv2-btn sm", onClick: () => { if (onClearTimeRange) onClearTimeRange(); } }, "清除时段锁定")) : null,

        // 安全清理维护内联条（带实时条数预览与二次内联确认）
        showMaint ? h("div", { className: "tl-maint-bar" },
          h("div", { style: { display: "flex", flexDirection: "column", gap: 2 } },
            h("strong", null, "安全观测日志清理（保护红线：绝不动活跃记忆、有效换页基线/快照与人工撤销链）"),
            h("span", { className: "clv2-muted" },
              `7 天前过期守门/召回日志：${fmtNum(expiredTotal)} 条 · 冗余观测噪声（正常心跳 ${fmtNum(maint && maint.noiseGate)} + 纯跳过 ${fmtNum(maint && maint.noiseSkippedCheckpoints)}）：${fmtNum(noiseTotal)} 条`)),
          h("div", { style: { display: "inline-flex", gap: 6, flexWrap: "wrap", alignItems: "center" } },
            confirmMaint === "prune"
              ? [
                  h("button", { key: "cp1", className: "clv2-btn sm warn", disabled: busy, onClick: () => doMaint("prune") }, `确认清理 7 天前日志 (${fmtNum(expiredTotal)})`),
                  h("button", { key: "cp2", className: "clv2-btn sm", onClick: () => setConfirmMaint(null) }, "取消"),
                ]
              : h("button", { className: "clv2-btn sm", disabled: busy || expiredTotal === 0, onClick: () => setConfirmMaint("prune") }, `清理 7 天前过期 (${fmtNum(expiredTotal)})`),
            confirmMaint === "prune-noise"
              ? [
                  h("button", { key: "cn1", className: "clv2-btn sm crit", disabled: busy, onClick: () => doMaint("prune-noise") }, `确认清理心跳、旧超时与跳过冗余 (${fmtNum(noiseTotal)})`),
                  h("button", { key: "cn2", className: "clv2-btn sm", onClick: () => setConfirmMaint(null) }, "取消"),
                ]
              : h("button", { className: "clv2-btn sm warn", disabled: busy || noiseTotal === 0, onClick: () => setConfirmMaint("prune-noise") }, `清理冗余噪声 (${fmtNum(noiseTotal)})`))) : null,

        // 时间线主体（按日分组 + 左侧时间轴导轨 + 单行摘要/点击展开详情）
        loading && events.length === 0
          ? h("div", { className: "clv2-muted", style: { padding: 28, textAlign: "center" } }, "正在加载运作时间线…")
          : grouped.length === 0
            ? h("div", { className: "clv2-muted", style: { padding: 32, textAlign: "center" } },
                hideNoise || onlyAnomaly || searchQ
                  ? "当前筛选条件下暂无匹配记录（可尝试取消「隐藏常规噪声」或放宽时间窗）。"
                  : "当前时间窗内暂无运作记录。")
            : grouped.map((grp) => h("div", { key: grp.day },
                h("div", { className: "tl-day-hd" }, `${grp.day}（${grp.items.length} 条）`),
                h("div", { className: "tl-list" },
                  grp.items.map((ev, idx) => {
                    const d = ev.data || {};
                    const key = `${ev.kind}-${d.id || idx}-${ev.ts}`;
                    const isOpen = !!expanded[key];
                    const sessName = ev.sessionTitle || shortSid(ev.sessionId);

                    let nodeCol = "var(--cl-acc)";
                    let cardCls = "";
                    let badge = null;
                    let summary = "";
                    let metricBadge = null;
                    let durTxt = "";
                    let rightAction = null;
                    let detailNode = null;

                    if (ev.kind === "checkpoint") {
                      const isPrune = d.triggerSource === "intra-turn-prune" || d.distillMode === "tool-prune";
                      const isRb = d.status === "rolled_back";
                      const isSkip = d.status === "skipped";
                      const saved = Math.max(0, (Number(d.beforeTokens) || 0) - (Number(d.afterTokens) || 0));
                      const ratio = (Number(d.beforeTokens) || 0) > 0 ? saved / Number(d.beforeTokens) : null;
                      nodeCol = isRb ? "var(--cl-crit)" : isSkip ? "var(--cl-ink3)" : isPrune ? "var(--cl-cyan)" : "var(--cl-acc)";
                      cardCls = isRb ? "crit" : isSkip ? "" : "";
                      const typeLbl = isRb ? "换页已回滚" : isSkip ? ("跳过 · " + (SKIP_REASON_LABEL[String(d.skipReason || "").split(":")[0]] || d.skipReason || "跳过"))
                        : isPrune ? "轮内工具瘦身" : "跨轮换页";
                      badge = h("span", {
                        className: "clv2-pill " + (isRb ? "crit" : isSkip ? "" : isPrune ? "" : "acc"),
                        style: isPrune && !isRb ? { color: "var(--cl-cyan)", borderColor: "color-mix(in srgb, var(--cl-cyan) 45%, transparent)" } : undefined,
                      }, typeLbl);
                      if (d.status === "applied") {
                        metricBadge = h("span", { className: "clv2-pill ok ck-mono" },
                          `${fmtTok(d.beforeTokens)} → ${fmtTok(d.afterTokens)}${ratio != null ? ` (-${(ratio * 100).toFixed(0)}%)` : ""}`);
                      }
                      const trigLbl = TRIGGER_LABEL[d.triggerSource] || d.triggerSource || "";
                      const modeLbl = (DISTILL_MODE_META[d.distillMode] && DISTILL_MODE_META[d.distillMode].label) || d.distillMode || "";
                      summary = [
                        trigLbl && !isPrune ? trigLbl : null,
                        modeLbl && !isPrune ? modeLbl : null,
                        d.snrBefore != null ? `换页前 SNR ${fmtPct(d.snrBefore, 0)}` : null,
                        d.shadowedCount ? `覆盖 ${d.shadowedCount} 节点` : null,
                        d.diff ? `+${(d.diff.added || []).length}/-${(d.diff.removed || []).length}/🔒${(d.diff.lockedKept || []).length}` : null,
                      ].filter(Boolean).join(" · ");
                      durTxt = d.durationMs != null ? `${d.durationMs}ms` : "";
                      if (d.status === "applied" && d.snapshotPath) {
                        rightAction = confirmRb === d.id
                          ? h("span", { style: { display: "inline-flex", gap: 4 }, onClick: (e) => e.stopPropagation() },
                              h("button", { className: "clv2-btn sm crit", disabled: busy, onClick: () => doRollback(d.id) }, "确认回滚"),
                              h("button", { className: "clv2-btn sm", onClick: () => setConfirmRb(null) }, "取消"))
                          : h("button", { className: "clv2-btn sm warn", onClick: (e) => { e.stopPropagation(); setConfirmRb(d.id); } }, "回滚");
                      }
                      if (isOpen) {
                        detailNode = h("div", { className: "tl-detail" },
                          h("div", { className: "clv2-muted ck-mono" },
                            `ID: ${d.id} · 会话: ${shortSid(d.sessionId)}${d.model ? " · 模型: " + d.model : ""}${d.shadowStartSeq != null ? ` · 折叠 seq ${d.shadowStartSeq}..${d.shadowEndSeq}` : ""}`),
                          d.triggerBasis ? h("div", { className: "clv2-muted" }, "触发依据：" + d.triggerBasis) : null,
                          d.diff ? h("div", { className: "clv2-diff-box" },
                            (d.diff.lockedKept || []).slice(0, 6).map((x, i) => h("div", { key: "lk" + i, className: "clv2-diff-row lock" }, `🔒 [${SLOT_LABEL[x.slot] || x.slot}] ${x.content}`)),
                            (d.diff.added || []).slice(0, 8).map((x, i) => h("div", { key: "ad" + i, className: "clv2-diff-row add" }, `+ [${SLOT_LABEL[x.slot] || x.slot}] ${x.content}`)),
                            (d.diff.removed || []).slice(0, 6).map((x, i) => h("div", { key: "rm" + i, className: "clv2-diff-row rem" }, `- [${SLOT_LABEL[x.slot] || x.slot}] ${x.content}`))) : null,
                          onOpenWorkspace ? h("div", null,
                            h("button", { className: "clv2-btn sm pri", onClick: () => onOpenWorkspace(ev.sessionId) }, "进入该会话工作台 →")) : null);
                      }
                    } else if (ev.kind === "recall") {
                      nodeCol = d.cited ? "var(--cl-ok)" : "var(--cl-cyan)";
                      badge = h("span", { className: "clv2-pill " + (d.cited ? "ok" : "acc") },
                        d.cited ? `Push 召回 · ✓已引用 (${d.citedCount || 1})` : `Push 召回 · 命中 ${d.hitCount || 0} 条`);
                      metricBadge = h("span", { className: "clv2-pill ck-mono" }, `+${fmtNum(d.injectedTokens)} tok`);
                      summary = d.cue ? `线索：「${d.cue}」` : "已注入历史/共享记忆";
                      durTxt = `${Number(d.checkMs || 0).toFixed(1)}ms`;
                      if (isOpen) {
                        detailNode = h("div", { className: "tl-detail" },
                          d.cue ? h("div", { className: "clv2-muted" }, "完整线索提问：" + d.cue) : null,
                          Array.isArray(d.items) && d.items.length
                            ? d.items.map((it, j) => h("div", { key: j, className: "clv2-diff-row add" },
                                `[${SLOT_LABEL[it.slot] || it.slot} · ${SCOPE_LABEL[it.scope] || it.scope}] ${it.content}`))
                            : h("div", { className: "clv2-muted" }, "无条目明细。"));
                      }
                    } else if (ev.kind === "gate") {
                      const okGate = d.verdict === "optimal" || d.verdict === "optimal_agg";
                      const isTo = d.verdict === "timeout";
                      const explained = explainGateEvent(d);
                      nodeCol = okGate ? "var(--cl-ok)" : isTo ? "var(--cl-crit)" : "var(--cl-warn)";
                      cardCls = okGate ? "" : isTo ? "crit" : "anom";
                      badge = h("span", { className: "clv2-pill " + (okGate ? "ok" : isTo ? "crit" : "warn") },
                        okGate ? `守门健康 ×${d.count}` : isTo ? "守门超时（已放行）" : `守门提示 ×${d.count}`);
                      summary = explained.headline;
                      durTxt = `${Number(d.checkMs || 0).toFixed(1)}ms`;
                      if (isOpen) {
                        const critObj = d.criteria || {};
                        detailNode = h("div", { className: "tl-detail" },
                          h("div", { className: "clv2-mbar" },
                            CRITERIA_META.map(([k, lbl]) => {
                              const pass = critObj[k] !== false;
                              return h("span", { key: k, className: "clv2-pill " + (pass ? "ok" : "crit") }, (pass ? "✓ " : "✗ ") + lbl);
                            })),
                          explained.items.length
                            ? explained.items.map((it, j) =>
                                h("div", {
                                  key: j,
                                  style: {
                                    padding: "6px 8px", borderRadius: 6, background: "var(--cl-bg2)",
                                    borderLeft: "3px solid " + (isTo ? "var(--cl-crit)" : "var(--cl-warn)"),
                                    marginTop: 6, fontSize: 12,
                                  },
                                },
                                  h("div", { style: { fontWeight: 600, color: "var(--cl-ink)" } }, it.title),
                                  it.desc ? h("div", { style: { color: "var(--cl-ink2)", marginTop: 2 } }, "原因：" + it.desc) : null,
                                  it.advice ? h("div", { style: { color: "var(--cl-acc)", marginTop: 2 } }, "建议：" + it.advice) : null,
                                  it.raw ? h("div", { className: "clv2-muted ck-mono", style: { fontSize: 10.5, marginTop: 3 } }, "原始调试码：" + it.raw) : null))
                            : null);
                      }
                    } else {
                      nodeCol = "var(--cl-warn)";
                      const opLbl = CURATION_OP_LABEL[String(d.op || "").toLowerCase()] || ("人工修订 · " + (d.op || ""));
                      badge = h("span", { className: "clv2-pill warn" }, opLbl);
                      const txt = (d.after && d.after.content) || (d.before && d.before.content) || "—";
                      summary = txt;
                      if (isOpen) {
                        detailNode = h("div", { className: "tl-detail" },
                          d.before && d.before.content ? h("div", { className: "clv2-diff-row rem" }, "修改前：" + d.before.content) : null,
                          d.after && d.after.content ? h("div", { className: "clv2-diff-row add" }, "修改后：" + d.after.content) : null);
                      }
                    }

                    return h("div", { key, className: "tl-item" },
                      h("div", { className: "tl-ts", title: fmtTime(ev.ts) }, fmtClock(ev.ts)),
                      h("div", { className: "tl-rail" }, h("span", { className: "tl-node", style: { background: nodeCol } })),
                      h("div", { className: "tl-card " + cardCls },
                        h("div", { className: "tl-row-hd", onClick: () => toggleExpand(key) },
                          badge,
                          h("span", { className: "tl-sess", title: sessName }, sessName),
                          metricBadge,
                          h("span", { className: "tl-summary", title: summary }, summary),
                          h("span", { className: "tl-meta ck-mono" },
                            durTxt ? h("span", null, durTxt) : null,
                            rightAction,
                            h("span", { style: { opacity: 0.7 } }, isOpen ? "▾" : "▸"))),
                        detailNode));
                  })))),

        // 后端栈式游标翻页条（单页高度恒定、实时写入不漂移）
        h(PaginationBar, {
          mode: "cursor",
          page: pageNum,
          pageSize,
          pageSizeOptions: [25, 50, 100],
          hasPrev: pageNum > 1,
          hasNext: hasMore && !!(nextCursor && nextCursor.ts),
          pageCount: events.length,
          spanLabel: curSpanLabel,
          loading,
          unitLabel: "条",
          onFirst: goFirst,
          onPrev: goPrev,
          onNext: goNext,
          onPageSizeChange: setPageSize,
        }));
    }

