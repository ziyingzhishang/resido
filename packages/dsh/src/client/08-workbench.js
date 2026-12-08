    // ==================== 会话内「记忆账本」视图（同时承载顶栏 conversation.view 与右侧分栏 sidebar.right） ====================
    const _pendingSubTabBySid = new Map();

    function SessionLedgerView(props) {
      useI18n();
      const sid = String((props && (props.clSessionId || props.sessionId)) || "");
      const mode = (props && props.clMode) === "sidebar" ? "sidebar" : "conv";
      const [subTab, setSubTab] = useState(() => {
        const p = sid && _pendingSubTabBySid.get(sid);
        if (p === "timeline" || p === "workspace") { _pendingSubTabBySid.delete(sid); return p; }
        return "workspace";
      });
      const [toast, setToast] = useState(null);

      const onNotify = useCallback((kind, text) => {
        setToast({ kind, text, at: Date.now() });
      }, []);

      useEffect(() => {
        if (!sid) return;
        const p = _pendingSubTabBySid.get(sid);
        if (p === "timeline" || p === "workspace") {
          _pendingSubTabBySid.delete(sid);
          setSubTab(p);
        }
      }, [sid]);

      useEffect(() => {
        if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
        const onNav = (ev) => {
          const d = ev && ev.detail;
          if (d && d.sessionId === sid && (d.subTab === "workspace" || d.subTab === "timeline")) {
            setSubTab(d.subTab);
          }
        };
        window.addEventListener("cl:session-nav", onNav);
        return () => window.removeEventListener("cl:session-nav", onNav);
      }, [sid]);

      useEffect(() => {
        if (!toast) return;
        const t = setTimeout(() => setToast(null), 5000);
        return () => clearTimeout(t);
      }, [toast]);

      const openSidebar = props && typeof props.clOpenSidebar === "function" ? props.clOpenSidebar : null;
      const openFullView = props && typeof props.clOpenFullView === "function" ? props.clOpenFullView : null;
      const openCockpit = props && typeof props.clOpenCockpit === "function" ? props.clOpenCockpit : null;
      const openConvView = props && typeof props.openView === "function" ? props.openView : null;

      const rootProps = {
        className: "clv2 clv2-embedded " + (mode === "sidebar" ? "clv2-in-sidebar" : "clv2-in-conv"),
      };
      if (mode === "conv") {
        rootProps["data-cl-hide-composer"] = "true";
        rootProps["data-conversation-composer-overlay"] = "true";
      }

      useEffect(() => { ensureStylesMounted(); }, []);

      return h("div", rootProps,
        h("div", { className: "clv2-subtop" },
          h("div", { style: { display: "inline-flex", alignItems: "center", gap: 8, flexWrap: "wrap" } },
            h("span", { className: "clv2-brand", style: { fontSize: 12.5 } },
              h("span", { className: "clv2-dot", style: { background: "var(--cl-acc)" } }),
              t("nav.memoryLedger")),
            h("div", { className: "ck-seg" },
              h("button", { className: subTab === "workspace" ? "on" : "", onClick: () => setSubTab("workspace") }, t("nav.subWorkingMemory")),
              h("button", { className: subTab === "timeline" ? "on" : "", onClick: () => setSubTab("timeline") }, t("nav.subOpsLog")))),
          h("div", { style: { display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" } },
            mode === "conv" && openSidebar ? h("button", {
              className: "clv2-btn sm",
              title: t("nav.pinSidebarTip"),
              onClick: () => {
                openSidebar(sid);
                if (openConvView) { try { openConvView("chat"); } catch {} }
              },
            }, t("nav.pinSidebar")) : null,
            mode === "sidebar" && openFullView ? h("button", {
              className: "clv2-btn sm",
              title: t("nav.expandFullTip"),
              onClick: () => openFullView(sid, subTab),
            }, t("nav.expandFull")) : null,
            openCockpit ? h("button", {
              className: "clv2-btn sm",
              title: t("nav.openCockpitTip"),
              onClick: () => openCockpit(sid),
            }, t("nav.openCockpit")) : null,
            h(LocalePicker, { compact: true, onChanged: (msg) => onNotify("ok", msg) }))),
        h("div", { className: "clv2-body" },
          toast ? h("div", { className: "clv2-toast " + (toast.kind || "") }, (toast.kind === "err" ? "⚠ " : "✓ ") + toast.text) : null,
          !sid
            ? h("div", { className: "clv2-muted", style: { padding: 20, textAlign: "center" } }, t("nav.noSessionBound"))
            : subTab === "workspace"
              ? h(WorkspaceView, { sessionId: sid, onNotify, openSession: null })
              : h(TimelineView, {
                  sessionId: sid,
                  lockSession: true,
                  onNotify,
                  onOpenWorkspace: () => setSubTab("workspace"),
                })));
    }

    // ==================== 顶层全局工作台容器（收敛为 3 个纯粹全局 Tab：全局驾驶舱 / 全局时间线 / 策略与模型） ====================
    function readSavedTab() {
      try {
        const v = typeof localStorage !== "undefined"
          ? (localStorage.getItem("resido-tab") || localStorage.getItem("cl-v2-tab"))
          : "";
        if (v === "cockpit" || v === "timeline" || v === "settings") return v;
      } catch { /* ignore */ }
      return "cockpit";
    }

    function ContextLedgerWorkbench(props) {
      useI18n();
      const [tab, setTabState] = useState(readSavedTab);
      const [sessions, setSessions] = useState([]);
      const [selectedSid, setSelectedSid] = useState("");
      const [cockpitScopeSid, setCockpitScopeSid] = useState("");
      const [drilledFromCockpit, setDrilledFromCockpit] = useState(false);
      const [tlFilter, setTlFilter] = useState("all");
      const [tlOnlyCurrent, setTlOnlyCurrent] = useState(false);
      const [tlTimeRange, setTlTimeRange] = useState(null);
      const [toast, setToast] = useState(null);

      const setTab = useCallback((next) => {
        const safe = (next === "cockpit" || next === "timeline" || next === "settings") ? next : "cockpit";
        setTabState(safe);
        if (safe === "cockpit") setDrilledFromCockpit(false);
        try { if (typeof localStorage !== "undefined") localStorage.setItem("resido-tab", safe); } catch { /* ignore */ }
      }, []);

      const onNotify = useCallback((kind, text) => {
        setToast({ kind, text, at: Date.now() });
      }, []);

      const back = props && typeof props.clBack === "function" ? props.clBack : null;
      const rawOpenSession = props && typeof props.clOpenSession === "function" ? props.clOpenSession : null;
      const rawOpenLedger = props && typeof props.clOpenSessionLedger === "function" ? props.clOpenSessionLedger : null;
      const rawOpenSidebar = props && typeof props.clOpenSessionSidebar === "function" ? props.clOpenSessionSidebar : null;

      const openSession = useCallback((sid) => {
        if (!sid) return false;
        if (!rawOpenSession) {
          onNotify("err", t("nav.errHostNavNotReady"));
          return false;
        }
        const ok = rawOpenSession(sid);
        if (!ok) {
          onNotify("err", t("nav.errOpenSession", { sid: shortSid(sid) }));
        }
        return ok;
      }, [rawOpenSession, onNotify]);

      const openSessionLedger = useCallback((sid, subTab = "workspace") => {
        if (!sid) return false;
        if (rawOpenLedger) {
          const ok = rawOpenLedger(sid, subTab);
          if (!ok) onNotify("err", t("nav.errOpenLedger", { sid: shortSid(sid) }));
          return ok;
        }
        return openSession(sid);
      }, [rawOpenLedger, openSession, onNotify]);

      const openSessionSidebar = useMemo(() => {
        if (!rawOpenSidebar) return null;
        return (sid) => {
          if (!sid) return false;
          const ok = rawOpenSidebar(sid);
          if (!ok) onNotify("err", t("nav.errOpenSidebar", { sid: shortSid(sid) }));
          return ok;
        };
      }, [rawOpenSidebar, onNotify]);

      const onNavigate = useCallback((nextTab, opts = {}) => {
        if (opts && opts.sessionId) {
          setSelectedSid(opts.sessionId);
        }
        // 单会话「工作台」需求全部直达目标会话顶栏的「记忆账本」视图
        if (nextTab === "workspace") {
          const sid = (opts && opts.sessionId) || selectedSid || (sessions[0] && sessions[0].sessionId) || "";
          if (sid) openSessionLedger(sid, "workspace");
          else onNotify("err", t("nav.errNoSession"));
          return;
        }
        if (nextTab === "timeline") {
          setTlFilter((opts && opts.filter) || "all");
          if (opts && opts.onlyCurrent !== undefined) setTlOnlyCurrent(!!opts.onlyCurrent);
          setTlTimeRange((opts && opts.timeRange) || null);
        }
        setDrilledFromCockpit(nextTab !== "cockpit" && !!(opts && opts.fromCockpit));
        setTab(nextTab);
      }, [setTab, selectedSid, sessions, openSessionLedger, onNotify]);

      useEffect(() => {
        if (!toast) return;
        const t = setTimeout(() => setToast(null), 5000);
        return () => clearTimeout(t);
      }, [toast]);

      const loadSessions = useCallback(async () => {
        try {
          const j = await apiJson("/api/resido/v2/sessions");
          const list = j.sessions || [];
          setSessions(list);
          setSelectedSid((prev) => prev || (list[0] && list[0].sessionId) || "");
        } catch { /* ignore */ }
      }, []);

      useEffect(() => { ensureStylesMounted(); }, []);
      useEffect(() => { loadSessions(); }, [loadSessions]);

      const curSessObj = sessions.find((s) => s.sessionId === selectedSid) || null;

      return h("div", { className: "clv2" },
        h("div", { className: "clv2-top", "data-window-drag": true },
          back ? h("button", { className: "clv2-back", onClick: back }, t("nav.backMain")) : null,
          h("span", { className: "clv2-brand" },
            h("span", { className: "clv2-dot", style: { background: "var(--cl-acc)" } }),
            t("nav.workbench")),
          h("div", { className: "clv2-tabs" },
            h("button", { className: "clv2-tab" + (tab === "cockpit" ? " on" : ""), onClick: () => setTab("cockpit") }, t("nav.tabCockpit")),
            h("button", { className: "clv2-tab" + (tab === "timeline" ? " on" : ""), onClick: () => setTab("timeline") }, t("nav.tabTimeline")),
            h("button", { className: "clv2-tab" + (tab === "settings" ? " on" : ""), onClick: () => setTab("settings") }, t("nav.tabSettings"))),
          h(LocalePicker, { onChanged: (msg) => onNotify("ok", msg) })),
        h("div", { className: "clv2-body" + (tab === "settings" ? " clv2-body-settings" : "") },
          toast ? h("div", { className: "clv2-toast " + (toast.kind || "") }, (toast.kind === "err" ? "⚠ " : "✓ ") + toast.text) : null,
          drilledFromCockpit && tab !== "cockpit" ? h("div", { className: "clv2-drill-bar" },
            h("div", { style: { display: "flex", alignItems: "center", gap: 8 } },
              h("button", { className: "clv2-btn sm pri", onClick: () => setTab("cockpit") }, t("nav.backCockpit")),
              curSessObj && tlOnlyCurrent ? h("span", { className: "clv2-muted" }, t("nav.focusSession", { title: curSessObj.title || shortSid(curSessObj.sessionId) })) : null),
            selectedSid ? h("div", { style: { display: "inline-flex", gap: 6 } },
              h("button", { className: "clv2-btn sm pri", onClick: () => openSessionLedger(selectedSid, "workspace") }, t("nav.openLedger")),
              h("button", { className: "clv2-btn sm", onClick: () => openSession(selectedSid) }, t("nav.openChat"))) : null) : null,
          tab === "cockpit"
            ? h(CockpitView, {
                scopeSid: cockpitScopeSid,
                onSelectSid: (sid) => { setCockpitScopeSid(sid); if (sid) setSelectedSid(sid); },
                onNavigate, onNotify, openSession, openSessionLedger, openSessionSidebar,
              })
            : tab === "timeline"
              ? h(TimelineView, {
                  sessionId: selectedSid,
                  sessionTitle: curSessObj ? (curSessObj.title || shortSid(curSessObj.sessionId)) : "",
                  onClearSession: () => setTlOnlyCurrent(false),
                  onNotify,
                  initialFilter: tlFilter,
                  initialOnlyCurrent: tlOnlyCurrent,
                  initialTimeRange: tlTimeRange,
                  onClearTimeRange: () => setTlTimeRange(null),
                  onOpenWorkspace: (sid) => openSessionLedger(sid, "workspace"),
                })
            : h(SettingsView, { onNotify, onSessionsChanged: loadSessions })));
    }

    const CONV_VIEW_ID = "contextledger-session";
    const SIDEBAR_TAB_ID = "@resido/dsh/sidebar";
    const SIDEBAR_TAB_KIND = "contextledger";
    const CHAT_TAB_LABELS = ["对话", "對話", "Chat", "チャット"];
    function getAllLedgerTabLabels() {
      const set = new Set([t("nav.memoryLedger")]);
      const dicts = typeof CL_LOCALES === "object" && CL_LOCALES ? CL_LOCALES : {};
      for (const d of Object.values(dicts)) {
        if (d && d["nav.memoryLedger"]) set.add(d["nav.memoryLedger"]);
      }
      return [...set];
    }

    function writeSessionViewPref(sid, viewId) {
      if (!sid || typeof localStorage === "undefined") return;
      try {
        const key = "dsh.conversation." + sid;
        let obj = {};
        const raw = localStorage.getItem(key);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) obj = parsed;
        }
        obj.view = viewId;
        localStorage.setItem(key, JSON.stringify(obj));
      } catch { /* ignore */ }
    }

    function activateConvTabInDom(targetLabels, triesLeft = 8) {
      if (typeof document === "undefined" || triesLeft <= 0) return;
      const targets = Array.isArray(targetLabels) ? targetLabels : [targetLabels];
      const run = () => {
        try {
          const btns = document.querySelectorAll("button");
          for (const b of btns) {
            const txt = String(b.textContent || "").trim();
            if (targets.includes(txt) && b.offsetParent !== null) {
              if (b.getAttribute("aria-selected") !== "true") b.click();
              return;
            }
          }
        } catch { /* ignore */ }
        if (triesLeft > 1) {
          if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => activateConvTabInDom(targets, triesLeft - 1));
          else setTimeout(() => activateConvTabInDom(targets, triesLeft - 1), 30);
        }
      };
      if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
      else setTimeout(run, 16);
    }

    const PLUGIN_DEF = {
      inject: ["slots", "layout", "uiWorkspace"],
      apply(ctx) {
        const cleanups = [];
        try {
          const dLoc = attachHostLocale(ctx);
          if (typeof dLoc === "function") cleanups.push(dLoc);
        } catch { /* ignore */ }
        const getSvc = (name) => {
          try { return ctx[name] ?? (typeof ctx.get === "function" ? ctx.get(name) : null); }
          catch { return null; }
        };
        const backToConversation = (() => {
          const layout = getSvc("layout");
          if (!layout || typeof layout.selectPanel !== "function") return null;
          return () => { try { layout.selectPanel(null); } catch {} };
        })();
        const openGlobalCockpit = () => {
          try {
            const layout = getSvc("layout");
            if (layout && typeof layout.selectPanel === "function") {
              try { if (typeof localStorage !== "undefined") localStorage.setItem("resido-tab", "cockpit"); } catch {}
              layout.selectPanel("contextledger-console");
              return true;
            }
          } catch { /* ignore */ }
          return false;
        };
        const openSessionInHost = (sid) => {
          if (!sid) return false;
          try {
            writeSessionViewPref(sid, "chat");
            const w = getSvc("uiWorkspace");
            if (w && typeof w.openSession === "function") {
              w.openSession(sid);
              if (backToConversation) backToConversation();
              activateConvTabInDom(CHAT_TAB_LABELS, 6);
              return true;
            }
          } catch { /* ignore */ }
          return false;
        };
        const openSessionLedgerInHost = (sid, subTab = "workspace") => {
          if (!sid) return false;
          try {
            _pendingSubTabBySid.set(sid, subTab === "timeline" ? "timeline" : "workspace");
            writeSessionViewPref(sid, CONV_VIEW_ID);
            const w = getSvc("uiWorkspace");
            if (w && typeof w.openSession === "function") {
              w.openSession(sid);
              if (backToConversation) backToConversation();
              activateConvTabInDom(getAllLedgerTabLabels(), 8);
              try {
                if (typeof window !== "undefined" && typeof CustomEvent === "function") {
                  window.dispatchEvent(new CustomEvent("cl:session-nav", { detail: { sessionId: sid, subTab } }));
                }
              } catch { /* ignore */ }
              return true;
            }
          } catch { /* ignore */ }
          return false;
        };

        let sidebarRightSvc = getSvc("sidebarRight");
        let sidebarRegistered = false;
        const openSidebarInHost = (sid) => {
          if (!sid) return false;
          const sr = sidebarRightSvc || getSvc("sidebarRight");
          if (!sr) return false;
          try {
            openSessionInHost(sid);
            const runOpen = () => {
              try {
                if (typeof sr.openTabIn === "function") sr.openTabIn(sid, SIDEBAR_TAB_KIND);
                else if (typeof sr.openTab === "function") sr.openTab(SIDEBAR_TAB_KIND);
              } catch { /* ignore */ }
            };
            if (typeof requestAnimationFrame === "function") requestAnimationFrame(runOpen);
            else runOpen();
            return true;
          } catch { return false; }
        };

        const reg = (slot, spec, comp) => {
          try {
            const d = ctx.slots.inject(slot, () => {
              const d2 = ctx.slots.register(spec, comp);
              if (typeof d2 === "function") cleanups.push(d2);
            });
            if (typeof d === "function") cleanups.push(d);
          } catch (e) { try { console.error("[cl] slot register failed:", e); } catch {} }
        };

        const tryRegisterSidebarRight = (sr, srTabs) => {
          if (sidebarRegistered || !srTabs || typeof srTabs.register !== "function") return;
          sidebarRegistered = true;
          if (sr) sidebarRightSvc = sr;
          try {
            const dTab = srTabs.register({
              id: SIDEBAR_TAB_ID,
              kind: SIDEBAR_TAB_KIND,
              multiple: false,
              priority: "extension",
              title: () => t("nav.memoryLedger"),
              guide: [{
                id: "open",
                order: 61,
                title: () => t("nav.memoryLedgerFull"),
                description: () => t("nav.sidebarGuideDesc"),
                icon: WorkbenchIcon,
              }],
            });
            if (typeof dTab === "function") cleanups.push(dTab);
          } catch (e) { try { console.error("[cl] sidebarRightTabs register failed:", e); } catch {} }
          reg("sidebar.right.pane.tab", {
            name: "sidebar.right.pane.tab",
            key: SIDEBAR_TAB_ID,
            inject: (sessionId) => ({
              clSessionId: sessionId,
              clMode: "sidebar",
              clOpenFullView: (sid, subTab) => openSessionLedgerInHost(sid || sessionId, subTab || "workspace"),
              clOpenCockpit: openGlobalCockpit,
            }),
          }, SessionLedgerView);
        };

        // 可选动态挂接右侧分栏（100% fail-soft，不阻塞精简宿主或测试）
        try {
          const sr = getSvc("sidebarRight");
          const srTabs = getSvc("sidebarRightTabs");
          if (srTabs) tryRegisterSidebarRight(sr, srTabs);
          else if (typeof ctx.inject === "function") {
            ctx.inject(["sidebarRight", "sidebarRightTabs"], (scope) => {
              tryRegisterSidebarRight(scope.sidebarRight, scope.sidebarRightTabs);
            });
          }
        } catch { /* ignore */ }

        const face = () => ({
          clBack: backToConversation,
          clOpenSession: openSessionInHost,
          clOpenSessionLedger: openSessionLedgerInHost,
          clOpenSessionSidebar: (sidebarRightSvc || getSvc("sidebarRight")) ? openSidebarInHost : null,
        });

        // 1. 左侧主侧边栏单一全局入口（全局驾驶舱 / 全局时间线 / 策略与模型）
        reg("sidebar.panellist",
          { name: "sidebar.panellist", id: "contextledger-console", order: 61, label: () => t("nav.workbench") },
          WorkbenchIcon);
        reg("main", { name: "main", key: "contextledger-console", inject: face }, ContextLedgerWorkbench);

        // 2. 会话顶部视图栏入口（专属命名「记忆账本」，绝不与“上下文”泛词冲突；含工作记忆 + 本会话运作记录）
        reg("conversation.view", {
          name: "conversation.view",
          id: CONV_VIEW_ID,
          order: 20,
          label: () => t("nav.memoryLedger"),
          inject: (sessionId) => ({
            clSessionId: sessionId,
            clMode: "conv",
            clOpenSidebar: (sidebarRightSvc || getSvc("sidebarRight")) ? openSidebarInHost : null,
            clOpenCockpit: openGlobalCockpit,
          }),
        }, SessionLedgerView);

        return () => {
          for (const fn of cleanups) { try { fn(); } catch {} }
          cleanups.length = 0;
        };
      },
      __i18n: {
        supported: CL_SUPPORTED_LOCALES,
        normalizeLocale,
        getEffectiveLocale,
        getLocalePref,
        setLocalePref,
        setHostLocaleRaw,
        t,
      },
    };
