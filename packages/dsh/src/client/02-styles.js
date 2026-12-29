    const CSS = `
      /* 主题与优先级设计（实证对齐 DSH design-platform.css + codex-style 覆写层）：
       *   1. 宿主主题切换选择器为 body（浅色）与 body[data-ds-dark-theme]（深色）；
       *   2. codex-style 通过 body.style.setProperty 覆写 --dsw-alias-* 与 --dsh-font-*，优先级高于 design-platform.css；
       *   3. 严格使用 DSH 真实存在的 bg-base / bg-layer-1 / bg-module-platform 与 state-business-primary，不用无彩色 brand-primary 作图表主色；
       *   4. 所有规则限定在 .clv2 作用域内并启用 isolation: isolate，稳压宿主全局元素样式且不污染外部。 */
      .clv2 {
        color-scheme: light;
        --cl-bg: var(--dsw-alias-bg-base, #ffffff);
        --cl-surface: var(--dsw-alias-bg-base, #ffffff);
        --cl-elevated: var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-base, #ffffff));
        --cl-card: var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-base, #ffffff));
        --cl-card2: var(--dsw-alias-bg-module-platform, var(--dsw-alias-bg-layer-2, #f1f5f9));
        --cl-line: var(--dsw-alias-border-l2, rgba(15, 23, 42, 0.12));
        --cl-line2: var(--dsw-alias-border-l3, var(--dsw-alias-border-l2, rgba(15, 23, 42, 0.22)));
        --cl-ink: var(--dsw-alias-label-primary, #0f172a);
        --cl-ink2: var(--dsw-alias-label-secondary, #475569);
        --cl-ink3: var(--dsw-alias-label-tertiary, #64748b);
        --cl-ok: var(--dsw-alias-state-success-primary, #059669);
        --cl-warn: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary, #b45309));
        --cl-crit: var(--dsw-alias-state-error-primary, #dc2626);
        --cl-acc: var(--dsw-alias-state-business-primary, #2563eb);
        --cl-cyan: #0e7490;
        --cl-purple: var(--dsw-alias-state-done-primary, #7c3aed);
        --cl-grid: color-mix(in srgb, var(--cl-ink) 8%, transparent);
        --cl-hover: var(--dsw-alias-interactive-bg-hover, rgba(15, 23, 42, 0.06));
        --cl-mask: var(--dsw-alias-bg-mask-1, rgba(0, 0, 0, 0.24));
        --cl-shadow: 0 10px 28px rgba(15, 23, 42, 0.14);
        --cl-mono: var(--dsh-font-family-code, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace);
        font-family: var(--dsh-font-family-text, -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif);
        width: 100%; max-width: none; min-width: 0; flex: 1 1 auto; min-height: 0; align-self: stretch;
        height: calc(100% - var(--dsh-frame-top-clearance, 0px));
        margin-top: var(--dsh-frame-top-clearance, 0px);
        display: flex; flex-direction: column; box-sizing: border-box;
        position: relative; isolation: isolate; text-align: left;
        color: var(--cl-ink); background: var(--cl-bg); font-size: 12.5px; line-height: 1.45; overflow: hidden;
        container-type: inline-size; container-name: shell;
      }
      body[data-ds-dark-theme] .clv2 {
        color-scheme: dark;
        --cl-bg: var(--dsw-alias-bg-base, #111622);
        --cl-surface: var(--dsw-alias-bg-base, #111622);
        --cl-elevated: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, #1a202e));
        --cl-card: var(--dsw-alias-bg-layer-1, #171c28);
        --cl-card2: var(--dsw-alias-bg-module-platform, var(--dsw-alias-bg-layer-2, #222838));
        --cl-line: var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.12));
        --cl-line2: var(--dsw-alias-border-l3, var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.20)));
        --cl-ink: var(--dsw-alias-label-primary, #e6edf7);
        --cl-ink2: var(--dsw-alias-label-secondary, #9fb0c9);
        --cl-ink3: var(--dsw-alias-label-tertiary, #6b7c93);
        --cl-ok: var(--dsw-alias-state-success-primary, #34d399);
        --cl-warn: var(--dsw-alias-state-warn-primary, #fbbf24);
        --cl-crit: var(--dsw-alias-state-error-primary, #f87171);
        --cl-acc: var(--dsw-alias-state-business-primary, #60a5fa);
        --cl-cyan: #22d3ee;
        --cl-purple: var(--dsw-alias-state-done-primary, #c084fc);
        --cl-grid: color-mix(in srgb, var(--cl-ink) 10%, transparent);
        --cl-hover: var(--dsw-alias-interactive-bg-hover, rgba(255, 255, 255, 0.08));
        --cl-mask: var(--dsw-alias-bg-mask-1, rgba(0, 0, 0, 0.50));
        --cl-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
      }
      .clv2 *, .clv2 *::before, .clv2 *::after { box-sizing: border-box; }
      .clv2 button, .clv2 select, .clv2 input, .clv2 textarea {
        margin: 0; font-family: inherit; line-height: inherit;
      }
      .clv2 .clv2-top {
        display: flex; align-items: center; gap: 8px; padding: 6px 12px;
        border-bottom: 1px solid var(--cl-line); background: var(--cl-bg); flex: none; flex-wrap: wrap;
      }
      .clv2 .clv2-back {
        display: inline-flex; align-items: center; gap: 3px; border: 0; border-radius: 6px;
        padding: 3px 6px 3px 3px; cursor: pointer; background: transparent;
        color: var(--cl-ink2); font-size: 11.5px; font-family: inherit; white-space: nowrap;
      }
      .clv2 .clv2-back:hover { background: var(--cl-hover); color: var(--cl-ink); }
      .clv2 .clv2-brand { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; font-weight: 600; color: var(--cl-ink); white-space: nowrap; }
      .clv2 .clv2-dot { width: 7.5px; height: 7.5px; border-radius: 50%; display: inline-block; flex: none; }
      .clv2 .clv2-sess-pick {
        max-width: 300px; min-width: 160px; flex: 0 1 240px; padding: 3px 7px; border-radius: 6px;
        border: 1px solid var(--cl-line2); background: var(--cl-card); color: var(--cl-ink);
        font-size: 11.5px; font-family: inherit;
      }
      .clv2 .clv2-tabs { display: inline-flex; gap: 3px; margin-left: auto; overflow-x: auto; max-width: 100%; }
      .clv2 .clv2-tab {
        border: 1px solid transparent; border-radius: 6px; padding: 4px 10px; font-size: 12px;
        cursor: pointer; background: transparent; color: var(--cl-ink2); font-family: inherit; white-space: nowrap;
      }
      .clv2 .clv2-tab:hover { background: var(--cl-hover); color: var(--cl-ink); }
      .clv2 .clv2-tab.on { background: var(--cl-card2); border-color: var(--cl-line2); color: var(--cl-ink); font-weight: 600; }
      .clv2 .clv2-lang-wrap {
        display: inline-flex; align-items: center; gap: 4px; flex: none;
        -webkit-app-region: no-drag;
      }
      .clv2 .clv2-lang {
        border: 1px solid var(--cl-line2); border-radius: 6px; padding: 3px 6px;
        font-size: 11px; background: var(--cl-card); color: var(--cl-ink2);
        cursor: pointer; font-family: inherit; max-width: 148px;
        -webkit-app-region: no-drag;
      }
      .clv2 .clv2-lang:hover { background: var(--cl-hover); color: var(--cl-ink); }
      .clv2 .clv2-lang.compact { padding: 2px 5px; font-size: 10.5px; max-width: 118px; }
      @container shell (max-width: 820px) {
        .clv2 .clv2-tabs { margin-left: 0; width: 100%; padding-top: 2px; }
        .clv2 .clv2-sess-pick { flex: 1 1 180px; max-width: none; }
      }
      @container shell (max-width: 500px) {
        .clv2 .clv2-top { padding: 6px 9px; gap: 6px; }
        .clv2 .clv2-tab { padding: 3.5px 8px; font-size: 11.5px; }
      }
      .clv2 .clv2-body {
        width: 100%; max-width: none; min-width: 0; align-self: stretch;
        flex: 1; min-height: 0; overflow: auto; padding: 10px 12px 22px; background: var(--cl-bg);
        container-type: inline-size; container-name: cockpit;
      }
      .clv2 .clv2-view { width: 100%; max-width: none; min-width: 0; }
      .clv2 .clv2-btn {
        display: inline-flex; align-items: center; gap: 5px; border: 1px solid var(--cl-line2);
        border-radius: 6px; padding: 4px 10px; font-size: 12px; cursor: pointer;
        background: var(--cl-card); color: var(--cl-ink); font-family: inherit;
      }
      .clv2 .clv2-btn:hover:not(:disabled) { background: var(--cl-hover); }
      .clv2 .clv2-btn:disabled { opacity: .45; cursor: not-allowed; }
      .clv2 .clv2-btn.pri { border-color: color-mix(in srgb, var(--cl-acc) 60%, transparent); color: var(--cl-acc); font-weight: 600; }
      .clv2 .clv2-btn.warn { border-color: var(--cl-warn); color: var(--cl-warn); }
      .clv2 .clv2-btn.crit { border-color: var(--cl-crit); color: var(--cl-crit); }
      .clv2 .clv2-btn.sm { padding: 2px 7px; font-size: 11px; }
      .clv2 .clv2-pill {
        display: inline-flex; align-items: center; gap: 4px; font-size: 11px; line-height: 1.35;
        padding: 2px 8px; border-radius: 999px; border: 1px solid var(--cl-line);
        background: var(--cl-card); color: var(--cl-ink2);
        white-space: nowrap; flex-shrink: 0; max-width: 100%;
      }
      .clv2 .clv2-pill.ok { color: var(--cl-ok); border-color: color-mix(in srgb, var(--cl-ok) 45%, transparent); background: color-mix(in srgb, var(--cl-ok) 8%, var(--cl-card)); }
      .clv2 .clv2-pill.warn { color: var(--cl-warn); border-color: color-mix(in srgb, var(--cl-warn) 45%, transparent); background: color-mix(in srgb, var(--cl-warn) 8%, var(--cl-card)); }
      .clv2 .clv2-pill.crit { color: var(--cl-crit); border-color: color-mix(in srgb, var(--cl-crit) 45%, transparent); background: color-mix(in srgb, var(--cl-crit) 8%, var(--cl-card)); }
      .clv2 .clv2-pill.acc { color: var(--cl-acc); border-color: color-mix(in srgb, var(--cl-acc) 45%, transparent); background: color-mix(in srgb, var(--cl-acc) 8%, var(--cl-card)); }
      .clv2-ribbon {
        display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
        padding: 10px 12px; border: 1px solid var(--cl-line); border-radius: 8px;
        background: var(--cl-card); margin-bottom: 12px;
      }
      .clv2-split { width: 100%; display: grid; grid-template-columns: minmax(0, 1.35fr) minmax(300px, 1fr); gap: 14px; align-items: start; }
      @container cockpit (max-width: 900px) { .clv2-split { grid-template-columns: 1fr; } }
      .clv2-pane {
        border: 1px solid var(--cl-line); border-radius: 8px; background: var(--cl-card);
        padding: 12px; min-width: 0;
      }
      .clv2-pane-hd {
        display: flex; align-items: center; justify-content: space-between; gap: 8px;
        flex-wrap: wrap; padding-bottom: 8px; margin-bottom: 10px; border-bottom: 1px solid var(--cl-line);
      }
      .clv2-pane-hd h3 { margin: 0; font-size: 13.5px; font-weight: 600; }
      .clv2-sec-hd {
        font-size: 11.5px; font-weight: 600; color: var(--cl-ink2);
        margin: 12px 0 6px; display: flex; align-items: center; gap: 6px;
      }
      .clv2-mcard {
        border: 1px solid var(--cl-line); border-radius: 7px; padding: 8px 10px;
        margin-bottom: 7px; background: transparent; transition: border-color .12s;
      }
      .clv2-mcard:hover { border-color: var(--cl-line2); }
      .clv2-mcard.locked { border-left: 3px solid var(--cl-warn); }
      .clv2-mcard.sel { border-color: var(--cl-acc); background: var(--cl-card2); }
      .clv2-mtxt { font-size: 13px; line-height: 1.5; margin: 5px 0 7px; white-space: pre-wrap; word-break: break-word; }
      .clv2-mbar { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
      .clv2-input, .clv2-select, .clv2-ta {
        padding: 5px 8px; border-radius: 6px; border: 1px solid var(--cl-line2);
        background: var(--cl-bg); color: var(--cl-ink); font-size: 12.5px; font-family: inherit;
      }
      .clv2-ta { width: 100%; min-height: 66px; resize: vertical; line-height: 1.45; }
      .clv2-diff-box { display: flex; flex-direction: column; gap: 6px; }
      .clv2-diff-row {
        font-size: 12px; padding: 5px 8px; border-radius: 5px; line-height: 1.45;
        border-left: 3px solid transparent; background: var(--cl-card2); word-break: break-word;
      }
      .clv2-diff-row.add { border-left-color: var(--cl-ok); }
      .clv2-diff-row.rem { border-left-color: var(--cl-crit); opacity: .82; text-decoration: line-through; }
      .clv2-diff-row.lock { border-left-color: var(--cl-warn); }
      .clv2-diff-row.keep { border-left-color: var(--cl-ink3); opacity: .85; }
      .clv2-pre {
        margin: 0; padding: 10px; border-radius: 6px; border: 1px solid var(--cl-line);
        background: var(--cl-card2); font-size: 12px; line-height: 1.5;
        white-space: pre-wrap; word-break: break-word; max-height: 520px; overflow: auto;
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      }
      .clv2-src-item {
        border: 1px solid var(--cl-line); border-radius: 6px; padding: 8px 10px; margin-bottom: 8px;
      }
      .clv2-tl-card {
        border: 1px solid var(--cl-line); border-radius: 8px; padding: 10px 12px;
        margin-bottom: 8px; background: var(--cl-card);
      }
      .clv2-grid2 { width: 100%; display: grid; grid-template-columns: repeat(auto-fit, minmax(360px, 1fr)); gap: 12px; }
      @container cockpit (max-width: 760px) { .clv2-grid2 { grid-template-columns: 1fr; } }
      .clv2-scard { border: 1px solid var(--cl-line); border-radius: 8px; padding: 12px 14px; background: var(--cl-card); }
      .clv2-scard h4 { margin: 0 0 6px; font-size: 13.5px; }
      .clv2-muted { font-size: 11.5px; color: var(--cl-ink3); }
      .clv2-toast {
        padding: 7px 12px; border-radius: 6px; margin-bottom: 10px; font-size: 12px;
        border: 1px solid var(--cl-line2); background: var(--cl-card2);
      }
      .clv2-toast.err { border-color: var(--cl-crit); color: var(--cl-crit); }
      .clv2-toast.ok { border-color: var(--cl-ok); color: var(--cl-ok); }
      .clv2-bar { width: 96px; height: 6px; border-radius: 999px; background: var(--cl-line); overflow: hidden; display: inline-block; vertical-align: middle; }
      .clv2-bar > i { display: block; height: 100%; background: var(--cl-acc); }

      /* ==================== 全局驾驶舱（三层容器自适应 + 作用域隔离） ==================== */
      .clv2 .ck-inner { width: 100%; max-width: none; min-width: 0; margin: 0; }
      .clv2 .ck-mono { font-family: var(--cl-mono); font-variant-numeric: tabular-nums; }
      .clv2 .ck-seg { display: inline-flex; border: 1px solid var(--cl-line2); border-radius: 6px; overflow: hidden; background: var(--cl-card); }
      .clv2 .ck-seg button {
        border: 0; background: transparent; color: var(--cl-ink2); padding: 2.5px 8px;
        font-size: 11px; cursor: pointer; font-family: inherit; white-space: nowrap;
      }
      .clv2 .ck-seg button + button { border-left: 1px solid var(--cl-line); }
      .clv2 .ck-seg button:hover { background: var(--cl-hover); color: var(--cl-ink); }
      .clv2 .ck-seg button.on { background: color-mix(in srgb, var(--cl-acc) 16%, var(--cl-card2)); color: var(--cl-ink); font-weight: 600; }

      .ck-ctrl {
        display: flex; align-items: center; gap: 7px; flex-wrap: wrap;
        padding: 6px 10px; border: 1px solid var(--cl-line); border-radius: 8px;
        background: var(--cl-card); margin-bottom: 9px;
      }
      .ck-sep { width: 1px; height: 15px; background: var(--cl-line); }
      .ck-status { display: inline-flex; align-items: center; gap: 5px; flex-wrap: wrap; }
      .ck-ctrl-r { display: inline-flex; align-items: center; gap: 7px; margin-left: auto; flex-wrap: wrap; }
      .ck-pill-click { cursor: pointer; }
      .ck-pill-click:hover { border-color: var(--cl-line2); background: var(--cl-hover); }
      @container cockpit (max-width: 680px) {
        .ck-sep { display: none; }
        .ck-ctrl-r { margin-left: 0; width: 100%; justify-content: space-between; padding-top: 3px; border-top: 1px solid var(--cl-line); }
      }

      .ck-scope-bar {
        display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
        padding: 5px 10px; border-radius: 7px; margin-bottom: 9px; font-size: 11.5px;
        border: 1px solid color-mix(in srgb, var(--cl-acc) 45%, transparent);
        background: color-mix(in srgb, var(--cl-acc) 9%, transparent);
      }

      /* 第 1 层：去重融合「顶部核心脉搏带」（Tier-1 大号核心数字 + 引擎自观测合二为一，释放 ~110px 首屏高度） */
      .ck-pulse-strip {
        display: grid; grid-template-columns: minmax(0, 1fr) auto;
        border: 1px solid var(--cl-line); border-radius: 8px;
        background: var(--cl-card); margin-bottom: 9px; overflow: hidden;
      }
      .ck-pulse-kpis {
        display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); min-width: 0;
      }
      .ck-pulse-cell {
        background: transparent; padding: 7px 10px;
        border-right: 1px solid var(--cl-line);
        display: flex; flex-direction: column; justify-content: space-between; gap: 4px;
        cursor: pointer; transition: background .14s; position: relative; min-width: 0;
      }
      .ck-pulse-cell:last-child { border-right: none; }
      .ck-pulse-cell:hover { background: var(--cl-hover); }
      .ck-pulse-cell.alert { box-shadow: inset 0 2.5px 0 var(--cl-crit); background: color-mix(in srgb, var(--cl-crit) 6%, transparent); }
      .ck-pulse-cell.warn-bd { box-shadow: inset 0 2.5px 0 var(--cl-warn); background: color-mix(in srgb, var(--cl-warn) 4%, transparent); }
      .ck-pulse-hd { display: flex; align-items: center; justify-content: space-between; gap: 4px; min-width: 0; }
      .ck-pulse-k { font-size: 10.5px; color: var(--cl-ink3); font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .ck-pulse-tag {
        font-size: 9.5px; font-weight: 600; padding: 0.5px 5.5px; border-radius: 999px;
        background: var(--cl-card2); color: var(--cl-ink2); white-space: nowrap; flex: none; line-height: 1.4;
      }
      .ck-pulse-tag.ok { background: color-mix(in srgb, var(--cl-ok) 15%, transparent); color: var(--cl-ok); }
      .ck-pulse-tag.warn { background: color-mix(in srgb, var(--cl-warn) 16%, transparent); color: var(--cl-warn); }
      .ck-pulse-tag.crit { background: color-mix(in srgb, var(--cl-crit) 16%, transparent); color: var(--cl-crit); }
      .ck-pulse-tag.acc { background: color-mix(in srgb, var(--cl-acc) 15%, transparent); color: var(--cl-acc); }
      .ck-pulse-main { display: flex; align-items: baseline; justify-content: space-between; gap: 6px; min-width: 0; }
      .ck-pulse-v {
        font-size: 21px; font-weight: 800; letter-spacing: -0.03em; line-height: 1.05;
        white-space: nowrap; font-variant-numeric: tabular-nums;
      }
      .ck-pulse-v small { font-size: 12px; font-weight: 700; color: var(--cl-warn); margin-left: 4px; }
      .ck-pulse-sub { font-size: 10px; color: var(--cl-ink3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-variant-numeric: tabular-nums; }
      .ck-pulse-obs {
        border-left: 1px solid var(--cl-line); background: var(--cl-card2);
        padding: 7px 11px; display: flex; align-items: center; gap: 11px; flex-shrink: 0;
      }
      .ck-pulse-obs-col { display: flex; flex-direction: column; gap: 2px; }
      .ck-pulse-obs-k { font-size: 9.5px; color: var(--cl-ink3); white-space: nowrap; }
      .ck-pulse-obs-v { font-size: 13px; font-weight: 700; white-space: nowrap; line-height: 1.15; font-variant-numeric: tabular-nums; }
      @container cockpit (max-width: 1180px) {
        .ck-pulse-strip { grid-template-columns: 1fr; }
        .ck-pulse-obs { border-left: none; border-top: 1px solid var(--cl-line); justify-content: space-between; padding: 6px 10px; flex-wrap: wrap; }
      }
      @container cockpit (max-width: 780px) {
        .ck-pulse-kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); }
        .ck-pulse-cell { border-bottom: 1px solid var(--cl-line); }
        .ck-pulse-kpis .ck-pulse-cell:nth-child(2n) { border-right: none; }
        .ck-pulse-kpis .ck-pulse-cell:nth-child(5) { grid-column: 1 / -1; border-right: none; border-bottom: none; }
      }
      @container cockpit (max-width: 440px) {
        .ck-pulse-kpis { grid-template-columns: 1fr; }
        .ck-pulse-cell { border-right: none; border-bottom: 1px solid var(--cl-line); }
        .ck-pulse-kpis .ck-pulse-cell:nth-child(5) { grid-column: auto; border-bottom: none; }
      }
      .ck-segbar { display: flex; width: 100%; height: 7px; border-radius: 999px; overflow: hidden; background: var(--cl-line); gap: 1.5px; }

      /* 通用驾驶舱卡片（独立 card 容器作用域） */
      .clv2 .ck-card {
        border: 1px solid var(--cl-line); border-radius: 8px; background: var(--cl-card);
        padding: 9px 11px; min-width: 0; height: 100%; display: flex; flex-direction: column;
        position: relative; container-type: inline-size; container-name: card;
      }
      .clv2 .ck-card-hd {
        display: flex; align-items: center; justify-content: space-between; gap: 6px;
        margin-bottom: 8px; flex-wrap: wrap; min-height: 30px;
      }
      .clv2 .ck-card-l { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
      .clv2 .ck-card-t { font-size: 12.5px; font-weight: 600; line-height: 1.25; }
      .clv2 .ck-card-d { font-size: 10.5px; color: var(--cl-ink3); line-height: 1.3; }
      .clv2 .ck-leg { display: inline-flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 10.5px; color: var(--cl-ink2); }
      .clv2 .ck-leg-i { display: inline-flex; align-items: center; gap: 3.5px; white-space: nowrap; }
      .clv2 .ck-sw { width: 7px; height: 7px; border-radius: 2px; display: inline-block; flex: none; }
      .clv2 .ck-dot { width: 7px; height: 7px; border-radius: 50%; display: inline-block; flex: none; }

      /* 第 2 层双主图 + 第 3 层纯归因诊断矩阵（默认 4 卡同一层铺开；屏幕变窄 <1160px 分化为 2×2 双栏；<680px 单列） */
      .clv2 .ck-row-main { display: grid; grid-template-columns: minmax(0, 1.02fr) minmax(0, 1.28fr); gap: 9px; margin-bottom: 9px; align-items: stretch; }
      @container cockpit (max-width: 960px) { .clv2 .ck-row-main { grid-template-columns: 1fr; } }
      .clv2 .ck-row-diag { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 9px; margin-bottom: 9px; align-items: stretch; }
      @container cockpit (max-width: 1159px) { .clv2 .ck-row-diag { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
      @container cockpit (max-width: 679px) { .clv2 .ck-row-diag { grid-template-columns: 1fr; } }

      .clv2 .ck-svg-wrap { width: 100%; position: relative; margin-top: auto; overflow: hidden; }
      .clv2 .ck-svg { width: 100%; display: block; overflow: visible; font-family: inherit; }
      .clv2 .ck-svg.main { height: 196px; }
      .clv2 .ck-svg text { user-select: none; font-family: inherit; }
      .clv2 .ck-svg text.ck-mono { font-family: var(--cl-mono); }
      .clv2 .ck-svg text.ck-radar-lbl {
        paint-order: stroke; stroke: var(--cl-surface); stroke-width: 3.5px; stroke-linejoin: round;
        font-size: 11px; font-weight: 500;
      }

      /* 第 2 层右侧时间轴：固定双 Y 轴 + 精细柱宽（≤10px）+ 隐藏原生滚动条 + 卡片下边沿按需浮现滑槽（零遮挡） */
      .clv2 .ck-tl-shell { display: flex; align-items: stretch; width: 100%; height: 182px; position: relative; }
      .clv2 .ck-tl-yaxis { flex: none; display: block; overflow: visible; }
      .clv2 .ck-tl-scroll-wrap { flex: 1; min-width: 0; position: relative; overflow: hidden; }
      .clv2 .ck-tl-scroll {
        width: 100%; height: 100%; overflow-x: auto; overflow-y: hidden;
        scrollbar-width: none; -ms-overflow-style: none; cursor: grab;
      }
      .clv2 .ck-tl-scroll::-webkit-scrollbar { display: none; width: 0; height: 0; }
      .clv2 .ck-tl-scroll.no-scroll { cursor: default; overflow-x: hidden; }
      .clv2 .ck-tl-scroll.dragging { cursor: grabbing; user-select: none; }
      .clv2 .ck-tl-fade-l, .clv2 .ck-tl-fade-r {
        position: absolute; top: 0; bottom: 0; width: 22px; pointer-events: none;
        opacity: 0; transition: opacity .15s; z-index: 2;
      }
      .clv2 .ck-tl-fade-l { left: 0; background: linear-gradient(to right, var(--cl-card), transparent); }
      .clv2 .ck-tl-fade-r { right: 0; background: linear-gradient(to left, var(--cl-card), transparent); }
      .clv2 .ck-tl-scroll-wrap.has-left .ck-tl-fade-l { opacity: 0.92; }
      .clv2 .ck-tl-scroll-wrap.has-right .ck-tl-fade-r { opacity: 0.92; }
      .clv2 .ck-tl-foot {
        display: flex; align-items: center; justify-content: space-between; gap: 8px;
        font-size: 10px; color: var(--cl-ink3); margin-top: 2px; min-height: 14px;
      }
      .clv2 .ck-tl-cue { display: inline-flex; align-items: center; gap: 4px; color: var(--cl-acc); font-weight: 500; }
      /* 位于卡片最下边沿的悬浮滚动条：默认完全隐藏，仅 hover 卡片或滚动/拖动时浮现，绝不遮挡任何信息 */
      .clv2 .ck-tl-bar {
        position: absolute; left: 10px; right: 10px; bottom: 2.5px; height: 4px;
        border-radius: 999px; background: color-mix(in srgb, var(--cl-line) 70%, transparent);
        opacity: 0; pointer-events: none; transition: opacity .18s ease; z-index: 4; cursor: pointer;
      }
      .clv2 .ck-tl-card.is-scrollable:hover .ck-tl-bar,
      .clv2 .ck-tl-card.is-scrollable.is-scrolling .ck-tl-bar {
        opacity: 1; pointer-events: auto;
      }
      .clv2 .ck-tl-thumb {
        position: absolute; top: 0; bottom: 0; border-radius: 999px;
        background: var(--cl-line2); transition: background .12s; cursor: grab;
      }
      .clv2 .ck-tl-bar:hover .ck-tl-thumb,
      .clv2 .ck-tl-card.is-scrolling .ck-tl-thumb { background: var(--cl-ink3); }

      /* 第 3 层：零 KPI 复读 · 四卡同行同构（上全宽主图 + 下紧凑归因盒，4 列与 2×2 形态 100% 统一不跳变） */
      .clv2 .ck-diag-card { padding: 8px 9px; gap: 6px; }
      .clv2 .ck-diag-card .ck-card-hd { margin-bottom: 0; min-height: 22px; gap: 4px; flex-wrap: nowrap; }
      .clv2 .ck-diag-card .ck-card-t { font-size: 11.5px; display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
      .clv2 .ck-diag-info {
        display: inline-flex; align-items: center; justify-content: center;
        width: 13px; height: 13px; border-radius: 50%; font-size: 9px; font-weight: 600;
        border: 1px solid var(--cl-line2); color: var(--cl-ink3); cursor: help; flex: none;
      }
      .clv2 .ck-split { display: flex; flex-direction: column; justify-content: space-between; gap: 7px; flex: 1; min-height: 0; }

      .clv2 .ck-hbar-list { display: flex; flex-direction: column; justify-content: flex-start; gap: 3px; }
      .clv2 .ck-hbar-row {
        display: grid; grid-template-columns: 74px minmax(0, 1fr) 78px;
        align-items: center; gap: 5px; font-size: 11px; min-height: 19px;
        padding: 1px 3px; border-radius: 4px; cursor: pointer;
      }
      .clv2 .ck-hbar-row:hover { background: var(--cl-hover); }
      .clv2 .ck-hbar-lbl { color: var(--cl-ink2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; display: inline-flex; align-items: center; gap: 4px; }
      .clv2 .ck-hbar-trk { height: 6.5px; border-radius: 999px; background: var(--cl-line); overflow: hidden; display: flex; gap: 1px; }
      .clv2 .ck-hbar-fill { height: 100%; border-radius: 999px; transition: width .2s ease; }
      .clv2 .ck-hbar-val { text-align: right; color: var(--cl-ink3); font-size: 10px; white-space: nowrap; font-variant-numeric: tabular-nums; }
      .clv2 .ck-hbar-val b { color: var(--cl-ink); font-size: 11.5px; font-weight: 700; }

      /* 3B：红线判据（零容忍）与软判据分组水平条 + 醒目延迟英雄值 + 4 区间 Bullet Gauge */
      .clv2 .ck-crit-groups { display: flex; flex-direction: column; justify-content: flex-start; gap: 2.5px; }
      .clv2 .ck-crit-tag {
        font-size: 9.5px; font-weight: 600; color: var(--cl-ink3); letter-spacing: 0.02em;
        display: flex; align-items: center; gap: 5px; padding: 0 3px;
      }
      .clv2 .ck-crit-tag.red { color: var(--cl-crit); }
      .clv2 .ck-crit-tag::after { content: ""; flex: 1; height: 1px; background: var(--cl-line); }
      .clv2 .ck-crit-row {
        display: grid; grid-template-columns: 78px minmax(0, 1fr) 48px;
        align-items: center; gap: 5px; font-size: 11px; min-height: 18px;
        padding: 1px 3px; border-radius: 4px; cursor: pointer;
      }
      .clv2 .ck-crit-row:hover { background: var(--cl-hover); }
      .clv2 .ck-crit-row.red-hit { background: color-mix(in srgb, var(--cl-crit) 11%, transparent); }
      .clv2 .ck-crit-num { font-size: 11.5px; font-weight: 700; font-variant-numeric: tabular-nums; text-align: right; white-space: nowrap; }

      .clv2 .ck-lat-hero { display: flex; align-items: baseline; justify-content: space-between; gap: 4px; margin-top: 2px; }
      .clv2 .ck-lat-hi { display: inline-flex; align-items: baseline; gap: 3px; }
      .clv2 .ck-lat-hk { font-size: 9.5px; color: var(--cl-ink3); }
      .clv2 .ck-lat-hv { font-size: 13.5px; font-weight: 800; letter-spacing: -0.02em; font-variant-numeric: tabular-nums; line-height: 1.1; }
      .clv2 .ck-lat-gauge { position: relative; height: 22px; margin: 3px 0 1px; }
      .clv2 .ck-lat-zones { position: absolute; left: 0; right: 0; top: 7px; height: 8px; border-radius: 999px; overflow: hidden; display: flex; background: var(--cl-line); }
      .clv2 .ck-lat-z-ok { background: color-mix(in srgb, var(--cl-ok) 28%, transparent); }
      .clv2 .ck-lat-z-warn { background: color-mix(in srgb, var(--cl-warn) 30%, transparent); }
      .clv2 .ck-lat-z-crit { background: color-mix(in srgb, var(--cl-crit) 28%, transparent); }
      .clv2 .ck-lat-z-over { background: color-mix(in srgb, var(--cl-crit) 44%, transparent); flex: 1; }
      .clv2 .ck-lat-fill { position: absolute; left: 0; top: 9px; height: 4px; border-radius: 999px; }
      .clv2 .ck-lat-cap { position: absolute; top: 1px; bottom: 1px; width: 2px; background: var(--cl-crit); z-index: 2; }
      .clv2 .ck-lat-p50 { position: absolute; top: 6px; width: 10px; height: 10px; border-radius: 50%; transform: translateX(-50%); border: 2px solid var(--cl-card2); z-index: 3; }
      .clv2 .ck-lat-p95 { position: absolute; top: 3px; width: 4px; height: 16px; border-radius: 2px; transform: translateX(-50%); z-index: 3; }
      .clv2 .ck-lat-max { position: absolute; top: 4px; width: 2px; height: 14px; transform: translateX(-50%); opacity: 0.9; z-index: 2; }

      /* 3C：横向真实比例阶梯漏斗（完整中文名 + 瓶颈高亮） */
      .clv2 .ck-funnel-h { display: flex; flex-direction: column; justify-content: flex-start; gap: 4px; }
      .clv2 .ck-fnh-row {
        display: grid; grid-template-columns: 70px minmax(0, 1fr) 72px;
        align-items: center; gap: 5px; padding: 2px 3px; border-radius: 5px;
        cursor: pointer; transition: background .12s;
      }
      .clv2 .ck-fnh-row:hover { background: var(--cl-hover); }
      .clv2 .ck-fnh-lbl { font-size: 10.5px; font-weight: 500; color: var(--cl-ink); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .clv2 .ck-fnh-wrap { position: relative; height: 17px; border-radius: 4px; background: color-mix(in srgb, var(--cl-line) 55%, transparent); overflow: hidden; display: flex; align-items: center; }
      .clv2 .ck-fnh-fill {
        height: 100%; border-radius: 4px; transition: width .2s ease;
        display: flex; align-items: center; padding-left: 5px; font-size: 9.5px; font-weight: 700; color: var(--cl-ink); white-space: nowrap;
      }
      .clv2 .ck-fnh-r { display: flex; align-items: baseline; justify-content: flex-end; gap: 3px; white-space: nowrap; font-variant-numeric: tabular-nums; }
      .clv2 .ck-fnh-val { font-size: 12px; font-weight: 800; color: var(--cl-ink); }
      .clv2 .ck-fnh-rate { font-size: 9.5px; color: var(--cl-ink3); padding: 0.5px 3.5px; border-radius: 4px; }
      .clv2 .ck-fnh-rate.bot { background: color-mix(in srgb, var(--cl-warn) 20%, transparent); color: var(--cl-warn); font-weight: 700; }
      @container card (max-width: 280px) {
        .clv2 .ck-hbar-row { grid-template-columns: 64px minmax(0, 1fr) 68px; gap: 4px; font-size: 10.5px; }
        .clv2 .ck-crit-row { grid-template-columns: 68px minmax(0, 1fr) 42px; gap: 4px; font-size: 10.5px; }
        .clv2 .ck-fnh-row { grid-template-columns: 62px minmax(0, 1fr) 64px; gap: 4px; }
      }

      /* 底部统一紧凑归因盒（3A/3B/3C/3D 底线齐平同构） */
      .clv2 .ck-mini {
        margin-top: auto; border: 1px solid var(--cl-line); border-radius: 6px; padding: 6px 8px;
        background: var(--cl-card2); min-width: 0;
        display: flex; flex-direction: column; justify-content: space-between; gap: 5px;
      }
      .clv2 .ck-mini-t { font-size: 10px; color: var(--cl-ink2); font-weight: 600; display: flex; justify-content: space-between; align-items: center; gap: 6px; }
      .clv2 .ck-mini-ft {
        margin-top: auto; padding-top: 4px; border-top: 1px solid var(--cl-line);
        display: flex; flex-direction: column; gap: 2px; font-size: 10px; color: var(--cl-ink3);
      }
      .clv2 .ck-kv { display: flex; justify-content: space-between; align-items: baseline; gap: 6px; font-variant-numeric: tabular-nums; }
      .clv2 .ck-kv b { color: var(--cl-ink); font-size: 11px; font-weight: 700; }

      .clv2 .ck-reason-list { display: flex; flex-direction: column; gap: 3px; margin-top: 3px; }
      .clv2 .ck-reason-row { display: grid; grid-template-columns: minmax(0, 1fr) 38px 50px; align-items: center; gap: 4px; font-size: 10px; }
      .clv2 .ck-reason-lbl { color: var(--cl-ink2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; display: inline-flex; align-items: center; gap: 4px; }
      .clv2 .ck-reason-trk { height: 4.5px; border-radius: 999px; background: var(--cl-line); overflow: hidden; }
      .clv2 .ck-reason-trk > i { display: block; height: 100%; border-radius: 999px; background: var(--cl-ink3); }
      .clv2 .ck-reason-num { text-align: right; color: var(--cl-ink3); font-size: 9.5px; white-space: nowrap; font-variant-numeric: tabular-nums; }
      .clv2 .ck-reason-num b { color: var(--cl-ink); font-size: 10.5px; font-weight: 700; }
      .clv2 .ck-stack-leg { display: flex; gap: 6px; flex-wrap: wrap; font-size: 9.5px; color: var(--cl-ink2); margin-top: 2px; }
      .clv2 .ck-cur-pills { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 3px; text-align: center; width: 100%; }
      .clv2 .ck-cur-pill {
        padding: 2.5px 1px; border-radius: 4px; background: var(--cl-card); border: 1px solid var(--cl-line);
        display: flex; flex-direction: column; line-height: 1.15;
      }
      .clv2 .ck-cur-pill span { font-size: 9px; color: var(--cl-ink3); }
      .clv2 .ck-cur-pill b { font-size: 12px; font-weight: 700; color: var(--cl-ink); font-variant-numeric: tabular-nums; }

      /* 第 4 层：会话对比表 + 引擎自观测底栏（作用域隔离防全局 table 规则覆盖） */
      .clv2 .ck-tbl-wrap { overflow-x: auto; }
      .clv2 table.ck-tbl { width: 100%; border-collapse: collapse; font-size: 11.5px; color: var(--cl-ink); background: transparent; margin: 0; }
      .clv2 table.ck-tbl th {
        text-align: left; font-size: 10.5px; font-weight: 600; color: var(--cl-ink3);
        padding: 5.5px 7px; border: 0; border-bottom: 1px solid var(--cl-line); background: transparent; white-space: nowrap; cursor: pointer;
      }
      .clv2 table.ck-tbl th:hover { color: var(--cl-ink); }
      .clv2 table.ck-tbl th.num, .clv2 table.ck-tbl td.num { text-align: right; }
      .clv2 table.ck-tbl td { padding: 5.5px 7px; border: 0; border-bottom: 1px solid var(--cl-line); background: transparent; vertical-align: middle; }
      .clv2 table.ck-tbl tbody tr { cursor: pointer; background: transparent; }
      .clv2 table.ck-tbl tbody tr:hover { background: var(--cl-hover); }
      .clv2 table.ck-tbl tbody tr.sel { background: color-mix(in srgb, var(--cl-acc) 11%, transparent); }
      .ck-stitle { font-weight: 500; max-width: min(420px, 32cqi); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .ck-smeta { font-size: 10px; color: var(--cl-ink3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: min(420px, 32cqi); }
      .ck-prog { display: inline-flex; align-items: center; gap: 5px; min-width: 82px; justify-content: flex-end; }
      .ck-pbar { width: 42px; height: 5px; border-radius: 999px; background: var(--cl-line); overflow: hidden; flex: none; }
      .ck-pbar > i { display: block; height: 100%; border-radius: 999px; }
      @container cockpit (max-width: 960px) {
        .ck-opt-md { display: none; }
        .ck-stitle, .ck-smeta { max-width: 190px; }
      }
      @container cockpit (max-width: 720px) {
        .ck-opt-sm { display: none; }
        .ck-pbar { display: none; }
        .ck-prog { min-width: auto; }
        .ck-stitle, .ck-smeta { max-width: 155px; }
      }
      @container cockpit (max-width: 520px) {
        .ck-opt-xs, .ck-act-tl { display: none; }
        .ck-stitle, .ck-smeta { max-width: 135px; }
      }

      .ck-obs {
        margin-bottom: 9px; border: 1px solid var(--cl-line); border-radius: 8px;
        background: var(--cl-card); padding: 7px 11px;
        display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
      }
      .ck-obs-g { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
      .ck-obs-kv { display: flex; flex-direction: column; }
      .ck-obs-k { font-size: 10px; color: var(--cl-ink3); }
      .ck-obs-v { font-size: 11.5px; font-weight: 600; display: inline-flex; align-items: center; gap: 4px; }

      /* Tooltip 与下钻抽屉（严格走宿主实心浮层令牌与遮罩令牌，绝不落黑底） */
      .clv2 .ck-tip {
        position: fixed; z-index: 60; pointer-events: none;
        background: var(--cl-elevated); border: 1px solid var(--cl-line2);
        border-radius: 8px; padding: 7px 9px; font-size: 11px; max-width: 280px;
        color: var(--cl-ink); box-shadow: var(--cl-shadow);
      }
      .clv2 .ck-tip-t { font-weight: 600; margin-bottom: 4px; display: flex; justify-content: space-between; gap: 8px; }
      .clv2 .ck-tip-r { display: flex; justify-content: space-between; gap: 10px; color: var(--cl-ink2); margin: 2px 0; }
      .clv2 .ck-tip-r b { color: var(--cl-ink); font-family: var(--cl-mono); }

      .clv2 .ck-drawer-mask {
        position: fixed; inset: 0; z-index: 50; background: var(--cl-mask);
        display: flex; justify-content: flex-end;
      }
      .clv2 .ck-drawer {
        width: 460px; max-width: 92vw; height: 100%; background: var(--cl-elevated);
        border-left: 1px solid var(--cl-line2); display: flex; flex-direction: column;
        box-shadow: var(--cl-shadow); color: var(--cl-ink);
      }
      .clv2 .ck-drawer-hd {
        padding: 10px 14px; border-bottom: 1px solid var(--cl-line);
        display: flex; align-items: flex-start; justify-content: space-between; gap: 8px;
      }
      .clv2 .ck-drawer-bd { padding: 12px 14px; overflow: auto; flex: 1; display: flex; flex-direction: column; gap: 9px; }
      .clv2 .ck-drawer-ft {
        padding: 10px 14px; border-top: 1px solid var(--cl-line);
        background: var(--cl-card); display: flex; flex-direction: column; gap: 6px;
      }
      .clv2 .ck-drawer-acts { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; }
      .clv2 .ck-drawer-acts .clv2-btn { justify-content: center; padding: 5px 8px; }
      .clv2 .ck-ev { border: 1px solid var(--cl-line); border-radius: 7px; padding: 8px 10px; background: var(--cl-card2); display: flex; flex-direction: column; gap: 4px; }
      .clv2 .ck-ins-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 7px; }
      .clv2 .ck-ins-kv {
        border: 1px solid var(--cl-line); border-radius: 7px; padding: 7px 9px;
        background: var(--cl-card); display: flex; flex-direction: column; gap: 2px;
      }
      .clv2 .ck-ins-k { font-size: 10.5px; color: var(--cl-ink3); }
      .clv2 .ck-ins-v { font-size: 13px; font-weight: 700; color: var(--cl-ink); }
      .clv2 .ck-ins-s { font-size: 10px; color: var(--cl-ink2); }
      .clv2 .ck-cl-row {
        border: 1px solid var(--cl-line); border-radius: 7px; padding: 8px 10px;
        background: var(--cl-card); display: flex; align-items: center; justify-content: space-between;
        gap: 8px; cursor: pointer; transition: border-color .12s, background .12s;
      }
      .clv2 .ck-cl-row:hover { border-color: var(--cl-acc); background: var(--cl-hover); }

      /* 侧边抽屉两级钻取：Step 1 关联会话清单 → Step 2 会话记忆卡片 */
      .clv2 .ck-drawer-back {
        display: inline-flex; align-items: center; gap: 5px; width: 100%;
        padding: 6px 9px; border-radius: 7px; font-size: 11.5px; font-weight: 600;
        border: 1px solid color-mix(in srgb, var(--cl-acc) 42%, var(--cl-line));
        background: color-mix(in srgb, var(--cl-acc) 10%, var(--cl-card));
        color: var(--cl-acc); cursor: pointer; text-align: left; font-family: inherit;
        transition: background .12s, border-color .12s;
      }
      .clv2 .ck-drawer-back:hover { background: color-mix(in srgb, var(--cl-acc) 18%, var(--cl-card)); border-color: var(--cl-acc); }
      .clv2 .ck-drill-summary {
        border: 1px solid var(--cl-line); border-radius: 7px; padding: 7px 10px;
        background: var(--cl-card2); display: flex; align-items: center; justify-content: space-between;
        gap: 8px; flex-wrap: wrap; font-size: 11px; color: var(--cl-ink2);
      }
      .clv2 .ck-drill-summary b { color: var(--cl-ink); font-size: 12.5px; font-weight: 700; font-variant-numeric: tabular-nums; }
      .clv2 .ck-drill-card {
        border: 1px solid var(--cl-line); border-radius: 8px; padding: 8px 10px;
        background: var(--cl-card); display: flex; flex-direction: column; gap: 5px;
        cursor: pointer; transition: border-color .14s, background .14s;
      }
      .clv2 .ck-drill-card:hover { border-color: var(--cl-acc); background: var(--cl-hover); }
      .clv2 .ck-drill-top { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; }
      .clv2 .ck-drill-title { font-weight: 600; font-size: 12px; color: var(--cl-ink); line-height: 1.3; }
      .clv2 .ck-drill-val { font-size: 15px; font-weight: 800; line-height: 1.1; white-space: nowrap; font-variant-numeric: tabular-nums; text-align: right; }
      .clv2 .ck-drill-sub { font-size: 10px; color: var(--cl-ink3); text-align: right; white-space: nowrap; }
      .clv2 .ck-drill-meta {
        display: flex; align-items: center; justify-content: space-between; gap: 6px; flex-wrap: wrap;
        font-size: 10.5px; color: var(--cl-ink3);
      }
      .clv2 .ck-drill-cta { font-size: 10.5px; color: var(--cl-acc); font-weight: 600; white-space: nowrap; }
      .clv2 .ck-ins-strip { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 5px; }
      .clv2 .ck-ins-mini {
        border: 1px solid var(--cl-line); border-radius: 6px; padding: 5px 7px;
        background: var(--cl-card); display: flex; flex-direction: column; gap: 1px;
      }
      .clv2 .ck-ins-mini span { font-size: 9.5px; color: var(--cl-ink3); white-space: nowrap; }
      .clv2 .ck-ins-mini b { font-size: 12.5px; font-weight: 700; font-variant-numeric: tabular-nums; white-space: nowrap; }
      .clv2 .ck-mem-sec-hd { display: flex; align-items: center; justify-content: space-between; gap: 6px; margin-top: 2px; }
      .clv2 .ck-mem-sec-t { font-size: 12px; font-weight: 700; color: var(--cl-ink); display: inline-flex; align-items: center; gap: 5px; }
      .clv2 .ck-slot-chips { display: flex; flex-wrap: wrap; gap: 4px; }
      .clv2 .ck-slot-chip {
        padding: 2px 7px; border-radius: 999px; font-size: 10.5px; font-weight: 500;
        border: 1px solid var(--cl-line); background: var(--cl-card); color: var(--cl-ink2);
        cursor: pointer; display: inline-flex; align-items: center; gap: 4px; font-family: inherit;
      }
      .clv2 .ck-slot-chip:hover { border-color: var(--cl-line2); color: var(--cl-ink); }
      .clv2 .ck-slot-chip.on {
        border-color: var(--cl-acc); color: var(--cl-acc); font-weight: 600;
        background: color-mix(in srgb, var(--cl-acc) 13%, transparent);
      }
      .clv2 .ck-mem-card {
        border: 1px solid var(--cl-line); border-radius: 7px; padding: 8px 10px;
        background: var(--cl-card); display: flex; flex-direction: column; gap: 5px;
      }
      .clv2 .ck-mem-card.locked {
        border-color: color-mix(in srgb, var(--cl-warn) 48%, var(--cl-line));
        background: color-mix(in srgb, var(--cl-warn) 5%, var(--cl-card));
      }
      .clv2 .ck-mem-card.auto-prot {
        border-color: color-mix(in srgb, var(--cl-acc) 36%, var(--cl-line));
      }
      .clv2 .ck-mem-hd { display: flex; align-items: center; justify-content: space-between; gap: 6px; flex-wrap: wrap; }
      .clv2 .ck-mem-slot { display: inline-flex; align-items: center; gap: 5px; font-size: 10.5px; font-weight: 600; color: var(--cl-ink2); }
      .clv2 .ck-mem-txt { font-size: 11.5px; color: var(--cl-ink); line-height: 1.45; word-break: break-word; }
      .clv2 .ck-mem-ft { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: 10px; color: var(--cl-ink3); }
      .clv2 .ck-scope-chip {
        display: inline-flex; align-items: center; gap: 5px;
        padding: 2px 8px; border-radius: 999px; font-size: 11px;
        border: 1px solid color-mix(in srgb, var(--cl-acc) 55%, transparent);
        background: color-mix(in srgb, var(--cl-acc) 14%, transparent);
        color: var(--cl-ink);
      }
      .clv2 .ck-scope-chip button {
        border: 0; background: transparent; color: var(--cl-ink2); cursor: pointer;
        padding: 0 2px; font-size: 12px; line-height: 1; font-family: inherit;
      }
      .clv2 .ck-scope-chip button:hover { color: var(--cl-ink); }
      .clv2 .clv2-drill-bar {
        display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
        padding: 6px 10px; border-radius: 7px; margin-bottom: 10px;
        border: 1px solid var(--cl-line); background: var(--cl-card); font-size: 11.5px;
      }

      /* ==================== 运作时间线（按日分组 + 时间导轨 + 渐进展开） ==================== */
      .clv2 .tl-inner { width: 100%; max-width: none; min-width: 0; margin: 0; }
      .clv2 .tl-toolbar {
        display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
        padding: 7px 10px; border: 1px solid var(--cl-line); border-radius: 8px;
        background: var(--cl-card); margin-bottom: 9px;
      }
      .clv2 .tl-chk {
        display: inline-flex; align-items: center; gap: 4px; font-size: 11.5px;
        color: var(--cl-ink2); cursor: pointer; user-select: none; white-space: nowrap;
      }
      .clv2 .tl-search {
        padding: 3px 8px; border-radius: 6px; border: 1px solid var(--cl-line2);
        background: var(--cl-bg); color: var(--cl-ink); font-size: 11.5px; min-width: 150px; flex: 0 1 210px;
      }
      .clv2 .tl-maint-bar {
        display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
        padding: 8px 11px; border-radius: 8px; margin-bottom: 9px; font-size: 11.5px;
        border: 1px solid color-mix(in srgb, var(--cl-warn) 45%, transparent);
        background: color-mix(in srgb, var(--cl-warn) 7%, var(--cl-card));
      }
      .clv2 .tl-day-hd {
        display: flex; align-items: center; gap: 8px; margin: 12px 0 6px;
        font-size: 11.5px; font-weight: 600; color: var(--cl-ink2);
      }
      .clv2 .tl-day-hd::after { content: ""; flex: 1; height: 1px; background: var(--cl-line); }
      .clv2 .tl-list { display: flex; flex-direction: column; gap: 5px; }
      .clv2 .tl-item {
        display: grid; grid-template-columns: 62px 14px minmax(0, 1fr); gap: 6px; align-items: stretch;
      }
      .clv2 .tl-ts {
        font-size: 11px; color: var(--cl-ink3); text-align: right; padding-top: 8px;
        font-family: var(--cl-mono); font-variant-numeric: tabular-nums; white-space: nowrap;
      }
      .clv2 .tl-rail { position: relative; display: flex; justify-content: center; }
      .clv2 .tl-rail::before {
        content: ""; position: absolute; top: 0; bottom: -6px; width: 1.5px; background: var(--cl-line);
      }
      .clv2 .tl-item:last-child .tl-rail::before { bottom: 50%; }
      .clv2 .tl-node {
        width: 9px; height: 9px; border-radius: 50%; margin-top: 10px; z-index: 1;
        border: 2px solid var(--cl-bg); flex: none;
      }
      .clv2 .tl-card {
        border: 1px solid var(--cl-line); border-radius: 7px; background: var(--cl-card);
        padding: 7px 10px; min-width: 0; transition: border-color .12s, background .12s;
      }
      .clv2 .tl-card:hover { border-color: var(--cl-line2); }
      .clv2 .tl-card.anom { border-left: 3px solid var(--cl-warn); }
      .clv2 .tl-card.crit { border-left: 3px solid var(--cl-crit); }
      .clv2 .tl-row-hd {
        display: flex; align-items: center; gap: 7px; flex-wrap: wrap; cursor: pointer;
      }
      .clv2 .tl-sess {
        font-weight: 500; color: var(--cl-ink); max-width: min(420px, 34cqi);
        white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      }
      .clv2 .tl-summary {
        color: var(--cl-ink2); font-size: 11.5px; min-width: 0; flex: 1 1 180px;
        white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      }
      .clv2 .tl-meta { font-size: 11px; color: var(--cl-ink3); white-space: nowrap; margin-left: auto; display: inline-flex; align-items: center; gap: 6px; }
      .clv2 .tl-detail {
        margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--cl-line);
        display: flex; flex-direction: column; gap: 6px; font-size: 11.5px;
      }
      @container cockpit (max-width: 640px) {
        .clv2 .tl-item { grid-template-columns: 12px minmax(0, 1fr); }
        .clv2 .tl-ts { display: none; }
        .clv2 .tl-sess { max-width: 160px; }
      }

      /* ==================== 统一分页组件 + 列表快筛栏 + 右栏 Sticky ==================== */
      .clv2 .cl-pager {
        display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
        margin-top: 10px; padding-top: 8px; border-top: 1px solid var(--cl-line);
        font-size: 11.5px; color: var(--cl-ink2);
      }
      .clv2 .cl-pager.compact { margin-top: 8px; padding-top: 7px; font-size: 11px; }
      .clv2 .cl-pager-info { color: var(--cl-ink3); white-space: nowrap; }
      .clv2 .cl-pager-nav { display: inline-flex; align-items: center; gap: 3px; flex-wrap: wrap; }
      .clv2 .cl-pg-btn {
        min-width: 26px; height: 24px; padding: 0 7px; border-radius: 6px;
        border: 1px solid var(--cl-line2); background: var(--cl-card); color: var(--cl-ink2);
        font-size: 11px; cursor: pointer; display: inline-flex; align-items: center; justify-content: center;
        font-family: inherit; white-space: nowrap; transition: background .12s, border-color .12s;
      }
      .clv2 .cl-pg-btn:hover:not(:disabled) { background: var(--cl-hover); color: var(--cl-ink); }
      .clv2 .cl-pg-btn.on {
        background: color-mix(in srgb, var(--cl-acc) 18%, var(--cl-card2));
        border-color: color-mix(in srgb, var(--cl-acc) 60%, transparent);
        color: var(--cl-ink); font-weight: 600;
      }
      .clv2 .cl-pg-btn:disabled { opacity: .4; cursor: not-allowed; }
      .clv2 .cl-pg-dots { padding: 0 3px; color: var(--cl-ink3); user-select: none; }
      .clv2 .cl-pg-short { display: none; padding: 0 6px; color: var(--cl-ink); font-weight: 600; }
      .clv2 .cl-pager-size {
        display: inline-flex; align-items: center; gap: 5px; color: var(--cl-ink3); white-space: nowrap;
      }
      .clv2 .cl-pager-size select {
        padding: 2px 6px; border-radius: 5px; border: 1px solid var(--cl-line2);
        background: var(--cl-bg); color: var(--cl-ink); font-size: 11px; font-family: inherit;
      }
      .clv2 .cl-loadmore {
        display: flex; align-items: center; justify-content: center;
        padding: 10px 6px 4px; margin-top: 6px;
        border-top: 1px dashed var(--cl-line);
      }
      .clv2 .cl-loadmore.compact { padding: 8px 4px 2px; margin-top: 4px; }
      .clv2 .cl-loadmore-btn { min-width: 112px; justify-content: center; }
      .clv2 .cl-loadmore-end { font-size: 11px; color: var(--cl-ink3); }
      @container cockpit (max-width: 600px) {
        .clv2 .cl-pg-num, .clv2 .cl-pg-dots { display: none; }
        .clv2 .cl-pg-short { display: inline-flex; }
      }

      .clv2 .ck-tbl-bar {
        display: flex; align-items: center; justify-content: space-between; gap: 7px; flex-wrap: wrap;
        margin-bottom: 8px;
      }
      .clv2 .ck-tbl-search {
        padding: 3px 8px; border-radius: 6px; border: 1px solid var(--cl-line2);
        background: var(--cl-bg); color: var(--cl-ink); font-size: 11.5px;
        min-width: 150px; flex: 0 1 220px;
      }
      .clv2 .clv2-slot-bar {
        display: flex; align-items: center; gap: 5px; flex-wrap: wrap; margin-bottom: 9px;
      }
      .clv2 .clv2-chip {
        display: inline-flex; align-items: center; gap: 4px; padding: 2.5px 8px; border-radius: 999px;
        border: 1px solid var(--cl-line); background: transparent; color: var(--cl-ink2);
        font-size: 11px; cursor: pointer; font-family: inherit; white-space: nowrap;
      }
      .clv2 .clv2-chip:hover { background: var(--cl-hover); color: var(--cl-ink); }
      .clv2 .clv2-chip.on {
        background: color-mix(in srgb, var(--cl-acc) 15%, var(--cl-card2));
        border-color: color-mix(in srgb, var(--cl-acc) 55%, transparent);
        color: var(--cl-ink); font-weight: 600;
      }
      .clv2 .clv2-pane-sticky {
        position: sticky; top: 0; max-height: calc(100vh - 128px); overflow-y: auto;
      }
      @container cockpit (max-width: 900px) {
        .clv2 .clv2-pane-sticky { position: static; max-height: none; overflow-y: visible; }
      }

      /* ==================== 会话内嵌视图（顶栏 conversation.view + 右侧分栏 sidebar.right） ==================== */
      .clv2.clv2-embedded {
        margin-top: 0; height: 100%;
      }
      .clv2.clv2-in-conv .clv2-body {
        padding-bottom: 22px;
      }
      /* 顶栏打开「记忆账本」时隐藏同会话底部输入框（切回「对话」或开右侧分栏自动恢复，草稿零丢失） */
      .kiGsTW_scrollBody:has([data-cl-hide-composer]) {
        overflow: hidden;
        scrollbar-gutter: auto;
        margin-right: 0;
      }
      .kiGsTW_scrollBody:has([data-cl-hide-composer]) > [data-slot="conversation.session"] {
        display: flex;
        flex-direction: column;
        flex: 1 1 0;
        min-height: 0;
      }
      .kiGsTW_scrollBody:has([data-cl-hide-composer]) > [data-slot="conversation.session"] > .kiGsTW_viewArea {
        flex: 1 1 0;
        min-height: 0;
        overflow: hidden;
      }
      .kiGsTW_scrollBody:has([data-cl-hide-composer]) > .kiGsTW_composerSeat,
      [data-slot="conversation.session"]:has([data-cl-hide-composer]) + .kiGsTW_composerSeat,
      [data-slot="conversation.session"]:has([data-cl-hide-composer]) ~ div:has([data-slot="conversation.composer.bar"]) {
        display: none !important;
      }
      .clv2.clv2-in-sidebar .clv2-body {
        padding: 8px 10px 20px;
      }
      .clv2 .clv2-subtop {
        display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
        padding: 6px 12px; border-bottom: 1px solid var(--cl-line); background: var(--cl-bg); flex: none;
      }
      .clv2.clv2-in-sidebar .clv2-subtop { padding: 6px 10px; }
      .clv2 .ck-ins-sec {
        border: 1px solid var(--cl-line); border-radius: 7px; padding: 8px 10px;
        background: var(--cl-card); display: flex; flex-direction: column; gap: 6px;
      }
      .clv2 .ck-ins-sec-hd {
        display: flex; align-items: center; justify-content: space-between; gap: 6px;
        font-size: 11px; font-weight: 600; color: var(--cl-ink2);
      }
      .clv2 .ck-ins-mem {
        font-size: 11.5px; line-height: 1.4; padding: 5px 7px; border-radius: 5px;
        background: var(--cl-card2); border-left: 2.5px solid var(--cl-line2);
        color: var(--cl-ink); word-break: break-word;
      }
      .clv2 .ck-ins-mem.locked { border-left-color: var(--cl-warn); }

      /* ==================== 视图 3：策略与模型（单屏左导右切 + 所见即所拖刻度滑块） ==================== */
      .clv2 .clv2-body.clv2-body-settings {
        overflow: hidden; padding: 10px 12px 12px;
        display: flex; flex-direction: column;
      }
      .clv2 .clv2-body.clv2-body-settings > .clv2-toast,
      .clv2 .clv2-body.clv2-body-settings > .clv2-drill-bar { flex: none; }
      .clv2 .clst-app {
        flex: 1; min-height: 0; width: 100%; max-width: 1280px; margin: 0 auto;
        display: flex; flex-direction: column; gap: 9px;
      }
      .clv2 .clst-topbar {
        flex: none; border: 1px solid var(--cl-line); border-radius: 9px;
        background: var(--cl-card); padding: 7px 11px;
        display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
      }
      .clv2 .clst-top-l, .clv2 .clst-top-r { display: inline-flex; align-items: center; gap: 7px; flex-wrap: wrap; }
      .clv2 .clst-top-lbl { font-size: 11px; color: var(--cl-ink3); white-space: nowrap; }

      .clv2 .clst-scroll { flex: 1 1 0; min-height: 0; width: 100%; overflow-y: auto; overflow-x: hidden; display: flex; flex-direction: column; gap: 9px; padding-right: 2px; container-type: inline-size; container-name: cockpit; }
      .clv2 .clst-adv-drawer, .clv2 .clst-adv-body { flex: none; display: flex; flex-direction: column; }
      .clv2 .clst-workspace { flex: 0 0 auto; border: 1px solid var(--cl-line); border-radius: 10px; background: var(--cl-card); overflow: hidden; display: grid; grid-template-columns: 242px minmax(0, 1fr); }
      @container cockpit (max-width: 820px) {
        .clv2 .clst-workspace { grid-template-columns: 1fr; grid-template-rows: auto minmax(0, 1fr); }
      }

      /* 左侧模块切换栏 */
      .clv2 .clst-rail { border-right: 1px solid var(--cl-line); background: color-mix(in srgb, var(--cl-card2) 45%, var(--cl-card)); padding: 9px 8px; display: flex; flex-direction: column; gap: 3px; overflow-y: visible; }
      .clv2 .clst-rail-hd {
        font-size: 10px; font-weight: 700; color: var(--cl-ink3);
        padding: 3px 8px; letter-spacing: 0.04em;
        display: flex; align-items: center; justify-content: space-between;
      }
      .clv2 .clst-rail-btn {
        width: 100%; border: 1px solid transparent; border-radius: 8px;
        background: transparent; color: var(--cl-ink2);
        padding: 7.5px 9px; cursor: pointer; text-align: left;
        display: flex; flex-direction: column; gap: 3px;
        transition: background .12s, border-color .12s, color .12s; position: relative;
      }
      .clv2 .clst-rail-btn:hover { background: var(--cl-hover); color: var(--cl-ink); }
      .clv2 .clst-rail-btn.on {
        background: var(--cl-card); border-color: color-mix(in srgb, var(--cl-acc) 50%, var(--cl-line));
        color: var(--cl-ink); box-shadow: 0 2px 8px rgba(0, 0, 0, .10);
      }
      .clv2 .clst-rail-btn.on::before {
        content: ""; position: absolute; left: 0; top: 8px; bottom: 8px; width: 3px;
        border-radius: 0 3px 3px 0; background: var(--cl-acc);
      }
      .clv2 .clst-rail-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
      .clv2 .clst-rail-t { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 600; min-width: 0; }
      .clv2 .clst-rail-t span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .clv2 .clst-rail-sub {
        padding-left: 13px; font-size: 10.5px; color: var(--cl-ink3);
        display: flex; align-items: center; justify-content: space-between; gap: 6px;
      }
      .clv2 .clst-rail-sub-txt { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .clv2 .clst-rail-stage {
        font-size: 9.5px; padding: 0.5px 5px; border-radius: 4px;
        background: var(--cl-card2); color: var(--cl-ink3); flex: none;
      }
      .clv2 .clst-rail-btn.on .clst-rail-stage {
        background: color-mix(in srgb, var(--cl-acc) 16%, transparent); color: var(--cl-acc); font-weight: 600;
      }
      .clv2 .clst-rail-sep { height: 1px; background: var(--cl-line); margin: 5px 6px; }
      .clv2 .clst-rail-foot {
        margin-top: auto; padding: 8px 8px 2px; font-size: 10.5px; color: var(--cl-ink3);
        line-height: 1.45; border-top: 1px solid var(--cl-line);
      }
      .clv2 .clst-dot { width: 6.5px; height: 6.5px; border-radius: 50%; flex: none; display: inline-block; }
      .clv2 .clst-dot.on { background: var(--cl-ok); box-shadow: 0 0 0 2.5px color-mix(in srgb, var(--cl-ok) 20%, transparent); }
      .clv2 .clst-dot.warn { background: var(--cl-warn); box-shadow: 0 0 0 2.5px color-mix(in srgb, var(--cl-warn) 20%, transparent); }
      .clv2 .clst-dot.off { background: var(--cl-ink3); }
      .clv2 .clst-dot.acc { background: var(--cl-acc); }
      .clv2 .clst-chg {
        font-size: 9.5px; font-weight: 700; padding: 0 5px; border-radius: 999px;
        background: color-mix(in srgb, var(--cl-warn) 22%, transparent); color: var(--cl-warn); flex: none;
      }
      @container cockpit (max-width: 820px) {
        .clv2 .clst-rail {
          border-right: 0; border-bottom: 1px solid var(--cl-line);
          flex-direction: row; overflow-x: auto; overflow-y: hidden;
          padding: 6px 8px; gap: 5px; scrollbar-width: none;
        }
        .clv2 .clst-rail::-webkit-scrollbar { display: none; }
        .clv2 .clst-rail-hd, .clv2 .clst-rail-sep, .clv2 .clst-rail-foot, .clv2 .clst-rail-sub { display: none; }
        .clv2 .clst-rail-btn { width: auto; flex: none; padding: 5px 10px; }
        .clv2 .clst-rail-btn.on::before { display: none; }
      }

      /* 右侧局部详情舞台 */
      .clv2 .clst-stage { min-width: 0; flex: 0 0 auto; display: flex; flex-direction: column; overflow: visible; }
      .clv2 .clst-pane { flex: 0 0 auto; min-width: 0; display: flex; flex-direction: column; background: var(--cl-card); overflow: visible; }
      .clv2 .clst-pane-hd {
        flex: none; padding: 10px 15px; border-bottom: 1px solid var(--cl-line);
        display: flex; align-items: flex-start; justify-content: space-between; gap: 12px;
        background: color-mix(in srgb, var(--cl-card2) 28%, var(--cl-card));
      }
      .clv2 .clst-pane-hd-l { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
      .clv2 .clst-pane-t {
        margin: 0; font-size: 14px; font-weight: 700; color: var(--cl-ink);
        display: flex; align-items: center; gap: 7px; flex-wrap: wrap;
      }
      .clv2 .clst-pane-tag {
        font-size: 10px; font-weight: 700; padding: 1px 6px; border-radius: 4px;
        background: color-mix(in srgb, var(--cl-acc) 16%, transparent); color: var(--cl-acc);
      }
      .clv2 .clst-pane-d { font-size: 11.5px; color: var(--cl-ink3); }
      .clv2 .clst-pane-hd-r { display: inline-flex; align-items: center; gap: 8px; flex: none; padding-top: 2px; }
      .clv2 .clst-pane-bd { flex: 0 0 auto; overflow: visible; padding: 12px 15px; display: flex; flex-direction: column; gap: 10px; }
      .clv2 .clst-off-dim { display: flex; flex-direction: column; gap: 10px; transition: opacity .15s; }
      .clv2 .clst-pane-bd.is-off .clst-off-dim { opacity: .44; pointer-events: none; filter: grayscale(0.25); }
      .clv2 .clst-off-notice {
        padding: 8px 12px; border-radius: 7px; font-size: 11.5px;
        border: 1px dashed var(--cl-line2); background: var(--cl-bg); color: var(--cl-ink2);
        display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
      }

      /* 现代开关 Switch */
      .clv2 .clst-sw { position: relative; display: inline-flex; align-items: center; cursor: pointer; user-select: none; flex: none; }
      .clv2 .clst-sw input { position: absolute; opacity: 0; width: 0; height: 0; }
      .clv2 .clst-sw-trk {
        width: 34px; height: 19px; border-radius: 999px;
        background: var(--cl-line2); transition: background .16s ease; position: relative; display: inline-block;
      }
      .clv2 .clst-sw-trk::after {
        content: ""; position: absolute; top: 2.5px; left: 2.5px;
        width: 14px; height: 14px; border-radius: 50%; background: #fff;
        box-shadow: 0 1px 3px rgba(0, 0, 0, .3); transition: transform .16s cubic-bezier(.22, 1, .36, 1);
      }
      .clv2 .clst-sw input:checked + .clst-sw-trk { background: var(--cl-ok); }
      .clv2 .clst-sw.acc input:checked + .clst-sw-trk { background: var(--cl-acc); }
      .clv2 .clst-sw input:checked + .clst-sw-trk::after { transform: translateX(15px); }
      .clv2 .clst-sw input:focus-visible + .clst-sw-trk { outline: 2px solid var(--cl-acc); outline-offset: 2px; }

      /* 统一控件卡片与四线齐平网格 */
      .clv2 .clst-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; align-items: stretch; }
      @container cockpit (max-width: 700px) { .clv2 .clst-grid { grid-template-columns: 1fr; } }
      .clv2 .clst-card {
        border: 1px solid var(--cl-line); border-radius: 9px; background: var(--cl-bg);
        padding: 10px 12px 9px; display: flex; flex-direction: column; gap: 7px;
        transition: border-color .14s;
      }
      .clv2 .clst-card.changed { border-color: color-mix(in srgb, var(--cl-warn) 65%, var(--cl-line)); }
      .clv2 .clst-card-hd {
        display: flex; align-items: flex-start; justify-content: space-between; gap: 8px;
        min-height: 34px;
      }
      .clv2 .clst-card-hd-l { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
      .clv2 .clst-k { font-size: 12px; font-weight: 600; color: var(--cl-ink); display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
      .clv2 .clst-hint { font-size: 10.5px; color: var(--cl-ink3); line-height: 1.35; }
      .clv2 .clst-num-wrap {
        display: inline-flex; align-items: center; gap: 3px; flex: none;
        border: 1px solid var(--cl-line2); border-radius: 6px; padding: 1.5px 6px; background: var(--cl-card);
      }
      .clv2 .clst-num-wrap:focus-within { border-color: var(--cl-acc); box-shadow: 0 0 0 2px color-mix(in srgb, var(--cl-acc) 22%, transparent); }
      .clv2 .clst-num {
        width: 52px; border: 0; background: transparent; color: var(--cl-ink);
        font-size: 12.5px; font-weight: 700; text-align: right; outline: none;
        font-family: var(--cl-mono); font-variant-numeric: tabular-nums;
      }
      .clv2 .clst-unit { font-size: 10.5px; color: var(--cl-ink3); user-select: none; }
      .clv2 .clst-badge {
        font-size: 10px; font-weight: 600; padding: 0.5px 6px; border-radius: 4px;
        background: var(--cl-card2); color: var(--cl-ink2); white-space: nowrap;
      }
      .clv2 .clst-badge.ok { background: color-mix(in srgb, var(--cl-ok) 15%, transparent); color: var(--cl-ok); }
      .clv2 .clst-badge.warn { background: color-mix(in srgb, var(--cl-warn) 16%, transparent); color: var(--cl-warn); }
      .clv2 .clst-badge.crit { background: color-mix(in srgb, var(--cl-crit) 16%, transparent); color: var(--cl-crit); }
      .clv2 .clst-badge.acc { background: color-mix(in srgb, var(--cl-acc) 16%, transparent); color: var(--cl-acc); }
      .clv2 .clst-card-ft {
        display: flex; align-items: center; justify-content: space-between; gap: 8px;
        font-size: 10.5px; color: var(--cl-ink3); padding-top: 3px;
        border-top: 1px dashed color-mix(in srgb, var(--cl-line) 85%, transparent);
        min-height: 18px;
      }
      .clv2 .clst-leg { display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; }
      .clv2 .clst-leg-sw { width: 7px; height: 7px; border-radius: 2px; display: inline-block; flex: none; }

      /* 所见即所拖 · 精准刻度直觉滑块 */
      .clv2 .clst-ts { display: flex; flex-direction: column; gap: 2px; user-select: none; }
      .clv2 .clst-ts-stage { position: relative; height: 22px; display: flex; align-items: center; }
      .clv2 .clst-ts-rail {
        position: relative; width: 100%; height: 8px; border-radius: 999px;
        background: color-mix(in srgb, var(--cl-line2) 72%, var(--cl-card2)); overflow: hidden;
      }
      .clv2 .clst-ts.visual .clst-ts-rail { height: 12px; }
      .clv2 .clst-ts-fill {
        position: absolute; left: 0; top: 0; bottom: 0; border-radius: 999px 0 0 999px;
        background: var(--cl-acc);
      }
      .clv2 .clst-ts-fill.ok { background: var(--cl-ok); }
      .clv2 .clst-ts-sig { position: absolute; left: 0; top: 0; bottom: 0; background: var(--cl-ok); }
      .clv2 .clst-ts-noi { position: absolute; right: 0; top: 0; bottom: 0; background: color-mix(in srgb, var(--cl-warn) 78%, transparent); }
      .clv2 .clst-ts-win { position: absolute; left: 0; top: 0; bottom: 0; background: linear-gradient(90deg, var(--cl-acc), var(--cl-purple)); }
      .clv2 .clst-ts-danger {
        position: absolute; top: 0; bottom: 0; right: 0; width: 50%;
        background: color-mix(in srgb, var(--cl-crit) 14%, transparent);
        border-left: 2px solid var(--cl-crit);
      }
      .clv2 .clst-ts-clamp {
        position: absolute; top: 0; bottom: 0; z-index: 2; pointer-events: none;
        background: repeating-linear-gradient(-45deg, transparent, transparent 3px, color-mix(in srgb, var(--cl-ink) 12%, transparent) 3px, color-mix(in srgb, var(--cl-ink) 12%, transparent) 5px);
      }
      .clv2 .clst-ts-zones { position: absolute; inset: 0; display: flex; }
      .clv2 .clst-ts-z1 { width: 22.5%; background: color-mix(in srgb, var(--cl-warn) 42%, transparent); }
      .clv2 .clst-ts-z2 { width: 25%; background: color-mix(in srgb, var(--cl-ok) 44%, transparent); }
      .clv2 .clst-ts-z3 { flex: 1; background: color-mix(in srgb, var(--cl-acc) 40%, transparent); }
      .clv2 .clst-ts-notches { position: absolute; inset: 0; pointer-events: none; z-index: 2; }
      .clv2 .clst-ts-notch {
        position: absolute; top: 1px; bottom: 1px; width: 1px;
        background: color-mix(in srgb, var(--cl-card) 55%, transparent); transform: translateX(-0.5px);
      }
      .clv2 .clst-ts-notch.ref {
        top: -2px; bottom: -2px; width: 2px; border-radius: 2px;
        background: var(--cl-crit); z-index: 3; transform: translateX(-1px);
      }
      .clv2 .clst-ts-thumb {
        position: absolute; top: 50%; z-index: 3; pointer-events: none;
        width: 16px; height: 16px; border-radius: 50%;
        background: var(--cl-card); border: 2.5px solid var(--cl-acc);
        box-shadow: 0 1px 5px rgba(0, 0, 0, .35); transform: translate(-50%, -50%);
        transition: transform .1s ease, box-shadow .12s ease;
      }
      .clv2 .clst-ts.visual .clst-ts-thumb { width: 18px; height: 18px; }
      .clv2 .clst-ts-thumb::after { content: ""; position: absolute; inset: 3px; border-radius: 50%; background: var(--cl-acc); }
      .clv2 .clst-ts-thumb.ok { border-color: var(--cl-ok); }
      .clv2 .clst-ts-thumb.ok::after { background: var(--cl-ok); }
      .clv2 .clst-ts-thumb.warn { border-color: var(--cl-warn); }
      .clv2 .clst-ts-thumb.warn::after { background: var(--cl-warn); }
      .clv2 .clst-ts-thumb.crit { border-color: var(--cl-crit); }
      .clv2 .clst-ts-thumb.crit::after { background: var(--cl-crit); }

      .clv2 .clst-ts-input {
        position: absolute; inset: 0; width: 100%; height: 100%;
        opacity: 0; cursor: ew-resize; z-index: 5; margin: 0;
        -webkit-appearance: none; appearance: none;
      }
      .clv2 .clst-ts-input::-webkit-slider-thumb { -webkit-appearance: none; appearance: none; width: 1px; height: 22px; background: transparent; }
      .clv2 .clst-ts-input::-moz-range-thumb { width: 1px; height: 22px; border: 0; background: transparent; }
      .clv2 .clst-ts-stage:hover .clst-ts-thumb { transform: translate(-50%, -50%) scale(1.12); }
      .clv2 .clst-ts-input:active ~ .clst-ts-thumb { transform: translate(-50%, -50%) scale(1.18); box-shadow: 0 0 0 4px color-mix(in srgb, var(--cl-acc) 25%, transparent); }
      .clv2 .clst-ts-input:focus-visible ~ .clst-ts-thumb { box-shadow: 0 0 0 4px color-mix(in srgb, var(--cl-acc) 35%, transparent); }

      .clv2 .clst-ts-ticks { position: relative; height: 19px; margin-top: 1px; }
      .clv2 .clst-ts-tick {
        position: absolute; top: 0; border: 0; background: transparent; padding: 5px 2px 0;
        font-size: 10px; line-height: 1.2; color: var(--cl-ink3); cursor: pointer;
        transform: translateX(-50%); white-space: nowrap;
        font-family: var(--cl-mono); font-variant-numeric: tabular-nums; transition: color .12s;
      }
      .clv2 .clst-ts-tick::before {
        content: ""; position: absolute; top: 0; left: 50%; width: 1px; height: 4px;
        background: var(--cl-line2); transform: translateX(-0.5px);
      }
      .clv2 .clst-ts-tick:hover { color: var(--cl-ink); }
      .clv2 .clst-ts-tick.edge-l { transform: translateX(0); }
      .clv2 .clst-ts-tick.edge-l::before { left: 1px; transform: none; }
      .clv2 .clst-ts-tick.edge-r { transform: translateX(-100%); }
      .clv2 .clst-ts-tick.edge-r::before { left: auto; right: 1px; transform: none; }
      .clv2 .clst-ts-tick.rec { color: var(--cl-acc); font-weight: 600; }
      .clv2 .clst-ts-tick.rec::before { background: var(--cl-acc); height: 5px; }
      .clv2 .clst-ts-tick.crit { color: var(--cl-crit); font-weight: 700; }
      .clv2 .clst-ts-tick.crit::before { background: var(--cl-crit); width: 1.5px; height: 5px; }
      .clv2 .clst-ts-tick.active { color: var(--cl-ink); font-weight: 700; }

      .clv2 .clst-rule-bar {
        font-size: 11.5px; color: var(--cl-ink2); line-height: 1.48;
        padding: 7px 11px; border-radius: 7px;
        background: color-mix(in srgb, var(--cl-card2) 55%, var(--cl-bg));
        border: 1px solid var(--cl-line); border-left: 3px solid var(--cl-acc);
      }
      .clv2 .clst-rule-bar b { color: var(--cl-ink); font-family: var(--cl-mono); }

      /* 选项卡片 */
      .clv2 .clst-rcards { display: grid; gap: 8px; }
      .clv2 .clst-rcards.cols-3 { grid-template-columns: repeat(3, minmax(0, 1fr)); }
      .clv2 .clst-rcards.cols-2 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      @container cockpit (max-width: 660px) { .clv2 .clst-rcards.cols-3, .clv2 .clst-rcards.cols-2 { grid-template-columns: 1fr; } }
      .clv2 .clst-rcard {
        text-align: left; border: 1px solid var(--cl-line); border-radius: 8px;
        background: var(--cl-bg); padding: 9px 11px; cursor: pointer;
        display: flex; align-items: flex-start; gap: 9px; transition: border-color .14s, background .14s;
      }
      .clv2 .clst-rcard:hover { border-color: var(--cl-line2); background: var(--cl-hover); }
      .clv2 .clst-rcard.on { border-color: var(--cl-acc); background: color-mix(in srgb, var(--cl-acc) 9%, var(--cl-bg)); }
      .clv2 .clst-rcard.on.warn { border-color: var(--cl-warn); background: color-mix(in srgb, var(--cl-warn) 8%, var(--cl-bg)); }
      .clv2 .clst-rcard.on.crit { border-color: var(--cl-crit); background: color-mix(in srgb, var(--cl-crit) 8%, var(--cl-bg)); }
      .clv2 .clst-rcard-dot {
        width: 15px; height: 15px; border-radius: 50%; flex: none; margin-top: 2px;
        border: 1.5px solid var(--cl-line2); display: inline-flex; align-items: center; justify-content: center;
      }
      .clv2 .clst-rcard.on .clst-rcard-dot { border-color: var(--cl-acc); }
      .clv2 .clst-rcard.on .clst-rcard-dot::after { content: ""; width: 7px; height: 7px; border-radius: 50%; background: var(--cl-acc); }
      .clv2 .clst-rcard.on.warn .clst-rcard-dot { border-color: var(--cl-warn); }
      .clv2 .clst-rcard.on.warn .clst-rcard-dot::after { background: var(--cl-warn); }
      .clv2 .clst-rcard.on.crit .clst-rcard-dot { border-color: var(--cl-crit); }
      .clv2 .clst-rcard.on.crit .clst-rcard-dot::after { background: var(--cl-crit); }
      .clv2 .clst-rcard-t { font-size: 12px; font-weight: 600; color: var(--cl-ink); display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
      .clv2 .clst-rcard-d { font-size: 11px; color: var(--cl-ink3); line-height: 1.4; margin-top: 2px; }

      .clv2 .clst-field-lbl {
        font-size: 11.5px; font-weight: 600; color: var(--cl-ink2); margin-bottom: 6px;
        display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
      }
      .clv2 .clst-feat-list { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
      @container cockpit (max-width: 640px) { .clv2 .clst-feat-list { grid-template-columns: 1fr; } }
      .clv2 .clst-feat-row {
        border: 1px solid var(--cl-line); border-radius: 8px; padding: 8px 11px;
        background: var(--cl-bg); display: flex; align-items: center; justify-content: space-between; gap: 10px;
      }
      .clv2 .clst-feat-t { font-size: 12px; font-weight: 600; color: var(--cl-ink); display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
      .clv2 .clst-feat-d { font-size: 10.5px; color: var(--cl-ink3); margin-top: 1px; }

      /* 工具瘦身 8 步可点示意条 */
      .clv2 .clst-pstrip { display: grid; grid-template-columns: repeat(8, minmax(0, 1fr)); gap: 5px; }
      @container cockpit (max-width: 560px) { .clv2 .clst-pstrip { grid-template-columns: repeat(4, minmax(0, 1fr)); } }
      .clv2 .clst-pslot {
        border-radius: 7px; padding: 5.5px 4px; text-align: center; cursor: pointer;
        border: 1px solid var(--cl-line); display: flex; flex-direction: column; gap: 1.5px;
        transition: all .14s; background: var(--cl-card);
      }
      .clv2 .clst-pslot:hover { transform: translateY(-1px); border-color: var(--cl-acc); }
      .clv2 .clst-pslot.pruned { border-style: dashed; border-color: color-mix(in srgb, var(--cl-cyan) 55%, transparent); background: color-mix(in srgb, var(--cl-cyan) 10%, var(--cl-card)); }
      .clv2 .clst-pslot.kept { border-color: color-mix(in srgb, var(--cl-ok) 58%, transparent); background: color-mix(in srgb, var(--cl-ok) 12%, var(--cl-card)); }
      .clv2 .clst-pslot.small { opacity: .72; }
      .clv2 .clst-pslot-id { font-size: 9.5px; color: var(--cl-ink3); font-family: var(--cl-mono); }
      .clv2 .clst-pslot-sz { font-size: 10.5px; font-weight: 700; font-family: var(--cl-mono); color: var(--cl-ink); }
      .clv2 .clst-pslot-st { font-size: 9.5px; font-weight: 600; }
      .clv2 .clst-pslot.pruned .clst-pslot-st { color: var(--cl-cyan); }
      .clv2 .clst-pslot.kept .clst-pslot-st { color: var(--cl-ok); }
      .clv2 .clst-pslot.small .clst-pslot-st { color: var(--cl-ink3); }

      /* 高级折叠与模型选择器 */
      .clv2 .clst-adv { border: 1px solid var(--cl-line); border-radius: 8px; background: var(--cl-bg); overflow: hidden; }
      .clv2 .clst-adv-btn {
        width: 100%; border: 0; background: transparent; color: var(--cl-ink2);
        padding: 8px 11px; cursor: pointer; font-size: 11.5px; font-weight: 600;
        display: flex; align-items: center; justify-content: space-between; gap: 8px; text-align: left; flex-wrap: wrap;
      }
      .clv2 .clst-adv-btn:hover { background: var(--cl-hover); color: var(--cl-ink); }
      .clv2 .clst-adv-bd { padding: 10px 11px; border-top: 1px solid var(--cl-line); display: flex; flex-direction: column; gap: 8px; }
      .clv2 .clst-mpick { border: 1px solid var(--cl-line); border-radius: 8px; background: var(--cl-bg); padding: 10px 11px; display: flex; flex-direction: column; gap: 8px; }
      .clv2 .clst-mlist { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; max-height: 152px; overflow-y: auto; }
      @container cockpit (max-width: 600px) { .clv2 .clst-mlist { grid-template-columns: 1fr; } }
      .clv2 .clst-mopt {
        text-align: left; border: 1px solid var(--cl-line); border-radius: 7px;
        background: var(--cl-card); padding: 6.5px 9px; cursor: pointer;
        display: flex; align-items: center; justify-content: space-between; gap: 8px;
      }
      .clv2 .clst-mopt:hover { border-color: var(--cl-line2); background: var(--cl-hover); }
      .clv2 .clst-mopt.on { border-color: var(--cl-acc); background: color-mix(in srgb, var(--cl-acc) 12%, var(--cl-card)); }
      .clv2 .clst-mopt-n { font-size: 12px; font-weight: 600; color: var(--cl-ink); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .clv2 .clst-mopt-p { font-size: 10px; color: var(--cl-ink3); font-family: var(--cl-mono); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .clv2 .clst-val-err {
        padding: 6px 10px; border-radius: 6px; font-size: 11.5px;
        border: 1px solid color-mix(in srgb, var(--cl-crit) 45%, transparent);
        background: color-mix(in srgb, var(--cl-crit) 10%, var(--cl-card)); color: var(--cl-crit);
      }

      /* 存储与冷会话 */
      .clv2 .clst-kpi4 { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; }
      @container cockpit (max-width: 640px) { .clv2 .clst-kpi4 { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
      .clv2 .clst-kpic { border: 1px solid var(--cl-line); border-radius: 8px; background: var(--cl-bg); padding: 8px 10px; display: flex; flex-direction: column; gap: 2px; min-width: 0; }
      .clv2 .clst-kpik { font-size: 10.5px; color: var(--cl-ink3); }
      .clv2 .clst-kpiv { font-size: 16px; font-weight: 800; color: var(--cl-ink); font-family: var(--cl-mono); }
      .clv2 .clst-kpis { font-size: 10px; color: var(--cl-ink2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .clv2 .clst-cold {
        display: flex; align-items: center; justify-content: space-between; gap: 10px;
        padding: 7px 10px; border-radius: 7px; border: 1px solid var(--cl-line); background: var(--cl-bg);
      }
      .clv2 .clst-cold-t { font-size: 12px; font-weight: 600; color: var(--cl-ink); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .clv2 .clst-cold-m { font-size: 10.5px; color: var(--cl-ink3); font-family: var(--cl-mono); }

      /* 底部固定变更与保存栏 */
      .clv2 .clst-foot-wrap { flex: none; position: relative; }
      .clv2 .clst-diff-pop {
        position: absolute; left: 0; right: 0; bottom: calc(100% + 8px); z-index: 35;
        border: 1px solid var(--cl-line2); border-radius: 10px;
        background: var(--cl-elevated); box-shadow: var(--cl-shadow);
        padding: 10px 13px; display: flex; flex-direction: column; gap: 6px;
      }
      .clv2 .clst-diff-row {
        display: flex; align-items: center; justify-content: space-between; gap: 10px;
        font-size: 11.5px; padding: 5px 8px; border-radius: 6px; background: var(--cl-card2);
        cursor: pointer; border: 1px solid transparent;
      }
      .clv2 .clst-diff-row:hover { border-color: var(--cl-acc); }
      .clv2 .clst-diff-old { color: var(--cl-ink3); text-decoration: line-through; font-family: var(--cl-mono); }
      .clv2 .clst-diff-new { color: var(--cl-ok); font-weight: 700; font-family: var(--cl-mono); }
      .clv2 .clst-footer {
        border: 1px solid var(--cl-line); border-radius: 9px;
        background: var(--cl-card); padding: 7.5px 12px;
        display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
        transition: border-color .15s;
      }
      .clv2 .clst-footer.dirty { border-color: color-mix(in srgb, var(--cl-warn) 55%, var(--cl-acc)); }
      .clv2 .clst-save-btn {
        background: var(--cl-acc); border-color: var(--cl-acc); color: #fff; font-weight: 600;
      }
      .clv2 .clst-save-btn:hover:not(:disabled) {
        background: color-mix(in srgb, var(--cl-acc) 88%, #000);
        border-color: color-mix(in srgb, var(--cl-acc) 88%, #000);
      }

      /* ==================== v2.9 极简图标顶栏、可拖拽分栏、策略浮窗、实时双图与清晰记忆（1:1 对齐 v5 原型） ==================== */
      .clv2 .clv2-topbar2 {
        flex: none;
        display: flex; align-items: center; justify-content: space-between; gap: 12px;
        min-height: 46px; padding: 7px 16px;
        padding-top: max(7px, var(--dsh-frame-top-clearance, 0px));
        border-bottom: 1px solid var(--cl-line);
        background: var(--cl-card);
        position: relative; z-index: 25;
      }
      .clv2 .clv2-tb-left { display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1; }
      .clv2 .clv2-tb-right { display: flex; align-items: center; gap: 4px; flex: none; position: relative; }
      .clv2 .clv2-tb-sep { color: var(--cl-ink3); opacity: .38; font-size: 13px; user-select: none; }
      .clv2 .clv2-tb-vbar { width: 1px; height: 16px; background: var(--cl-line); margin: 0 4px; flex: none; }
      .clv2 .clv2-brand-wrap { display: inline-flex; align-items: center; gap: 7px; cursor: pointer; flex: none; }
      .clv2 .clv2-brand-dot {
        width: 8px; height: 8px; border-radius: 999px; flex: none;
        background: var(--cl-acc);
      }
      .clv2 .clv2-brand-name { font-size: 13.5px; font-weight: 700; color: var(--cl-ink); letter-spacing: -.01em; flex: none; }
      .clv2 .clv2-scope-sel {
        height: 30px; max-width: 360px; min-width: 190px;
        padding: 0 26px 0 10px; border-radius: 7px;
        border: 1px solid var(--cl-line2); background: var(--cl-bg); color: var(--cl-ink);
        font-size: 12px; font-weight: 500; cursor: pointer; outline: none;
        text-overflow: ellipsis;
      }
      .clv2 .clv2-scope-sel:focus { border-color: var(--cl-acc); }

      /* 无框精致图标按钮（默认透明无边框，悬停浮现底色） */
      .clv2 .clv2-ibtn {
        position: relative; width: 30px; height: 30px; border-radius: 7px;
        border: 1px solid transparent; background: transparent; color: var(--cl-ink2);
        display: inline-flex; align-items: center; justify-content: center;
        cursor: pointer; transition: background .14s, border-color .14s, color .14s; padding: 0; flex: none;
      }
      .clv2 .clv2-ibtn.sm { width: 26px; height: 26px; border-radius: 6px; }
      .clv2 .clv2-ibtn:hover:not(:disabled) { background: var(--cl-card2); border-color: var(--cl-line); color: var(--cl-ink); }
      .clv2 .clv2-ibtn.on {
        background: color-mix(in srgb, var(--cl-acc) 14%, var(--cl-card));
        border-color: color-mix(in srgb, var(--cl-acc) 42%, var(--cl-line));
        color: var(--cl-acc);
      }
      .clv2 .clv2-ibtn.ok { color: var(--cl-ok); }
      .clv2 .clv2-ibtn.ok:hover:not(:disabled) {
        background: color-mix(in srgb, var(--cl-ok) 12%, transparent);
        border-color: color-mix(in srgb, var(--cl-ok) 35%, transparent);
      }
      .clv2 .clv2-ibtn.danger:hover:not(:disabled) { color: var(--cl-crit); border-color: var(--cl-crit); }
      .clv2 .clv2-ibtn:disabled { opacity: .45; cursor: not-allowed; }
      .clv2 .clv2-ibtn-dot {
        position: absolute; top: 5px; right: 5px; width: 6px; height: 6px;
        border-radius: 999px; background: var(--cl-ok); box-shadow: 0 0 0 1.5px var(--cl-card);
      }
      .clv2 .clv2-engine-pop {
        position: absolute; top: calc(100% + 6px); right: 0; z-index: 60;
        width: 310px; max-width: 92vw; border: 1px solid var(--cl-line2); border-radius: 10px;
        background: var(--cl-elevated); box-shadow: 0 14px 36px rgba(0, 0, 0, .24);
        padding: 13px; display: flex; flex-direction: column; gap: 10px; font-size: 12px;
      }
      .clv2 .clv2-pop-grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 7px; }
      .clv2 .clv2-pop-cell {
        border: 1px solid var(--cl-line); border-radius: 8px; padding: 7px 9px;
        background: color-mix(in srgb, var(--cl-card) 58%, var(--cl-bg));
      }
      .clv2 .clv2-pop-k { font-size: 11px; color: var(--cl-ink3); }
      .clv2 .clv2-pop-v { font-size: 12px; font-weight: 600; color: var(--cl-ink); margin-top: 2px; }
      .clv2 .clv2-pop-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 11.5px; color: var(--cl-ink2); }

      /* 脉动活点 */
      .clv2 .ck2-pdot {
        position: relative; width: 7px; height: 7px; border-radius: 999px; display: inline-block; flex: none;
      }
      .clv2 .ck2-pdot::after {
        content: ""; position: absolute; inset: -3px; border-radius: 999px;
        border: 2px solid currentColor; opacity: .48;
        animation: clv2PulseRing 1.9s cubic-bezier(0.215, 0.61, 0.355, 1) infinite;
      }

      /* 策略与模型居中浮窗 */
      .clv2 .clv2-modal-bg {
        position: fixed; inset: 0; z-index: 120;
        background: rgba(15, 23, 42, .48); backdrop-filter: blur(2px);
        display: flex; align-items: center; justify-content: center; padding: 18px;
      }
      .clv2 .clv2-modal {
        width: min(1040px, 94vw); height: min(86vh, 780px);
        border: 1px solid var(--cl-line2); border-radius: 12px;
        background: var(--cl-bg); box-shadow: 0 24px 64px rgba(0, 0, 0, .32);
        display: flex; flex-direction: column; overflow: hidden;
      }
      .clv2 .clv2-modal-hd {
        flex: none; display: flex; align-items: center; justify-content: space-between; gap: 10px;
        padding: 12px 16px; border-bottom: 1px solid var(--cl-line); background: var(--cl-card);
      }
      .clv2 .clv2-modal-bd { flex: 1; min-height: 0; overflow: hidden; display: flex; flex-direction: column; padding: 12px 16px; }
      .clv2 .clv2-modal-guard {
        flex: none; display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
        padding: 8px 16px; background: color-mix(in srgb, var(--cl-warn) 12%, var(--cl-card));
        border-bottom: 1px solid color-mix(in srgb, var(--cl-warn) 40%, var(--cl-line));
        font-size: 12px; color: var(--cl-ink);
      }

      /* 全局驾驶舱左右可拖拽分栏（含中央圆角抓手与实时宽度气泡） */
      .clv2 .ck2-split {
        flex: 1; min-height: 0; display: flex; overflow: hidden; position: relative;
        --cl-aside-w: 356px;
      }
      .clv2 .ck2-main {
        flex: 1; min-width: 0; overflow-y: auto; overflow-x: hidden;
        padding: 14px 16px 26px; display: flex; flex-direction: column; gap: 13px;
        container-type: inline-size; container-name: ck2main;
      }
      .clv2 .ck2-splitter {
        flex: none; width: 9px; cursor: col-resize; position: relative;
        display: flex; align-items: center; justify-content: center;
        user-select: none; touch-action: none; z-index: 20;
      }
      .clv2 .ck2-splitter::before {
        content: ""; position: absolute; top: 0; bottom: 0; left: 4px; width: 1px;
        background: var(--cl-line); transition: background .15s, width .15s, left .15s;
      }
      .clv2 .ck2-splitter:hover::before, .clv2 .ck2-split.dragging .ck2-splitter::before {
        background: var(--cl-acc); width: 3px; left: 3px;
      }
      .clv2 .ck2-grip {
        width: 5px; height: 36px; border-radius: 999px; background: var(--cl-line2);
        z-index: 1; transition: background .15s, height .15s;
      }
      .clv2 .ck2-splitter:hover .ck2-grip, .clv2 .ck2-split.dragging .ck2-grip {
        background: var(--cl-acc); height: 52px;
      }
      .clv2 .ck2-drag-badge {
        position: fixed; z-index: 95; padding: 3px 8px; border-radius: 6px;
        font-size: 12px; font-weight: 600; background: var(--cl-elevated);
        border: 1px solid var(--cl-acc); color: var(--cl-acc); pointer-events: none;
        box-shadow: 0 6px 18px rgba(0, 0, 0, .22);
      }
      .clv2 .ck2-aside {
        flex: none; width: var(--cl-aside-w); min-width: 300px; max-width: 680px;
        background: var(--cl-card); display: flex; flex-direction: column; overflow: hidden;
      }
      .clv2 .ck2-aside-hd {
        flex: none; display: flex; align-items: center; justify-content: space-between; gap: 8px;
        padding: 8px 12px; border-bottom: 1px solid var(--cl-line); background: var(--cl-card);
      }
      .clv2 .ck2-aside-bd { flex: 1; min-height: 0; overflow-y: auto; padding: 11px 12px; display: flex; flex-direction: column; gap: 9px; }
      .clv2 .ck2-aside-ft {
        flex: none; padding: 8px 12px; border-top: 1px solid var(--cl-line); background: var(--cl-card);
        display: flex; align-items: center; justify-content: space-between; font-size: 11.5px; color: var(--cl-ink3);
      }
      @media (max-width: 920px) {
        .clv2 .ck2-splitter { display: none; }
        .clv2 .ck2-aside {
          position: absolute; top: 0; right: 0; bottom: 0; z-index: 30;
          width: min(400px, 92vw); min-width: 0;
          border-left: 1px solid var(--cl-line2); box-shadow: -12px 0 32px rgba(0, 0, 0, .24);
        }
      }

      /* 全局分段器（对齐原型 .seg 质感） */
      .clv2 .ck2-sum-strip {
        display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
        padding: 10px 14px; border: 1px solid var(--cl-line); border-radius: 10px; background: var(--cl-card);
      }
      .clv2 .ck2-seg {
        display: inline-flex; border: 1px solid var(--cl-line2); border-radius: 8px;
        overflow: hidden; background: var(--cl-card); flex: none;
      }
      .clv2 .ck2-seg-btn {
        border: 0; background: transparent; color: var(--cl-ink2); font-size: 12px; font-weight: 500;
        padding: 4px 10px; cursor: pointer; display: inline-flex; align-items: center; gap: 4px;
        white-space: nowrap; transition: background .12s, color .12s;
      }
      .clv2 .ck2-seg-btn + .ck2-seg-btn { border-left: 1px solid var(--cl-line); }
      .clv2 .ck2-seg-btn:hover { background: var(--cl-card2); color: var(--cl-ink); }
      .clv2 .ck2-seg-btn.on {
        background: color-mix(in srgb, var(--cl-acc) 16%, var(--cl-card2));
        color: var(--cl-ink); font-weight: 600;
      }
      .clv2 .ck2-seg.sm .ck2-seg-btn { padding: 2px 7px; font-size: 11px; }
      .clv2 .ck2-live-dot { width: 6px; height: 6px; border-radius: 999px; background: var(--cl-ok); display: inline-block; }

      /* Layer 1: 4 张高信息密度 Hero KPI 卡 */
      .clv2 .ck2-kpi-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 11px; }
      @container ck2main (max-width: 820px) { .clv2 .ck2-kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
      @container ck2main (max-width: 500px) { .clv2 .ck2-kpi-grid { grid-template-columns: 1fr; } }
      .clv2 .ck2-kpi {
        border: 1px solid var(--cl-line); border-radius: 10px; background: var(--cl-card);
        padding: 13px 14px; display: flex; flex-direction: column; justify-content: space-between; gap: 8px; min-width: 0;
        cursor: pointer; transition: border-color .15s, background .15s;
      }
      .clv2 .ck2-kpi:hover {
        border-color: color-mix(in srgb, var(--cl-acc) 52%, var(--cl-line));
        background: color-mix(in srgb, var(--cl-card2) 45%, var(--cl-card));
      }
      .clv2 .ck2-kpi.warn-top { border-top: 2px solid var(--cl-warn); }
      .clv2 .ck2-kpi-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: 12px; color: var(--cl-ink2); font-weight: 500; }
      .clv2 .ck2-kpi-mid { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
      .clv2 .ck2-kpi-val { font-size: 24px; font-weight: 700; color: var(--cl-ink); font-family: var(--cl-mono); line-height: 1.15; letter-spacing: -.02em; }
      .clv2 .ck2-kpi-val.ok { color: var(--cl-ok); }
      .clv2 .ck2-kpi-val.neg { color: var(--cl-warn); }
      .clv2 .ck2-kpi-foot {
        border-top: 1px solid var(--cl-line); padding-top: 8px;
        display: flex; flex-direction: column; gap: 4px; font-size: 11.5px; color: var(--cl-ink3);
      }
      .clv2 .ck2-kpi-row { display: flex; align-items: center; justify-content: space-between; gap: 6px; }

      /* Layer 2: 严格三段式等高双主图（右主图 1.38 倍更宽，240px 高度强化 8H 动态观感，零底部空白） */
      .clv2 .ck2-dual { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.38fr); gap: 11px; align-items: stretch; }
      @container ck2main (max-width: 780px) { .clv2 .ck2-dual { grid-template-columns: 1fr; } }
      .clv2 .ck2-chart-card {
        border: 1px solid var(--cl-line); border-radius: 10px; background: var(--cl-card);
        padding: 13px 14px; display: flex; flex-direction: column; gap: 8px; min-width: 0;
      }
      .clv2 .ck2-chart-hd {
        min-height: 30px; flex: none; display: flex; align-items: center; justify-content: space-between; gap: 8px; min-width: 0;
      }
      .clv2 .ck2-chart-t { font-size: 13.5px; font-weight: 600; color: var(--cl-ink); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .clv2 .ck2-chart-plot {
        height: 240px; flex: none; position: relative; width: 100%; overflow: visible;
      }
      .clv2 .clv2-scope-lbl {
        font-size: 13px; font-weight: 600; color: var(--cl-ink);
        white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 340px;
      }
      .clv2 .ck2-scroll-chart {
        display: flex; align-items: stretch; width: 100%; height: 240px;
      }
      .clv2 .ck2-scroll-pane {
        flex: 1 1 auto; min-width: 0; height: 240px;
        overflow-x: auto; overflow-y: hidden;
        scrollbar-width: thin; scrollbar-color: var(--cl-line2) transparent;
        cursor: grab; user-select: none;
      }
      .clv2 .ck2-scroll-pane.grabbing { cursor: grabbing; }
      .clv2 .ck2-scroll-pane::-webkit-scrollbar { height: 6px; }
      .clv2 .ck2-scroll-pane::-webkit-scrollbar-track { background: transparent; }
      .clv2 .ck2-scroll-pane::-webkit-scrollbar-thumb { background: var(--cl-line2); border-radius: 999px; }
      .clv2 .ck2-scroll-pane::-webkit-scrollbar-thumb:hover { background: var(--cl-ink3); }
      .clv2 .ck2-scroll-axis {
        flex: none; width: 58px; height: 240px; overflow: hidden;
      }
      .clv2 .ck2-legend {
        display: inline-flex; align-items: center; gap: 10px; flex-wrap: wrap;
        flex: none; margin-left: auto; font-size: 11px; color: var(--cl-ink2);
      }
      .clv2 .ck2-leg-item {
        display: inline-flex; align-items: center; gap: 4px; white-space: nowrap;
      }
      .clv2 .ck2-leg-sw {
        width: 8px; height: 8px; border-radius: 2px; display: inline-block; flex: none;
      }
      .clv2 .ck2-leg-dash {
        width: 11px; height: 0; border-top: 2px dashed; display: inline-block; flex: none;
      }
      .clv2 .ck2-chart-ft {
        min-height: 20px; flex: none; display: flex; align-items: center; justify-content: space-between; gap: 8px;
        font-size: 11.5px; color: var(--cl-ink3); padding-top: 2px;
      }
      .clv2 .ck2-quad-tip {
        position: absolute; pointer-events: none; z-index: 40; width: 256px;
        background: var(--cl-elevated); border: 1px solid var(--cl-line2); border-radius: 9px;
        box-shadow: 0 10px 28px rgba(0, 0, 0, .26); padding: 10px 12px; font-size: 12px; color: var(--cl-ink);
      }
      @keyframes clv2PulseRing {
        0% { transform: scale(1); opacity: .62; }
        75%, 100% { transform: scale(1.78); opacity: 0; }
      }
      .clv2 .ck2-pulse-ring { transform-box: fill-box; transform-origin: center; animation: clv2PulseRing 2.1s ease-out infinite; }
      .clv2 .ck2-bg-dot { transition: opacity .15s; }
      .clv2 .ck2-bg-dot:hover { opacity: 1 !important; }

      /* Layer 3: 全宽严格单行 4 列机制归因卡（含多行微可视化列表 + 底部汇总结论） */
      .clv2 .ck2-diag-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 11px; }
      @container ck2main (max-width: 839px) { .clv2 .ck2-diag-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
      @container ck2main (max-width: 520px) { .clv2 .ck2-diag-grid { grid-template-columns: 1fr; } }
      .clv2 .ck2-diag {
        border: 1px solid var(--cl-line); border-radius: 10px; background: var(--cl-card);
        padding: 13px 14px; display: flex; flex-direction: column; justify-content: space-between; gap: 9px; min-width: 0;
      }
      .clv2 .ck2-diag-hd { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: 12.5px; font-weight: 600; color: var(--cl-ink); }
      .clv2 .ck2-diag-list { display: flex; flex-direction: column; gap: 7px; font-size: 11.5px; }
      .clv2 .ck2-diag-item { display: flex; flex-direction: column; gap: 3px; cursor: pointer; }
      .clv2 .ck2-diag-item:hover { opacity: .86; }
      .clv2 .ck2-diag-row { display: flex; align-items: center; justify-content: space-between; gap: 6px; color: var(--cl-ink2); }
      .clv2 .ck2-bar { height: 6px; border-radius: 999px; background: var(--cl-card2); overflow: hidden; display: flex; width: 100%; }
      .clv2 .ck2-bar.lg { height: 8px; }
      .clv2 .ck2-bar-fill { height: 100%; transition: width .2s; }
      .clv2 .ck2-diag-ft {
        border-top: 1px solid var(--cl-line); padding-top: 8px;
        display: flex; align-items: center; justify-content: space-between; gap: 6px;
        font-size: 11.5px; color: var(--cl-ink3);
      }

      /* Layer 4: 底部独立分页会话监控清单（7 列高可读表格 + 右上角同行过滤器与搜索框） */
      .clv2 .ck2-sess-card { border: 1px solid var(--cl-line); border-radius: 10px; background: var(--cl-card); padding: 14px 16px; display: flex; flex-direction: column; gap: 11px; }
      .clv2 .ck2-sess-bar {
        display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: nowrap;
      }
      .clv2 .ck2-sess-hd { min-width: 0; flex: 1 1 auto; }
      .clv2 .ck2-sess-sub {
        font-size: 11.5px; margin-top: 2px;
        white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      }
      .clv2 .ck2-sess-tools {
        display: inline-flex; align-items: center; gap: 8px; flex: none; flex-wrap: nowrap; margin-left: auto;
      }
      .clv2 .ck2-sess-search {
        width: 158px; flex: none; height: 26px; padding: 2px 8px; border-radius: 6px;
        border: 1px solid var(--cl-line2); background: var(--cl-bg); color: var(--cl-ink);
        font-size: 11.5px; font-family: inherit;
      }
      .clv2 .ck2-sess-search:focus { outline: none; border-color: var(--cl-acc); }
      @container ck2main (max-width: 680px) {
        .clv2 .ck2-sess-bar { flex-wrap: wrap; }
        .clv2 .ck2-sess-tools { width: 100%; justify-content: flex-end; flex-wrap: wrap; }
      }
      .clv2 .ck2-tbl { width: 100%; border-collapse: collapse; font-size: 12px; }
      .clv2 .ck2-tbl th {
        text-align: left; font-size: 11.5px; font-weight: 500; color: var(--cl-ink3);
        padding: 8px 10px; border-bottom: 1px solid var(--cl-line); white-space: nowrap;
      }
      .clv2 .ck2-tbl td { padding: 10px; border-bottom: 1px solid color-mix(in srgb, var(--cl-line) 72%, transparent); vertical-align: middle; }
      .clv2 .ck2-tbl tbody tr { cursor: pointer; transition: background .12s; }
      .clv2 .ck2-tbl tbody tr:hover { background: color-mix(in srgb, var(--cl-card2) 65%, transparent); }
      .clv2 .ck2-tbl tbody tr.sel { background: color-mix(in srgb, var(--cl-acc) 9%, var(--cl-card)); }

      /* 右侧栏紧凑事件卡片流 */
      .clv2 .ck2-op-card {
        border: 1px solid var(--cl-line); border-radius: 9px; background: var(--cl-bg);
        padding: 9px 10px; display: flex; flex-direction: column; gap: 5px; font-size: 12px;
        cursor: pointer; transition: border-color .14s;
      }
      .clv2 .ck2-op-card:hover { border-color: color-mix(in srgb, var(--cl-acc) 50%, var(--cl-line)); }
      .clv2 .ck2-op-card.anom { border-left: 3px solid var(--cl-warn); }
      .clv2 .ck2-op-card.crit { border-left: 3px solid var(--cl-crit); }
      .clv2 .ck2-op-sess {
        background: transparent; border: 0; padding: 0; color: var(--cl-acc); font-size: 11.5px;
        cursor: pointer; text-align: left; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 190px;
      }
      .clv2 .ck2-op-sess:hover { text-decoration: underline; }

      /* 单会话驾驶舱（双态自适应高度：图表展开态回归原型单一顺滑流滚动；图表折叠态锁屏 100% 吃满剩余高度） */
      .clv2 .sc-wrap {
        flex: 1 1 0; min-height: 0; padding: 14px 16px 26px;
        display: flex; flex-direction: column; gap: 13px;
        container-type: inline-size; container-name: ck2main;
      }
      .clv2 .sc-wrap.charts-expanded { overflow-y: auto; overflow-x: hidden; }
      .clv2 .sc-wrap.charts-collapsed { overflow: hidden; padding-bottom: 12px; }
      .clv2 .sc-wrap.sidebar { padding: 8px 10px 14px; gap: 9px; }
      .clv2 .sc-wrap.sidebar.charts-collapsed { padding-bottom: 8px; }
      .clv2 .sc-hero-card {
        flex: none; border: 1px solid var(--cl-line); border-radius: 10px; background: var(--cl-card);
        padding: 13px 15px; display: flex; flex-direction: column; gap: 11px;
      }
      .clv2 .sc-wrap.sidebar .sc-hero-card { padding: 9px 11px; gap: 9px; }
      .clv2 .sc-wrap.charts-collapsed .sc-hero-card { padding: 9px 13px; gap: 0; }
      .clv2 .sc-wrap.sidebar.charts-collapsed .sc-hero-card { padding: 8px 10px; }

      /* 4 横排状态卡（仅在 <680px 折 2×2，<360px 才单列；标准 380~560px 右侧栏稳定保持 2×2 不拉长） */
      .clv2 .sc-kpi-row { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 9px; }
      @container ck2main (max-width: 680px) { .clv2 .sc-kpi-row { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 7px; } }
      @container ck2main (max-width: 360px) { .clv2 .sc-kpi-row { grid-template-columns: 1fr; } }
      .clv2 .sc-mini-kpi {
        border: 1px solid var(--cl-line); border-radius: 8px;
        background: color-mix(in srgb, var(--cl-card) 58%, var(--cl-bg));
        padding: 9px 11px; display: flex; flex-direction: column; justify-content: space-between; gap: 4px; min-width: 0;
      }
      .clv2 .sc-wrap.sidebar .sc-mini-kpi { padding: 8px 10px; gap: 3px; }
      .clv2 .sc-kpi-hd {
        display: flex; align-items: center; justify-content: space-between; gap: 6px; min-width: 0;
      }
      .clv2 .sc-kpi-lbl {
        font-size: 11px; color: var(--cl-ink3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      }
      .clv2 .sc-kpi-val {
        font-size: 20px; font-weight: 700; line-height: 1.15; letter-spacing: -.02em;
        font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      }
      .clv2 .sc-kpi-sub {
        font-size: 11px; color: var(--cl-ink3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      }
      .clv2 .sc-kpi-tag {
        flex: none; font-size: 10px; line-height: 1.3; white-space: nowrap;
        display: inline-flex; align-items: center; gap: 4px; color: var(--cl-ink3);
      }
      .clv2 .sc-kpi-tag.warn {
        padding: 1px 6px; border-radius: 999px; font-weight: 600;
        color: var(--cl-warn); border: 1px solid color-mix(in srgb, var(--cl-warn) 45%, transparent);
        background: color-mix(in srgb, var(--cl-warn) 10%, transparent);
      }
      .clv2 .sc-kpi-tag.crit {
        padding: 1px 6px; border-radius: 999px; font-weight: 600;
        color: var(--cl-crit); border: 1px solid color-mix(in srgb, var(--cl-crit) 45%, transparent);
        background: color-mix(in srgb, var(--cl-crit) 10%, transparent);
      }
      .clv2 .sc-kpi-sw {
        flex: none; border: 1px solid var(--cl-line); border-radius: 999px;
        background: transparent; color: var(--cl-ink3); font-size: 10px; line-height: 1.3;
        padding: 1px 6px; cursor: pointer; white-space: nowrap; font-family: inherit;
        transition: border-color .12s, color .12s, background .12s;
      }
      .clv2 .sc-kpi-sw:hover { border-color: var(--cl-acc); color: var(--cl-acc); background: color-mix(in srgb, var(--cl-acc) 8%, transparent); }

      /* 非对称主图区：左锯齿图吃满主宽，右运行追踪固定紧凑列（264~320px），640px 以上保持并排不换行 */
      .clv2 .sc-dual-75 { display: grid; grid-template-columns: minmax(0, 1fr) minmax(264px, 320px); gap: 11px; align-items: stretch; }
      @container ck2main (max-width: 640px) { .clv2 .sc-dual-75 { grid-template-columns: 1fr; } }
      .clv2 .sc-subcard {
        border: 1px solid var(--cl-line); border-radius: 9px;
        background: color-mix(in srgb, var(--cl-card) 58%, var(--cl-bg));
        padding: 11px 12px; display: flex; flex-direction: column; justify-content: space-between; gap: 8px; min-width: 0;
      }
      .clv2 .sc-anatomy { display: flex; flex-direction: column; gap: 5px; padding-top: 7px; border-top: 1px solid var(--cl-line); }
      .clv2 .sc-anatomy-bar {
        position: relative; height: 11px; border-radius: 5px; overflow: hidden;
        display: flex; background: var(--cl-card2); border: 1px solid var(--cl-line);
      }
      .clv2 .sc-anatomy-mark { position: absolute; top: 0; bottom: 0; border-left: 2px dashed; pointer-events: none; }
      .clv2 .sc-stage-list { display: flex; flex-direction: column; gap: 6px; flex: 1; justify-content: space-between; }
      .clv2 .sc-stage {
        border: 1px solid var(--cl-line); border-radius: 8px; background: var(--cl-card);
        padding: 7px 9px; display: flex; flex-direction: column; gap: 4px;
      }
      .clv2 .sc-stage.warn {
        border-color: color-mix(in srgb, var(--cl-warn) 55%, var(--cl-line));
        background: color-mix(in srgb, var(--cl-warn) 7%, var(--cl-card));
      }
      .clv2 .sc-stage.flashing {
        border-color: color-mix(in srgb, var(--cl-warn) 78%, var(--cl-line));
        box-shadow: 0 0 0 2px color-mix(in srgb, var(--cl-warn) 22%, transparent);
      }
      .clv2 .sc-stage-top {
        display: flex; align-items: center; justify-content: space-between; gap: 4px 6px;
        flex-wrap: wrap; font-size: 12px; font-weight: 600; color: var(--cl-ink); min-width: 0;
      }
      .clv2 .sc-stage-lhs {
        display: inline-flex; align-items: center; gap: 5px; flex-wrap: wrap; min-width: 0; max-width: 100%;
      }
      .clv2 .sc-stage-title { white-space: nowrap; flex-shrink: 0; }
      .clv2 .sc-stage-rhs { white-space: nowrap; flex: none; margin-left: auto; }
      .clv2 .sc-stage-pill {
        padding: 1px 6px; font-size: 10px; line-height: 1.35;
        white-space: nowrap; flex-shrink: 0; max-width: 100%; overflow: hidden; text-overflow: ellipsis;
      }
      .clv2 .sc-stage-gate-hd { cursor: pointer; user-select: none; }
      .clv2 .sc-stage-gate-hd:hover { opacity: .88; }
      .clv2 .sc-stage-sub { font-size: 11px; color: var(--cl-ink3); display: flex; align-items: center; justify-content: space-between; gap: 6px; }
      @keyframes clv2GateFlash {
        0%, 100% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--cl-warn) 0%, transparent); transform: scale(1); }
        25%, 75% { box-shadow: 0 0 0 3px color-mix(in srgb, var(--cl-warn) 45%, transparent); transform: scale(1.04); }
        50% { box-shadow: 0 0 0 1px color-mix(in srgb, var(--cl-warn) 18%, transparent); transform: scale(1); }
      }
      .clv2 .clv2-gate-flash {
        animation: clv2GateFlash 0.9s ease-in-out 3;
        font-weight: 700;
      }

      /* 下半部分面板容器：展开态随内容自然延展（无 68vh 矮框）；折叠态 100% 吃满剩余高度 */
      .clv2 .sc-deck {
        border: 1px solid var(--cl-line); border-radius: 10px; background: var(--cl-card);
        display: flex; flex-direction: column;
      }
      .clv2 .sc-wrap.charts-expanded .sc-deck { flex: 0 0 auto; overflow: visible; }
      .clv2 .sc-wrap.charts-collapsed .sc-deck { flex: 1 1 0; min-height: 0; overflow: hidden; }
      .clv2 .sc-tabs {
        flex: none; display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
        padding: 0 12px; border-bottom: 1px solid var(--cl-line); background: var(--cl-card);
        border-radius: 10px 10px 0 0;
      }
      .clv2 .sc-tab-list { display: inline-flex; gap: 2px; }
      .clv2 .sc-tab {
        display: inline-flex; align-items: center; gap: 6px; padding: 9px 11px; font-size: 12.5px; font-weight: 500;
        color: var(--cl-ink2); border: 0; border-bottom: 2px solid transparent;
        background: transparent; cursor: pointer; white-space: nowrap;
      }
      .clv2 .sc-tab:hover { color: var(--cl-ink); }
      .clv2 .sc-tab.on { color: var(--cl-ink); font-weight: 600; border-bottom-color: var(--cl-acc); }
      .clv2 .sc-ops-trigger {
        display: inline-flex; align-items: center; gap: 6px;
        padding: 4px 10px; border-radius: 7px; font-size: 12px; font-weight: 500;
        border: 1px solid var(--cl-line2); background: var(--cl-card); color: var(--cl-ink2);
        cursor: pointer; white-space: nowrap; font-family: inherit;
        transition: background .12s, border-color .12s, color .12s;
      }
      .clv2 .sc-ops-trigger:hover { background: var(--cl-hover); color: var(--cl-ink); }
      .clv2 .sc-ops-trigger.on {
        background: color-mix(in srgb, var(--cl-acc) 14%, var(--cl-card));
        border-color: color-mix(in srgb, var(--cl-acc) 55%, var(--cl-line));
        color: var(--cl-acc); font-weight: 600;
      }
      .clv2 .sc-deck-bd { padding: 14px; }
      .clv2 .sc-wrap.charts-collapsed .sc-deck-bd { flex: 1 1 0; min-height: 0; overflow-y: auto; }

      /* 工作记忆主体 + 可折叠右侧「运作记录」侧边栏（零固定 vh 锁死 + 窄屏零堆叠） */
      .clv2 .sc-mem-shell {
        position: relative; display: flex; align-items: stretch;
        border-radius: 0 0 10px 10px;
      }
      .clv2 .sc-wrap.charts-collapsed .sc-mem-shell {
        flex: 1 1 0; min-height: 0; overflow: hidden;
      }
      .clv2 .sc-wrap.charts-expanded .sc-mem-shell {
        flex: 0 0 auto; min-height: 400px; overflow: visible;
      }
      .clv2 .sc-mem-main {
        flex: 1 1 auto; min-width: 0;
        display: flex; flex-direction: column;
        padding: 12px 14px;
      }
      .clv2 .sc-wrap.sidebar .sc-mem-main { padding: 9px 10px; }
      .clv2 .sc-wrap.charts-collapsed .sc-mem-main { min-height: 0; overflow: hidden; }
      .clv2 .sc-wrap.charts-expanded .sc-mem-main { overflow: visible; }

      .clv2 .sc-ops-aside {
        flex: none; width: 340px; max-width: 44%; min-height: 0;
        border-left: 1px solid var(--cl-line); background: var(--cl-card);
        display: flex; flex-direction: column;
      }
      .clv2 .sc-ops-aside-inner {
        display: flex; flex-direction: column; width: 100%; overflow: hidden; background: var(--cl-card);
      }
      .clv2 .sc-wrap.charts-collapsed .sc-ops-aside { overflow: hidden; }
      .clv2 .sc-wrap.charts-collapsed .sc-ops-aside-inner { flex: 1 1 0; min-height: 0; height: 100%; }
      .clv2 .sc-wrap.charts-expanded .sc-ops-aside-inner {
        position: sticky; top: 0; max-height: calc(100vh - 110px); height: min(100%, calc(100vh - 110px));
      }
      .clv2 .sc-ops-aside-hd {
        flex: none; display: flex; align-items: center; justify-content: space-between; gap: 8px;
        padding: 9px 12px; border-bottom: 1px solid var(--cl-line); background: var(--cl-card);
      }
      .clv2 .sc-ops-aside-bd {
        flex: 1 1 0; min-height: 0; overflow-y: auto; padding: 10px 12px;
      }
      @container ck2main (max-width: 960px) {
        .clv2 .sc-wrap.charts-collapsed .sc-ops-aside {
          position: absolute; top: 0; right: 0; bottom: 0; z-index: 25;
          width: min(360px, 94%); max-width: none;
          box-shadow: -10px 0 28px rgba(0, 0, 0, .24);
        }
        .clv2 .sc-wrap.charts-expanded .sc-ops-aside {
          position: absolute; top: 0; right: 0; bottom: 0; z-index: 25;
          width: min(360px, 94%); max-width: none;
          background: transparent; border-left: 0; pointer-events: none;
        }
        .clv2 .sc-wrap.charts-expanded .sc-ops-aside-inner {
          pointer-events: auto; position: sticky; top: 6px;
          height: min(100%, calc(100vh - 120px)); max-height: calc(100vh - 120px);
          border-left: 1px solid var(--cl-line); border-bottom: 1px solid var(--cl-line);
          border-radius: 0 0 0 10px; box-shadow: -10px 4px 28px rgba(0, 0, 0, .24);
        }
      }

      /* 清晰版工作记忆（空间够用保持 1.35:1 并排，740px 以下才切单列且显式 flex: 0 0 auto 零堆叠） */
      .clv2 .wm2-scroll-root {
        display: flex; flex-direction: column; gap: 10px;
      }
      .clv2 .sc-wrap.charts-collapsed .wm2-scroll-root {
        flex: 1 1 0; min-height: 0; overflow: hidden;
      }
      .clv2 .sc-wrap.charts-expanded .wm2-scroll-root {
        flex: 0 0 auto; overflow: visible;
      }
      .clv2 .wm2-budget {
        flex: none; border: 1px solid var(--cl-line); border-radius: 9px;
        background: color-mix(in srgb, var(--cl-card) 58%, var(--cl-bg));
        padding: 9px 11px; display: flex; flex-direction: column; gap: 7px;
      }
      @container ck2main (max-width: 540px) {
        .clv2 .wm2-budget { padding: 8px 9px; gap: 6px; }
        .clv2 .wm2-budget .clv2-input { flex: 1 1 110px; width: auto !important; min-width: 96px; }
      }
      .clv2 .wm2-tier0 {
        border: 1px solid var(--cl-line); border-radius: 8px;
        background: color-mix(in srgb, var(--cl-card) 58%, var(--cl-bg));
        padding: 8px 11px; font-size: 12px; color: var(--cl-ink2);
      }
      .clv2 .wm2-layout { display: grid; grid-template-columns: minmax(0, 1.35fr) minmax(250px, 1fr); gap: 13px; align-items: start; }
      .clv2 .sc-wrap.charts-collapsed .wm2-layout.wm2-scroll-split {
        flex: 1 1 0; min-height: 0; overflow: hidden;
        grid-template-rows: minmax(0, 1fr); align-items: stretch;
      }
      .clv2 .sc-wrap.charts-collapsed .wm2-col-scroll {
        min-height: 0; max-height: 100%; overflow-y: auto; padding-right: 4px;
      }
      .clv2 .sc-wrap.charts-collapsed .wm2-inspector.wm2-col-scroll {
        position: static; max-height: 100%; height: auto; align-self: stretch;
      }
      .clv2 .sc-wrap.charts-expanded .wm2-layout.wm2-scroll-split {
        flex: 0 0 auto; overflow: visible; align-items: start;
      }
      .clv2 .sc-wrap.charts-expanded .wm2-col-scroll {
        min-height: auto; max-height: none; overflow-y: visible; padding-right: 0;
      }
      .clv2 .sc-wrap.charts-expanded .wm2-inspector.wm2-col-scroll {
        position: sticky; top: 10px; max-height: calc(100vh - 110px); overflow-y: auto;
      }
      @container ck2main (max-width: 740px) {
        .clv2 .wm2-layout { grid-template-columns: 1fr; }
        .clv2 .sc-wrap.charts-collapsed .sc-mem-main { overflow-y: auto; }
        .clv2 .sc-wrap.charts-collapsed .wm2-scroll-root { flex: 0 0 auto; min-height: auto; overflow: visible; }
        .clv2 .sc-wrap.charts-collapsed .wm2-layout.wm2-scroll-split,
        .clv2 .sc-wrap.charts-expanded .wm2-layout.wm2-scroll-split {
          display: flex; flex-direction: column; gap: 12px; overflow: visible;
        }
        .clv2 .sc-wrap.charts-collapsed .wm2-col-scroll,
        .clv2 .sc-wrap.charts-expanded .wm2-col-scroll,
        .clv2 .sc-wrap.charts-collapsed .wm2-inspector.wm2-col-scroll,
        .clv2 .sc-wrap.charts-expanded .wm2-inspector.wm2-col-scroll {
          flex: 0 0 auto; min-height: auto; max-height: none; position: static; overflow-y: visible; padding-right: 0;
        }
      }
      .clv2 .wm2-group { display: flex; flex-direction: column; gap: 7px; margin-bottom: 12px; }
      .clv2 .wm2-group-hd {
        font-size: 12px; font-weight: 600; color: var(--cl-ink);
        display: flex; align-items: center; gap: 7px;
      }
      .clv2 .wm2-card, .clv2 .clv2-mcard.wm2-styled {
        position: relative; border: 1px solid var(--cl-line); border-left-width: 3px; border-radius: 8px;
        background: var(--cl-card); padding: 9px 11px; cursor: pointer;
        display: flex; flex-direction: column; gap: 5px; transition: border-color .14s, background .14s;
        container-type: inline-size; container-name: memcard;
      }
      .clv2 .wm2-card:hover, .clv2 .clv2-mcard.wm2-styled:hover {
        border-color: color-mix(in srgb, var(--cl-ink) 22%, var(--cl-line));
        background: color-mix(in srgb, var(--cl-card2) 45%, var(--cl-card));
      }
      .clv2 .wm2-card.sel, .clv2 .clv2-mcard.wm2-styled.sel {
        border-color: var(--cl-acc);
        background: color-mix(in srgb, var(--cl-acc) 6%, var(--cl-card));
      }
      .clv2 .wm2-card-txt { font-size: 13px; line-height: 1.56; color: var(--cl-ink); word-break: break-word; width: 100%; }
      /* 严格单行定高底栏：窄窗悬浮互斥覆盖、宽窗同行右侧展开，杜绝未悬浮空白幽灵行与高度跳变 */
      .clv2 .wm2-card-meta {
        position: relative; display: flex; align-items: center; justify-content: space-between;
        gap: 8px; height: 24px; min-height: 24px; flex-wrap: nowrap;
        font-size: 11.5px; color: var(--cl-ink3);
      }
      .clv2 .wm2-card-info {
        display: inline-flex; align-items: center; gap: 5px; min-width: 0; flex: 1 1 auto;
        overflow: hidden; white-space: nowrap; transition: opacity .12s;
      }
      .clv2 .wm2-card-sub { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .clv2 .wm2-badge-ico {
        width: 18px; height: 18px; border-radius: 5px; flex: 0 0 auto;
        display: inline-flex; align-items: center; justify-content: center;
        border: 1px solid transparent;
      }
      .clv2 .wm2-badge-ico.warn {
        color: var(--cl-warn);
        background: color-mix(in srgb, var(--cl-warn) 14%, transparent);
        border-color: color-mix(in srgb, var(--cl-warn) 32%, transparent);
      }
      .clv2 .wm2-badge-ico.acc {
        color: var(--cl-acc);
        background: color-mix(in srgb, var(--cl-acc) 13%, transparent);
        border-color: color-mix(in srgb, var(--cl-acc) 30%, transparent);
      }
      .clv2 .wm2-badge-ico.ok {
        color: var(--cl-ok);
        background: color-mix(in srgb, var(--cl-ok) 13%, transparent);
        border-color: color-mix(in srgb, var(--cl-ok) 30%, transparent);
      }
      .clv2 .wm2-card-acts {
        display: none; align-items: center; gap: 3px; flex-wrap: nowrap; flex: 0 0 auto;
      }
      .clv2 .wm2-act-btn {
        min-width: 22px; height: 22px; padding: 0 4px; border-radius: 5px;
        border: 1px solid var(--cl-line); background: var(--cl-card); color: var(--cl-ink2);
        display: inline-flex; align-items: center; justify-content: center; gap: 2px;
        cursor: pointer; font-size: 10.5px; transition: background .12s, color .12s, border-color .12s;
      }
      .clv2 .wm2-act-btn:hover { background: var(--cl-card2); color: var(--cl-ink); border-color: color-mix(in srgb, var(--cl-ink) 25%, var(--cl-line)); }
      .clv2 .wm2-act-btn.warn { color: var(--cl-warn); }
      .clv2 .wm2-act-btn.acc { color: var(--cl-acc); }
      .clv2 .wm2-act-btn.ok { color: var(--cl-ok); }
      .clv2 .wm2-act-btn.crit:hover { color: var(--cl-crit); border-color: color-mix(in srgb, var(--cl-crit) 45%, transparent); background: color-mix(in srgb, var(--cl-crit) 10%, var(--cl-card)); }
      .clv2 .wm2-act-btn:disabled { opacity: .45; cursor: not-allowed; }
      .clv2 .wm2-act-cnt { font-size: 10px; line-height: 1; }
      .clv2 .wm2-scope-sel {
        height: 22px !important; padding: 0 4px !important; font-size: 10.5px !important;
        border-radius: 5px; max-width: 74px;
      }
      /* 宽卡片（>= 500px）：元信息与悬浮操作按钮同行左右共存 */
      @container memcard (min-width: 500px) {
        .clv2 .wm2-card:hover .wm2-card-acts,
        .clv2 .wm2-card:focus-within .wm2-card-acts,
        .clv2 .clv2-mcard.wm2-styled:hover .wm2-card-acts,
        .clv2 .clv2-mcard.wm2-styled:focus-within .wm2-card-acts {
          display: inline-flex;
        }
      }
      /* 窄卡片（< 500px，侧栏主场景）：同行互斥替换，零换行零跳高 */
      @container memcard (max-width: 499px) {
        .clv2 .wm2-card:hover .wm2-card-info,
        .clv2 .wm2-card:focus-within .wm2-card-info,
        .clv2 .clv2-mcard.wm2-styled:hover .wm2-card-info,
        .clv2 .clv2-mcard.wm2-styled:focus-within .wm2-card-info {
          opacity: 0; pointer-events: none;
        }
        .clv2 .wm2-card:hover .wm2-card-acts,
        .clv2 .wm2-card:focus-within .wm2-card-acts,
        .clv2 .clv2-mcard.wm2-styled:hover .wm2-card-acts,
        .clv2 .clv2-mcard.wm2-styled:focus-within .wm2-card-acts {
          display: inline-flex; position: absolute; inset: 0; justify-content: flex-end;
        }
      }
      /* 只读记忆注入体积微标（正常态极简克制，仅逼近护栏/触发裁剪时变色预警） */
      .clv2 .wm2-inj-pill {
        display: inline-flex; align-items: center; gap: 5px; padding: 3px 8px;
        border-radius: 999px; border: 1px solid var(--cl-line);
        background: color-mix(in srgb, var(--cl-card2) 55%, var(--cl-card));
        font-size: 11px; color: var(--cl-ink2); cursor: help; flex-shrink: 0;
      }
      .clv2 .wm2-inj-lbl { font-weight: 500; color: var(--cl-ink2); }
      .clv2 .wm2-inj-num { font-size: 11px; font-weight: 600; color: var(--cl-ink); }
      .clv2 .wm2-inj-warn { font-size: 10px; font-weight: 600; }
      .clv2 .wm2-inj-pill.warn {
        border-color: color-mix(in srgb, var(--cl-warn) 45%, transparent);
        background: color-mix(in srgb, var(--cl-warn) 10%, var(--cl-card));
        color: var(--cl-warn);
      }
      .clv2 .wm2-inj-pill.warn .wm2-inj-lbl, .clv2 .wm2-inj-pill.warn .wm2-inj-num { color: var(--cl-warn); }
      .clv2 .wm2-inj-pill.crit {
        border-color: color-mix(in srgb, var(--cl-crit) 48%, transparent);
        background: color-mix(in srgb, var(--cl-crit) 11%, var(--cl-card));
        color: var(--cl-crit);
      }
      .clv2 .wm2-inj-pill.crit .wm2-inj-lbl, .clv2 .wm2-inj-pill.crit .wm2-inj-num { color: var(--cl-crit); }
      /* 主副分轨脉搏柱图例（信号蓝块 / 噪声橙块 / 削峰绿环 / SNR 绿线） */
      .clv2 .sc-saw-legend { display: inline-flex; align-items: center; gap: 8px; font-size: 10.5px; color: var(--cl-ink3); }
      .clv2 .sc-saw-leg-it { display: inline-flex; align-items: center; gap: 3.5px; white-space: nowrap; }
      .clv2 .sc-saw-leg-it > i.box { display: inline-block; width: 7px; height: 7px; border-radius: 2px; }
      .clv2 .sc-saw-leg-it > i.ring { display: inline-block; width: 7px; height: 7px; border-radius: 50%; border: 1.6px solid var(--cl-ok); background: var(--cl-card); box-sizing: border-box; }
      .clv2 .sc-saw-leg-it > i.line, .clv2 .sc-saw-leg-line { display: inline-block; width: 10px; height: 2px; border-radius: 1px; }
      .clv2 .wm2-inspector {
        position: sticky; top: 10px; border: 1px solid var(--cl-line); border-radius: 9px;
        background: color-mix(in srgb, var(--cl-card) 58%, var(--cl-bg));
        padding: 12px 13px; display: flex; flex-direction: column; gap: 10px;
      }
    `;

    /** 单例样式挂载：全局仅在 <head> 注入一份 <style id="clv2-styles">，避免侧栏与主工作台重复挂载 660 行样式表。 */
    function ensureStylesMounted() {
      if (typeof document === "undefined" || !document.head) return;
      let el = document.getElementById("clv2-styles");
      if (!el) {
        el = document.createElement("style");
        el.id = "clv2-styles";
        el.textContent = CSS;
        document.head.appendChild(el);
      } else if (el.textContent !== CSS) {
        el.textContent = CSS;
      }
    }

