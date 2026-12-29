    // ===== 场景预设主选卡 & 高级参数折叠抽屉（Wave 11 · W11-04）=====
    function SettingsPresetHero(props) {
      const { presetList = [], activePreset = "balanced", onSelect } = props || {};
      const descKeyByPreset = {
        economy: "st.presetHero.economyDesc",
        balanced: "st.presetHero.balancedDesc",
        quality: "st.presetHero.qualityDesc",
        conservative: "st.presetHero.conservativeDesc",
        aggressive: "st.presetHero.aggressiveDesc",
      };
      return h("section", { className: "clst-preset-hero", "aria-label": t("st.presetHero.title") },
        h("div", { className: "clst-preset-hero-hd" },
          h("div", null,
            h("strong", { style: { fontSize: 13 } }, t("st.presetHero.title")),
            h("div", { style: { fontSize: 11.5, color: "var(--cl-ink3)", marginTop: 2 } }, t("st.presetHero.sub"))),
          activePreset === "custom" ? h("span", { className: "clv2-pill warn" }, t("st.topCustom")) : null),
        h("div", { className: "clst-preset-grid", style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", gap: 8, marginTop: 8 } },
          presetList.map((p) => {
            const on = activePreset === p.key;
            const dKey = descKeyByPreset[p.key];
            return h("button", {
              key: p.key,
              type: "button",
              className: "clst-preset-card" + (on ? " on" : ""),
              style: {
                textAlign: "left",
                padding: "9px 11px",
                borderRadius: 8,
                border: on ? "1px solid var(--cl-acc)" : "1px solid var(--cl-line)",
                background: on ? "color-mix(in srgb, var(--cl-acc) 10%, var(--cl-card))" : "var(--cl-card)",
                cursor: "pointer",
              },
              onClick: () => { if (typeof onSelect === "function") onSelect(p); },
            },
              h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 } },
                h("span", { style: { fontWeight: 600, fontSize: 12.5, color: "var(--cl-ink)" } }, p.label),
                on ? h("span", { className: "clv2-pill acc", style: { fontSize: 10, padding: "1px 6px" } }, t("st.presetHero.active")) : null),
              h("div", { style: { fontSize: 11, color: "var(--cl-ink3)", marginTop: 4, lineHeight: 1.4 } },
                dKey ? t(dKey) : (p.title || "")));
          })));
    }

    function AdvancedSettingsDrawer(props) {
      const { open = false, onToggle, changedCount = 0, children } = props || {};
      return h("div", { className: "clst-adv-drawer" + (open ? " open" : ""), style: { flex: "none" } },
        h("button", {
          type: "button",
          className: "clst-adv-toggle",
          "aria-expanded": open ? "true" : "false",
          style: {
            width: "100%",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "8px 12px",
            borderRadius: 8,
            border: "1px solid var(--cl-line)",
            background: "var(--cl-card)",
            cursor: "pointer",
            fontSize: 12,
            color: "var(--cl-ink)",
          },
          onClick: () => { if (typeof onToggle === "function") onToggle(); },
        },
          h("span", { style: { fontWeight: 600 } },
            (open ? "▾ " : "▸ ") + t("st.advDrawer.title"),
            changedCount > 0 ? h("span", { className: "clv2-pill warn", style: { marginLeft: 8, fontSize: 10, padding: "1px 6px" } }, String(changedCount)) : null),
          h("span", { style: { fontSize: 11, color: "var(--cl-ink3)" } },
            open ? t("st.advDrawer.collapse") : t("st.advDrawer.expand"))),
        open ? h("div", { className: "clst-adv-body", style: { marginTop: 8 } }, children) : null);
    }
