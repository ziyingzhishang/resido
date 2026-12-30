    // ==================== Settings Panes: Pruner, Recall & Data (Wave 13 split) ====================
    function renderSettingsPrunerPane(ctx) {
      const { form, serverBounds, changedKeys, setField } = ctx;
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

    function renderSettingsRecallPane(ctx) {
      const { form, serverBounds, changedKeys, setField, embTesting = false, embTestResult = null, onTestEmbedding = null } = ctx;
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
                  t("st.rec.rule4")),

                h("div", { className: "clst-card", style: { marginTop: 10, display: "flex", flexDirection: "column", gap: 8 } },
                  h("div", { className: "clst-feat-row" },
                    h("div", null,
                      h("div", { className: "clst-feat-t" },
                        t("st.rec.embTitle"),
                        h("span", { className: "clv2-pill", style: form.embEnabled ? { color: "var(--cl-ok)" } : undefined },
                          form.embEnabled ? t("common.enabled") : t("common.disabled"))),
                      h("div", { className: "clst-feat-d" }, t("st.rec.embDesc"))),
                    h(ToggleSwitch, { checked: !!form.embEnabled, onChange: (v) => setField("embEnabled", v), tone: "ok", title: t("st.rec.embTitle") })),
                  h("div", { style: { display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" } },
                    h("button", { type: "button", className: "clv2-btn sm", onClick: () => { setField("embBaseUrl", "http://127.0.0.1:11434/v1"); setField("embModel", "nomic-embed-text"); } }, t("st.rec.embPresetOllama")),
                    h("button", { type: "button", className: "clv2-btn sm", onClick: () => { setField("embBaseUrl", "https://api.openai.com/v1"); setField("embModel", "text-embedding-3-small"); } }, t("st.rec.embPresetOpenai")),
                    typeof onTestEmbedding === "function" ? h("button", { type: "button", className: "clv2-btn sm", disabled: embTesting || !String(form.embBaseUrl || "").trim(), onClick: onTestEmbedding }, t(embTesting ? "st.rec.embTesting" : "st.rec.embTestBtn")) : null,
                    embTestResult ? h("span", { className: "clv2-pill " + (embTestResult.reachable ? "ok" : "crit") },
                      embTestResult.reachable
                        ? t("st.rec.embTestOk", { ms: embTestResult.ms || 0, dim: embTestResult.dimensions || 0 })
                        : t("st.rec.embTestFail", { err: embTestResult.error || "unreachable" })) : null),
                  h("div", { className: "clst-grid" },
                    h("div", { style: { display: "flex", flexDirection: "column", gap: 4 } },
                      h("span", { style: { fontSize: 11.5, fontWeight: 600 } }, t("st.field.embBaseUrl")),
                      h("input", { type: "text", className: "clv2-input ck-mono", value: form.embBaseUrl, placeholder: "http://127.0.0.1:11434/v1", onChange: (e) => setField("embBaseUrl", e.target.value) })),
                    h("div", { style: { display: "flex", flexDirection: "column", gap: 4 } },
                      h("span", { style: { fontSize: 11.5, fontWeight: 600 } }, t("st.field.embModel")),
                      h("input", { type: "text", className: "clv2-input ck-mono", value: form.embModel, placeholder: "text-embedding-3-small", onChange: (e) => setField("embModel", e.target.value) })),
                    h("div", { style: { display: "flex", flexDirection: "column", gap: 4 } },
                      h("span", { style: { fontSize: 11.5, fontWeight: 600 } }, t("st.field.embApiKeyEnv")),
                      h("input", { type: "text", className: "clv2-input ck-mono", value: form.embApiKeyEnv, placeholder: "RESIDO_EMBEDDING_API_KEY", onChange: (e) => setField("embApiKeyEnv", e.target.value) })),
                    h("div", { style: { display: "flex", flexDirection: "column", gap: 4 } },
                      h("span", { style: { fontSize: 11.5, fontWeight: 600 } }, t("st.field.embTimeoutMs")),
                      h("input", { type: "number", className: "clv2-input ck-mono", min: 200, max: 30000, step: 100, value: form.embTimeoutMs, onChange: (e) => { const v = Number(e.target.value); if (Number.isFinite(v)) setField("embTimeoutMs", Math.max(200, Math.min(30000, Math.round(v)))); } }))),
                  h("div", { className: "clst-hint" }, t("st.rec.embSecretHint"))))));
    }

    function renderSettingsDataPane(ctx) {
      const { cfg, st, form, serverBounds, changedKeys, setField, saving, confirmSnapPrune, confirmPrune, onPruneSnapshotsClick, onPruneClick, coldQ, setColdQ, coldPage, setColdPage, coldSessions, adoptingSid, adoptCold, engAdvOpen, setEngAdvOpen } = ctx;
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
    }
