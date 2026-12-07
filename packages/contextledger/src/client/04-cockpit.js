    // ==================== 视图 0：全局可视化驾驶舱 ====================
    function RadarChartSvg({
      sessions, widthPx, scopeSid, inspectSid, snrThreshold, pressureCeiling,
      scaleMode, labelMode, onHover, onHoverCluster, onMove, onLeave, onPick, onPickCluster,
    }) {
      const W = Math.max(300, Math.round(widthPx || 520));
      const H = 196;
      const ml = 40, mr = 14, mt = 14, mb = 28;
      const pw = W - ml - mr, ph = H - mt - mb;
      const ceil = Number(pressureCeiling) || 0.42;
      const snrThr = Number(snrThreshold) || 0.35;

      // 仅绘制有坐标（实时或持久化快照）的主会话；未采样冷会话绝不造假坐标
      const plotted = (sessions || []).filter((s) => s && s.pressureRatio != null && s.snr != null);
      const maxRatio = plotted.reduce((m, s) => Math.max(m, Number(s.pressureRatio) || 0), 0);
      // 1) 自适应 X 轴焦距：把 0%~42%(CL兜底)~50%(官方墙) 铺满主视区
      const xMax = scaleMode === "full"
        ? 1.0
        : (maxRatio < 0.54 ? 0.60 : maxRatio < 0.74 ? 0.80 : 1.0);
      const xOf = (r) => ml + Math.max(0, Math.min(1, (Number(r) || 0) / xMax)) * pw;
      const yOf = (s) => mt + (1 - Math.max(0, Math.min(1, Number(s)))) * ph;
      const xCeil = xOf(ceil), x50 = xOf(0.50), ySnr = yOf(snrThr);
      const xTicks = xMax === 0.60
        ? (W < 420 ? [0, 0.2, 0.4, 0.6] : [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6])
        : xMax === 0.80
          ? [0, 0.2, 0.4, 0.6, 0.8]
          : (W < 420 ? [0, 0.25, 0.5, 0.75, 1.0] : [0, 0.2, 0.4, 0.6, 0.8, 1.0]);

      // 2) 构建原始点并聚合安全区高密度重叠簇（预警/高危永不折叠）
      const rawNodes = plotted.map((s) => {
        const ratio = Number(s.pressureRatio) || 0;
        const snrVal = Number(s.snr);
        const isCrit = ratio >= 0.50 || (ratio >= ceil && snrVal < 0.25);
        const isWarn = !isCrit && (ratio >= ceil || snrVal < snrThr || !!s.shouldTrigger);
        const isRisk = isCrit || isWarn;
        const col = isCrit ? "var(--cl-crit)" : isWarn ? "var(--cl-warn)" : "var(--cl-ok)";
        const r = Math.max(6.2, Math.min(13.5, 5.5 + Math.sqrt((Number(s.pressureTokens) || 4000) / 1900)));
        const ox = xOf(ratio), oy = yOf(snrVal);
        return { kind: "single", s, ratio, snrVal, isCrit, isWarn, isRisk, col, r, origX: ox, origY: oy, x: ox, y: oy };
      });

      const safeIdx = [];
      rawNodes.forEach((n, i) => { if (!n.isRisk) safeIdx.push(i); });
      const visited = new Set();
      const clustered = new Set();
      const clusterNodes = [];
      for (const i of safeIdx) {
        if (visited.has(i)) continue;
        const comp = [i];
        visited.add(i);
        for (let q = 0; q < comp.length; q++) {
          const cur = rawNodes[comp[q]];
          for (const j of safeIdx) {
            if (visited.has(j)) continue;
            const oth = rawNodes[j];
            if (Math.hypot(cur.origX - oth.origX, cur.origY - oth.origY) < 26) {
              visited.add(j);
              comp.push(j);
            }
          }
        }
        if (comp.length >= 3) {
          comp.forEach((k) => clustered.add(k));
          const members = comp.map((k) => rawNodes[k].s);
          const avgX = comp.reduce((a, k) => a + rawNodes[k].origX, 0) / comp.length;
          const avgY = comp.reduce((a, k) => a + rawNodes[k].origY, 0) / comp.length;
          clusterNodes.push({
            kind: "cluster",
            cid: "cl-" + clusterNodes.length,
            members,
            hasLive: members.some((m) => m.live || m.stateKind === "live"),
            isRisk: false,
            col: "var(--cl-ok)",
            r: Math.min(16, 10 + Math.sqrt(members.length) * 1.8),
            origX: avgX, origY: avgY, x: avgX, y: avgY,
          });
        }
      }

      const nodes = [...rawNodes.filter((_, i) => !clustered.has(i)), ...clusterNodes];

      // 3) 18 步有界碰撞松弛（最大偏移 ≤ 14px，绝不跨越阈值线）
      const MAX_DISP = 14;
      for (let iter = 0; iter < 18; iter++) {
        let moved = false;
        for (let i = 0; i < nodes.length; i++) {
          for (let j = i + 1; j < nodes.length; j++) {
            const a = nodes[i], b = nodes[j];
            let dx = b.x - a.x, dy = b.y - a.y;
            let dist = Math.hypot(dx, dy);
            const minD = a.r + b.r + 3.5;
            if (dist < minD) {
              if (dist < 0.01) {
                const ang = ((i * 1.9 + j * 2.7) % (Math.PI * 2));
                dx = Math.cos(ang); dy = Math.sin(ang); dist = 1;
              }
              const push = (minD - dist) * 0.52;
              const ux = dx / dist, uy = dy / dist;
              a.x -= ux * push; a.y -= uy * push;
              b.x += ux * push; b.y += uy * push;
              moved = true;
            }
          }
        }
        for (const n of nodes) {
          const ddx = n.x - n.origX, ddy = n.y - n.origY;
          const dd = Math.hypot(ddx, ddy);
          if (dd > MAX_DISP) {
            n.x = n.origX + (ddx / dd) * MAX_DISP;
            n.y = n.origY + (ddy / dd) * MAX_DISP;
          }
          const minX = n.origX >= x50 ? x50 + n.r + 1 : n.origX >= xCeil ? xCeil + n.r + 1 : ml + n.r + 2;
          const maxX = n.origX < xCeil ? xCeil - n.r - 1 : n.origX < x50 ? x50 - n.r - 1 : W - mr - n.r - 2;
          const minY = n.origY >= ySnr ? ySnr + n.r + 1 : mt + n.r + 2;
          const maxY = n.origY < ySnr ? ySnr - n.r - 1 : H - mb - n.r - 2;
          if (minX <= maxX) n.x = Math.max(minX, Math.min(maxX, n.x));
          else n.x = Math.max(ml + n.r + 2, Math.min(W - mr - n.r - 2, n.x));
          if (minY <= maxY) n.y = Math.max(minY, Math.min(maxY, n.y));
          else n.y = Math.max(mt + n.r + 2, Math.min(H - mb - n.r - 2, n.y));
        }
        if (!moved) break;
      }

      // 4) 风险优先 8 方向防碰撞标签布局
      const maxChars = W >= 620 ? 12 : W >= 460 ? 9 : 7;
      const estWidth = (str) => Array.from(String(str || "")).reduce((acc, ch) => acc + (ch.charCodeAt(0) > 127 ? 10.5 : 6.2), 4);
      const labelBoxes = [];
      const obstacles = nodes.map((n) => ({ x: n.x, y: n.y, r: n.r + 2 }));
      const hitsAny = (b) => {
        if (b.x1 < ml + 2 || b.x2 > W - mr - 2 || b.y1 < mt + 14 || b.y2 > H - mb - 4) return true;
        for (const o of labelBoxes) {
          if (!(b.x2 < o.x1 - 3 || b.x1 > o.x2 + 3 || b.y2 < o.y1 - 2 || b.y1 > o.y2 + 2)) return true;
        }
        for (const c of obstacles) {
          const cx = Math.max(b.x1, Math.min(c.x, b.x2));
          const cy = Math.max(b.y1, Math.min(c.y, b.y2));
          if (Math.hypot(c.x - cx, c.y - cy) < c.r) return true;
        }
        return false;
      };
      const placeLabel = (n, txt, force) => {
        const tw = estWidth(txt), th = 13;
        const cands = [
          { ax: n.x, ay: n.y - n.r - 5, anchor: "middle", x1: n.x - tw / 2, y1: n.y - n.r - 5 - th, x2: n.x + tw / 2, y2: n.y - n.r - 3 },
          { ax: n.x, ay: n.y + n.r + 13, anchor: "middle", x1: n.x - tw / 2, y1: n.y + n.r + 2, x2: n.x + tw / 2, y2: n.y + n.r + 15 },
          { ax: n.x + n.r + 5, ay: n.y + 3.5, anchor: "start", x1: n.x + n.r + 4, y1: n.y - 7, x2: n.x + n.r + 5 + tw, y2: n.y + 6 },
          { ax: n.x - n.r - 5, ay: n.y + 3.5, anchor: "end", x1: n.x - n.r - 5 - tw, y1: n.y - 7, x2: n.x - n.r - 4, y2: n.y + 6 },
          { ax: n.x + n.r + 4, ay: n.y - n.r - 2, anchor: "start", x1: n.x + n.r + 3, y1: n.y - n.r - 14, x2: n.x + n.r + 4 + tw, y2: n.y - n.r },
          { ax: n.x - n.r - 4, ay: n.y - n.r - 2, anchor: "end", x1: n.x - n.r - 4 - tw, y1: n.y - n.r - 14, x2: n.x - n.r - 3, y2: n.y - n.r },
          { ax: n.x + n.r + 4, ay: n.y + n.r + 11, anchor: "start", x1: n.x + n.r + 3, y1: n.y + n.r, x2: n.x + n.r + 4 + tw, y2: n.y + n.r + 13 },
          { ax: n.x - n.r - 4, ay: n.y + n.r + 11, anchor: "end", x1: n.x - n.r - 4 - tw, y1: n.y + n.r, x2: n.x - n.r - 3, y2: n.y + n.r + 13 },
        ];
        for (const c of cands) {
          if (!hitsAny(c)) {
            labelBoxes.push({ x1: c.x1, y1: c.y1, x2: c.x2, y2: c.y2 });
            return c;
          }
        }
        if (!force) return null;
        const fx = Math.max(ml + tw / 2 + 2, Math.min(W - mr - tw / 2 - 2, n.x));
        const fy = n.y - n.r - 5 > mt + 16 ? n.y - n.r - 5 : n.y + n.r + 13;
        labelBoxes.push({ x1: fx - tw / 2, y1: fy - th, x2: fx + tw / 2, y2: fy + 2 });
        return { ax: fx, ay: fy, anchor: "middle" };
      };

      const healthyTop = new Set(
        nodes.filter((n) => n.kind === "single" && !n.isRisk)
          .sort((a, b) => b.ratio - a.ratio)
          .slice(0, nodes.length <= 5 ? 99 : 2)
          .map((n) => n.s.sessionId)
      );
      const labelMap = new Map();
      const labelOrder = [...nodes].sort((a, b) => {
        const sc = (n) => {
          if (n.kind === "cluster") return 2.5;
          if (n.s.sessionId === inspectSid || n.s.sessionId === scopeSid) return 6;
          if (n.isCrit) return 5;
          if (n.isWarn) return 4;
          return n.ratio;
        };
        return sc(b) - sc(a);
      });
      for (const n of labelOrder) {
        if (n.kind === "cluster") {
          const pos = placeLabel(n, `${n.members.length} 个健康会话`, false);
          if (pos) labelMap.set(n.cid, { ...pos, text: `${n.members.length} 个健康会话` });
          continue;
        }
        const mustShow = n.isRisk || n.s.sessionId === inspectSid || n.s.sessionId === scopeSid;
        const wantShow = labelMode === "all" || mustShow || healthyTop.has(n.s.sessionId);
        if (!wantShow) continue;
        const txt = shortTitle(n.s, maxChars);
        const pos = placeLabel(n, txt, mustShow);
        if (pos) labelMap.set(n.s.sessionId, { ...pos, text: txt });
      }

      const drawOrder = [...nodes].sort((a, b) => {
        const p = (n) => n.kind === "cluster" ? 0 : n.isCrit ? 4 : n.isWarn ? 3 : (n.s.live ? 2 : 1);
        return p(a) - p(b);
      });

      return h("svg", { className: "ck-svg main", width: W, height: H, viewBox: `0 0 ${W} ${H}` },
        [0, 0.25, 0.5, 0.75, 1].map((v) => {
          const y = yOf(v);
          return h("g", { key: "gy-" + v },
            h("line", { x1: ml, y1: y, x2: W - mr, y2: y, stroke: "var(--cl-grid)" }),
            h("text", { x: ml - 7, y: y + 3.5, textAnchor: "end", fill: "var(--cl-ink3)", fontSize: 10.5, className: "ck-mono" }, Math.round(v * 100) + "%"));
        }),
        xTicks.map((v) => {
          const x = xOf(v);
          return h("g", { key: "gx-" + v },
            h("line", { x1: x, y1: mt, x2: x, y2: H - mb, stroke: "var(--cl-grid)" }),
            h("text", { x, y: H - mb + 14, textAnchor: "middle", fill: "var(--cl-ink3)", fontSize: 10.5, className: "ck-mono" }, Math.round(v * 100) + "%"));
        }),
        h("rect", { x: ml, y: mt, width: Math.max(0, xCeil - ml), height: Math.max(0, ySnr - mt), fill: "var(--cl-ok)", fillOpacity: 0.035 }),
        h("rect", { x: x50, y: mt, width: Math.max(0, W - mr - x50), height: ph, fill: "var(--cl-crit)", fillOpacity: 0.065 }),
        h("rect", { x: ml, y: ySnr, width: Math.max(0, x50 - ml), height: Math.max(0, H - mb - ySnr), fill: "var(--cl-warn)", fillOpacity: 0.045 }),
        h("line", { x1: xCeil, y1: mt, x2: xCeil, y2: H - mb, stroke: "var(--cl-warn)", strokeWidth: 1.2, strokeDasharray: "4 3" }),
        h("text", { x: xCeil - 4, y: mt + 12, textAnchor: "end", fill: "var(--cl-warn)", fontSize: 10 }, `CL兜底 ${Math.round(ceil * 100)}%`),
        h("line", { x1: x50, y1: mt, x2: x50, y2: H - mb, stroke: "var(--cl-crit)", strokeWidth: 1.3, strokeDasharray: "4 3" }),
        h("text", { x: Math.min(W - mr - 4, x50 + 4), y: mt + 12, textAnchor: x50 > W - mr - 56 ? "end" : "start", fill: "var(--cl-crit)", fontSize: 10 }, "官方墙 50%"),
        h("line", { x1: ml, y1: ySnr, x2: W - mr, y2: ySnr, stroke: "var(--cl-warn)", strokeWidth: 1.2, strokeDasharray: "4 3" }),
        h("text", { x: W - mr - 4, y: ySnr - 5, textAnchor: "end", fill: "var(--cl-warn)", fontSize: 10 }, `SNR 劣化线 ${Math.round(snrThr * 100)}%`),
        h("text", { x: ml + 6, y: mt + 12, fill: "var(--cl-ok)", fillOpacity: 0.72, fontSize: 10 }, "安全区"),
        h("text", { x: ml + 6, y: H - mb - 6, fill: "var(--cl-warn)", fillOpacity: 0.78, fontSize: 10 }, "低 SNR 待换页"),
        h("text", { x: W - mr - 4, y: H - mb - 6, textAnchor: "end", fill: "var(--cl-crit)", fillOpacity: 0.85, fontSize: 10 }, "高危撞墙区"),
        drawOrder.length === 0
          ? h("text", { x: ml + pw / 2, y: mt + ph / 2, textAnchor: "middle", fill: "var(--cl-ink3)", fontSize: 11.5 }, "暂无已采样主会话（打开任一会话后自动落盘快照）")
          : drawOrder.map((n) => {
              const disp = Math.hypot(n.x - n.origX, n.y - n.origY);
              const tether = disp > 3.5 ? [
                h("line", { key: "tl", x1: n.origX, y1: n.origY, x2: n.x, y2: n.y, stroke: "var(--cl-ink3)", strokeWidth: 1, strokeDasharray: "2 2", opacity: 0.55, style: { pointerEvents: "none" } }),
                h("circle", { key: "td", cx: n.origX, cy: n.origY, r: 1.8, fill: "var(--cl-ink3)", opacity: 0.6, style: { pointerEvents: "none" } }),
              ] : null;
              if (n.kind === "cluster") {
                const lbl = labelMap.get(n.cid);
                return h("g", {
                  key: n.cid, style: { cursor: "pointer" },
                  onMouseEnter: (e) => onHoverCluster && onHoverCluster(e, n.members),
                  onMouseMove: onMove,
                  onMouseLeave: onLeave,
                  onClick: () => onPickCluster && onPickCluster(n.members),
                },
                  tether,
                  h("circle", { cx: n.x, cy: n.y, r: n.r + 3.5, fill: "var(--cl-ok)", fillOpacity: 0.10, stroke: "var(--cl-ok)", strokeWidth: 1, strokeDasharray: "3 2" }),
                  h("circle", {
                    cx: n.x, cy: n.y, r: n.r,
                    fill: n.hasLive ? "var(--cl-ok)" : "var(--cl-surface)",
                    fillOpacity: n.hasLive ? 0.24 : 0.9,
                    stroke: "var(--cl-ok)", strokeWidth: 1.8,
                    strokeDasharray: n.hasLive ? undefined : "3 2",
                  }),
                  h("text", { x: n.x, y: n.y + 3.5, textAnchor: "middle", fill: "var(--cl-ink)", fontSize: 11, fontWeight: 700, className: "ck-mono" }, n.members.length),
                  lbl ? h("text", { x: lbl.ax, y: lbl.ay, textAnchor: lbl.anchor, fill: "var(--cl-ink2)", className: "ck-radar-lbl" }, lbl.text) : null);
              }
              const s = n.s;
              const isLive = s.live || s.stateKind === "live";
              const hl = inspectSid === s.sessionId || scopeSid === s.sessionId;
              const lbl = labelMap.get(s.sessionId);
              return h("g", {
                key: s.sessionId, style: { cursor: "pointer" },
                onMouseEnter: (e) => onHover && onHover(e, s),
                onMouseMove: onMove,
                onMouseLeave: onLeave,
                onClick: () => onPick && onPick(s),
              },
                tether,
                hl ? h("circle", { cx: n.x, cy: n.y, r: n.r + 5.5, fill: "none", stroke: "var(--cl-acc)", strokeWidth: 2 }) : null,
                h("circle", {
                  cx: n.x, cy: n.y, r: n.r,
                  fill: isLive ? n.col : "var(--cl-surface)",
                  fillOpacity: isLive ? 0.28 : 0.92,
                  stroke: n.col,
                  strokeWidth: isLive ? 2 : 1.8,
                  strokeDasharray: isLive ? undefined : "3 2",
                  opacity: isLive ? 1 : 0.86,
                }),
                lbl ? h("text", { x: lbl.ax, y: lbl.ay, textAnchor: lbl.anchor, fill: isLive ? "var(--cl-ink)" : "var(--cl-ink2)", className: "ck-radar-lbl" }, lbl.text) : null);
            }),
        h("text", { x: ml + pw / 2, y: H - 4, textAnchor: "middle", fill: "var(--cl-ink3)", fontSize: 10.5 },
          `上下文窗口占用率（当前轴域 0–${Math.round(xMax * 100)}%${xMax < 1 ? " · 自适应焦距" : ""}）`),
        h("text", { x: 11, y: mt + ph / 2, textAnchor: "middle", fill: "var(--cl-ink3)", fontSize: 10.5, transform: `rotate(-90 11 ${mt + ph / 2})` }, "可折叠区间 SNR"));
    }

    const TL_MIN_STEP_PX = { "15m": 12, "30m": 14, "1h": 18, "2h": 13, "6h": 14, "1d": 13, "1w": 22 };
    const TL_DEFAULT_GRAN = { "24h": "30m", "7d": "2h", "30d": "6h", "all": "1d" };

    function TimelineChartSvg({ timeline, range, widthPx, cardRef, barRef, thumbRef, onHover, onMove, onLeave, onClickBucket }) {
      const scrollRef = useRef(null);
      const wrapRef = useRef(null);
      const stickRightRef = useRef(true);
      const dragMovedRef = useRef(false);

      const viewW = Math.max(300, Math.round(widthPx || 600));
      const H = 182;
      const yLeftW = 46, yRightW = 38;
      const mt = 14, mb = 22;
      const ph = H - mt - mb;
      const buckets = (timeline && timeline.buckets) || [];
      const gran = (timeline && timeline.granularity) || TL_DEFAULT_GRAN[range] || "30m";
      const bucketMs = (timeline && timeline.bucketMs) || 1800000;
      const n = buckets.length;
      const maxTok = Math.max(10000, ...buckets.map((b) => (b.pageTok || 0) + (b.pruneTok || 0)));
      const maxOps = Math.max(4, ...buckets.map((b) => b.ops || 0));

      const availW = Math.max(200, viewW - yLeftW - yRightW);
      const minStep = TL_MIN_STEP_PX[gran] || 13;
      const needW = n * minStep + 12;
      const scrollable = needW > availW + 4;
      const plotW = scrollable ? needW : availW;
      const padX = 6;
      const innerW = Math.max(1, plotW - padX * 2);
      const stepW = innerW / Math.max(1, n);
      // 严格锁定柱宽上限 ≤ 10px，消除宽屏“积木柱”，与 3A–3D 视觉精细度统一
      const barW = Math.max(5, Math.min(10, Math.round(stepW * 0.58)));
      const labelEvery = Math.max(1, Math.ceil(56 / Math.max(1, stepW)));
      const linePts = buckets.map((b, i) => [padX + (i + 0.5) * stepW, mt + ph - ((b.ops || 0) / maxOps) * ph]);
      const lineD = linePts.map((p, i) => (i === 0 ? "M" : "L") + p[0].toFixed(1) + " " + p[1].toFixed(1)).join(" ");

      // 切换范围或粒度时重置为锚定最右侧最新时刻
      useEffect(() => {
        stickRightRef.current = true;
      }, [range, gran]);

      // 管理边缘渐隐、卡片下边沿按需浮现滑块、默认贴右、鼠标拖动平移与滚轮横移（零 React 重绘）
      useEffect(() => {
        const el = scrollRef.current;
        const wrap = wrapRef.current;
        const card = cardRef && cardRef.current;
        const bar = barRef && barRef.current;
        const thumb = thumbRef && thumbRef.current;
        if (!el || !wrap) return;
        let hideTimer = null;

        const updateVisual = () => {
          const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
          const canScroll = scrollable && maxScroll > 2;
          wrap.classList.toggle("has-left", canScroll && el.scrollLeft > 4);
          wrap.classList.toggle("has-right", canScroll && el.scrollLeft < maxScroll - 4);
          if (card) card.classList.toggle("is-scrollable", canScroll);
          if (thumb && canScroll) {
            const ratio = Math.min(1, el.clientWidth / Math.max(1, el.scrollWidth));
            const thumbPct = Math.max(14, ratio * 100);
            const leftPct = maxScroll > 0 ? (el.scrollLeft / maxScroll) * (100 - thumbPct) : 0;
            thumb.style.width = thumbPct.toFixed(2) + "%";
            thumb.style.left = leftPct.toFixed(2) + "%";
          }
        };
        const flashScrolling = () => {
          if (!card) return;
          card.classList.add("is-scrolling");
          clearTimeout(hideTimer);
          hideTimer = setTimeout(() => { card.classList.remove("is-scrolling"); }, 900);
        };

        if (scrollable && stickRightRef.current) {
          el.scrollLeft = el.scrollWidth;
        }
        updateVisual();
        if (!scrollable) return () => { clearTimeout(hideTimer); };

        const onScroll = () => {
          const maxScroll = el.scrollWidth - el.clientWidth;
          stickRightRef.current = el.scrollLeft >= maxScroll - 8;
          updateVisual();
          flashScrolling();
        };
        const onWheel = (e) => {
          if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
            const maxScroll = el.scrollWidth - el.clientWidth;
            if (maxScroll > 2) {
              e.preventDefault();
              el.scrollLeft += e.deltaY;
              updateVisual();
              flashScrolling();
            }
          }
        };
        let dragDown = false, startX = 0, startLeft = 0;
        let thumbDrag = false, thumbStartX = 0, thumbStartLeft = 0;
        const onDown = (e) => {
          if (e.button !== 0) return;
          dragDown = true;
          dragMovedRef.current = false;
          startX = e.clientX;
          startLeft = el.scrollLeft;
          el.classList.add("dragging");
          flashScrolling();
        };
        const onBarDown = (e) => {
          if (e.button !== 0 || !bar) return;
          e.preventDefault();
          const rect = bar.getBoundingClientRect();
          const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
          if (maxScroll <= 0 || rect.width <= 0) return;
          if (e.target === thumb) {
            thumbDrag = true;
            thumbStartX = e.clientX;
            thumbStartLeft = el.scrollLeft;
          } else {
            const clickFrac = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
            el.scrollLeft = clickFrac * maxScroll;
            thumbDrag = true;
            thumbStartX = e.clientX;
            thumbStartLeft = el.scrollLeft;
          }
          flashScrolling();
          updateVisual();
        };
        const onWinMove = (e) => {
          if (dragDown) {
            const dx = e.clientX - startX;
            if (Math.abs(dx) > 4) dragMovedRef.current = true;
            el.scrollLeft = startLeft - dx;
            updateVisual();
            flashScrolling();
          } else if (thumbDrag && bar) {
            const rect = bar.getBoundingClientRect();
            const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
            const thumbW = thumb ? thumb.getBoundingClientRect().width : rect.width * 0.2;
            const travel = Math.max(1, rect.width - thumbW);
            const dx = e.clientX - thumbStartX;
            el.scrollLeft = Math.max(0, Math.min(maxScroll, thumbStartLeft + (dx / travel) * maxScroll));
            updateVisual();
            flashScrolling();
          }
        };
        const onWinUp = () => {
          if (dragDown) {
            dragDown = false;
            el.classList.remove("dragging");
            setTimeout(() => { dragMovedRef.current = false; }, 0);
          }
          if (thumbDrag) thumbDrag = false;
        };
        el.addEventListener("scroll", onScroll, { passive: true });
        el.addEventListener("wheel", onWheel, { passive: false });
        el.addEventListener("mousedown", onDown);
        if (bar) bar.addEventListener("mousedown", onBarDown);
        if (typeof window !== "undefined") {
          window.addEventListener("mousemove", onWinMove);
          window.addEventListener("mouseup", onWinUp);
        }
        return () => {
          clearTimeout(hideTimer);
          if (card) card.classList.remove("is-scrolling");
          el.removeEventListener("scroll", onScroll);
          el.removeEventListener("wheel", onWheel);
          el.removeEventListener("mousedown", onDown);
          if (bar) bar.removeEventListener("mousedown", onBarDown);
          if (typeof window !== "undefined") {
            window.removeEventListener("mousemove", onWinMove);
            window.removeEventListener("mouseup", onWinUp);
          }
        };
      }, [scrollable, plotW, range, gran, n, cardRef, barRef, thumbRef]);

      return h("div", null,
        h("div", { className: "ck-tl-shell" },
          // 固定左 Y 轴（释放 Token）
          h("svg", { className: "ck-tl-yaxis ck-svg", width: yLeftW, height: H, viewBox: `0 0 ${yLeftW} ${H}`, style: { width: yLeftW, height: H } },
            h("line", { x1: yLeftW - 0.5, y1: mt, x2: yLeftW - 0.5, y2: mt + ph, stroke: "var(--cl-line)" }),
            [0, 0.25, 0.5, 0.75, 1].map((f) => {
              const y = mt + (1 - f) * ph;
              return h("text", { key: "yl-" + f, x: yLeftW - 6, y: y + 3.5, textAnchor: "end", fill: "var(--cl-ink3)", fontSize: 10, className: "ck-mono" }, fmtTok(maxTok * f));
            })),
          // 中间可横向滚动绘图区
          h("div", { className: "ck-tl-scroll-wrap", ref: wrapRef },
            h("div", { className: "ck-tl-fade-l" }),
            h("div", { className: "ck-tl-fade-r" }),
            h("div", { className: "ck-tl-scroll" + (scrollable ? "" : " no-scroll"), ref: scrollRef },
              h("svg", { className: "ck-svg", width: plotW, height: H, viewBox: `0 0 ${plotW} ${H}`, style: { width: plotW, height: H, display: "block" } },
                [0, 0.25, 0.5, 0.75, 1].map((f) => {
                  const y = mt + (1 - f) * ph;
                  return h("line", { key: "tg-" + f, x1: 0, y1: y, x2: plotW, y2: y, stroke: "var(--cl-grid)" });
                }),
                buckets.map((b, i) => {
                  const x0 = padX + i * stepW;
                  const cx = x0 + stepW / 2;
                  const hPage = ((b.pageTok || 0) / maxTok) * ph;
                  const hPrune = ((b.pruneTok || 0) / maxTok) * ph;
                  const yPage = mt + ph - hPage;
                  const yPrune = yPage - hPrune;
                  const lbl = fmtBucketLabel(b.startMs, range, gran);
                  const shortLbl = fmtBucketShortLabel(b.startMs, range, gran);
                  const dayTag = i > 0 ? detectBucketDayBoundary(buckets[i - 1].startMs, b.startMs, bucketMs) : "";
                  const isLast = i === n - 1;
                  const showLbl = (i % labelEvery === 0 && (n - 1 - i) * stepW >= 36) || isLast;
                  const anchor = i === 0 ? "start" : isLast ? "end" : "middle";
                  const lx = i === 0 ? Math.max(2, cx - stepW / 2) : isLast ? Math.min(plotW - 2, cx + stepW / 2) : cx;
                  return h("g", { key: "tb-" + i },
                    dayTag ? h("line", { x1: x0, y1: mt, x2: x0, y2: mt + ph, stroke: "var(--cl-line2)", strokeDasharray: "2.5 3", strokeOpacity: 0.7 }) : null,
                    dayTag ? h("text", { x: x0 + 3, y: mt + 9, fill: "var(--cl-ink2)", fontSize: 9, fontWeight: 600, className: "ck-mono" }, dayTag) : null,
                    h("rect", {
                      x: x0, y: mt, width: stepW, height: ph, fill: "transparent", style: { cursor: "pointer" },
                      onMouseEnter: (e) => { if (!dragMovedRef.current && onHover) onHover(e, b, lbl); },
                      onMouseMove: onMove,
                      onMouseLeave: onLeave,
                      onClick: () => { if (!dragMovedRef.current && onClickBucket) onClickBucket(b, lbl); },
                    }),
                    hPage > 0.5 ? h("rect", { x: cx - barW / 2, y: yPage, width: barW, height: hPage, rx: 1.5, fill: "var(--cl-acc)", fillOpacity: 0.86, style: { pointerEvents: "none" } }) : null,
                    hPrune > 0.5 ? h("rect", { x: cx - barW / 2, y: yPrune, width: barW, height: hPrune, rx: 1.5, fill: "var(--cl-cyan)", fillOpacity: 0.86, style: { pointerEvents: "none" } }) : null,
                    b.rollbacks > 0 ? h("polygon", {
                      points: `${cx},${Math.max(mt + 3, yPrune - 10)} ${cx - 4.5},${Math.max(mt + 10, yPrune - 3)} ${cx + 4.5},${Math.max(mt + 10, yPrune - 3)}`,
                      fill: "var(--cl-crit)", style: { pointerEvents: "none" },
                    }) : null,
                    showLbl
                      ? h("text", { x: lx, y: H - 7, textAnchor: anchor, fill: isLast ? "var(--cl-ink2)" : "var(--cl-ink3)", fontSize: 10, className: "ck-mono" }, shortLbl)
                      : null);
                }),
                lineD ? h("path", { d: lineD, fill: "none", stroke: "var(--cl-warn)", strokeWidth: 1.45, strokeLinejoin: "round", strokeOpacity: 0.92, style: { pointerEvents: "none" } }) : null,
                linePts.map((p, i) => (buckets[i] && buckets[i].ops > 0)
                  ? h("circle", { key: "td-" + i, cx: p[0], cy: p[1], r: n > 60 ? 1.7 : 2.1, fill: "var(--cl-warn)", style: { pointerEvents: "none" } })
                  : null)))),
          // 固定右 Y 轴（执行次数）
          h("svg", { className: "ck-tl-yaxis ck-svg", width: yRightW, height: H, viewBox: `0 0 ${yRightW} ${H}`, style: { width: yRightW, height: H } },
            h("line", { x1: 0.5, y1: mt, x2: 0.5, y2: mt + ph, stroke: "var(--cl-line)" }),
            [0, 0.25, 0.5, 0.75, 1].map((f) => {
              const y = mt + (1 - f) * ph;
              return h("text", { key: "yr-" + f, x: 6, y: y + 3.5, textAnchor: "start", fill: "var(--cl-ink3)", fontSize: 10, className: "ck-mono" }, Math.round(maxOps * f) + "次");
            }))),
        h("div", { className: "ck-tl-foot" },
          h("span", null, `真实时间轴（${(timeline && timeline.unit) || "30m 桶"} · ${n} 桶 · 空桶保留不跳空 · 点击柱体下钻）`),
          scrollable
            ? h("span", { className: "ck-tl-cue" }, "⇄ 拖动或横滑查看更早时段（双 Y 轴固定）")
            : h("span", null, `柱宽锁定 ${barW}px · 全时段一屏呈现`)));
    }

    /** 独立两级钻取侧边抽屉：隔离搜索/翻页/槽位筛选状态，避免重绘主驾驶舱 SVG 图表。 */
    function CockpitDrawer({
      drawer, sortedSessions, es, scopeSid, onClose, onPickSession, onBackToList,
      onNavigate, onSelectSid, onNotify, openSession, openSessionLedger, openSessionSidebar,
    }) {
      const [listQ, setListQ] = useState("");
      const [listPage, setListPage] = useState(1);
      const [memSlotFilter, setMemSlotFilter] = useState("all");
      const [memPage, setMemPage] = useState(1);
      const [inspectWs, setInspectWs] = useState({ sid: "", loading: false, data: null });

      const drawerKey = drawer ? `${drawer.kind}:${drawer.title || ""}:${drawer.session ? drawer.session.sessionId : ""}:${drawer.focusSlot || ""}` : "";
      useEffect(() => {
        setListQ("");
        setListPage(1);
        setMemSlotFilter((drawer && drawer.focusSlot) || "all");
        setMemPage(1);
      }, [drawerKey]);

      useEffect(() => {
        if (!drawer || typeof window === "undefined") return;
        const onKey = (e) => { if (e.key === "Escape") onClose(); };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
      }, [!!drawer, onClose]);

      const activeInspectSid = (drawer && drawer.kind === "session" && drawer.session) ? drawer.session.sessionId : "";
      useEffect(() => {
        if (!activeInspectSid) {
          setInspectWs({ sid: "", loading: false, data: null });
          return;
        }
        let cancelled = false;
        setInspectWs({ sid: activeInspectSid, loading: true, data: null });
        apiJson("/api/contextledger/v2/workspace?sessionId=" + encodeURIComponent(activeInspectSid))
          .then((j) => { if (!cancelled) setInspectWs({ sid: activeInspectSid, loading: false, data: j }); })
          .catch(() => { if (!cancelled) setInspectWs({ sid: activeInspectSid, loading: false, data: null }); });
        return () => { cancelled = true; };
      }, [activeInspectSid]);

      if (!drawer) return null;

      let hdTitle = drawer.title;
      let hdSub = drawer.sub || "";
      let bodyNodes = null;
      let footNode = null;

      if (drawer.kind === "session" && drawer.session) {
        const s = sortedSessions.find((x) => x.sessionId === drawer.session.sessionId) || drawer.session;
        const isLive = !!(s.live || s.stateKind === "live");
        const isSnap = !isLive && s.stateKind === "snapshot";
        const ratio = s.pressureRatio != null ? Number(s.pressureRatio) : null;
        const pCol = ratio == null ? "var(--cl-ink3)" : ratio >= 0.50 ? "var(--cl-crit)" : ratio >= (es.pressureCeiling || 0.42) ? "var(--cl-warn)" : "var(--cl-ok)";
        const isScoped = scopeSid === s.sessionId;
        const wsHit = inspectWs.sid === s.sessionId ? inspectWs.data : null;
        const wsLoading = inspectWs.sid === s.sessionId && inspectWs.loading;
        const rawMems = wsHit && Array.isArray(wsHit.memories) ? wsHit.memories : [];
        const sortedMems = [...rawMems].sort((a, b) =>
          ((b.userLocked ? 2 : b.autoProtected ? 1 : 0) - (a.userLocked ? 2 : a.autoProtected ? 1 : 0))
          || ((b.updatedAt || 0) - (a.updatedAt || 0)));
        const slotCntMap = {};
        sortedMems.forEach((m) => { slotCntMap[m.slot] = (slotCntMap[m.slot] || 0) + 1; });
        const effSlot = (memSlotFilter !== "all" && slotCntMap[memSlotFilter]) ? memSlotFilter : "all";
        const shownAll = effSlot === "all" ? sortedMems : sortedMems.filter((m) => m.slot === effSlot);
        const mPageSize = 8;
        const mTotalPages = Math.max(1, Math.ceil(shownAll.length / mPageSize));
        const mCur = Math.max(1, Math.min(memPage, mTotalPages));
        const mSlice = shownAll.slice((mCur - 1) * mPageSize, mCur * mPageSize);
        const lastCk = wsHit && wsHit.latestCheckpoint ? wsHit.latestCheckpoint : null;
        const presentSlots = Object.keys(SLOT_LABEL).filter((k) => slotCntMap[k] > 0);
        const eventHintNode = typeof drawer.eventHint === "function" ? drawer.eventHint(s) : drawer.eventHint;

        hdTitle = h("span", { style: { display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" } },
          s.title || shortSid(s.sessionId),
          h("span", { className: "clv2-pill " + (isLive ? "ok" : isSnap ? "warn" : "") },
            isLive ? "● 实时" : isSnap ? ("◐ 快照 · " + fmtAgo(s.sampledAt)) : "○ 冷会话"));
        hdSub = `${shortSid(s.sessionId)}${s.model ? " · " + s.model : ""}${s.turns != null ? " · " + s.turns + " 轮" : ""}`;

        bodyNodes = [
          drawer.backSpec ? h("button", {
            key: "back", className: "ck-drawer-back",
            onClick: () => onBackToList(drawer.backSpec),
          }, `← 返回「${drawer.backSpec.shortTitle || drawer.backSpec.title}」关联会话清单（${(drawer.backSpec.sessions || []).length}）`) : null,
          drawer.singleAutoHint ? h("div", { key: "auto-hint", className: "ck-drill-summary" }, h("span", null, drawer.singleAutoHint)) : null,

          // 4 格紧凑会话脉搏（不遮挡核心记忆卡片）
          h("div", { key: "s-strip", className: "ck-ins-strip" },
            h("div", { className: "ck-ins-mini" },
              h("span", null, "压力 / SNR"),
              h("b", { className: "ck-mono", style: { color: pCol } }, ratio != null ? `${fmtPct(ratio, 0)} · ${fmtPct(s.snr, 0)}` : "未采样")),
            h("div", { className: "ck-ins-mini" },
              h("span", null, "净释放"),
              h("b", { className: "ck-mono", style: { color: "var(--cl-acc)" } }, fmtTok(s.totalSavedTokens))),
            h("div", { className: "ck-ins-mini" },
              h("span", null, "守门通过"),
              h("b", { className: "ck-mono", style: { color: s.gatePassRate != null && s.gatePassRate < 0.94 ? "var(--cl-crit)" : "var(--cl-ok)" } }, fmtPct(s.gatePassRate, 1))),
            h("div", { className: "ck-ins-mini" },
              h("span", null, "召回引用"),
              h("b", { className: "ck-mono", style: { color: "var(--cl-cyan)" } }, fmtPct(s.recallCiteRate, 0)))),

          eventHintNode ? h("div", { key: "s-ev", className: "ck-ev", style: { borderColor: "color-mix(in srgb, var(--cl-acc) 35%, var(--cl-line))" } },
            h("div", { style: { fontSize: 10.5, fontWeight: 600, color: "var(--cl-acc)" } }, "关联维度事件上下文"),
            eventHintNode) : null,

          // 核心区域：该会话结构化记忆卡片（实测 SQLite 数据）
          h("div", { key: "s-mem-hd", className: "ck-mem-sec-hd" },
            h("span", { className: "ck-mem-sec-t" },
              "会话记忆卡片",
              h("span", { className: "clv2-pill ck-mono", style: { fontWeight: 600 } }, `${rawMems.length || s.activeMemories || 0} 条`),
              h("span", { className: "clv2-pill warn ck-mono", style: { fontWeight: 600 } }, `🔒 ${s.lockedMemories || 0}`)),
            wsHit && wsHit.renderedWorkingSet
              ? h("span", { className: "clv2-muted ck-mono", style: { fontSize: 10 } }, `工作集 ~${fmtNum(wsHit.renderedWorkingSet.tokens)} tok`)
              : null),

          wsLoading
            ? h("div", { key: "s-mem-ld", className: "ck-ev clv2-muted", style: { textAlign: "center", padding: 14 } }, "正在从 SQLite 读取该会话记忆卡片…")
            : sortedMems.length === 0
              ? h("div", { key: "s-mem-empty", className: "ck-ev clv2-muted", style: { textAlign: "center", padding: 14 } }, "该会话暂无活跃结构化记忆（首次蒸馏触发后自动沉淀）。")
              : [
                  h("div", { key: "s-chips", className: "ck-slot-chips" },
                    h("button", { className: "ck-slot-chip" + (effSlot === "all" ? " on" : ""), onClick: () => { setMemSlotFilter("all"); setMemPage(1); } }, `全部 (${sortedMems.length})`),
                    presentSlots.map((k) => h("button", {
                      key: k,
                      className: "ck-slot-chip" + (effSlot === k ? " on" : ""),
                      onClick: () => { setMemSlotFilter(k); setMemPage(1); },
                    },
                      h("i", { className: "ck-dot", style: { background: SLOT_COLOR[k] || "var(--cl-acc)", width: 6, height: 6 } }),
                      `${SLOT_LABEL[k] || k} (${slotCntMap[k]})`))),
                  ...mSlice.map((m) => h("div", {
                    key: m.id,
                    className: "ck-mem-card" + (m.userLocked ? " locked" : m.autoProtected ? " auto-prot" : ""),
                  },
                    h("div", { className: "ck-mem-hd" },
                      h("span", { className: "ck-mem-slot" },
                        h("i", { className: "ck-dot", style: { background: SLOT_COLOR[m.slot] || "var(--cl-acc)" } }),
                        SLOT_LABEL[m.slot] || m.slot,
                        m.userLocked ? h("span", { className: "clv2-pill warn", style: { padding: "0 5px", fontSize: 9.5 } }, "🔒 锁定") : null,
                        !m.userLocked && m.autoProtected ? h("span", { className: "clv2-pill acc", style: { padding: "0 5px", fontSize: 9.5 } }, "🛡️ 自动保护") : null),
                      h("span", { className: "clv2-muted ck-mono", style: { fontSize: 10 } }, `${SCOPE_LABEL[m.scope] || m.scope} · ${fmtAgo(m.updatedAt)}`)),
                    h("div", { className: "ck-mem-txt" }, String(m.content || "")),
                    h("div", { className: "ck-mem-ft" },
                      h("span", null, `来源：${m.origin === "user" ? "人工录入" : m.origin === "llm" ? "LLM 蒸馏" : (m.origin || "自动提取")}`),
                      h("span", { className: "ck-mono" }, String(m.id || "").slice(0, 14))))),
                  h(PaginationBar, {
                    key: "s-mem-pg", compact: true, page: mCur, total: shownAll.length,
                    pageSize: mPageSize, unitLabel: "条", onPageChange: setMemPage,
                  }),
                ],

          lastCk ? h("div", { key: "s-lastck", className: "ck-ev" },
            h("div", { style: { display: "flex", justifyContent: "space-between", fontSize: 11 } },
              h("span", { style: { fontWeight: 600 } }, "最近一次换页"),
              h("span", { className: "clv2-muted ck-mono" }, fmtTime(lastCk.createdAt))),
            h("div", { className: "clv2-mbar" },
              h("span", { className: "clv2-pill acc" }, (TRIGGER_LABEL[lastCk.triggerSource] || lastCk.triggerSource) + " · " + lastCk.distillMode),
              h("span", { className: "clv2-pill ok ck-mono" }, `${fmtNum(lastCk.beforeTokens)} → ${fmtNum(lastCk.afterTokens)} tok`))) : null,
        ];

        footNode = h("div", { className: "ck-drawer-ft" },
          h("div", { className: "ck-drawer-acts", style: { gridTemplateColumns: openSessionSidebar ? "repeat(3, minmax(0, 1fr))" : "repeat(2, minmax(0, 1fr))" } },
            openSessionLedger ? h("button", { className: "clv2-btn pri", onClick: () => { onClose(); openSessionLedger(s.sessionId, "workspace"); } }, "进入记忆账本") : null,
            openSessionSidebar ? h("button", { className: "clv2-btn", onClick: () => { onClose(); openSessionSidebar(s.sessionId); }, title: "打开会话并在右侧分栏常驻记忆账本，边聊边盯" }, "◫ 分栏对照") : null,
            openSession ? h("button", { className: "clv2-btn", onClick: () => { onClose(); openSession(s.sessionId); } }, "打开原对话") : null),
          h("div", { style: { display: "flex", gap: 6 } },
            h("button", {
              className: "clv2-btn sm", style: { flex: 1, justifyContent: "center" },
              onClick: () => { onClose(); onNavigate("timeline", { sessionId: s.sessionId, filter: "all", onlyCurrent: true, fromCockpit: true }); },
            }, "查看该会话时间线"),
            h("button", {
              className: "clv2-btn sm", style: { flex: 1, justifyContent: "center" },
              onClick: () => {
                const next = isScoped ? "" : s.sessionId;
                onSelectSid(next);
                onClose();
                if (next) onNotify("ok", `驾驶舱已按「${shortTitle(s, 14)}」过滤全部图表（点控制带 × 恢复全局）`);
              },
            }, isScoped ? "✕ 恢复全局视角" : "仅看此会话图表")));
      } else if (drawer.kind === "metricList") {
        const entries = drawer.sessions || [];
        const q = listQ.trim().toLowerCase();
        const filtered = q
          ? entries.filter((it) => String(it.session.title || "").toLowerCase().includes(q) || String(it.session.sessionId || "").toLowerCase().includes(q))
          : entries;
        const pageSize = 8;
        const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
        const curPage = Math.max(1, Math.min(listPage, totalPages));
        const slice = filtered.slice((curPage - 1) * pageSize, curPage * pageSize);

        hdSub = drawer.sub || `汇总指标下钻 · 共 ${entries.length} 个关联会话（点选会话查看其记忆卡片）`;
        bodyNodes = [
          drawer.summaryNode ? h("div", { key: "m-sum", className: "ck-drill-summary" }, drawer.summaryNode) : null,
          entries.length > 5 ? h("div", { key: "m-q", style: { display: "flex", alignItems: "center", gap: 6 } },
            h("input", {
              className: "clv2-input", style: { flex: 1, fontSize: 11.5 },
              placeholder: "搜索关联会话标题或 ID…", value: listQ,
              onChange: (e) => { setListQ(e.target.value); setListPage(1); },
            }),
            h("span", { className: "clv2-muted ck-mono" }, `${filtered.length}/${entries.length}`)) : null,
          ...(slice.length === 0
            ? [h("div", { key: "m-empty", className: "ck-ev clv2-muted", style: { textAlign: "center", padding: 18 } }, drawer.emptyText || "当前维度下没有命中关联会话。")]
            : slice.map((it) => {
                const s = it.session;
                const isLive = !!(s.live || s.stateKind === "live");
                const isSnap = !isLive && s.stateKind === "snapshot";
                return h("div", {
                  key: s.sessionId, className: "ck-drill-card",
                  onClick: () => onPickSession(s, drawer),
                },
                  h("div", { className: "ck-drill-top" },
                    h("div", { style: { minWidth: 0, flex: 1 } },
                      h("div", { className: "ck-drill-title" }, s.title || shortSid(s.sessionId)),
                      h("div", { className: "ck-drill-meta", style: { marginTop: 3 } },
                        h("span", { className: "ck-mono" }, shortSid(s.sessionId)),
                        h("span", { className: "clv2-pill " + (isLive ? "ok" : isSnap ? "warn" : ""), style: { padding: "0 5px", fontSize: 9.5 } },
                          isLive ? "● 实时" : isSnap ? "◐ 快照" : "○ 冷会话"),
                        h("span", null, `记忆 ${s.activeMemories || 0}${s.lockedMemories ? " · 🔒" + s.lockedMemories : ""}`))),
                    h("div", { style: { flex: "none" } },
                      h("div", { className: "ck-drill-val ck-mono", style: { color: it.primaryCol || "var(--cl-ink)" } }, it.primaryVal),
                      it.primarySub ? h("div", { className: "ck-drill-sub ck-mono" }, it.primarySub) : null)),
                  h("div", { className: "ck-drill-meta", style: { paddingTop: 4, borderTop: "1px solid var(--cl-line)" } },
                    h("span", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 295 } }, it.matchHint || ""),
                    h("span", { className: "ck-drill-cta" }, "查看记忆卡片 ›")));
              })),
          h(PaginationBar, {
            key: "m-pg", compact: true, page: curPage, total: filtered.length,
            pageSize, unitLabel: "个", onPageChange: setListPage,
          }),
        ];
        if (drawer.timelineNav) {
          footNode = h("div", { className: "ck-drawer-ft" },
            h("button", {
              className: "clv2-btn sm", style: { justifyContent: "center" },
              onClick: () => { onClose(); onNavigate("timeline", drawer.timelineNav); },
            }, "在「全局时间线」按此维度查看完整流水 →"));
        }
      }

      return h("div", { className: "ck-drawer-mask", onClick: (e) => { if (e.target === e.currentTarget) onClose(); } },
        h("div", { className: "ck-drawer" },
          h("div", { className: "ck-drawer-hd" },
            h("div", { style: { minWidth: 0 } },
              h("div", { style: { fontWeight: 600, fontSize: 13 } }, hdTitle),
              hdSub ? h("div", { className: "clv2-muted", style: { marginTop: 2 } }, hdSub) : null),
            h("button", { className: "clv2-btn sm", onClick: onClose }, "关闭")),
          h("div", { className: "ck-drawer-bd" }, bodyNodes),
          footNode));
    }

    function readSavedRange() {
      try {
        const v = typeof localStorage !== "undefined" ? localStorage.getItem("cl-v2-cockpit-range") : "";
        if (v === "24h" || v === "7d" || v === "30d" || v === "all") return v;
      } catch { /* ignore */ }
      return "24h";
    }

    function CockpitView(props) {
      const { scopeSid, onSelectSid, onNavigate, onNotify, openSession, openSessionLedger, openSessionSidebar } = props;
      const [range, setRangeState] = useState(readSavedRange);
      const setRange = useCallback((next) => {
        setRangeState(next);
        try { if (typeof localStorage !== "undefined") localStorage.setItem("cl-v2-cockpit-range", next); } catch { /* ignore */ }
      }, []);
      const [data, setData] = useState(null);
      const [loading, setLoading] = useState(true);
      const [err, setErr] = useState(null);
      const [trigMetric, setTrigMetric] = useState("saved"); // saved | count
      const [radarScaleMode, setRadarScaleMode] = useState("auto"); // auto | full
      const [radarLabelMode, setRadarLabelMode] = useState("smart"); // smart | all
      const [sortKey, setSortKey] = useState("default");
      const [sortDir, setSortDir] = useState("desc");
      const [sessFilter, setSessFilter] = useState("all"); // all | live | warn | snapshot | unsampled
      const [sessQuery, setSessQuery] = useState("");
      const [sessPage, setSessPage] = useState(1);
      const [sessPageSize, setSessPageSizeState] = useState(() => readSavedPageSize("cl-v2-ps-cockpit-sess", 10, [10, 20, 50]));
      const setSessPageSize = useCallback((sz) => {
        setSessPageSizeState(sz);
        setSessPage(1);
        savePageSize("cl-v2-ps-cockpit-sess", sz);
      }, []);
      const [granByRange, setGranByRange] = useState(TL_DEFAULT_GRAN);
      const activeGran = granByRange[range] || TL_DEFAULT_GRAN[range] || "30m";
      const setActiveGran = useCallback((g) => {
        setGranByRange((prev) => ({ ...prev, [range]: g }));
      }, [range]);
      const [tip, setTip] = useState(null);
      const [drawer, setDrawer] = useState(null);
      const [radarW, setRadarW] = useState(520);
      const [tlW, setTlW] = useState(600);
      const [pruning, setPruning] = useState(false);

      const radarRef = useRef(null);
      const tlRef = useRef(null);
      const tlCardRef = useRef(null);
      const tlBarRef = useRef(null);
      const tlThumbRef = useRef(null);
      const sessCardRef = useRef(null);

      const cockpitReqSeqRef = useRef(0);
      const cockpitAbortRef = useRef(null);

      const load = useCallback(async (fresh = false) => {
        const seq = ++cockpitReqSeqRef.current;
        try { if (cockpitAbortRef.current) cockpitAbortRef.current.abort(); } catch {}
        const ac = typeof AbortController === "function" ? new AbortController() : null;
        cockpitAbortRef.current = ac;
        try {
          const qs = ["range=" + encodeURIComponent(range), "granularity=" + encodeURIComponent(activeGran)];
          if (scopeSid) qs.push("sessionId=" + encodeURIComponent(scopeSid));
          if (fresh) qs.push("fresh=1");
          const j = await apiJson("/api/contextledger/v2/cockpit?" + qs.join("&"), ac ? { signal: ac.signal } : undefined);
          if (seq !== cockpitReqSeqRef.current) return;
          setData(j);
          setErr(null);
        } catch (e) {
          if (e && e.name === "AbortError") return;
          if (seq === cockpitReqSeqRef.current) setErr(String((e && e.message) || e));
        } finally {
          if (seq === cockpitReqSeqRef.current) setLoading(false);
        }
      }, [range, activeGran, scopeSid]);

      useEffect(() => () => {
        try { if (cockpitAbortRef.current) cockpitAbortRef.current.abort(); } catch {}
      }, []);

      useEffect(() => {
        setLoading(true);
        load(false);
      }, [load]);

      useEffect(() => {
        const iv = setInterval(() => {
          if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
          load(false);
        }, 10000);
        return () => clearInterval(iv);
      }, [load]);

      // ResizeObserver 驱动双主图 1:1 铺满卡片真实宽度（消除左右留白与字体缩放失真）
      const hasData = !!data;
      useEffect(() => {
        if (!hasData) return;
        const measure = () => {
          const rw = radarRef.current ? Math.round(radarRef.current.clientWidth) : 0;
          const tw = tlRef.current ? Math.round(tlRef.current.clientWidth) : 0;
          if (rw > 120) setRadarW((p) => (Math.abs(p - rw) > 3 ? rw : p));
          if (tw > 120) setTlW((p) => (Math.abs(p - tw) > 3 ? tw : p));
        };
        measure();
        const raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame(measure) : null;
        if (typeof ResizeObserver === "function") {
          const ro = new ResizeObserver(measure);
          if (radarRef.current) ro.observe(radarRef.current);
          if (tlRef.current) ro.observe(tlRef.current);
          return () => {
            if (raf != null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf);
            ro.disconnect();
          };
        }
        if (typeof window !== "undefined") {
          window.addEventListener("resize", measure);
          return () => {
            if (raf != null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf);
            window.removeEventListener("resize", measure);
          };
        }
        return () => { if (raf != null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf); };
      }, [hasData]);

      const moveTip = useCallback((e) => {
        if (!e) return;
        const x = Math.min((typeof window !== "undefined" ? window.innerWidth : 1200) - 295, e.clientX + 14);
        const y = Math.min((typeof window !== "undefined" ? window.innerHeight : 800) - 180, e.clientY + 14);
        setTip((prev) => (prev ? { ...prev, x: Math.max(8, x), y: Math.max(8, y) } : null));
      }, []);

      const exportSnapshot = () => {
        if (!data) return;
        try {
          const d = new Date();
          const pad = (x) => String(x).padStart(2, "0");
          const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
          const filename = `contextledger-cockpit-${range}-${stamp}.json`;
          const jsonText = JSON.stringify({ exportedAt: d.toISOString(), ...data }, null, 2);
          const blob = new Blob([jsonText], { type: "application/json;charset=utf-8" });
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url;
          a.download = filename;
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => { try { URL.revokeObjectURL(url); } catch {} }, 1000);
          onNotify("ok", `已导出观测快照 ${filename}（${(jsonText.length / 1024).toFixed(1)} KB）`);
        } catch (e) {
          onNotify("err", "导出失败：" + String((e && e.message) || e));
        }
      };

      const pruneDb = async () => {
        setPruning(true);
        try {
          await apiJson("/api/contextledger/v2/actions", {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ action: "prune" }),
          });
          onNotify("ok", "已清理 7 天前守门与召回日志");
          await load(true);
        } catch (e) {
          onNotify("err", String((e && e.message) || e));
        } finally {
          setPruning(false);
        }
      };

      const sortedSessions = useMemo(() => {
        const list = (data && data.sessions) || [];
        const dir = sortDir === "asc" ? 1 : -1;
        const rankOf = (s) => ((s.live || s.stateKind === "live") ? 2 : s.stateKind === "snapshot" ? 1 : 0);
        return [...list].sort((a, b) => {
          if (sortKey === "default") {
            const aRisk = ((Number(a.pressureRatio) || 0) >= 0.42 || (a.snr != null && a.snr < 0.35) || a.shouldTrigger) ? 1 : 0;
            const bRisk = ((Number(b.pressureRatio) || 0) >= 0.42 || (b.snr != null && b.snr < 0.35) || b.shouldTrigger) ? 1 : 0;
            if (aRisk !== bRisk) return bRisk - aRisk;
            if (rankOf(a) !== rankOf(b)) return rankOf(b) - rankOf(a);
            return (b.lastActivityAt || 0) - (a.lastActivityAt || 0);
          }
          const get = (s) => ({
            pressure: s.pressureRatio != null ? Number(s.pressureRatio) : -1,
            snr: s.snr != null ? Number(s.snr) : -1,
            saved: Number(s.totalSavedTokens) || 0,
            gate: s.gatePassRate != null ? Number(s.gatePassRate) : -1,
            recall: s.recallCiteRate != null ? Number(s.recallCiteRate) : -1,
          }[sortKey] ?? -1);
          return (get(a) - get(b)) * dir;
        });
      }, [data, sortKey, sortDir]);

      if (loading && !data) return h("div", { className: "clv2-muted", style: { padding: 24 } }, "正在加载全局驾驶舱…");
      if (err && !data) return h("div", { className: "clv2-toast err" }, "驾驶舱加载失败：" + err);
      if (!data) return null;

      const es = data.engineStatus || {};
      const ls = data.liveSummary || {};
      const ck = data.checkpoints || {};
      const gt = data.gate || {};
      const gs = gt.summary || {};
      const gl = gt.latency || { p50: 0, p95: 0, max: 0, budget: 50, timeouts: 0 };
      const cf = gt.criteriaFail || {};
      const rc = data.recall || {};
      const rf = rc.funnel || {};
      const mem = data.memories || {};
      const obs = data.selfObs || {};
      const tl = data.timeline || { unit: "1h 桶", buckets: [] };
      const buckets = tl.buckets || [];
      const base = data.evalBaseline || null;

      const totalSaved = Number(ck.totalSavedTokens) || 0;

      const triggers = data.triggerDist || [];
      const totTrigCnt = Math.max(1, triggers.reduce((a, t) => a + (t.count || 0), 0));
      const totTrigSav = Math.max(1, triggers.reduce((a, t) => a + (t.savedTokens || 0), 0));
      const dModes = data.distillModes || [];
      const totDModes = Math.max(1, dModes.reduce((a, m) => a + (m.count || 0), 0));
      const skipReasons = data.skipReasons || [];
      const totSkip = Math.max(1, skipReasons.reduce((a, r) => a + (r.count || 0), 0));

      const maxCritFail = Math.max(1, ...CRITERIA_META.map(([k]) => Number(cf[k]) || 0));
      const latPct = (ms) => Math.min(100, ((Number(ms) || 0) / 70) * 100);

      const funnelStages = [
        { key: "checks",     label: "1. 检测轮次", hint: "直召 / 焦点 / 工具发现", val: rf.checks || 0, color: "var(--cl-ink3)" },
        { key: "candidates", label: "2. 召回候选", hint: "FTS5 + CJK + tags 命中", val: rf.candidates || 0, color: "var(--cl-acc)" },
        { key: "injected",   label: "3. 成功注入", hint: "过阈值且不在屏", val: rf.injected || 0, color: "var(--cl-cyan)" },
        { key: "cited",      label: "4. 模型引用", hint: "后续回复实证采用", val: rf.cited || 0, color: "var(--cl-ok)" },
      ];
      const maxFunnel = Math.max(1, funnelStages[0].val);
      const recSkips = rc.skipReasons || [];
      const totRecSkip = Math.max(1, recSkips.reduce((a, r) => a + (r.count || 0), 0));

      const memSlots = mem.slots || [];
      const maxSlot = Math.max(1, ...memSlots.map((m) => (m.locked || 0) + (m.llm || 0) + (m.other || 0)));
      const scopeItems = [
        { key: "session", label: "当前会话", val: (mem.scopes && mem.scopes.session) || 0, color: "var(--cl-acc)" },
        { key: "project", label: "项目共享", val: (mem.scopes && mem.scopes.project) || 0, color: "var(--cl-cyan)" },
        { key: "global",  label: "全局共享", val: (mem.scopes && mem.scopes.global) || 0,  color: "var(--cl-warn)" },
      ];
      const curOps = mem.curationOps || {};
      const radarLiveN = sortedSessions.filter((s) => s.live || s.stateKind === "live").length;
      const radarSnapN = sortedSessions.filter((s) => !s.live && s.stateKind === "snapshot").length;
      const radarColdN = sortedSessions.filter((s) => !s.live && s.stateKind !== "snapshot").length;
      const radarPlottedN = sortedSessions.filter((s) => s.pressureRatio != null && s.snr != null).length;
      const maxSessSaved = Math.max(1, ...sortedSessions.map((s) => Number(s.totalSavedTokens) || 0));
      const focusedSess = scopeSid ? sortedSessions.find((s) => s.sessionId === scopeSid) : null;
      const inspectSid = (drawer && drawer.kind === "session" && drawer.session) ? drawer.session.sessionId : "";

      const scopedPool = scopeSid ? sortedSessions.filter((s) => s.sessionId === scopeSid) : sortedSessions;

      const openInspector = (s, opts = {}) => {
        if (!s) return;
        setTip(null);
        setDrawer({
          kind: "session",
          session: s,
          title: s.title || shortSid(s.sessionId),
          backSpec: opts.backSpec || null,
          focusSlot: opts.focusSlot || "",
          eventHint: opts.eventHint || null,
          singleAutoHint: opts.singleAutoHint || "",
        });
      };
      // 汇总指标下钻统一先展示 Step 1 关联会话清单（即使仅命中 1 个会话也不强行跳过清单）
      const openMetricList = (spec) => {
        setTip(null);
        setDrawer({ kind: "metricList", ...spec });
      };
      const openCluster = (members) => {
        if (!members || !members.length) return;
        const sorted = [...members].sort((a, b) => (Number(b.pressureRatio) || 0) - (Number(a.pressureRatio) || 0));
        openMetricList({
          title: `安全区聚合簇 · ${sorted.length} 个健康会话`,
          shortTitle: "安全区聚合簇",
          sub: "高危与预警会话永不折叠，仅聚合低风险同区重叠点；点选会话查看记忆卡片",
          forceList: true,
          sessions: sorted.map((m) => ({
            session: m,
            primaryVal: fmtPct(m.pressureRatio, 1),
            primaryCol: "var(--cl-ok)",
            primarySub: `SNR ${fmtPct(m.snr, 0)}`,
            matchHint: `累计净释放 ${fmtTok(m.totalSavedTokens)} · 换页 ${m.appliedPages || 0} 次`,
          })),
        });
      };

      // 汇总维度 → 真实 SQLite 关联会话清单下钻（全部走侧边抽屉 Step 1 → Step 2）
      const drillKpi = (kind) => {
        if (kind === "saved") {
          const list = scopedPool
            .filter((s) => (Number(s.totalSavedTokens) || 0) > 0 || (s.appliedPages || 0) > 0 || (s.prunePasses || 0) > 0)
            .sort((a, b) => (Number(b.totalSavedTokens) || 0) - (Number(a.totalSavedTokens) || 0));
          openMetricList({
            title: "净释放 Token · 关联会话清单",
            shortTitle: "净释放 Token",
            summaryNode: [
              h("span", { key: "l" }, "窗口累计 ", h("b", { style: { color: "var(--cl-acc)" } }, fmtTok(totalSaved)),
                (ck.distillOverheadEst || 0) > 0 ? `（扣耗净省 ${fmtTok(ck.netAfterDistillTokens)}）` : ""),
              h("span", { key: "r", className: "ck-mono" }, `换页 ${ck.appliedPages || 0} · 瘦身 ${ck.prunePasses || 0}`),
            ],
            timelineNav: { filter: "checkpoint", onlyCurrent: !!scopeSid, fromCockpit: true },
            sessions: list.map((s) => ({
              session: s,
              primaryVal: fmtTok(s.totalSavedTokens),
              primaryCol: "var(--cl-acc)",
              primarySub: `换页 ${s.appliedPages || 0} · 瘦身 ${s.prunePasses || 0}`,
              matchHint: `跨轮换页 ${fmtTok(s.savedPageTokens)} · 轮内瘦身 ${fmtTok(s.savedPruneTokens)}${s.rolledBack ? ` · 回滚 ${s.rolledBack}` : ""}`,
            })),
            eventHint: (s) => h("div", { style: { fontSize: 11, color: "var(--cl-ink2)" } },
              "跨轮换页释放 ", h("b", { style: { color: "var(--cl-acc)" } }, fmtTok(s.savedPageTokens)),
              "，轮内瘦身释放 ", h("b", { style: { color: "var(--cl-cyan)" } }, fmtTok(s.savedPruneTokens)),
              s.rolledBack ? `，回滚 ${s.rolledBack} 次。` : "。"),
          });
        } else if (kind === "live") {
          const list = scopedPool
            .filter((s) => s.pressureRatio != null)
            .sort((a, b) => (Number(b.pressureRatio) || 0) - (Number(a.pressureRatio) || 0));
          openMetricList({
            title: "主会话压力峰值 · 风险排序清单",
            shortTitle: "主会话压力",
            summaryNode: [
              h("span", { key: "l" }, "压力峰值 ", h("b", { style: { color: (ls.maxPressureRatio || 0) >= 0.50 ? "var(--cl-crit)" : (ls.maxPressureRatio || 0) >= (es.pressureCeiling || 0.42) ? "var(--cl-warn)" : "var(--cl-ok)" } }, fmtPct(ls.maxPressureRatio || 0, 0))),
              h("span", { key: "r", className: "ck-mono" }, `${ls.warnCount || 0} 预警 · 实时 ${ls.liveCount || 0} / 快照 ${ls.snapCount || 0}`),
            ],
            sessions: list.map((s) => {
              const r = Number(s.pressureRatio) || 0;
              const col = r >= 0.50 ? "var(--cl-crit)" : r >= (es.pressureCeiling || 0.42) ? "var(--cl-warn)" : "var(--cl-ok)";
              return {
                session: s,
                primaryVal: fmtPct(r, 1),
                primaryCol: col,
                primarySub: `SNR ${fmtPct(s.snr, 0)}`,
                matchHint: `${fmtTok(s.pressureTokens)} / ${fmtTok(s.contextWindow)} tok${s.shouldTrigger ? " · ⚡ 建议换页" : ""}`,
              };
            }),
          });
        } else if (kind === "gate") {
          const list = scopedPool
            .filter((s) => (s.gateChecks || 0) > 0)
            .sort((a, b) => ((b.gateSuboptimal || 0) + (b.gateTimeouts || 0) * 5) - ((a.gateSuboptimal || 0) + (a.gateTimeouts || 0) * 5));
          openMetricList({
            title: "守门通过率 · 告警与受检会话清单",
            shortTitle: "守门告警",
            summaryNode: [
              h("span", { key: "l" }, "全局通过率 ", h("b", { style: { color: (gs.passRate != null && gs.passRate < 0.92) || (gs.timeouts || 0) > 0 ? "var(--cl-crit)" : "var(--cl-ok)" } }, fmtPct(gs.passRate, 1))),
              h("span", { key: "r", className: "ck-mono" }, `告警 ${fmtNum(gs.suboptimal)} · 超时 ${gs.timeouts || 0}`),
            ],
            timelineNav: { filter: "gate", onlyCurrent: !!scopeSid, fromCockpit: true },
            sessions: list.map((s) => ({
              session: s,
              primaryVal: fmtPct(s.gatePassRate, 1),
              primaryCol: (s.gatePassRate != null && s.gatePassRate < 0.94) || (s.gateTimeouts || 0) > 0 ? "var(--cl-crit)" : "var(--cl-ok)",
              primarySub: `告警 ${s.gateSuboptimal || 0}${s.gateTimeouts ? ` · 超时 ${s.gateTimeouts}` : ""}`,
              matchHint: `总检 ${fmtNum(s.gateChecks)} 次 · 均耗 ${s.gateAvgMs ? Number(s.gateAvgMs).toFixed(1) + "ms" : "—"}`,
            })),
            eventHint: (s) => h("div", { style: { fontSize: 11, color: "var(--cl-ink2)" } },
              `6 判据守门总检 ${fmtNum(s.gateChecks)} 次，告警 ${s.gateSuboptimal || 0} 次，超时 ${s.gateTimeouts || 0} 次。`),
          });
        } else if (kind === "recall") {
          const list = scopedPool
            .filter((s) => (s.recallChecks || 0) > 0)
            .sort((a, b) => ((b.recallInjected || 0) - (b.recallCited || 0)) - ((a.recallInjected || 0) - (a.recallCited || 0)) || (b.recallInjected || 0) - (a.recallInjected || 0));
          openMetricList({
            title: "Push 召回引用 · 关联会话清单",
            shortTitle: "Push 召回",
            summaryNode: [
              h("span", { key: "l" }, "全局引用率 ", h("b", { style: { color: rf.citationRate != null && rf.citationRate < 0.65 ? "var(--cl-warn)" : "var(--cl-cyan)" } }, fmtPct(rf.citationRate, 1))),
              h("span", { key: "r", className: "ck-mono" }, `注入 ${rf.injected || 0}/${rf.checks || 0} · 采纳 ${rf.cited || 0}`),
            ],
            timelineNav: { filter: "recall", onlyCurrent: !!scopeSid, fromCockpit: true },
            sessions: list.map((s) => ({
              session: s,
              primaryVal: fmtPct(s.recallCiteRate, 0),
              primaryCol: s.recallCiteRate != null && s.recallCiteRate < 0.65 ? "var(--cl-warn)" : "var(--cl-cyan)",
              primarySub: `采 ${s.recallCited || 0} / 注 ${s.recallInjected || 0}`,
              matchHint: `触发检查 ${s.recallChecks || 0} 次${s.recallAvgTok ? ` · 均注 ${s.recallAvgTok} tok` : ""}`,
            })),
            eventHint: (s) => h("div", { style: { fontSize: 11, color: "var(--cl-ink2)" } },
              `Push 召回检查 ${s.recallChecks || 0} 次、注入 ${s.recallInjected || 0} 次、模型引用 ${s.recallCited || 0} 次。`),
          });
        } else if (kind === "memory") {
          const list = scopedPool
            .filter((s) => (s.activeMemories || 0) > 0)
            .sort((a, b) => ((b.lockedMemories || 0) * 3 + (b.activeMemories || 0)) - ((a.lockedMemories || 0) * 3 + (a.activeMemories || 0)));
          openMetricList({
            title: "结构化记忆资产 · 关联会话清单",
            shortTitle: "记忆资产",
            summaryNode: [
              h("span", { key: "l" }, "全局活跃 ", h("b", null, fmtNum(mem.active)), " · ", h("b", { style: { color: "var(--cl-warn)" } }, `🔒${mem.locked || 0}`),
                (mem.autoProtected || 0) > 0 ? ` · 🛡️${mem.autoProtected}` : ""),
              h("span", { key: "r" }, "点选会话查看记忆卡片"),
            ],
            sessions: list.map((s) => ({
              session: s,
              primaryVal: `${s.activeMemories || 0} 条`,
              primaryCol: "var(--cl-ink)",
              primarySub: `🔒${s.lockedMemories || 0}${(s.autoProtectedMemories || 0) ? ` · 🛡️${s.autoProtectedMemories}` : ""}`,
              matchHint: `锁定占比 ${fmtPct(s.activeMemories ? (s.lockedMemories || 0) / s.activeMemories : 0, 0)} · 换页 ${s.appliedPages || 0} 次`,
            })),
          });
        }
      };

      const drillBucket = (b, lbl) => {
        const sids = Array.isArray(b.sids) ? b.sids : [];
        const sidSet = new Set(sids);
        const hitList = sidSet.size > 0
          ? scopedPool.filter((s) => sidSet.has(s.sessionId))
          : ((b.ops || 0) > 0 || (b.rollbacks || 0) > 0
              ? scopedPool.filter((s) => (s.totalSavedTokens || 0) > 0).slice(0, 6)
              : []);
        openMetricList({
          title: `时间桶关联会话 · ${lbl}`,
          shortTitle: `时间桶 ${lbl}`,
          sub: `${tl.unit || "时间桶"} · 合计释放 ${fmtTok((b.pageTok || 0) + (b.pruneTok || 0))}（${b.ops || 0} 次操作）`,
          summaryNode: (b.ops || 0) === 0 && (b.rollbacks || 0) === 0
            ? [h("span", { key: "l" }, "该时间桶无治理活动（空桶保留以维持真实时间轴比例）"), h("b", { key: "r" }, "0 次")]
            : [
                h("span", { key: "l" },
                  "换页 ", h("b", { style: { color: "var(--cl-acc)" } }, fmtTok(b.pageTok)),
                  " · 瘦身 ", h("b", { style: { color: "var(--cl-cyan)" } }, fmtTok(b.pruneTok)),
                  b.rollbacks ? [" · ", h("b", { key: "rb", style: { color: "var(--cl-crit)" } }, `回滚 ${b.rollbacks}`)] : null),
                h("span", { key: "r" }, "点选会话看记忆卡片"),
              ],
          emptyText: `时间桶（${lbl}）内无治理活动，保留空桶以维持真实时间轴比例。`,
          forceList: true,
          timelineNav: {
            filter: "checkpoint", onlyCurrent: !!scopeSid, fromCockpit: true,
            timeRange: b && b.startMs ? { startMs: b.startMs, endMs: b.endMs, label: lbl } : null,
          },
          sessions: hitList.map((s) => ({
            session: s,
            primaryVal: fmtTok(s.totalSavedTokens),
            primaryCol: "var(--cl-acc)",
            primarySub: `换页 ${s.appliedPages || 0} · 瘦身 ${s.prunePasses || 0}`,
            matchHint: `该时段发生治理操作 · 当前压力 ${s.pressureRatio != null ? fmtPct(s.pressureRatio, 0) : "未采样"}`,
          })),
          eventHint: () => h("div", { style: { fontSize: 11, color: "var(--cl-ink2)" } },
            `时间桶 ${lbl}（${tl.unit}）：跨轮换页释放 ${fmtTok(b.pageTok)}，轮内瘦身释放 ${fmtTok(b.pruneTok)}，回滚 ${b.rollbacks || 0} 次。`),
        });
      };

      const drillTrigger = (t) => {
        const lbl = TRIGGER_LABEL[t.key] || t.key;
        const col = TRIGGER_COLOR[t.key] || "var(--cl-acc)";
        const list = scopedPool
          .filter((s) => s.byTrigger && s.byTrigger[t.key] && s.byTrigger[t.key].count > 0)
          .sort((a, b) => (b.byTrigger[t.key].savedTokens || 0) - (a.byTrigger[t.key].savedTokens || 0));
        openMetricList({
          title: `换页触发来源 · ${lbl}`,
          shortTitle: lbl,
          summaryNode: [
            h("span", { key: "l" }, "来源释放 ", h("b", { style: { color: col } }, fmtTok(t.savedTokens))),
            h("span", { key: "r", className: "ck-mono" }, `触发 ${t.count} 次`),
          ],
          timelineNav: { filter: "checkpoint", onlyCurrent: !!scopeSid, fromCockpit: true },
          sessions: list.map((s) => {
            const st = s.byTrigger[t.key];
            return {
              session: s,
              primaryVal: fmtTok(st.savedTokens),
              primaryCol: col,
              primarySub: `触发 ${st.count} 次`,
              matchHint: `总换页 ${s.appliedPages || 0} · 瘦身 ${s.prunePasses || 0} · SNR ${fmtPct(s.snr, 0)}`,
            };
          }),
          eventHint: (s) => {
            const st = (s.byTrigger && s.byTrigger[t.key]) || { count: 0, savedTokens: 0 };
            return h("div", { style: { fontSize: 11, color: "var(--cl-ink2)" } },
              `该会话通过「${lbl}」触发 ${st.count} 次，释放 ${fmtTok(st.savedTokens)} Token。`);
          },
        });
      };

      const drillCriterion = (k, lbl, fails, critical) => {
        const list = fails === 0 ? [] : scopedPool
          .filter((s) => s.criteriaFail && s.criteriaFail[k] > 0)
          .sort((a, b) => (b.criteriaFail[k] || 0) - (a.criteriaFail[k] || 0));
        openMetricList({
          title: `守门判据 · ${lbl}`,
          shortTitle: lbl,
          sub: `gate_events.criteria_json · 时间窗内违规 ${fails} 次`,
          summaryNode: fails === 0
            ? [h("span", { key: "l", style: { color: "var(--cl-ok)" } }, "✓ 该判据在当前窗口内 100% 通过（零违规）"), h("b", { key: "r", style: { color: "var(--cl-ok)" } }, "0 次")]
            : [h("span", { key: "l" }, critical ? h("b", { style: { color: "var(--cl-crit)" } }, "红线判据命中") : "软判据告警", ` · 模式 ${es.gateMode || "act"}`),
               h("b", { key: "r", style: { color: critical ? "var(--cl-crit)" : "var(--cl-warn)" } }, `${fails} 次`)],
          emptyText: "该判据在当前时间窗内零违规，无受影响会话。",
          focusSlot: k === "constitution" ? "constraint" : k === "mustKeep" ? "open_issue" : "",
          forceList: fails === 0,
          timelineNav: { filter: "gate", onlyCurrent: !!scopeSid, fromCockpit: true },
          sessions: list.map((s) => ({
            session: s,
            primaryVal: `${s.criteriaFail[k]} 次`,
            primaryCol: critical ? "var(--cl-crit)" : "var(--cl-warn)",
            primarySub: `总告警 ${s.gateSuboptimal || 0}`,
            matchHint: `通过率 ${fmtPct(s.gatePassRate, 1)} · 守门均耗 ${s.gateAvgMs ? Number(s.gateAvgMs).toFixed(1) + "ms" : "—"}`,
          })),
          eventHint: (s) => h("div", { style: { fontSize: 11, color: "var(--cl-ink2)" } },
            `该会话命中「${lbl}」${(s.criteriaFail && s.criteriaFail[k]) || 0} 次（守门模式 ${es.gateMode || "act"}）。`),
        });
      };

      const drillFunnel = (st) => {
        const list = scopedPool
          .filter((s) => (s.recallChecks || 0) > 0)
          .sort((a, b) => {
            if (st.key === "cited") return (b.recallCited || 0) - (a.recallCited || 0);
            if (st.key === "injected") return (b.recallInjected || 0) - (a.recallInjected || 0);
            if (st.key === "candidates") return (b.recallCandidates || 0) - (a.recallCandidates || 0);
            return (b.recallChecks || 0) - (a.recallChecks || 0);
          });
        openMetricList({
          title: `Push 召回阶段 · ${st.label}`,
          shortTitle: st.label,
          summaryNode: [
            h("span", { key: "l" }, "该阶段计数 ", h("b", null, fmtNum(st.val))),
            h("span", { key: "r", className: "ck-mono" }, `全局引用率 ${fmtPct(rf.citationRate, 1)}`),
          ],
          timelineNav: { filter: "recall", onlyCurrent: !!scopeSid, fromCockpit: true },
          sessions: list.map((s) => ({
            session: s,
            primaryVal: st.key === "cited" ? `${s.recallCited || 0} 次` : st.key === "injected" ? `${s.recallInjected || 0} 次` : st.key === "candidates" ? `${s.recallCandidates || 0} 次` : `${s.recallChecks || 0} 次`,
            primaryCol: s.recallCiteRate != null && s.recallCiteRate < 0.65 ? "var(--cl-warn)" : "var(--cl-cyan)",
            primarySub: `引用率 ${fmtPct(s.recallCiteRate, 0)}`,
            matchHint: `检 ${s.recallChecks || 0} → 注 ${s.recallInjected || 0} → 采 ${s.recallCited || 0}`,
          })),
          eventHint: (s) => h("div", { style: { fontSize: 11, color: "var(--cl-ink2)" } },
            `阶段「${st.label}」：检查 ${s.recallChecks || 0} · 注入 ${s.recallInjected || 0} · 模型引用 ${s.recallCited || 0}。`),
        });
      };

      const drillSlot = (m) => {
        const lbl = SLOT_LABEL[m.key] || m.key;
        const col = SLOT_COLOR[m.key] || "var(--cl-acc)";
        const tot = (m.locked || 0) + (m.llm || 0) + (m.other || 0);
        const list = scopedPool
          .filter((s) => s.slotCounts && s.slotCounts[m.key] && s.slotCounts[m.key].total > 0)
          .sort((a, b) => ((b.slotCounts[m.key].locked || 0) * 2 + (b.slotCounts[m.key].total || 0)) - ((a.slotCounts[m.key].locked || 0) * 2 + (a.slotCounts[m.key].total || 0)));
        openMetricList({
          title: `记忆槽位 · ${lbl}`,
          shortTitle: `槽位·${lbl}`,
          sub: `全局汇总 ${tot} 条（🔒锁定 ${m.locked || 0}）· 点选会话直接查看该槽位记忆卡片`,
          summaryNode: [
            h("span", { key: "l" }, h("i", { className: "ck-dot", style: { background: col, marginRight: 4 } }), `${lbl} 合计 `, h("b", null, tot), " 条"),
            h("span", { key: "r", className: "ck-mono" }, h("b", { style: { color: "var(--cl-warn)" } }, `🔒${m.locked || 0}`), ` · LLM ${m.llm || 0}`),
          ],
          focusSlot: m.key,
          emptyText: "当前槽位下暂无归属于单一会话的条目（可能全部为跨会话共享记忆）。",
          sessions: list.map((s) => {
            const sc = s.slotCounts[m.key];
            return {
              session: s,
              primaryVal: `${sc.total} 条`,
              primaryCol: col,
              primarySub: `🔒${sc.locked || 0}${sc.autoProtected ? ` · 🛡️${sc.autoProtected}` : ""}`,
              matchHint: `会话共 ${s.activeMemories || 0} 条活跃记忆（总锁定 ${s.lockedMemories || 0}）`,
            };
          }),
        });
      };

      const toggleSort = (k) => {
        if (sortKey === k) setSortDir((d) => (d === "desc" ? "asc" : "desc"));
        else { setSortKey(k); setSortDir("desc"); }
        setSessPage(1);
      };

      // 全局会话表快筛 + 搜索 + 轮询安全保页（后台 10s 刷新不重置当前页）
      const isSessWarn = (s) => {
        const ratio = s.pressureRatio != null ? Number(s.pressureRatio) : null;
        return (ratio != null && ratio >= (es.pressureCeiling || 0.42))
          || (s.snr != null && Number(s.snr) < (es.snrThreshold || 0.35))
          || !!s.shouldTrigger;
      };
      const sessCounts = {
        all: sortedSessions.length,
        live: sortedSessions.filter((s) => !!(s.live || s.stateKind === "live")).length,
        warn: sortedSessions.filter(isSessWarn).length,
        snapshot: sortedSessions.filter((s) => !(s.live || s.stateKind === "live") && s.stateKind === "snapshot").length,
        unsampled: sortedSessions.filter((s) => !(s.live || s.stateKind === "live") && s.stateKind !== "snapshot").length,
      };
      const sessQNorm = sessQuery.trim().toLowerCase();
      const filteredSessions = sortedSessions.filter((s) => {
        const isLive = !!(s.live || s.stateKind === "live");
        const isSnap = !isLive && s.stateKind === "snapshot";
        if (sessFilter === "live" && !isLive) return false;
        if (sessFilter === "warn" && !isSessWarn(s)) return false;
        if (sessFilter === "snapshot" && !isSnap) return false;
        if (sessFilter === "unsampled" && (isLive || isSnap)) return false;
        if (!sessQNorm) return true;
        return String(s.title || "").toLowerCase().includes(sessQNorm)
          || String(s.sessionId || "").toLowerCase().includes(sessQNorm)
          || String(s.model || "").toLowerCase().includes(sessQNorm);
      });
      const sessTotalPages = Math.max(1, Math.ceil(filteredSessions.length / Math.max(1, sessPageSize)));
      const safeSessPage = Math.max(1, Math.min(sessPage, sessTotalPages));
      const pagedSessions = filteredSessions.slice((safeSessPage - 1) * sessPageSize, safeSessPage * sessPageSize);

      return h("div", { className: "ck-inner" },
        // 第 0 层：控制带（单会话聚焦收敛为轻量内联胶囊）
        h("div", { className: "ck-ctrl" },
          h("div", { className: "ck-seg" },
            ["24h", "7d", "30d", "all"].map((r) =>
              h("button", { key: r, className: range === r ? "on" : "", onClick: () => setRange(r) }, r === "all" ? "全部" : r))),
          data.retentionNote ? h("span", { className: "clv2-pill warn" }, "ℹ " + data.retentionNote) : null,
          scopeSid ? h("span", { className: "ck-scope-chip", title: "当前驾驶舱已按此单会话过滤全部图表" },
            h("span", null, "聚焦：", h("b", null, focusedSess ? shortTitle(focusedSess, 14) : shortSid(scopeSid))),
            h("button", { onClick: () => onSelectSid(""), title: "恢复全局全部会话" }, "×")) : null,
          h("span", { className: "ck-sep" }),
          h("div", { className: "ck-status" },
            h("span", { className: "clv2-pill ck-pill-click " + (es.pluginGate === "on" ? "ok" : "crit"), onClick: () => onNavigate("settings") },
              h("span", { className: "clv2-dot", style: { background: es.pluginGate === "on" ? "var(--cl-ok)" : "var(--cl-crit)" } }),
              "总闸 " + String(es.pluginGate || "off").toUpperCase()),
            h("span", { className: "clv2-pill ck-pill-click " + (es.triggerEnabled ? "acc" : ""), onClick: () => onNavigate("settings") },
              es.triggerEnabled ? (es.triggerMode === "snr" ? "SNR 换页" : "轮次换页") : "换页已关"),
            h("span", { className: "clv2-pill ck-pill-click", style: es.prunerEnabled ? { color: "var(--cl-cyan)", borderColor: "color-mix(in srgb, var(--cl-cyan) 40%, transparent)" } : undefined, onClick: () => onNavigate("settings") },
              "轮内瘦身 " + (es.prunerEnabled ? "ON" : "OFF")),
            h("span", { className: "clv2-pill ck-pill-click " + (es.recallEnabled ? "ok" : ""), onClick: () => onNavigate("settings") },
              "Push 召回 " + (es.recallEnabled ? "ON" : "OFF")),
            h("span", { className: "clv2-pill ck-pill-click " + (gl.timeouts > 0 ? "crit" : es.gateMode === "off" ? "" : "ok"), onClick: () => onNavigate("settings") },
              "守门 " + String(es.gateMode || "act").toUpperCase())),
          h("div", { className: "ck-ctrl-r" },
            h("span", { className: "clv2-muted ck-mono" }, `聚合 ${Number(data.apiLatencyMs || 0).toFixed(1)}ms`),
            h("button", { className: "clv2-btn sm", onClick: exportSnapshot, title: "导出当前时间窗驾驶舱 JSON 观测快照" }, "⬇ 导出快照"),
            h("button", { className: "clv2-btn sm", onClick: () => load(true) }, "↻ 刷新"))),

        // 第 1 层：去重融合「顶部核心脉搏带」（Tier-1 21px 大号高对比数字 + 引擎自观测合二为一，省 ~110px 首屏）
        h("div", { className: "ck-pulse-strip" },
          h("div", { className: "ck-pulse-kpis" },
            // KPI 1：净释放 Token
            h("div", {
              className: "ck-pulse-cell",
              onClick: () => drillKpi("saved"),
              title: `点击打开侧边抽屉查看净释放关联会话清单`
                + ((ck.distillOverheadEst || 0) > 0
                  ? ` | 扣${(ck.realUsagePages || 0) > 0 ? "实测" : "估耗"} ${fmtTok(ck.distillOverheadEst)} → 净 ${fmtTok(ck.netAfterDistillTokens)}`
                    + (ck.avgBreakEvenSteps != null ? ` · 回本 ${ck.avgBreakEvenSteps} 步` : "")
                    + ` · KV 前缀重建折损 ~${fmtTok(ck.kvCachePenaltyEst || 0)} · 3 步净省 ${fmtTok(ck.netSaved3Steps || 0)}`
                  : ""),
            },
              h("div", { className: "ck-pulse-hd" },
                h("span", { className: "ck-pulse-k" }, "净释放 Token"),
                h("span", { className: "ck-pulse-tag acc ck-mono" }, ck.avgCompressRatio != null ? ("省 " + fmtPct(ck.avgCompressRatio, 0)) : "待触发")),
              h("div", { className: "ck-pulse-main" },
                h("span", { className: "ck-pulse-v ck-mono", style: { color: totalSaved > 0 ? "var(--cl-acc)" : "var(--cl-ink3)" } }, fmtTok(totalSaved)),
                h("span", { className: "ck-pulse-sub ck-mono", style: { color: (ck.rolledBack || 0) > 2 ? "var(--cl-crit)" : "var(--cl-ok)" } },
                  `${ck.appliedPages || 0}页${(ck.deltaPages || 0) ? `(${ck.deltaPages}Δ)` : ""}·${ck.prunePasses || 0}瘦${ck.rolledBack ? `·${ck.rolledBack}退` : ""}`))),

            // KPI 2：主会话压力峰值
            h("div", {
              className: "ck-pulse-cell" + ((ls.maxPressureRatio || 0) >= 0.50 ? " alert" : (ls.warnCount || 0) > 0 ? " warn-bd" : ""),
              onClick: () => drillKpi("live"),
              title: "点击打开侧边抽屉，按窗口压力与风险排序查看主会话清单",
            },
              h("div", { className: "ck-pulse-hd" },
                h("span", { className: "ck-pulse-k" }, "主会话压力峰值"),
                h("span", { className: "ck-pulse-tag " + ((ls.maxPressureRatio || 0) >= 0.50 ? "crit" : (ls.warnCount || 0) > 0 ? "warn" : "ok") },
                  (ls.warnCount || 0) > 0 ? `${ls.warnCount} 预警` : "健康")),
              h("div", { className: "ck-pulse-main" },
                h("span", {
                  className: "ck-pulse-v ck-mono",
                  style: { color: (ls.maxPressureRatio || 0) >= 0.50 ? "var(--cl-crit)" : (ls.maxPressureRatio || 0) >= (es.pressureCeiling || 0.42) ? "var(--cl-warn)" : "var(--cl-ok)" },
                }, fmtPct(ls.maxPressureRatio || 0, 0)),
                h("span", { className: "ck-pulse-sub ck-mono" }, `实时${ls.liveCount || 0}·快照${ls.snapCount || 0}/${ls.totalSessions || 0}`))),

            // KPI 3：守门通过率
            h("div", {
              className: "ck-pulse-cell" + (((gs.passRate != null && gs.passRate < 0.92) || (gs.timeouts || 0) > 0) ? " alert" : ""),
              onClick: () => drillKpi("gate"),
              title: "点击打开侧边抽屉，查看守门告警与受影响会话清单",
            },
              h("div", { className: "ck-pulse-hd" },
                h("span", { className: "ck-pulse-k" }, "守门通过率"),
                h("span", { className: "ck-pulse-tag ck-mono " + ((gs.timeouts || 0) > 0 ? "crit" : "ok") }, `均 ${Number(gs.avgMs || 0).toFixed(1)}ms`)),
              h("div", { className: "ck-pulse-main" },
                h("span", {
                  className: "ck-pulse-v ck-mono",
                  style: { color: ((gs.passRate != null && gs.passRate < 0.92) || (gs.timeouts || 0) > 0) ? "var(--cl-crit)" : gs.passRate != null ? "var(--cl-ok)" : "var(--cl-ink3)" },
                }, fmtPct(gs.passRate, 1)),
                h("span", { className: "ck-pulse-sub ck-mono" }, `告警${fmtNum(gs.suboptimal)}·超时${gs.timeouts || 0}`))),

            // KPI 4：Push 召回引用
            h("div", {
              className: "ck-pulse-cell" + (rf.citationRate != null && rf.citationRate < 0.65 ? " warn-bd" : ""),
              onClick: () => drillKpi("recall"),
              title: "点击打开侧边抽屉，查看 Push 召回关联会话清单",
            },
              h("div", { className: "ck-pulse-hd" },
                h("span", { className: "ck-pulse-k" }, "Push 召回引用"),
                h("span", { className: "ck-pulse-tag ck-mono" }, `均 ${rf.avgInjectedTokens || 0} tok`)),
              h("div", { className: "ck-pulse-main" },
                h("span", {
                  className: "ck-pulse-v ck-mono",
                  style: { color: rf.citationRate == null ? "var(--cl-ink3)" : rf.citationRate < 0.65 ? "var(--cl-warn)" : "var(--cl-cyan)" },
                }, fmtPct(rf.citationRate, 1)),
                h("span", { className: "ck-pulse-sub ck-mono" }, `注${rf.injected || 0}/${rf.checks || 0}·采${rf.cited || 0}`))),

            // KPI 5：结构化记忆资产
            h("div", {
              className: "ck-pulse-cell",
              onClick: () => drillKpi("memory"),
              title: `点击打开侧边抽屉查看记忆资产关联会话清单与记忆卡片（🔒人工锁定 ${mem.locked || 0} + 🛡️自动保护 ${mem.autoProtected || 0}）`,
            },
              h("div", { className: "ck-pulse-hd" },
                h("span", { className: "ck-pulse-k" }, "记忆资产"),
                h("span", { className: "ck-pulse-tag " + ((mem.protectedTotal || 0) > 0 ? "acc" : "warn") + " ck-mono" },
                  "🛡️ " + fmtPct(mem.protectedRatio != null ? mem.protectedRatio : (mem.lockRatio || 0), 0))),
              h("div", { className: "ck-pulse-main" },
                h("span", { className: "ck-pulse-v ck-mono", style: { color: "var(--cl-ink)" } },
                  fmtNum(mem.active), h("small", null, `🔒${mem.locked || 0}`)),
                h("span", { className: "ck-pulse-sub ck-mono" }, `共享${mem.shared || 0}·修${mem.curationTotal || 0}`)))),

          // 右侧引擎自观测紧凑组（同层置顶于双主图上方，不另起一行）
          h("div", { className: "ck-pulse-obs" },
            h("div", { className: "ck-pulse-obs-col", title: `LLM 蒸馏 P50/P95 · 瘦身 ${obs.pruneAvgMs || 0}ms · 召回 ${obs.recallAvgMs || 0}ms · 守门 ${obs.gateAvgMs || 0}ms` },
              h("span", { className: "ck-pulse-obs-k" }, "蒸馏 P50/P95"),
              h("span", { className: "ck-pulse-obs-v ck-mono", style: { color: (obs.llmP95 || 0) > 8000 ? "var(--cl-crit)" : "var(--cl-ink)" } },
                obs.llmP50 ? `${(obs.llmP50 / 1000).toFixed(1)}s/${(obs.llmP95 / 1000).toFixed(1)}s` : "—")),
            h("div", {
              className: "ck-pulse-obs-col",
              title: `SQLite ledger.db 体积 · 滚动表水位: gate ${fmtNum(obs.gateRows)}/${fmtNum(obs.gateCap)} · recall ${fmtNum(obs.recallRows)}/${fmtNum(obs.recallCap)} · cur ${fmtNum(obs.curationRows)}/${fmtNum(obs.curationCap)}`,
            },
              h("span", { className: "ck-pulse-obs-k" }, "SQLite · 水位"),
              h("span", {
                className: "ck-pulse-obs-v ck-mono",
                style: { color: ((obs.gateRows || 0) / Math.max(1, obs.gateCap || 5000)) > 0.9 ? "var(--cl-warn)" : "var(--cl-ink2)" },
              },
                `${(obs.dbBytes || 0) >= 1048576 ? ((obs.dbBytes / 1048576).toFixed(1) + "M") : (Math.round((obs.dbBytes || 0) / 1024) + "K")} · ${Math.round(((obs.gateRows || 0) / Math.max(1, obs.gateCap || 5000)) * 100)}%`)),
            base && (base.liveDrift || base.liveQa) ? h("div", {
              className: "ck-pulse-obs-col",
              title: base.liveDrift
                ? `真网连续蒸馏端到端实测 (${base.liveDrift.model || "live"})：通过 ${base.liveDrift.deltaPass} · 漂移率 DR ${base.liveDrift.deltaDriftPct}% · 扣蒸馏总净省 ${base.liveDrift.netSaveInclDistillPct}%`
                : `真网三臂问答实测 (${base.liveQa.mode})：CL ${base.liveQa.clPass} vs 通用摘要 ${base.liveQa.officialPass || "-"} · Prompt 省 ${base.liveQa.promptSavePct}%`,
            },
              h("span", { className: "ck-pulse-obs-k" }, "真网基线"),
              h("span", { className: "ck-pulse-obs-v ck-mono", style: { color: "var(--cl-ok)" } },
                base.liveDrift ? `净省 ${base.liveDrift.netSaveInclDistillPct}%` : `省 ${base.liveQa.promptSavePct}%`)) : null,
            h("button", { className: "clv2-btn sm", disabled: pruning, onClick: pruneDb, title: "清理 7 天前守门与召回过期日志" }, pruning ? "清理中…" : "清理日志"))),

        // 第 2 层：实时风险象限 + 真实时间桶趋势（双主图动态像素宽铺满）
        h("div", { className: "ck-row-main" },
          h("div", { className: "ck-card" },
            h("div", { className: "ck-card-hd" },
              h("div", { className: "ck-card-l" },
                h("div", { className: "ck-card-t" },
                  "主会话风险象限（窗口占比 × SNR）",
                  h("span", { className: "clv2-pill ck-mono", style: { fontWeight: 500 } },
                    `已绘 ${radarPlottedN}（实时 ${radarLiveN} · 快照 ${radarSnapN}）${radarColdN ? ` · 未采 ${radarColdN}` : ""}`)),
                h("div", { className: "ck-card-d" }, "点击气泡或安全区簇打开右侧速览抽屉；实心=实时 · 虚线环=重启前快照")),
              h("div", { style: { display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" } },
                h("div", { className: "ck-seg", title: "切换自适应焦距轴（0–60%）或全轴（0–100%）" },
                  h("button", { className: radarScaleMode === "auto" ? "on" : "", onClick: () => setRadarScaleMode("auto") }, "聚焦轴"),
                  h("button", { className: radarScaleMode === "full" ? "on" : "", onClick: () => setRadarScaleMode("full") }, "全轴100%")),
                h("div", { className: "ck-seg", title: "切换风险优先智能标签或全显短标题" },
                  h("button", { className: radarLabelMode === "smart" ? "on" : "", onClick: () => setRadarLabelMode("smart") }, "智能标签"),
                  h("button", { className: radarLabelMode === "all" ? "on" : "", onClick: () => setRadarLabelMode("all") }, "全显")))),
            h("div", { className: "ck-svg-wrap", ref: radarRef },
              h(RadarChartSvg, {
                sessions: sortedSessions, widthPx: radarW, scopeSid, inspectSid,
                snrThreshold: es.snrThreshold, pressureCeiling: es.pressureCeiling,
                scaleMode: radarScaleMode, labelMode: radarLabelMode,
                onHover: (e, s) => {
                  const nb = s.noiseBreakdown || {};
                  const isLive = s.live || s.stateKind === "live";
                  setTip({
                    x: Math.max(8, Math.min((typeof window !== "undefined" ? window.innerWidth : 1200) - 295, e.clientX + 14)),
                    y: Math.max(8, Math.min((typeof window !== "undefined" ? window.innerHeight : 800) - 180, e.clientY + 14)),
                    title: s.title || shortSid(s.sessionId),
                    badge: isLive ? "● 实时" : ("◐ 快照 · " + fmtAgo(s.sampledAt)),
                    rows: [
                      ["窗口占用", `${fmtTok(s.pressureTokens)} / ${fmtTok(s.contextWindow)} (${fmtPct(s.pressureRatio, 1)})`],
                      ["可折叠 SNR", s.snr != null ? `${fmtPct(s.snr, 1)}（${SNR_REASON_LABEL[s.snrReason] || s.snrReason || "—"}）` : "—"],
                      ["噪声拆解", s.noiseBreakdown ? `工具 ${fmtTok(nb.tool)} · 宿主 ${fmtTok(nb.host)} · 重复 ${fmtTok(nb.dup)}` : "—"],
                      ["累计净释放", fmtTok(s.totalSavedTokens)],
                    ],
                    hint: "点击气泡：右侧滑出会话速览抽屉（全局不动）",
                  });
                },
                onHoverCluster: (e, members) => {
                  setTip({
                    x: Math.max(8, Math.min((typeof window !== "undefined" ? window.innerWidth : 1200) - 295, e.clientX + 14)),
                    y: Math.max(8, Math.min((typeof window !== "undefined" ? window.innerHeight : 800) - 180, e.clientY + 14)),
                    title: "安全区聚合簇",
                    badge: `${members.length} 个健康会话`,
                    rows: members.slice(0, 6).map((m) => [shortTitle(m, 12), `${fmtPct(m.pressureRatio, 0)} · SNR ${fmtPct(m.snr, 0)}`]),
                    hint: "点击簇气泡：在右侧抽屉逐条挑选查看",
                  });
                },
                onMove: moveTip,
                onLeave: () => setTip(null),
                onPick: openInspector,
                onPickCluster: openCluster,
              }))),

          h("div", { className: "ck-card ck-tl-card", ref: tlCardRef },
            h("div", { className: "ck-card-hd" },
              h("div", { className: "ck-card-l" },
                h("div", { className: "ck-card-t" }, "治理吞吐与 Token 节省趋势（真实时间桶）"),
                h("div", { className: "ck-card-d" }, "堆叠柱=释放 Token（左轴），折线=执行次数（右轴），红三角=回滚")),
              h("div", { style: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" } },
                h("div", { className: "ck-leg" },
                  h("span", { className: "ck-leg-i" }, h("i", { className: "ck-sw", style: { background: "var(--cl-acc)" } }), "换页"),
                  h("span", { className: "ck-leg-i" }, h("i", { className: "ck-sw", style: { background: "var(--cl-cyan)" } }), "瘦身"),
                  h("span", { className: "ck-leg-i" }, h("i", { className: "ck-sw", style: { background: "var(--cl-warn)", height: 3 } }), "次数"),
                  h("span", { className: "ck-leg-i" }, h("i", { className: "ck-sw", style: { background: "var(--cl-crit)" } }), "回滚")),
                Array.isArray(tl.options) && tl.options.length > 1
                  ? h("div", { className: "ck-seg", title: "切换时间桶粒度（细粒度自动开启固定双 Y 轴横向滚动）" },
                      tl.options.map((opt) => h("button", {
                        key: opt.id,
                        className: (tl.granularity || activeGran) === opt.id ? "on" : "",
                        onClick: () => setActiveGran(opt.id),
                      }, opt.label)))
                  : null)),
            h("div", { className: "ck-svg-wrap", ref: tlRef },
              h(TimelineChartSvg, {
                timeline: tl, range, widthPx: tlW, cardRef: tlCardRef, barRef: tlBarRef, thumbRef: tlThumbRef,
                onHover: (e, b, lbl) => {
                  setTip({
                    x: Math.max(8, Math.min((typeof window !== "undefined" ? window.innerWidth : 1200) - 295, e.clientX + 14)),
                    y: Math.max(8, Math.min((typeof window !== "undefined" ? window.innerHeight : 800) - 180, e.clientY + 14)),
                    title: "时间桶 " + lbl,
                    badge: `${b.ops || 0} 次`,
                    rows: [
                      ["跨轮换页释放", fmtTok(b.pageTok)],
                      ["轮内瘦身释放", fmtTok(b.pruneTok)],
                      ["守门通过率", b.gateRate == null ? "无活动" : fmtPct(b.gateRate, 1)],
                      ["回滚事件", String(b.rollbacks || 0)],
                    ],
                    hint: "点击柱体：抽屉查看该时段关联会话清单",
                  });
                },
                onMove: moveTip,
                onLeave: () => setTip(null),
                onClickBucket: drillBucket,
              })),
            h("div", { className: "ck-tl-bar", ref: tlBarRef, title: "拖动滑块或点击轨道快速切换时段" },
              h("div", { className: "ck-tl-thumb", ref: tlThumbRef })))),

        // 第 3 层：纯粹归因诊断矩阵（默认 4 卡同一层铺开，屏幕变窄 <1160px 分化为 2×2 双栏）
        h("div", { className: "ck-row-diag" },
          // 3A：换页触发来源 & 压缩归因（即使 0 触发仍保持上主图 + 下归因同构，右侧/底部完整展示防抖跳过归因）
          h("div", { className: "ck-card ck-diag-card" },
            h("div", { className: "ck-card-hd" },
              h("div", { className: "ck-card-t" },
                "3A · 换页触发 & 归因",
                h("span", { className: "ck-diag-info", title: "全量触发源双维对比（释放 Token × 触发次数），点击任意行先看关联会话清单再查会话记忆卡片" }, "i")),
              h("div", { className: "ck-seg" },
                h("button", { className: trigMetric === "saved" ? "on" : "", onClick: () => setTrigMetric("saved") }, "Token"),
                h("button", { className: trigMetric === "count" ? "on" : "", onClick: () => setTrigMetric("count") }, "次数"))),
            h("div", { className: "ck-split" },
              triggers.length === 0
                ? h("div", { className: "ck-hbar-list", style: { justifyContent: "center", alignItems: "center", color: "var(--cl-ink3)", fontSize: 11, padding: "8px 4px", textAlign: "center" } },
                    "当前时间窗暂无换页/瘦身触发记录")
                : h("div", { className: "ck-hbar-list" },
                    [...triggers].sort((a, b) => trigMetric === "count" ? (b.count - a.count) : (b.savedTokens - a.savedTokens)).map((t) => {
                      const pct = trigMetric === "count" ? (t.count / totTrigCnt) : (t.savedTokens / totTrigSav);
                      const col = TRIGGER_COLOR[t.key] || "var(--cl-acc)";
                      return h("div", {
                        key: t.key, className: "ck-hbar-row",
                        title: `${TRIGGER_LABEL[t.key] || t.key}：释放 ${fmtTok(t.savedTokens)} · 触发 ${t.count} 次（点击查看关联会话）`,
                        onClick: () => drillTrigger(t),
                      },
                        h("span", { className: "ck-hbar-lbl" }, h("i", { className: "ck-sw", style: { background: col } }), TRIGGER_LABEL[t.key] || t.key),
                        h("div", { className: "ck-hbar-trk" }, h("div", { className: "ck-hbar-fill", style: { width: (pct * 100).toFixed(1) + "%", background: col } })),
                        h("span", { className: "ck-hbar-val ck-mono" },
                          trigMetric === "count"
                            ? [h("b", { key: "v" }, `${t.count}次`), ` · ${fmtTok(t.savedTokens)}`]
                            : [h("b", { key: "v" }, fmtTok(t.savedTokens)), ` · ${t.count}次`]));
                    })),
              h("div", { className: "ck-mini" },
                    h("div", null,
                      h("div", { className: "ck-mini-t" }, h("span", null, "执行模式占比"), h("span", { className: "ck-mono" }, `${dModes.reduce((a, b) => a + b.count, 0)} 次`)),
                      h("div", { className: "ck-segbar", style: { margin: "4px 0" } },
                        dModes.map((m) => {
                          const meta = DISTILL_MODE_META[m.key] || { label: m.key, color: "var(--cl-ink3)" };
                          return h("span", { key: m.key, title: `${meta.label}: ${m.count}`, style: { width: ((m.count / totDModes) * 100).toFixed(1) + "%", background: meta.color } });
                        })),
                      h("div", { className: "ck-stack-leg" },
                        dModes.map((m) => {
                          const meta = DISTILL_MODE_META[m.key] || { label: m.key, color: "var(--cl-ink3)" };
                          return h("span", { key: m.key }, h("i", { className: "ck-sw", style: { background: meta.color, marginRight: 3 } }), meta.label + " ", h("b", { className: "ck-mono" }, m.count));
                        }))),
                    h("div", null,
                      h("div", { className: "ck-mini-t" }, h("span", null, "防抖跳过归因"), h("span", { className: "ck-mono" }, `${ck.skipped || 0} 次`)),
                      h("div", { className: "ck-reason-list" },
                        skipReasons.length === 0
                          ? h("span", { className: "clv2-muted", style: { fontSize: 10.5 } }, "无跳过记录")
                          : skipReasons.slice(0, 4).map((r) => {
                              const pct = r.count / totSkip;
                              return h("div", { key: r.key, className: "ck-reason-row" },
                                h("span", { className: "ck-reason-lbl", title: SKIP_REASON_LABEL[r.key] || r.key }, SKIP_REASON_LABEL[r.key] || r.key),
                                h("div", { className: "ck-reason-trk" }, h("i", { style: { width: (pct * 100).toFixed(0) + "%" } })),
                                h("span", { className: "ck-reason-num ck-mono" }, h("b", null, r.count), ` (${fmtPct(pct, 0)})`));
                            }))),
                    h("div", { className: "ck-mini-ft" },
                      (() => {
                        const sb = data.snrBeforeStats;
                        const sbCnt = (sb && sb.count) || 0;
                        return h("div", { className: "ck-kv" },
                          h("span", null, "换页前 SNR 体检"),
                          sbCnt > 0
                            ? h("span", { className: "ck-mono" }, "均 ", h("b", null, fmtPct(sb.avg, 0)), " · 高SNR折 ",
                                h("b", { style: { color: (sb.highSnrFolds || 0) > 2 ? "var(--cl-warn)" : "var(--cl-ok)" } }, sb.highSnrFolds || 0))
                            : h("b", { className: "ck-mono" }, `${(ck.appliedPages || 0) + (ck.prunePasses || 0)} 生效 / ${ck.rolledBack || 0} 回滚`));
                      })())))),

          // 3B：守门 6 判据归因 & 50ms 红线
          (() => {
            const redCrit = CRITERIA_META.filter(([k]) => k === "constitution" || k === "mustKeep");
            const softCrit = CRITERIA_META.filter(([k]) => k !== "constitution" && k !== "mustKeep");
            const redFails = redCrit.reduce((acc, [k]) => acc + (Number(cf[k]) || 0), 0);
            const maxSoft = Math.max(1, ...softCrit.map(([k]) => Number(cf[k]) || 0));
            return h("div", { className: "ck-card ck-diag-card" },
              h("div", { className: "ck-card-hd" },
                h("div", { className: "ck-card-t" },
                  "3B · 守门 6 判据 & 50ms",
                  h("span", { className: "ck-diag-info", title: "红线区（①锁定约束 / ⑥未结必保留）零容忍，软判据区按水平条直观对比量级；点击任意判据先看受影响会话" }, "i")),
                h("span", { className: "clv2-pill ck-mono " + (redFails > 0 || gl.timeouts > 0 ? "crit" : "ok"), style: { padding: "1px 6px", fontSize: 10 } },
                  redFails > 0 ? `红线 ${redFails}` : gl.timeouts > 0 ? `超时 ${gl.timeouts}` : "✓ 零违规")),
              h("div", { className: "ck-split" },
                h("div", { className: "ck-crit-groups" },
                  h("div", { className: "ck-crit-tag red" }, "红线判据（零容忍）"),
                  redCrit.map(([k, lbl]) => {
                    const fails = Number(cf[k]) || 0;
                    const hit = fails > 0;
                    const w = hit ? Math.max(12, (fails / maxCritFail) * 100) : 0;
                    return h("div", {
                      key: k, className: "ck-crit-row" + (hit ? " red-hit" : ""),
                      title: `点击查看命中「${lbl}」的关联会话清单`,
                      onClick: () => drillCriterion(k, lbl, fails, true),
                    },
                      h("span", { className: "ck-hbar-lbl", style: hit ? { color: "var(--cl-crit)", fontWeight: 600 } : undefined }, lbl),
                      h("div", { className: "ck-hbar-trk" }, h("div", { className: "ck-hbar-fill", style: { width: w.toFixed(0) + "%", background: "var(--cl-crit)" } })),
                      h("span", { className: "ck-crit-num ck-mono", style: { color: hit ? "var(--cl-crit)" : "var(--cl-ok)" } }, hit ? `${fails} 次` : "✓ 0"));
                  }),
                  h("div", { className: "ck-crit-tag" }, "软判据（预算与焦点）"),
                  softCrit.map(([k, lbl]) => {
                    const fails = Number(cf[k]) || 0;
                    const w = fails ? Math.max(6, (fails / maxSoft) * 100) : 0;
                    return h("div", {
                      key: k, className: "ck-crit-row",
                      title: `点击查看命中「${lbl}」的关联会话清单`,
                      onClick: () => drillCriterion(k, lbl, fails, false),
                    },
                      h("span", { className: "ck-hbar-lbl" }, lbl),
                      h("div", { className: "ck-hbar-trk" }, h("div", { className: "ck-hbar-fill", style: { width: w.toFixed(0) + "%", background: "var(--cl-warn)" } })),
                      h("span", { className: "ck-crit-num ck-mono", style: { color: fails > 0 ? "var(--cl-warn)" : "var(--cl-ok)" } }, fails > 0 ? `${fails} 次` : "✓ 0"));
                  })),
                h("div", { className: "ck-mini" },
                  h("div", null,
                    h("div", { className: "ck-mini-t" }, h("span", null, "耗时红线监测"), h("span", { className: "ck-mono", style: { color: "var(--cl-crit)" } }, "硬限 50ms")),
                    h("div", { className: "ck-lat-hero" },
                      h("span", { className: "ck-lat-hi" }, h("span", { className: "ck-lat-hk" }, "P50"), h("b", { className: "ck-lat-hv ck-mono", style: { color: "var(--cl-ok)" } }, `${gl.p50}ms`)),
                      h("span", { className: "ck-lat-hi" }, h("span", { className: "ck-lat-hk" }, "P95"), h("b", { className: "ck-lat-hv ck-mono", style: { color: gl.p95 > 40 ? "var(--cl-warn)" : "var(--cl-ink)" } }, `${gl.p95}ms`)),
                      h("span", { className: "ck-lat-hi" }, h("span", { className: "ck-lat-hk" }, "Max"), h("b", { className: "ck-lat-hv ck-mono", style: { color: gl.max > 50 ? "var(--cl-crit)" : "var(--cl-ink2)" } }, `${gl.max}ms`))),
                    h("div", { className: "ck-lat-gauge", title: `P50=${gl.p50}ms · P95=${gl.p95}ms · Max=${gl.max}ms · 50ms 硬红线` },
                      h("div", { className: "ck-lat-zones" },
                        h("span", { className: "ck-lat-z-ok", style: { width: latPct(25) + "%" } }),
                        h("span", { className: "ck-lat-z-warn", style: { width: (latPct(40) - latPct(25)) + "%" } }),
                        h("span", { className: "ck-lat-z-crit", style: { width: (latPct(50) - latPct(40)) + "%" } }),
                        h("span", { className: "ck-lat-z-over" })),
                      h("div", { className: "ck-lat-fill", style: { width: latPct(gl.p95) + "%", background: gl.p95 > 40 ? "var(--cl-warn)" : "var(--cl-acc)" } }),
                      h("div", { className: "ck-lat-p50", style: { left: latPct(gl.p50) + "%", background: "var(--cl-ok)" } }),
                      h("div", { className: "ck-lat-p95", style: { left: latPct(gl.p95) + "%", background: "var(--cl-warn)" } }),
                      h("div", { className: "ck-lat-max", style: { left: latPct(gl.max) + "%", background: gl.max > 50 ? "var(--cl-crit)" : "var(--cl-ink2)" } }),
                      h("div", { className: "ck-lat-cap", style: { left: latPct(50) + "%" } }))),
                  h("div", { className: "ck-mini-ft" },
                    h("div", { className: "ck-kv" }, h("span", null, "Fail-open 超时"), h("b", { className: "ck-mono", style: { color: gl.timeouts > 0 ? "var(--cl-crit)" : "var(--cl-ok)" } }, `${gl.timeouts} 次`)),
                    h("div", { className: "ck-kv" }, h("span", null, "守门策略档位"), h("b", { className: "ck-mono" }, es.gateMode || "act")),
                    base && base.csrPct != null ? h("div", { className: "ck-kv" }, h("span", null, "CSR 约束存活基线"), h("b", { className: "ck-mono", style: { color: "var(--cl-ok)" } }, base.csrPct + "%")) : null))));
          })(),

          // 3C：Push 召回转化漏斗 & 未注入归因
          (() => {
            const injRate = funnelStages[0].val ? (funnelStages[2].val / funnelStages[0].val) : 0;
            const totalRecSkip = recSkips.reduce((a, b) => a + b.count, 0);
            let minStepRate = 2, botIdx = -1;
            for (let i = 1; i < funnelStages.length; i++) {
              const r = funnelStages[i - 1].val ? funnelStages[i].val / funnelStages[i - 1].val : 1;
              if (r < minStepRate) { minStepRate = r; botIdx = i; }
            }
            return h("div", { className: "ck-card ck-diag-card" },
              h("div", { className: "ck-card-hd" },
                h("div", { className: "ck-card-t" },
                  "3C · Push 召回漏斗",
                  h("span", { className: "ck-diag-info", title: "上方 4 步留存漏斗自动标出转化瓶颈（!），点击任一阶段打开关联会话清单；下方完整展示未注入 skip_reason" }, "i")),
                h("span", { className: "clv2-pill ck-mono " + (rf.citationRate != null && rf.citationRate < 0.65 ? "warn" : "ok"), style: { padding: "1px 6px", fontSize: 10 } },
                  `注 ${fmtPct(injRate, 0)} · 跳 ${totalRecSkip}`)),
              h("div", { className: "ck-split" },
                h("div", { className: "ck-funnel-h" },
                  funnelStages.map((st, i) => {
                    const pct = Math.max(6, Math.min(100, (st.val / maxFunnel) * 100));
                    const prevRate = i === 0 ? 1 : (funnelStages[i - 1].val ? st.val / funnelStages[i - 1].val : 0);
                    const isBot = i === botIdx && funnelStages[i - 1].val > 0 && prevRate < 0.72;
                    return h("div", {
                      key: st.key, className: "ck-fnh-row",
                      title: `${st.label}：${st.hint}（点击查看关联会话清单）`,
                      onClick: () => drillFunnel(st),
                    },
                      h("span", { className: "ck-fnh-lbl" }, st.label),
                      h("div", { className: "ck-fnh-wrap" },
                        h("div", {
                          className: "ck-fnh-fill ck-mono",
                          style: { width: pct.toFixed(1) + "%", background: `color-mix(in srgb, ${st.color} 30%, transparent)`, borderLeft: `2.5px solid ${st.color}` },
                        }, pct >= 28 && maxFunnel > 0 ? fmtPct(st.val / maxFunnel, 0) : "")),
                      h("div", { className: "ck-fnh-r ck-mono" },
                        h("span", { className: "ck-fnh-val" }, fmtNum(st.val)),
                        h("span", { className: "ck-fnh-rate" + (isBot ? " bot" : "") }, i === 0 ? "基线" : `↓${fmtPct(prevRate, 0)}${isBot ? "!" : ""}`)));
                  })),
                h("div", { className: "ck-mini" },
                  h("div", null,
                    h("div", { className: "ck-mini-t" }, h("span", null, "未注入 skip_reason 归因"), h("span", { className: "ck-mono" }, `${totalRecSkip} 次`)),
                    h("div", { className: "ck-reason-list" },
                      recSkips.length === 0
                        ? h("span", { className: "clv2-muted", style: { fontSize: 10.5 } }, "暂无未注入跳过记录")
                        : recSkips.slice(0, 4).map((r) => {
                            const pct = r.count / totRecSkip;
                            return h("div", { key: r.key, className: "ck-reason-row" },
                              h("span", { className: "ck-reason-lbl", title: RECALL_SKIP_LABEL[r.key] || r.key }, RECALL_SKIP_LABEL[r.key] || r.key),
                              h("div", { className: "ck-reason-trk" }, h("i", { style: { width: (pct * 100).toFixed(0) + "%" } })),
                              h("span", { className: "ck-reason-num ck-mono" }, h("b", null, r.count), ` (${fmtPct(pct, 0)})`));
                          }))),
                  h("div", { className: "ck-mini-ft" },
                    h("div", { className: "ck-kv" }, h("span", null, "单次均注入 / 预算帽"), h("b", { className: "ck-mono" }, `${rf.avgInjectedTokens || 0} / ${es.recallMaxTokens || 500} tok`)),
                    base && base.recallAt4Pct != null
                      ? h("div", { className: "ck-kv" }, h("span", null, "离线 Recall@4 / FPR"), h("b", { className: "ck-mono", style: { color: "var(--cl-ok)" } }, `${base.recallAt4Pct}% / ${base.fprPct ?? 0}%`))
                      : h("div", { className: "ck-kv" }, h("span", null, "平均检索耗时"), h("b", { className: "ck-mono" }, `${Number(rf.avgMs || 0).toFixed(1)}ms`))))));
          })(),

          // 3D：记忆 6 槽位构成 & 人机协作度
          (() => {
            const scopeTot = Math.max(1, scopeItems.reduce((a, b) => a + (b.val || 0), 0));
            return h("div", { className: "ck-card ck-diag-card" },
              h("div", { className: "ck-card-hd" },
                h("div", { className: "ck-card-t" },
                  "3D · 记忆槽位 & 协作",
                  h("span", { className: "ck-diag-info", title: "上方各槽位水平堆叠条对比 🔒锁定 / LLM 蒸馏，点击任意槽位先看持有会话清单，选定会话后直接高亮该槽位记忆卡片" }, "i")),
                h("div", { className: "ck-leg", style: { gap: 5, fontSize: 9.5 } },
                  h("span", { className: "ck-leg-i" }, h("i", { className: "ck-sw", style: { background: "var(--cl-warn)" } }), "🔒"),
                  h("span", { className: "ck-leg-i" }, h("i", { className: "ck-sw", style: { background: "var(--cl-acc)" } }), "LLM"),
                  h("span", { className: "ck-leg-i" }, h("i", { className: "ck-sw", style: { background: "var(--cl-ink3)" } }), "他"))),
              h("div", { className: "ck-split" },
                memSlots.length === 0
                  ? h("div", { className: "ck-mini clv2-muted", style: { justifyContent: "center", textAlign: "center" } }, "暂无活跃结构化记忆")
                  : h("div", { className: "ck-hbar-list" },
                      memSlots.map((m) => {
                        const tot = (m.locked || 0) + (m.llm || 0) + (m.other || 0);
                        return h("div", {
                          key: m.key, className: "ck-hbar-row",
                          title: `${SLOT_LABEL[m.key] || m.key}：共 ${tot} 条（🔒${m.locked || 0} · LLM ${m.llm || 0} · 其他 ${m.other || 0}）点击查看持有会话`,
                          onClick: () => drillSlot(m),
                        },
                          h("span", { className: "ck-hbar-lbl" }, h("i", { className: "ck-dot", style: { background: SLOT_COLOR[m.key] || "var(--cl-acc)" } }), SLOT_LABEL[m.key] || m.key),
                          h("div", { className: "ck-hbar-trk" },
                            m.locked ? h("div", { style: { width: ((m.locked / maxSlot) * 100).toFixed(1) + "%", background: "var(--cl-warn)" } }) : null,
                            m.llm ? h("div", { style: { width: ((m.llm / maxSlot) * 100).toFixed(1) + "%", background: "var(--cl-acc)" } }) : null,
                            m.other ? h("div", { style: { width: ((m.other / maxSlot) * 100).toFixed(1) + "%", background: "var(--cl-ink3)" } }) : null),
                          h("span", { className: "ck-hbar-val ck-mono" }, h("b", null, tot), " · ", h("span", { style: { color: "var(--cl-warn)", fontWeight: 600 } }, "🔒" + (m.locked || 0))));
                      })),
                h("div", { className: "ck-mini" },
                  h("div", null,
                    h("div", { className: "ck-mini-t" }, h("span", null, "作用域构成"), h("span", { className: "ck-mono" }, `共享 ${fmtPct((mem.shared || 0) / Math.max(1, mem.active || 0), 0)}`)),
                    h("div", { className: "ck-segbar", style: { margin: "4px 0" } },
                      scopeItems.map((it) => it.val > 0
                        ? h("span", { key: it.key, title: `${it.label}: ${it.val} (${fmtPct(it.val / scopeTot, 1)})`, style: { width: ((it.val / scopeTot) * 100).toFixed(1) + "%", background: it.color } })
                        : null)),
                    h("div", { className: "ck-reason-list" },
                      scopeItems.map((it) => {
                        const pct = (it.val || 0) / scopeTot;
                        return h("div", { key: it.key, className: "ck-reason-row" },
                          h("span", { className: "ck-reason-lbl" }, h("i", { className: "ck-dot", style: { width: 6, height: 6, background: it.color } }), it.label),
                          h("div", { className: "ck-reason-trk" }, h("i", { style: { width: (pct * 100).toFixed(0) + "%", background: it.color } })),
                          h("span", { className: "ck-reason-num ck-mono" }, h("b", null, it.val), ` (${fmtPct(pct, 0)})`));
                      }))),
                  h("div", { className: "ck-mini-ft" },
                    h("div", { className: "ck-cur-pills" },
                      h("div", { className: "ck-cur-pill" }, h("span", null, "新建"), h("b", { className: "ck-mono" }, curOps.create || 0)),
                      h("div", { className: "ck-cur-pill" }, h("span", null, "编辑"), h("b", { className: "ck-mono" }, curOps.edit || 0)),
                      h("div", { className: "ck-cur-pill" }, h("span", null, "锁定"), h("b", { className: "ck-mono", style: { color: "var(--cl-warn)" } }, curOps.lock || 0)),
                      h("div", { className: "ck-cur-pill" }, h("span", null, "解决"), h("b", { className: "ck-mono" }, curOps.resolve || 0)),
                      h("div", { className: "ck-cur-pill" }, h("span", null, "撤销"), h("b", { className: "ck-mono" }, curOps.undo || 0)))))));
          })()),

        // 第 4 层：全局主会话对比矩阵（与 DSH 左侧主会话同源；快筛 + 搜索 + 轮询保页分页）
        h("div", { className: "ck-card", ref: sessCardRef },
          h("div", { className: "ck-card-hd" },
            h("div", { className: "ck-card-l" },
              h("div", { className: "ck-card-t" },
                `全局主会话观测矩阵（共 ${data.sessionsTotal || sortedSessions.length} 个${filteredSessions.length !== sortedSessions.length ? ` · 筛选命中 ${filteredSessions.length}` : ""} · 点击行打开右侧速览抽屉）`),
              h("div", { className: "ck-card-d" }, "整合内存实时状态、重启前持久化快照与 SQLite 累计治理效能")),
            h("div", { className: "ck-seg" },
              [["default", "风险优先"], ["pressure", "窗口压力"], ["saved", "净省 Token"], ["gate", "守门健康"]].map(([k, l]) =>
                h("button", { key: k, className: sortKey === k ? "on" : "", onClick: () => { setSortKey(k); setSortDir("desc"); setSessPage(1); } }, l)))),
          sortedSessions.length > 0 ? h("div", { className: "ck-tbl-bar" },
            h("div", { className: "ck-seg" },
              [
                ["all", `全部 (${sessCounts.all})`],
                ["live", `实时 (${sessCounts.live})`],
                ["warn", `预警 (${sessCounts.warn})`],
                ["snapshot", `快照 (${sessCounts.snapshot})`],
                ["unsampled", `未采样 (${sessCounts.unsampled})`],
              ].map(([k, l]) =>
                h("button", {
                  key: k,
                  className: sessFilter === k ? "on" : "",
                  onClick: () => { setSessFilter(k); setSessPage(1); },
                }, l))),
            h("input", {
              className: "ck-tbl-search",
              placeholder: "搜会话名 / ID / 模型…",
              value: sessQuery,
              onChange: (e) => { setSessQuery(e.target.value); setSessPage(1); },
            })) : null,
          filteredSessions.length === 0
            ? h("div", { className: "clv2-muted", style: { padding: 20, textAlign: "center" } },
                sortedSessions.length === 0 ? "暂无可观测主会话记录。" : "当前筛选/搜索条件下暂无匹配主会话。")
            : [
                h("div", { key: "tbl", className: "ck-tbl-wrap" },
                  h("table", { className: "ck-tbl" },
                    h("thead", null,
                      h("tr", null,
                        h("th", null, "状态 / 主会话"),
                        h("th", { className: "num", onClick: () => toggleSort("pressure") }, "窗口占比 ⇅"),
                        h("th", { className: "num", onClick: () => toggleSort("snr") }, "SNR ⇅"),
                        h("th", { className: "num ck-opt-xs", onClick: () => toggleSort("saved") }, "累计净省 ⇅"),
                        h("th", { className: "num ck-opt-md" }, "换页 / 瘦身"),
                        h("th", { className: "num ck-opt-sm", onClick: () => toggleSort("gate") }, "守门通过 ⇅"),
                        h("th", { className: "num ck-opt-sm", onClick: () => toggleSort("recall") }, "召回引用 ⇅"),
                        h("th", { className: "num ck-opt-md" }, "记忆 (🔒+🛡️)"),
                        h("th", { style: { textAlign: "right" } }, "直达"))),
                    h("tbody", null,
                      pagedSessions.map((s) => {
                      const ratio = s.pressureRatio != null ? Number(s.pressureRatio) : null;
                      const pCol = ratio == null ? "var(--cl-ink3)" : ratio >= 0.50 ? "var(--cl-crit)" : ratio >= (es.pressureCeiling || 0.42) ? "var(--cl-warn)" : "var(--cl-ok)";
                      const sCol = s.snr == null ? "var(--cl-ink3)" : s.snr < (es.snrThreshold || 0.35) ? "var(--cl-warn)" : "var(--cl-ok)";
                      const isLive = !!(s.live || s.stateKind === "live");
                      const isSnap = !isLive && s.stateKind === "snapshot";
                      const sel = inspectSid === s.sessionId || scopeSid === s.sessionId;
                      const dotStyle = isLive
                        ? { background: pCol }
                        : isSnap
                          ? { background: "transparent", border: `1.8px dashed ${pCol}` }
                          : { background: "transparent", border: "1.5px solid var(--cl-ink3)", opacity: 0.55 };
                      const stateTxt = isLive ? ("实时 · " + fmtAgo(s.lastActivityAt))
                        : isSnap ? ("快照 · " + fmtAgo(s.sampledAt || s.lastActivityAt))
                        : "冷会话（未采样）";
                      return h("tr", {
                        key: s.sessionId, className: sel ? "sel" : "",
                        onClick: () => openInspector(s),
                      },
                        h("td", null,
                          h("div", { style: { display: "flex", alignItems: "center", gap: 6 } },
                            h("span", { className: "clv2-dot", style: dotStyle, title: stateTxt }),
                            h("div", { style: { minWidth: 0 } },
                              h("div", { className: "ck-stitle" }, s.title || shortSid(s.sessionId)),
                              h("div", { className: "ck-smeta ck-mono" }, `${shortSid(s.sessionId)}${s.model ? " · " + s.model : ""}${s.turns != null ? " · " + s.turns + "轮" : ""} · ${stateTxt}`)))),
                        h("td", { className: "num" },
                          ratio == null
                            ? h("span", { className: "clv2-muted ck-mono" }, "—")
                            : h("div", { className: "ck-prog", style: isSnap ? { opacity: 0.84 } : undefined },
                                h("div", { className: "ck-pbar" }, h("i", { style: { width: Math.min(100, ratio * 100).toFixed(0) + "%", background: pCol } })),
                                h("span", { className: "ck-mono", style: { color: pCol, fontWeight: 600 } }, fmtPct(ratio, 0)))),
                        h("td", { className: "num ck-mono", style: { color: sCol, fontWeight: 600, opacity: isSnap ? 0.84 : 1 } },
                          s.snr == null ? "—" : (fmtPct(s.snr, 0) + (s.shouldTrigger ? " ⚡" : ""))),
                        h("td", { className: "num ck-opt-xs" },
                          h("div", { className: "ck-prog" },
                            h("div", { className: "ck-pbar" }, h("i", { style: { width: Math.min(100, ((s.totalSavedTokens || 0) / maxSessSaved) * 100).toFixed(0) + "%", background: "var(--cl-acc)" } })),
                            h("span", { className: "ck-mono" }, fmtTok(s.totalSavedTokens)))),
                        h("td", { className: "num ck-mono ck-opt-md" },
                          s.appliedPages || 0, " / ", h("span", { style: { color: "var(--cl-cyan)" } }, s.prunePasses || 0),
                          s.rolledBack ? h("span", { style: { color: "var(--cl-crit)" } }, " ↩" + s.rolledBack) : null),
                        h("td", { className: "num ck-mono ck-opt-sm", style: { color: s.gatePassRate != null && s.gatePassRate < 0.94 ? "var(--cl-crit)" : "var(--cl-ok)" } },
                          fmtPct(s.gatePassRate, 1), s.gateTimeouts ? (" ⏱" + s.gateTimeouts) : ""),
                        h("td", { className: "num ck-mono ck-opt-sm", style: { color: s.recallCiteRate != null && s.recallCiteRate < 0.65 ? "var(--cl-warn)" : "var(--cl-ink)" } },
                          s.recallInjected ? `${s.recallCited}/${s.recallInjected} (${fmtPct(s.recallCiteRate, 0)})` : "—"),
                        h("td", { className: "num ck-mono ck-opt-md" },
                          s.activeMemories || 0, " ",
                          h("span", { style: { color: "var(--cl-warn)" }, title: `人工锁定 ${s.lockedMemories || 0} · 自动保护 ${s.autoProtectedMemories || 0}` },
                            `(${(s.lockedMemories || 0) + (s.autoProtectedMemories || 0)})`)),
                        h("td", { style: { textAlign: "right", whiteSpace: "nowrap" }, onClick: (e) => e.stopPropagation() },
                          openSessionLedger ? h("button", { className: "clv2-btn sm pri", style: { marginRight: 4 }, onClick: () => openSessionLedger(s.sessionId, "workspace"), title: "进入该会话顶栏「记忆账本」视图（宽屏双栏编辑工作集与 Diff）" }, "账本") : null,
                          openSessionSidebar ? h("button", { className: "clv2-btn sm ck-opt-sm", style: { marginRight: 4 }, onClick: () => openSessionSidebar(s.sessionId), title: "打开该会话并在右侧分栏常驻「记忆账本」（边聊边盯）" }, "分栏") : null,
                          openSession ? h("button", { className: "clv2-btn sm", onClick: () => openSession(s.sessionId), title: "经宿主导航打开该原对话（快照/冷会话同样支持）" }, "对话") : null));
                      })))),
                h(PaginationBar, {
                  key: "pg",
                  page: safeSessPage,
                  total: filteredSessions.length,
                  pageSize: sessPageSize,
                  pageSizeOptions: [10, 20, 50],
                  unitLabel: "个会话",
                  onPageChange: (p) => { setSessPage(p); scrollAnchor(sessCardRef); },
                  onPageSizeChange: setSessPageSize,
                }),
              ]),

        // 悬浮 Tooltip
        tip ? h("div", { className: "ck-tip", style: { left: tip.x, top: tip.y } },
          h("div", { className: "ck-tip-t" }, h("span", null, tip.title), tip.badge ? h("span", { className: "clv2-pill" }, tip.badge) : null),
          (tip.rows || []).map(([k, v], i) => h("div", { key: i, className: "ck-tip-r" }, h("span", null, k), h("b", null, v))),
          tip.hint ? h("div", { className: "clv2-muted", style: { marginTop: 4 } }, tip.hint) : null) : null,

        // 右侧两级钻取抽屉（独立子组件隔离内部状态，零重绘驾驶舱 SVG 图表）
        h(CockpitDrawer, {
          drawer,
          sortedSessions,
          es,
          scopeSid,
          onClose: () => setDrawer(null),
          onPickSession: (s, backSpec) => openInspector(s, {
            backSpec,
            focusSlot: (backSpec && backSpec.focusSlot) || "",
            eventHint: (backSpec && backSpec.eventHint) || null,
          }),
          onBackToList: (spec) => setDrawer({ kind: "metricList", ...spec }),
          onNavigate,
          onSelectSid,
          onNotify,
          openSession,
          openSessionLedger,
          openSessionSidebar,
        }));
    }

