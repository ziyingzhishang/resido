    // ==================== 视图 1：上下文工作台 ====================
    function WorkspaceView(props) {
      const { sessionId, onNotify, openSession } = props;
      const [ws, setWs] = useState(null);
      const [loading, setLoading] = useState(true);
      const [err, setErr] = useState(null);
      const [busy, setBusy] = useState(false);

      // 新增记忆内联表单
      const [adding, setAdding] = useState(false);
      const [newSlot, setNewSlot] = useState("constraint");
      const [newScope, setNewScope] = useState("session");
      const [newText, setNewText] = useState("");
      const [newLocked, setNewLocked] = useState(true);

      // 内联编辑某条记忆
      const [editId, setEditId] = useState(null);
      const [editText, setEditText] = useState("");
      const [editSlot, setEditSlot] = useState("constraint");

      // 筛选 & 分页 & 右侧面板 Tab（diff | source | raw）
      const [searchQ, setSearchQ] = useState("");
      const [slotFilter, setSlotFilter] = useState("all"); // all | locked | constraint | decision | ...
      const [memPage, setMemPage] = useState(1);
      const [memPageSize, setMemPageSizeState] = useState(() => readSavedPageSize("cl-v2-ps-ws-mem", 12, [12, 24, 0]));
      const setMemPageSize = useCallback((sz) => {
        setMemPageSizeState(sz);
        setMemPage(1);
        savePageSize("cl-v2-ps-ws-mem", sz);
      }, []);
      const [showResolved, setShowResolved] = useState(false);
      const [showHostInst, setShowHostInst] = useState(false);
      const [resPage, setResPage] = useState(1);
      const [rightTab, setRightTab] = useState("diff");
      const [pickCkId, setPickCkId] = useState("");
      const [srcPage, setSrcPage] = useState(1);
      const [diffExpand, setDiffExpand] = useState({});
      const memPaneRef = useRef(null);

      // 溯源原文状态
      const [selMem, setSelMem] = useState(null);
      const [srcState, setSrcState] = useState({ loading: false, live: true, items: [], note: "" });
      const wsReqSeqRef = useRef(0);
      const wsAbortRef = useRef(null);
      const srcReqSeqRef = useRef(0);

      const load = useCallback(async () => {
        const seq = ++wsReqSeqRef.current;
        try { if (wsAbortRef.current) wsAbortRef.current.abort(); } catch {}
        const ac = typeof AbortController === "function" ? new AbortController() : null;
        wsAbortRef.current = ac;
        try {
          const q = sessionId ? ("?sessionId=" + encodeURIComponent(sessionId)) : "";
          const j = await apiJson("/api/contextledger/v2/workspace" + q, ac ? { signal: ac.signal } : undefined);
          if (seq !== wsReqSeqRef.current) return;
          setWs(j);
          setErr(null);
          if (j.latestCheckpoint && !pickCkId) setPickCkId(j.latestCheckpoint.id);
        } catch (e) {
          if (e && e.name === "AbortError") return;
          if (seq === wsReqSeqRef.current) setErr(String((e && e.message) || e));
        } finally {
          if (seq === wsReqSeqRef.current) setLoading(false);
        }
      }, [sessionId, pickCkId]);

      useEffect(() => () => {
        try { if (wsAbortRef.current) wsAbortRef.current.abort(); } catch {}
      }, []);

      useEffect(() => {
        setPickCkId("");
        setSelMem(null);
        setMemPage(1);
        setResPage(1);
        setSrcPage(1);
        setSlotFilter("all");
        setDiffExpand({});
        setLoading(true);
        load();
      }, [sessionId]);

      useEffect(() => {
        const iv = setInterval(() => {
          if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
          load();
        }, 8000);
        return () => clearInterval(iv);
      }, [load]);

      const loadSource = useCallback(async (mem) => {
        const seq = ++srcReqSeqRef.current;
        setSelMem(mem);
        setRightTab("source");
        setSrcPage(1);
        const seqs = Array.isArray(mem && mem.sourceSeqs) ? mem.sourceSeqs : [];
        if (!seqs.length) {
          setSrcState({ loading: false, live: true, items: [], note: "该条记忆由人工录入或未关联特定对话序号。" });
          return;
        }
        setSrcState({ loading: true, live: true, items: [], note: "" });
        try {
          const j = await apiJson("/api/contextledger/v2/source?sessionId="
            + encodeURIComponent(mem.sessionId || sessionId || "")
            + "&seqs=" + encodeURIComponent(seqs.join(",")));
          if (seq !== srcReqSeqRef.current) return;
          setSrcState({ loading: false, live: !!j.live, items: j.items || [], note: j.note || "" });
        } catch (e) {
          if (seq === srcReqSeqRef.current) {
            setSrcState({ loading: false, live: false, items: [], note: String((e && e.message) || e) });
          }
        }
      }, [sessionId]);

      const formatSyncHint = (sync) => {
        if (!sync || !sync.mode) return "";
        if (sync.mode === "checkpoint-updated") {
          const n = (sync.updatedSessions && sync.updatedSessions.length) || 1;
          return n > 1 ? ` · 已即时同步至 ${n} 个在线会话` : " · 已即时同步至当前会话";
        }
        if (sync.mode === "next-step-live-inject") return " · 已生效（未换页会话将在下一推理步自动注入）";
        if (sync.mode === "partial-fallback") return " · 已部分同步（部分会话可点顶部重试）";
        if (sync.mode === "saved-offline") return " · 已落库（打开会话后自动生效）";
        return "";
      };

      const createMem = async () => {
        if (!newText.trim()) return;
        setBusy(true);
        try {
          const r = await apiJson("/api/contextledger/v2/memories", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              sessionId: sessionId || (ws && ws.sessionId) || "global",
              slot: newSlot,
              scope: newScope,
              content: newText.trim(),
              userLocked: newLocked,
            }),
          });
          setNewText("");
          setAdding(false);
          onNotify("ok", "已新增记忆" + (newLocked ? "（已锁定 🔒）" : "") + formatSyncHint(r && r.sync));
          await load();
        } catch (e) {
          onNotify("err", String((e && e.message) || e));
        } finally {
          setBusy(false);
        }
      };

      const actMem = async (id, action, extra = {}) => {
        setBusy(true);
        try {
          const r = await apiJson("/api/contextledger/v2/memories/act", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ id, action, sessionId: sessionId || (ws && ws.sessionId) || "", ...extra }),
          });
          if (action === "edit") setEditId(null);
          const msgMap = {
            edit: "已保存修改并自动锁定 🔒",
            lock: "已锁定该条记忆（下次 LLM 蒸馏不可覆盖）",
            unlock: "已解除锁定",
            unprotect: "已取消自动保护",
            resolve: "已标记为已解决并移出工作集",
            delete: "已删除（可点顶部「撤销修订」恢复）",
            restore: "已恢复到生效工作集",
            scope: "已修改记忆作用域",
          };
          onNotify("ok", (msgMap[action] || "操作已生效") + formatSyncHint(r && r.sync));
          await load();
        } catch (e) {
          onNotify("err", String((e && e.message) || e));
        } finally {
          setBusy(false);
        }
      };

      const doUndo = async () => {
        setBusy(true);
        try {
          const r = await apiJson("/api/contextledger/v2/memories/undo", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ sessionId: sessionId || (ws && ws.sessionId) || null }),
          });
          onNotify("ok", "已撤销上一次人工修订" + formatSyncHint(r && r.sync));
          await load();
        } catch (e) {
          onNotify("err", String((e && e.message) || e));
        } finally {
          setBusy(false);
        }
      };

      const doAction = async (action) => {
        const sid = sessionId || (ws && ws.sessionId);
        if (!sid) return;
        setBusy(true);
        try {
          const r = await apiJson("/api/contextledger/v2/actions", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ action, sessionId: sid }),
          });
          onNotify("ok", action === "apply-memories"
            ? ("已将最新编辑的记忆立即应用到当前会话（" + (r.compactionId || "ok") + "）")
            : ("已完成一次蒸馏换页（模式=" + (r.distillMode || "?") + "，折出 " + fmtNum(r.shadowedCount) + " 个节点）"));
          setPickCkId("");
          await load();
        } catch (e) {
          onNotify("err", String((e && e.message) || e));
        } finally {
          setBusy(false);
        }
      };

      const SLOT_ORDER = { constraint: 0, decision: 1, goal: 2, open_issue: 3, progress: 4, next_step: 5, note: 6 };

      const searchedMems = useMemo(() => {
        const list = (ws && ws.memories) || [];
        const q = searchQ.trim().toLowerCase();
        const hit = !q ? list : list.filter((m) => String(m.content || "").toLowerCase().includes(q)
          || String(SLOT_LABEL[m.slot] || "").includes(q));
        return [...hit].sort((a, b) => {
          const al = a.userLocked ? 1 : 0, bl = b.userLocked ? 1 : 0;
          if (al !== bl) return bl - al;
          const ap = a.autoProtected ? 1 : 0, bp = b.autoProtected ? 1 : 0;
          if (ap !== bp) return bp - ap;
          const as = SLOT_ORDER[a.slot] ?? 9, bs = SLOT_ORDER[b.slot] ?? 9;
          if (as !== bs) return as - bs;
          return (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0);
        });
      }, [ws, searchQ]);

      const filteredMems = useMemo(() => {
        if (slotFilter === "all") return searchedMems;
        if (slotFilter === "locked") return searchedMems.filter((m) => !!m.userLocked);
        return searchedMems.filter((m) => m.slot === slotFilter);
      }, [searchedMems, slotFilter]);

      // 注意：所有 hook 必须位于条件 early-return 之前，否则 ws 从 null 变为有值时
      // hook 数量变化会触发 React #310（Rendered more hooks than during the previous render）。
      const promoMap = useMemo(() => {
        const map = new Map();
        for (const p of ((ws && ws.promotionSuggestions) || [])) {
          if (p && p.id) map.set(p.id, p);
        }
        return map;
      }, [ws]);

      if (loading && !ws) return h("div", { className: "clv2-muted", style: { padding: 20 } }, "正在加载工作台…");
      if (err && !ws) return h("div", { className: "clv2-toast err" }, "工作台加载失败：" + err);
      if (!ws) return null;

      const li = ws.liveInfo;
      const snr = ws.snr;
      const snrPct = (snr && snr.metrics) ? Math.round((Number(snr.metrics.snr) || 0) * 100) : null;
      const snrCls = !snr ? ""
        : snr.shouldTrigger ? "warn"
        : (snrPct !== null && snr.thresholds && snr.metrics.snr < snr.thresholds.snrThreshold) ? "warn" : "ok";
      const snrTip = (snr && snr.metrics)
        ? `统计范围=${snr.metrics.scope === "shadow" ? "可折叠区" : "全表面预览"} · 信号=${fmtNum(snr.metrics.signalTokens)} tok · 噪声=${fmtNum(snr.metrics.noiseTokens)} tok（工具 ${fmtNum(snr.metrics.toolNoiseTokens)} · 宿主注入 ${fmtNum(snr.metrics.hostNoiseTokens)} · 重复 ${fmtNum(snr.metrics.duplicateNoiseTokens)}）· 状态=${SNR_REASON_LABEL[snr.reason] || snr.reason}`
        : "";
      const pct = (li && li.contextWindow > 0) ? Math.min(100, Math.round((li.pressureTokens / li.contextWindow) * 100)) : 0;
      const lastGate = ws.gate && ws.gate.lastCheck;
      const ckList = ws.recentCheckpoints || [];
      const activeCk = ckList.find((c) => c.id === pickCkId) || ws.latestCheckpoint || null;
      const diff = activeCk && activeCk.diff;

      const renderMemCard = (m) => {
        const isEdit = editId === m.id;
        const isSel = selMem && selMem.id === m.id;
        const promo = promoMap.get(m.id) || null;
        const tags = Array.isArray(m.tags) ? m.tags : [];
        return h("div", {
          key: m.id,
          className: "clv2-mcard" + (m.userLocked ? " locked" : "") + (isSel ? " sel" : ""),
        },
          h("div", { className: "clv2-mbar" },
            h("span", { className: "clv2-pill" }, SLOT_LABEL[m.slot] || m.slot),
            h("span", { className: "clv2-pill " + (m.scope === "global" ? "acc" : m.scope === "project" ? "ok" : "") },
              SCOPE_LABEL[m.scope] || m.scope),
            m.userLocked ? h("span", { className: "clv2-pill warn", title: "人工锁定：下次 LLM 蒸馏不可覆盖，守门强校验" }, "🔒 已锁定") : null,
            !m.userLocked && m.autoProtected ? h("span", {
              className: "clv2-pill acc",
              title: `自动保护（跨 ${m.survivalCount || 1} 轮存活或硬约束）：受工作集预算豁免与守门强校验，点击下方「取消保护」可解除`,
            }, "🛡️ 自动保护") : null,
            m.supersedesId ? h("span", {
              className: "clv2-pill ok",
              title: `演化替代：已替代旧记忆 (${m.supersedesId})${m.supersededPreview ? " — " + m.supersededPreview : ""}`,
            }, "↪ 替代旧版") : null,
            promo && !m.userLocked ? h("button", {
              className: "clv2-btn sm",
              style: { fontSize: 11, padding: "1px 6px" },
              disabled: busy,
              title: promo.reason,
              onClick: () => promo.recommendedAction === "lock"
                ? actMem(m.id, "lock")
                : actMem(m.id, "scope", { scope: "project" }),
            }, promo.recommendedAction === "lock" ? "⭐ 建议锁定" : "🌐 升为项目共享") : null,
            h("span", { className: "clv2-muted" }, ORIGIN_LABEL[m.origin] || m.origin)),
          tags.length && !isEdit ? h("div", { style: { display: "flex", gap: 4, flexWrap: "wrap", marginTop: 4 } },
            tags.slice(0, 5).map((tg) => h("span", { key: tg, className: "clv2-pill", style: { fontSize: 10, opacity: 0.78 } }, "#" + tg))) : null,
          isEdit
            ? h("div", { style: { marginTop: 8 } },
                h("div", { style: { display: "flex", gap: 8, marginBottom: 6 } },
                  h("select", { className: "clv2-select", value: editSlot, onChange: (e) => setEditSlot(e.target.value) },
                    SLOT_DEFS.map((s) => h("option", { key: s.key, value: s.key }, s.label)))),
                h("textarea", {
                  className: "clv2-ta", value: editText,
                  onChange: (e) => setEditText(e.target.value),
                }),
                h("div", { className: "clv2-mbar", style: { marginTop: 6 } },
                  h("button", {
                    className: "clv2-btn pri sm", disabled: busy || !editText.trim(),
                    onClick: () => actMem(m.id, "edit", { content: editText.trim(), slot: editSlot }),
                  }, "保存并立即生效"),
                  h("button", { className: "clv2-btn sm", onClick: () => setEditId(null) }, "取消")))
            : h("div", { className: "clv2-mtxt" }, m.content),
          !isEdit ? h("div", { className: "clv2-mbar" },
            h("button", {
              className: "clv2-btn sm", disabled: busy,
              onClick: () => { setEditId(m.id); setEditText(m.content); setEditSlot(m.slot); },
            }, "编辑"),
            h("button", {
              className: "clv2-btn sm", disabled: busy,
              onClick: () => actMem(m.id, m.userLocked ? "unlock" : "lock"),
            }, m.userLocked ? "解锁" : "锁定"),
            !m.userLocked && m.autoProtected ? h("button", {
              className: "clv2-btn sm", disabled: busy,
              onClick: () => actMem(m.id, "unprotect"),
            }, "取消保护") : null,
            m.status === "active"
              ? h("button", { className: "clv2-btn sm", disabled: busy, onClick: () => actMem(m.id, "resolve") }, "已解决")
              : h("button", { className: "clv2-btn sm pri", disabled: busy, onClick: () => actMem(m.id, "restore") }, "恢复"),
            h("select", {
              className: "clv2-select", style: { padding: "1px 6px", fontSize: 11 },
              value: m.scope, disabled: busy,
              onChange: (e) => actMem(m.id, "scope", { scope: e.target.value }),
            },
              h("option", { value: "session" }, "域：会话"),
              h("option", { value: "project" }, "域：项目"),
              h("option", { value: "global" }, "域：全局")),
            h("button", { className: "clv2-btn sm", onClick: () => loadSource(m) },
              "溯源" + (m.sourceSeqs && m.sourceSeqs.length ? ` (${m.sourceSeqs.length})` : "")),
            h("button", { className: "clv2-btn sm crit", style: { marginLeft: "auto" }, disabled: busy, onClick: () => actMem(m.id, "delete") }, "删除"))
          : null);
      };

      return h("div", { className: "clv2-view" },
        // 顶部健康条
        h("div", { className: "clv2-ribbon" },
          h("span", { className: "clv2-pill " + (ws.live ? "ok" : "") },
            h("span", { className: "clv2-dot", style: { background: ws.live ? "var(--cl-ok)" : "var(--cl-ink3)" } }),
            ws.live ? "活会话在线" : "历史会话"),
          li ? h("span", { style: { fontSize: 12, display: "inline-flex", alignItems: "center", gap: 6 } },
            "上下文 ",
            h("strong", null, fmtNum(li.pressureTokens) + (li.contextWindow ? (" / " + fmtNum(li.contextWindow)) : "") + " tok"),
            li.contextWindow ? h("span", { className: "clv2-bar" }, h("i", { style: { width: pct + "%" } })) : null,
            h("span", { className: "clv2-muted" }, `(${li.surfaceTurns} 轮 · ${li.surfaceNodes} 节点)`)) : null,
          snr && snr.metrics
            ? h("span", { className: "clv2-pill " + snrCls, title: snrTip },
                `信噪比 ${snrPct}% · 噪声 ${fmtNum(snr.metrics.noiseTokens)} tok`
                + (snr.coldStart ? " · 冷启" : "")
                + (snr.shouldTrigger ? " · 待换页" : ""))
            : null,
          ws.recallSummary && ws.recallSummary.injectedCount > 0
            ? h("span", {
                className: "clv2-pill ok",
                title: `累计自动召回 ${ws.recallSummary.injectedCount} 次 · 共注入 ${fmtNum(ws.recallSummary.totalInjectedTokens)} tok · 均耗时 ${ws.recallSummary.avgMs}ms`,
              },
              `自动召回 ${ws.recallSummary.injectedCount} 次`
              + (ws.recallSummary.citationRate !== null ? ` · 引用率 ${Math.round(ws.recallSummary.citationRate * 100)}%` : ""))
            : null,
          ws.latestCheckpoint
            ? h("span", { className: "clv2-pill acc" },
                `最近换页：${TRIGGER_LABEL[ws.latestCheckpoint.triggerSource] || ws.latestCheckpoint.triggerSource} · ${ws.latestCheckpoint.distillMode} · ${fmtNum(ws.latestCheckpoint.afterTokens)} tok`)
            : h("span", { className: "clv2-muted" }, "本会话尚未换页"),
          h("div", { style: { display: "flex", gap: 4, flexWrap: "wrap" } },
            CRITERIA_META.map(([k, lbl]) => {
              const c = lastGate && lastGate.criteria ? lastGate.criteria[k] : null;
              const cls = c === true ? "ok" : c === false ? "crit" : "";
              const tip = lastGate && lastGate.reasons && lastGate.reasons.length
                ? lastGate.reasons.map((r) => { const ex = explainGateReason(r); return ex.title + (ex.advice ? "｜" + ex.advice : ""); }).join("\n")
                : (lastGate ? `6 判据正常（耗时 ${lastGate.checkMs}ms）` : "尚未触发守门");
              return h("span", { key: k, className: "clv2-pill " + cls, title: tip }, lbl);
            })),
          h("div", { style: { display: "flex", gap: 6, marginLeft: "auto", flexWrap: "wrap", alignItems: "center" } },
            ws.live && ws.liveSyncStatus && ws.liveSyncStatus.pendingLiveInjectCount > 0 ? h("span", {
              className: "clv2-pill ok",
              title: "该会话尚未触发首次换页，人工锁定记忆将在下一推理步通过 DSH 原生 runtime-context 自动生效",
            }, `⚡ 下轮自动生效 ${ws.liveSyncStatus.pendingLiveInjectCount} 条`) : null,
            ws.live && ws.hasPendingEdits ? h("button", {
              className: "clv2-btn warn", disabled: busy,
              onClick: () => doAction("apply-memories"),
            }, "● 重新同步到当前会话") : null,
            ws.live ? h("button", {
              className: "clv2-btn pri", disabled: busy,
              onClick: () => doAction("distill-now"),
            }, busy ? "处理中…" : "立即蒸馏换页") : null,
            ws.canUndo ? h("button", { className: "clv2-btn", disabled: busy, onClick: doUndo }, "撤销修订") : null,
            ws.sessionId && openSession ? h("button", {
              className: "clv2-btn", onClick: () => openSession(ws.sessionId),
            }, "进入会话") : null,
            h("button", { className: "clv2-btn", disabled: busy, onClick: load }, "刷新"))),

        // 主体左右分栏
        h("div", { className: "clv2-split" },
          // 左栏：生效工作集（槽位快筛芯片 + 优先级排序分页 + 已解决区独立分页）
          h("div", { className: "clv2-pane", ref: memPaneRef },
            h("div", { className: "clv2-pane-hd" },
              h("h3", null, `生效工作记忆（${filteredMems.length} 条 · ~${fmtNum(ws.renderedWorkingSet && ws.renderedWorkingSet.tokens)} tok）`),
              h("div", { style: { display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" } },
                h("input", {
                  className: "clv2-input", style: { width: 150 }, placeholder: "筛选记忆…",
                  value: searchQ, onChange: (e) => { setSearchQ(e.target.value); setMemPage(1); },
                }),
                h("button", { className: "clv2-btn pri", onClick: () => setAdding(!adding) }, adding ? "收起" : "+ 新增硬约束 / 记忆"))),

            // 槽位快筛芯片条（仅展示非空槽位 + 仅锁定）
            searchedMems.length > 0 ? (() => {
              const lockedN = searchedMems.filter((m) => !!m.userLocked).length;
              return h("div", { className: "clv2-slot-bar" },
                h("button", {
                  className: "clv2-chip" + (slotFilter === "all" ? " on" : ""),
                  onClick: () => { setSlotFilter("all"); setMemPage(1); },
                }, `全部 (${searchedMems.length})`),
                lockedN > 0 ? h("button", {
                  className: "clv2-chip" + (slotFilter === "locked" ? " on" : ""),
                  onClick: () => { setSlotFilter(slotFilter === "locked" ? "all" : "locked"); setMemPage(1); },
                }, `🔒 仅锁定 (${lockedN})`) : null,
                SLOT_DEFS.map((sd) => {
                  const cnt = searchedMems.filter((m) => m.slot === sd.key).length;
                  if (!cnt) return null;
                  return h("button", {
                    key: sd.key,
                    className: "clv2-chip" + (slotFilter === sd.key ? " on" : ""),
                    onClick: () => { setSlotFilter(slotFilter === sd.key ? "all" : sd.key); setMemPage(1); },
                  },
                    h("span", { className: "clv2-dot", style: { background: sd.color, width: 6, height: 6 } }),
                    `${sd.label} (${cnt})`);
                }));
            })() : null,

            // 内联新增表单
            adding ? h("div", { className: "clv2-mcard locked", style: { background: "var(--cl-card2)", marginBottom: 12 } },
              h("div", { className: "clv2-mbar", style: { marginBottom: 8 } },
                h("select", { className: "clv2-select", value: newSlot, onChange: (e) => setNewSlot(e.target.value) },
                  SLOT_DEFS.map((s) => h("option", { key: s.key, value: s.key }, s.label))),
                h("select", { className: "clv2-select", value: newScope, onChange: (e) => setNewScope(e.target.value) },
                  h("option", { value: "session" }, "作用域：当前会话"),
                  h("option", { value: "project" }, "作用域：项目共享"),
                  h("option", { value: "global" }, "作用域：全局共享")),
                h("label", { style: { fontSize: 12, display: "inline-flex", alignItems: "center", gap: 4, cursor: "pointer" } },
                  h("input", { type: "checkbox", checked: newLocked, onChange: (e) => setNewLocked(!!e.target.checked) }),
                  "锁定 🔒（LLM 不可覆盖）")),
              h("textarea", {
                className: "clv2-ta", value: newText,
                placeholder: "输入一条明确约束、决策或备忘（如：生产环境禁止同步 execFileSync；改完后须跑全量回归）",
                onChange: (e) => setNewText(e.target.value),
              }),
              h("div", { className: "clv2-mbar", style: { marginTop: 6 } },
                h("button", { className: "clv2-btn pri", disabled: busy || !newText.trim(), onClick: createMem }, "保存并立即生效"),
                h("button", { className: "clv2-btn", onClick: () => { setAdding(false); setNewText(""); } }, "取消"))) : null,

            // Iter 14：DSH 宿主全局与工作区约束只读镜像（单一真源，绝不重复写入工作集正文）
            ws.hostInstructions && Array.isArray(ws.hostInstructions.sources) && ws.hostInstructions.sources.length
              ? h("div", { style: { marginBottom: 10 } },
                  h("div", { className: "clv2-sec-hd", style: { cursor: "pointer" }, onClick: () => setShowHostInst(!showHostInst) },
                    h("span", null, "🌐 宿主全局与工作区约束（由智能体设置直注 · 只读 · 不占工作集预算）"),
                    h("span", { style: { display: "inline-flex", gap: 6, alignItems: "center" } },
                      h("span", { className: "clv2-pill" },
                        `${ws.hostInstructions.totalSources} 源 · ~${fmtNum(ws.hostInstructions.totalTokens)} tok`),
                      h("button", {
                        className: "clv2-btn sm",
                        onClick: (e) => { e.stopPropagation(); setShowHostInst(!showHostInst); },
                      }, showHostInst ? "收起" : "展开查看"))),
                  h("div", {
                    className: "clv2-mcard",
                    style: { borderLeft: "3px solid var(--cl-acc)", background: "var(--cl-bg2)", padding: "8px 10px" },
                  },
                    !showHostInst
                      ? h("div", { style: { display: "flex", flexDirection: "column", gap: 4 } },
                          h("div", { style: { display: "flex", gap: 6, flexWrap: "wrap" } },
                            ws.hostInstructions.sources.map((src) =>
                              h("span", {
                                key: src.id,
                                className: "clv2-pill acc",
                                title: src.path,
                                style: { fontSize: 11 },
                              }, `${src.label} (~${fmtNum(src.tokens)} tok)`))),
                          h("div", { className: "clv2-muted", style: { fontSize: 11 } },
                            ws.hostInstructions.note || "由 DSH 宿主原生通道直注（单一真源），请在智能体设置或对应 AGENTS.md 中维护。"))
                      : h("div", { style: { display: "flex", flexDirection: "column", gap: 8 } },
                          h("div", { className: "clv2-muted", style: { fontSize: 11 } },
                            "以下约束由 DSH 宿主通过 System Prompt / agent-instructions 原生直注（单一真源），ContextLedger 仅作只读全景对照，绝不重复写入工作集以节省 Token。如需修改请前往智能体设置或对应指令文件。"),
                          ws.hostInstructions.sources.map((src) =>
                            h("div", {
                              key: src.id,
                              style: { padding: "6px 8px", borderRadius: 6, background: "var(--cl-card)", border: "1px solid var(--cl-bd)" },
                            },
                              h("div", { style: { display: "flex", justifyContent: "space-between", gap: 8, alignItems: "center", marginBottom: 4 } },
                                h("strong", { style: { fontSize: 12, color: "var(--cl-ink)" } }, src.label),
                                h("span", { className: "clv2-muted", style: { fontSize: 10.5 } }, `${src.path} · ~${fmtNum(src.tokens)} tok`)),
                              Array.isArray(src.summaryLines) && src.summaryLines.length
                                ? h("ul", { style: { margin: "4px 0 6px 16px", padding: 0, fontSize: 11.5, color: "var(--cl-ink2)" } },
                                    src.summaryLines.map((ln, idx) => h("li", { key: idx, style: { marginBottom: 2 } }, ln)))
                                : null,
                              h("details", { style: { fontSize: 11, color: "var(--cl-ink3)" } },
                                h("summary", { style: { cursor: "pointer", userSelect: "none" } }, `查看原文只读片段（${fmtNum(src.chars)} 字符）`),
                                h("pre", {
                                  style: {
                                    marginTop: 6, padding: 8, borderRadius: 6, background: "var(--cl-bg2)",
                                    whiteSpace: "pre-wrap", wordBreak: "break-word", maxHeight: 220, overflowY: "auto",
                                    fontSize: 11, lineHeight: 1.45, color: "var(--cl-ink2)",
                                  },
                                }, src.content)))))))
              : null,

            // 必保留区（superagent-mode 只读真源，Iter 13 fail-closed + 同项目强弱分层）
            ws.mustKeep && ws.mustKeep.status === "ok" && ws.mustKeep.items && ws.mustKeep.items.length
              ? h("div", { style: { marginBottom: 10 } },
                  h("div", { className: "clv2-sec-hd" },
                    h("span", null, "📌 未结事项·必保留（本会话 · Tier 0 确定性置顶）"),
                    h("span", { className: "clv2-pill ok" }, ws.mustKeep.total + " 条")),
                  h("div", { className: "clv2-mcard", style: { borderLeft: "3px solid var(--cl-ok)" } },
                    ws.mustKeep.items.map((it, idx) =>
                      h("div", { key: idx, style: { fontSize: 12, padding: "2px 0", color: "var(--cl-ink2)" } },
                        h("strong", { style: { color: "var(--cl-ink)", marginRight: 6 } }, `[${it.id}|${it.state}]`),
                        it.title))))
              : null,

            // 同项目其他会话弱参考区（不进 Tier 0、不入守门强校验）
            ws.mustKeep && Array.isArray(ws.mustKeep.peerItems) && ws.mustKeep.peerItems.length
              ? h("div", { style: { marginBottom: 10 } },
                  h("div", { className: "clv2-sec-hd" },
                    h("span", null, "📎 同项目其他会话未结（仅供参考 · 非本会话指派不进 Tier 0）"),
                    h("span", { className: "clv2-pill" },
                      ws.mustKeep.peerShown + (ws.mustKeep.peerTotal > ws.mustKeep.peerShown ? "/" + ws.mustKeep.peerTotal : "") + " 条")),
                  h("div", { className: "clv2-mcard", style: { borderLeft: "3px solid var(--cl-warn)", opacity: 0.92 } },
                    ws.mustKeep.peerItems.map((it, idx) =>
                      h("div", { key: idx, style: { fontSize: 12, padding: "2px 0", color: "var(--cl-ink2)" } },
                        h("strong", { style: { color: "var(--cl-ink)", marginRight: 6 } }, `[${it.id}|${it.state}|同项目]`),
                        it.title))))
              : null,

            // 客观展示已隔离的跨项目/其他会话/全局/过期未结项（零污染自证）
            (() => {
              const f = ws.mustKeep && ws.mustKeep.filtered;
              if (!f) return null;
              const blocked = (f.otherSession || 0) + (f.otherProject || 0) + (f.globalOrOrphan || 0) + (f.stalePeer || 0);
              if (blocked <= 0) return null;
              const parts = [];
              if (f.otherProject) parts.push(`异项目 ${f.otherProject}`);
              if (f.otherSession) parts.push(`他会话 ${f.otherSession}`);
              if (f.globalOrOrphan) parts.push(`全局/无归属 ${f.globalOrOrphan}`);
              if (f.stalePeer) parts.push(`超14天旧项 ${f.stalePeer}`);
              return h("div", {
                className: "clv2-muted",
                style: { fontSize: 11, marginBottom: 10, padding: "4px 8px", borderRadius: 6, background: "var(--cl-bg2)" },
              }, `🛡️ 已按 fail-closed 规则隔离 ${blocked} 条非本域未结项（${parts.join(" · ")}），不注入本会话工作记忆`);
            })(),

            // 优先级排序分页后的生效工作记忆（当前页内按槽位轻分组，锁定约束稳居首页顶部）
            (() => {
              if (!filteredMems.length) {
                return h("div", { className: "clv2-muted", style: { padding: "24px 8px", textAlign: "center" } },
                  (searchQ.trim() || slotFilter !== "all")
                    ? "当前筛选条件下暂无匹配记忆（点击「全部」或清空关键词查看全量）。"
                    : "当前会话尚无结构化记忆。点击右上角「+ 新增硬约束 / 记忆」手动录入，或待下次换页时由 LLM 自动提炼。");
              }
              const effSize = memPageSize === 0 ? filteredMems.length : Math.max(1, memPageSize);
              const memPages = Math.max(1, Math.ceil(filteredMems.length / effSize));
              const safeMemPage = Math.max(1, Math.min(memPage, memPages));
              const pageMems = memPageSize === 0
                ? filteredMems
                : filteredMems.slice((safeMemPage - 1) * effSize, safeMemPage * effSize);
              const groups = [];
              const gMap = new Map();
              for (const m of pageMems) {
                const k = m.slot || "note";
                let g = gMap.get(k);
                if (!g) { g = { key: k, items: [] }; gMap.set(k, g); groups.push(g); }
                g.items.push(m);
              }
              return [
                ...groups.map((g) => h("div", { key: "sg-" + g.key },
                  h("div", { className: "clv2-sec-hd" },
                    h("span", { className: "clv2-dot", style: { background: SLOT_COLOR[g.key] || "var(--cl-ink3)" } }),
                    h("span", null, SLOT_LABEL[g.key] || g.key),
                    h("span", { className: "clv2-muted" }, "(" + g.items.length + ")")),
                  g.items.map(renderMemCard))),
                h(PaginationBar, {
                  key: "mem-pg",
                  page: safeMemPage,
                  total: filteredMems.length,
                  pageSize: memPageSize,
                  pageSizeOptions: [12, 24, 0],
                  unitLabel: "条",
                  onPageChange: (p) => { setMemPage(p); scrollAnchor(memPaneRef); },
                  onPageSizeChange: setMemPageSize,
                }),
              ];
            })(),

            // 已解决折叠区（独立分页 8 条/页，不顶飞主工作集）
            ws.resolved && ws.resolved.length
              ? (() => {
                  const resAll = ws.resolved;
                  const resPageSize = 8;
                  const resPages = Math.max(1, Math.ceil(resAll.length / resPageSize));
                  const safeResPage = Math.max(1, Math.min(resPage, resPages));
                  const resSlice = resAll.slice((safeResPage - 1) * resPageSize, safeResPage * resPageSize);
                  return h("div", { style: { marginTop: 14, paddingTop: 10, borderTop: "1px solid var(--cl-line)" } },
                    h("button", { className: "clv2-btn sm", onClick: () => setShowResolved(!showResolved) },
                      (showResolved ? "▾ 收起" : "▸ 查看") + ` 已解决记忆 (${resAll.length})`),
                    showResolved ? h("div", { style: { marginTop: 8 } },
                      resSlice.map(renderMemCard),
                      h(PaginationBar, {
                        compact: true,
                        page: safeResPage,
                        total: resAll.length,
                        pageSize: resPageSize,
                        unitLabel: "条",
                        onPageChange: setResPage,
                      })) : null);
                })()
              : null),

          // 右栏：换页 Diff / 原文溯源 / 完整工作集预览（宽屏 Sticky + 内部自适应滚动）
          h("div", { className: "clv2-pane clv2-pane-sticky" },
            h("div", { className: "clv2-pane-hd" },
              h("div", { style: { display: "flex", gap: 4 } },
                h("button", { className: "clv2-tab" + (rightTab === "diff" ? " on" : ""), onClick: () => setRightTab("diff") }, "换页 Diff"),
                h("button", { className: "clv2-tab" + (rightTab === "source" ? " on" : ""), onClick: () => setRightTab("source") }, "原文溯源"),
                h("button", { className: "clv2-tab" + (rightTab === "raw" ? " on" : ""), onClick: () => setRightTab("raw") }, "工作集预览")),
              rightTab === "diff" && ckList.length > 1
                ? h("select", {
                    className: "clv2-select", style: { maxWidth: 180, fontSize: 11 },
                    value: activeCk ? activeCk.id : "",
                    onChange: (e) => setPickCkId(e.target.value),
                  }, ckList.map((c) => h("option", { key: c.id, value: c.id }, `${fmtTime(c.createdAt)} · ${c.distillMode}`)))
                : null),

            // Tab A: 换页 Diff
            rightTab === "diff"
              ? (activeCk
                ? h("div", null,
                    h("div", { className: "clv2-mbar", style: { marginBottom: 10 } },
                      h("span", { className: "clv2-pill acc" }, (TRIGGER_LABEL[activeCk.triggerSource] || activeCk.triggerSource) + " · " + activeCk.distillMode),
                      activeCk.model ? h("span", { className: "clv2-pill" }, activeCk.model + (activeCk.reasoningEffort ? ` (${activeCk.reasoningEffort})` : "")) : null,
                      h("span", { className: "clv2-pill ok" }, `${fmtNum(activeCk.beforeTokens)} → ${fmtNum(activeCk.afterTokens)} tok`),
                      h("span", { className: "clv2-muted" }, fmtTime(activeCk.createdAt))),
                    activeCk.triggerBasis
                      ? h("div", { className: "clv2-muted", style: { marginBottom: 6 } }, "触发依据：" + activeCk.triggerBasis)
                      : null,
                    activeCk.shadowStartSeq != null
                      ? h("div", { className: "clv2-muted", style: { marginBottom: 10 } },
                          `折叠区间：seq ${activeCk.shadowStartSeq}..${activeCk.shadowEndSeq}（共 ${activeCk.shadowedCount} 个节点） · 耗时 ${activeCk.durationMs}ms`)
                      : null,
                    diff
                      ? (() => {
                          const renderDiffGroup = (gKey, cls, prefix, arr) => {
                            const list = Array.isArray(arr) ? arr : [];
                            if (!list.length) return null;
                            const CAP = 8;
                            const full = !!diffExpand[gKey];
                            const shown = full ? list : list.slice(0, CAP);
                            return [
                              ...shown.map((x, i) => h("div", { key: gKey + i, className: "clv2-diff-row " + cls }, `${prefix} [${SLOT_LABEL[x.slot] || x.slot}] ${x.content}`)),
                              list.length > CAP ? h("button", {
                                key: gKey + "-more",
                                className: "clv2-btn sm",
                                style: { alignSelf: "flex-start" },
                                onClick: () => setDiffExpand((p) => ({ ...p, [gKey]: !p[gKey] })),
                              }, full ? "收起" : `展开余下 ${list.length - CAP} 条`) : null,
                            ];
                          };
                          return h("div", { className: "clv2-diff-box" },
                            renderDiffGroup("lk", "lock", "🔒", diff.lockedKept),
                            renderDiffGroup("rp", "add", "↪", (diff.replaced || []).map((x) => ({
                              ...x,
                              content: x.before ? `${x.content}（替代：${x.before}）` : x.content,
                            }))),
                            renderDiffGroup("ad", "add", "+", diff.added),
                            renderDiffGroup("rm", "rem", "-", diff.removed),
                            renderDiffGroup("kp", "keep", "=", diff.kept));
                        })()
                      : h("div", { className: "clv2-muted", style: { marginBottom: 8 } },
                          "该次换页为非增量模式（如官方摘要保留或降级保底），下方为完整落地正文："),
                    activeCk.workingSet ? h("div", { style: { marginTop: 12 } },
                      h("div", { className: "clv2-sec-hd" }, "本次落地工作集正文"),
                      h("pre", { className: "clv2-pre" }, activeCk.workingSet)) : null)
                : h("div", { className: "clv2-muted", style: { padding: 20, textAlign: "center" } }, "该会话暂无换页记录。"))
              : null,

            // Tab B: 原文溯源（独立分页 10 条/页）
            rightTab === "source"
              ? (() => {
                  const srcAll = srcState.items || [];
                  const srcPageSize = 10;
                  const srcPages = Math.max(1, Math.ceil(srcAll.length / srcPageSize));
                  const safeSrcPage = Math.max(1, Math.min(srcPage, srcPages));
                  const srcSlice = srcAll.slice((safeSrcPage - 1) * srcPageSize, safeSrcPage * srcPageSize);
                  return h("div", null,
                    selMem ? h("div", { className: "clv2-mcard sel", style: { marginBottom: 10 } },
                      h("div", { className: "clv2-muted" }, "当前选中记忆："),
                      h("div", { style: { marginTop: 4, fontWeight: 500 } }, selMem.content)) : null,
                    srcState.loading ? h("div", { className: "clv2-muted" }, "正在读取会话原文…")
                      : srcSlice.length
                        ? [
                            ...srcSlice.map((it) =>
                              h("div", { key: it.seq, className: "clv2-src-item" },
                                h("div", { className: "clv2-mbar", style: { marginBottom: 4 } },
                                  h("span", { className: "clv2-pill " + (it.role === "user" ? "acc" : "ok") }, it.role),
                                  h("span", { className: "clv2-muted" }, `seq=${it.seq} · ~${fmtNum(it.tokens)} tok`),
                                  it.time ? h("span", { className: "clv2-muted" }, fmtTime(it.time)) : null),
                                h("div", { style: { fontSize: 12, whiteSpace: "pre-wrap", wordBreak: "break-word", lineHeight: 1.5 } }, it.text))),
                            h(PaginationBar, {
                              key: "src-pg",
                              compact: true,
                              page: safeSrcPage,
                              total: srcAll.length,
                              pageSize: srcPageSize,
                              unitLabel: "条片段",
                              onPageChange: setSrcPage,
                            }),
                          ]
                        : h("div", { className: "clv2-muted", style: { padding: 16, textAlign: "center" } },
                            srcState.note || "点击左侧任意记忆卡片上的「溯源」按钮，即可查看其对应的原始对话片段。"));
                })()
              : null,

            // Tab C: 完整工作集实时预览
            rightTab === "raw"
              ? h("div", null,
                  h("div", { className: "clv2-muted", style: { marginBottom: 8 } },
                    "下方展示当前 SQLite 活跃记忆 + 未结必保留项实时渲染出的工作集文本（含你刚刚编辑的内容）："),
                  h("pre", { className: "clv2-pre" }, (ws.renderedWorkingSet && ws.renderedWorkingSet.text) || "（当前工作集为空）"))
              : null)));
    }

