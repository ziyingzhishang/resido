    function renderLiveStockCanvas(canvas, opts = {}) {
      const t0 = typeof performance !== "undefined" ? performance.now() : 0;
      const pts = Array.isArray(opts.points) ? opts.points : [];
      const metric = opts.metric === "pressure" ? "pressure" : "saved";
      const hoverX = opts.hoverX != null ? Number(opts.hoverX) : null;
      const softCeil = Number(opts.pressureCeiling) || CLIENT_FALLBACKS.softCeiling;
      const windowMs = Math.max(60 * 1000, Number(opts.windowMs) || (8 * 3600 * 1000));
      const prep = prepHiDpiCanvas(canvas, opts.width, opts.height || 240);
      if (!prep) return null;
      const { ctx2d, w, h } = prep;
      const th = readCanvasTheme(canvas);
      const isNet = metric !== "pressure";
      const lineCol = isNet ? th.ok : th.acc;

      const padL = 8, padR = 64, padT = 14, padB = 24;
      const plotW = Math.max(40, w - padL - padR);
      const plotH = Math.max(40, h - padT - padB);
      const volH = 42;
      const mainH = Math.max(48, plotH - volH - 6);

      if (pts.length === 0) {
        ctx2d.strokeStyle = th.line;
        for (let g = 0; g <= 4; g++) {
          const y = padT + (mainH * g) / 4;
          ctx2d.beginPath(); ctx2d.moveTo(padL, Math.round(y) + 0.5); ctx2d.lineTo(padL + plotW, Math.round(y) + 0.5); ctx2d.stroke();
        }
        ctx2d.fillStyle = th.ink3;
        ctx2d.font = "12px -apple-system, BlinkMacSystemFont, sans-serif";
        ctx2d.textAlign = "center";
        ctx2d.textBaseline = "middle";
        ctx2d.fillText(opts.emptyLabel || "", padL + plotW / 2, padT + mainH / 2);
        return { hoverInfo: null, drawMs: 0.1, stats: null };
      }

      const vals = pts.map((p) => (isNet ? Number(p.cumSaved) || 0 : (Number(p.maxPressure) || 0) * 100));
      const avgVals = !isNet ? pts.map((p) => (Number(p.avgPressure) || 0) * 100) : null;
      const allYVals = avgVals ? [...vals, ...avgVals.filter((v) => v > 0)] : vals;
      const rawMin = Math.min(...allYVals), rawMax = Math.max(...allYVals);
      const axis = computeFineYAxis(rawMin, rawMax, { isPct: !isNet, softCeilPct: softCeil * 100 });
      const { lo, hi, step, ticks } = axis;

      const firstTs = Number(pts[0].ts) || 0;
      const lastTs = Number(pts[pts.length - 1].ts) || firstTs;
      const winEnd = Math.max(lastTs, Number(opts.windowEndMs) || lastTs);
      const dataSpan = Math.max(0, winEnd - firstTs);
      const winStart = dataSpan >= windowMs * 0.45
        ? (winEnd - windowMs)
        : Math.min(firstTs, winEnd - Math.max(60 * 1000, dataSpan));
      const effSpan = Math.max(60 * 1000, winEnd - winStart);
      const xOfTs = (ts) => padL + clampNum(((Number(ts) || winStart) - winStart) / effSpan, 0, 1) * plotW;
      const xOf = (i) => (pts.length === 1 ? padL + plotW * 0.96 : xOfTs(pts[i].ts));
      const yOf = (v) => padT + mainH - ((v - lo) / Math.max(1e-6, hi - lo)) * mainH;
      const fmtY = (v) => fmtFineAxisVal(v, step, !isNet);
      const fmtClock = (ms) => {
        const d = new Date(Number(ms) || 0), p = (x) => String(x).padStart(2, "0");
        return `${p(d.getHours())}:${p(d.getMinutes())}`;
      };

      // 1) 垂直整点时间网格线（按 8H 整点每 1H 细分，短窗自适应 30m/15m/5m/1m）
      const xStepCandidates = [60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000, 3600_000, 2 * 3600_000];
      const targetXTicks = plotW >= 460 ? 8 : (plotW >= 320 ? 6 : 4);
      const xStepMs = xStepCandidates.find((s) => effSpan / s <= targetXTicks + 1) || 2 * 3600_000;
      const firstGridTs = Math.ceil(winStart / xStepMs) * xStepMs;
      const volTop = padT + mainH + 6;
      const xTicks = [];
      for (let t = firstGridTs; t < winEnd - xStepMs * 0.25 && xTicks.length < 12; t += xStepMs) {
        xTicks.push(t);
      }
      ctx2d.save();
      ctx2d.strokeStyle = th.line;
      ctx2d.globalAlpha = 0.55;
      ctx2d.lineWidth = 1;
      ctx2d.setLineDash([2, 3]);
      for (const tsTick of xTicks) {
        const tx = Math.round(xOfTs(tsTick)) + 0.5;
        ctx2d.beginPath();
        ctx2d.moveTo(tx, padT);
        ctx2d.lineTo(tx, volTop + volH);
        ctx2d.stroke();
      }
      ctx2d.restore();

      // 2) 横向精细网格（5~6 档 niceStep + 右轴刻度短线与精标）
      ctx2d.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx2d.textAlign = "left";
      ctx2d.textBaseline = "middle";
      for (let ti = 0; ti < ticks.length; ti++) {
        const tv = ticks[ti];
        const y = Math.round(yOf(tv)) + 0.5;
        ctx2d.strokeStyle = th.line;
        ctx2d.globalAlpha = ti === 0 || ti === ticks.length - 1 ? 0.9 : 0.6;
        ctx2d.lineWidth = 1;
        ctx2d.beginPath();
        ctx2d.moveTo(padL, y);
        ctx2d.lineTo(padL + plotW, y);
        ctx2d.stroke();
        // 右轴精细短刻度线
        ctx2d.globalAlpha = 0.9;
        ctx2d.beginPath();
        ctx2d.moveTo(padL + plotW, y);
        ctx2d.lineTo(padL + plotW + 3, y);
        ctx2d.stroke();
        ctx2d.globalAlpha = 1;
        ctx2d.fillStyle = th.ink3;
        ctx2d.fillText(fmtY(tv), padL + plotW + 6, y);
      }
      // 右侧纵轴细边线
      ctx2d.strokeStyle = th.line;
      ctx2d.lineWidth = 1;
      ctx2d.beginPath();
      ctx2d.moveTo(Math.round(padL + plotW) + 0.5, padT);
      ctx2d.lineTo(Math.round(padL + plotW) + 0.5, volTop + volH);
      ctx2d.stroke();

      // 3) 8H 起点基准虚线（类似股票开盘/昨收参考线）
      const baseV = vals[0];
      const baseY = yOf(baseV);
      if (baseY >= padT + 4 && baseY <= padT + mainH - 4) {
        ctx2d.save();
        ctx2d.setLineDash([2, 3]);
        ctx2d.strokeStyle = th.ink3;
        ctx2d.globalAlpha = 0.5;
        ctx2d.lineWidth = 1;
        ctx2d.beginPath(); ctx2d.moveTo(padL, baseY); ctx2d.lineTo(padL + plotW, baseY); ctx2d.stroke();
        ctx2d.restore();
        ctx2d.fillStyle = th.ink3;
        ctx2d.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
        ctx2d.textAlign = "left";
        ctx2d.textBaseline = "bottom";
        ctx2d.fillText(t("ui.start", { v: fmtY(baseV) }), padL + 3, Math.max(padT + 11, baseY - 2));
      }

      // 4) 压力模式软阈值虚线（在视域内绘制并带清晰微标签）
      if (!isNet && softCeil * 100 >= lo && softCeil * 100 <= hi) {
        const yCeil = yOf(softCeil * 100);
        ctx2d.save();
        ctx2d.strokeStyle = th.warn;
        ctx2d.lineWidth = 1.2;
        ctx2d.setLineDash([4, 3]);
        ctx2d.beginPath(); ctx2d.moveTo(padL, yCeil); ctx2d.lineTo(padL + plotW, yCeil); ctx2d.stroke();
        ctx2d.restore();
        ctx2d.fillStyle = th.warn;
        ctx2d.font = "600 10px ui-monospace, SFMono-Regular, Menlo, monospace";
        ctx2d.textAlign = "right";
        ctx2d.textBaseline = "bottom";
        ctx2d.fillText(t("ui.softCeil", { pct: Math.round(softCeil * 100) }), padL + plotW - 4, Math.max(padT + 11, yCeil - 2));
      }

      // 5) 主图与底部活跃脉搏区清晰分割线
      ctx2d.strokeStyle = th.line;
      ctx2d.lineWidth = 1;
      ctx2d.beginPath();
      ctx2d.moveTo(padL, Math.round(volTop) + 0.5);
      ctx2d.lineTo(padL + plotW, Math.round(volTop) + 0.5);
      ctx2d.stroke();

      // 6) 底部三色活跃脉冲柱（柔和轮次活跃 + 蓝色换页 + 青色瘦身）
      const maxTurn = Math.max(1, ...pts.map((p) => Number(p.turnEvt) || 0));
      const maxOp = Math.max(1, ...pts.map((p) => (Number(p.pageEvt) || 0) + (Number(p.pruneEvt) || 0)));
      const hasTurn = pts.some((p) => (Number(p.turnEvt) || 0) > 0);
      const hasOp = pts.some((p) => (Number(p.pageEvt) || 0) + (Number(p.pruneEvt) || 0) > 0);
      const barW = Math.max(2, Math.min(6, (plotW / Math.max(24, pts.length)) * 0.65));
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i], x = xOf(i);
        const tv = Number(p.turnEvt) || 0;
        const pv = Number(p.pageEvt) || 0;
        const prv = Number(p.pruneEvt) || 0;
        if (tv > 0) {
          const bh = Math.max(3, (tv / maxTurn) * (volH - 8) * 0.65);
          ctx2d.fillStyle = th.ink3;
          ctx2d.globalAlpha = 0.28;
          ctx2d.fillRect(x - barW / 2, volTop + volH - bh, barW, bh);
        }
        if (pv > 0) {
          const bh = Math.max(5, (pv / maxOp) * (volH - 5));
          ctx2d.fillStyle = th.acc;
          ctx2d.globalAlpha = 0.9;
          ctx2d.fillRect(x - barW / 2, volTop + volH - bh, barW, bh);
        }
        if (prv > 0) {
          const bh = Math.max(5, (prv / maxOp) * (volH - 5));
          ctx2d.fillStyle = "#06b6d4";
          ctx2d.globalAlpha = 0.9;
          ctx2d.fillRect(x - barW / 2 + (pv > 0 ? 1.5 : 0), volTop + volH - bh, barW, bh);
        }
      }
      ctx2d.globalAlpha = 1;
      // 底部脉搏区右侧标尺
      ctx2d.fillStyle = th.ink3;
      ctx2d.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx2d.textAlign = "left";
      ctx2d.textBaseline = "top";
      ctx2d.fillText(hasOp ? t("ui.timesUnit", { n: maxOp }) : (hasTurn ? t("ui.turnsUnit", { n: maxTurn }) : t("ui.pulse")), padL + plotW + 6, volTop + 4);

      // 7) 渐变面积填充
      const grad = ctx2d.createLinearGradient(0, padT, 0, padT + mainH);
      grad.addColorStop(0, lineCol);
      grad.addColorStop(1, "transparent");
      ctx2d.beginPath();
      for (let i = 0; i < pts.length; i++) {
        const x = xOf(i), y = yOf(vals[i]);
        if (i === 0) ctx2d.moveTo(x, y); else ctx2d.lineTo(x, y);
      }
      ctx2d.lineTo(xOf(pts.length - 1), padT + mainH);
      ctx2d.lineTo(xOf(0), padT + mainH);
      ctx2d.closePath();
      ctx2d.save();
      ctx2d.globalAlpha = 0.16;
      ctx2d.fillStyle = grad;
      ctx2d.fill();
      ctx2d.restore();

      // 8) 压力模式次曲线（活跃会话均值压力虚线）
      if (avgVals && avgVals.some((v, i) => v > 0 && Math.abs(v - vals[i]) >= 0.4)) {
        ctx2d.save();
        ctx2d.setLineDash([4, 3]);
        ctx2d.strokeStyle = th.ink2;
        ctx2d.globalAlpha = 0.72;
        ctx2d.lineWidth = 1.4;
        ctx2d.beginPath();
        for (let i = 0; i < pts.length; i++) {
          const x = xOf(i), y = yOf(avgVals[i]);
          if (i === 0) ctx2d.moveTo(x, y); else ctx2d.lineTo(x, y);
        }
        ctx2d.stroke();
        ctx2d.restore();
      }

      // 9) 主折线
      ctx2d.beginPath();
      for (let i = 0; i < pts.length; i++) {
        const x = xOf(i), y = yOf(vals[i]);
        if (i === 0) ctx2d.moveTo(x, y); else ctx2d.lineTo(x, y);
      }
      ctx2d.strokeStyle = lineCol;
      ctx2d.lineWidth = 2;
      ctx2d.lineJoin = "round";
      ctx2d.stroke();

      // 10) 区间最高/最低极值点标注（存在真实波动时清晰标出）
      let maxI = 0, minI = 0;
      for (let i = 1; i < vals.length; i++) {
        if (vals[i] > vals[maxI]) maxI = i;
        if (vals[i] < vals[minI]) minI = i;
      }
      const pMaxV = vals[maxI], pMinV = vals[minI];
      if (pMaxV - pMinV > (isNet ? 10 : 0.2)) {
        const drawExt = (idx, prefix, above) => {
          const ex = xOf(idx), ey = yOf(vals[idx]);
          ctx2d.beginPath();
          ctx2d.arc(ex, ey, 2.8, 0, Math.PI * 2);
          ctx2d.fillStyle = lineCol;
          ctx2d.fill();
          ctx2d.fillStyle = th.ink2;
          ctx2d.font = "600 10px ui-monospace, SFMono-Regular, Menlo, monospace";
          ctx2d.textAlign = ex > padL + plotW * 0.72 ? "right" : (ex < padL + plotW * 0.22 ? "left" : "center");
          ctx2d.textBaseline = above ? "bottom" : "top";
          ctx2d.fillText(`${prefix} ${fmtY(vals[idx])}`, ex, above ? Math.max(padT + 10, ey - 5) : Math.min(padT + mainH - 10, ey + 5));
        };
        drawExt(maxI, t("ui.high"), true);
        if (Math.abs(xOf(minI) - xOf(maxI)) > 36) drawExt(minI, t("ui.low"), false);
      }

      // 11) 最新价位虚线 + 右侧圆角高亮徽标 + 发光脉动尾点
      const lastV = vals[vals.length - 1], lastX = xOf(pts.length - 1), lastY = yOf(lastV);
      ctx2d.save();
      ctx2d.setLineDash([4, 3]);
      ctx2d.strokeStyle = lineCol;
      ctx2d.globalAlpha = 0.65;
      ctx2d.beginPath(); ctx2d.moveTo(padL, lastY); ctx2d.lineTo(padL + plotW, lastY); ctx2d.stroke();
      ctx2d.restore();

      const tagW = 58, tagH = 19, tagX = padL + plotW + 3;
      const tagY = clampNum(lastY - tagH / 2, padT, padT + mainH - tagH);
      ctx2d.fillStyle = lineCol;
      drawRoundRect(ctx2d, tagX, tagY, tagW, tagH, 4);
      ctx2d.fill();
      ctx2d.fillStyle = "#ffffff";
      ctx2d.font = "600 11px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx2d.textAlign = "center";
      ctx2d.textBaseline = "middle";
      ctx2d.fillText(fmtY(lastV), tagX + tagW / 2, tagY + tagH / 2 + 0.5);

      ctx2d.beginPath(); ctx2d.arc(lastX, lastY, 6.5, 0, Math.PI * 2); ctx2d.fillStyle = lineCol; ctx2d.globalAlpha = 0.25; ctx2d.fill();
      ctx2d.globalAlpha = 1;
      ctx2d.beginPath(); ctx2d.arc(lastX, lastY, 3.2, 0, Math.PI * 2); ctx2d.fillStyle = lineCol; ctx2d.fill();

      // 12) 底部精细时间轴（整点刻度 + 右端「实时」）
      ctx2d.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx2d.fillStyle = th.ink3;
      ctx2d.textBaseline = "top";
      ctx2d.textAlign = "left";
      ctx2d.fillText(fmtClock(winStart), padL, h - 17);
      let prevLblRight = padL + 42;
      const liveLblLeft = padL + plotW - 36;
      for (const tsTick of xTicks) {
        const tx = xOfTs(tsTick);
        if (tx - 20 > prevLblRight && tx + 20 < liveLblLeft) {
          ctx2d.textAlign = "center";
          ctx2d.fillText(fmtClock(tsTick), tx, h - 17);
          prevLblRight = tx + 22;
        }
      }
      ctx2d.textAlign = "right";
      ctx2d.fillStyle = lineCol;
      ctx2d.fillText(opts.liveLabel || fmtClock(winEnd), padL + plotW, h - 17);

      // 13) 十字准星 + 画布内悬浮读数卡片（含较起点涨跌与事件数）
      let hoverInfo = null;
      if (hoverX != null && hoverX >= padL && hoverX <= padL + plotW) {
        let idx = 0;
        let bestDist = Infinity;
        for (let i = 0; i < pts.length; i++) {
          const d = Math.abs(xOf(i) - hoverX);
          if (d < bestDist) { bestDist = d; idx = i; }
        }
        const pt = pts[idx], hx = xOf(idx), hy = yOf(vals[idx]);
        ctx2d.save();
        ctx2d.setLineDash([3, 3]);
        ctx2d.strokeStyle = th.ink3;
        ctx2d.beginPath();
        ctx2d.moveTo(hx, padT); ctx2d.lineTo(hx, volTop + volH);
        ctx2d.moveTo(padL, hy); ctx2d.lineTo(padL + plotW, hy);
        ctx2d.stroke();
        ctx2d.restore();
        ctx2d.beginPath(); ctx2d.arc(hx, hy, 4, 0, Math.PI * 2);
        ctx2d.fillStyle = th.card; ctx2d.fill();
        ctx2d.strokeStyle = lineCol; ctx2d.lineWidth = 2; ctx2d.stroke();
        const deltaBase = vals[idx] - baseV;
        const deltaTxt = isNet
          ? fmtSignedTok(deltaBase)
          : `${deltaBase >= 0 ? "+" : ""}${deltaBase.toFixed(1)}%`;
        const evParts = [];
        if ((Number(pt.pageEvt) || 0) > 0) evParts.push(`${t("ui.page")} ${pt.pageEvt}`);
        if ((Number(pt.pruneEvt) || 0) > 0) evParts.push(`${t("ui.prune")} ${pt.pruneEvt}`);
        if ((Number(pt.turnEvt) || 0) > 0) evParts.push(t("ui.turnsSp", { n: pt.turnEvt }));
        const avgHint = !isNet && avgVals && avgVals[idx] > 0 && Math.abs(avgVals[idx] - vals[idx]) >= 0.4
          ? t("ui.avgPct", { v: avgVals[idx].toFixed(1) })
          : "";
        const evTxt = evParts.length ? ` · ${evParts.join("/")}` : "";
        drawCanvasReadout(
          ctx2d,
          `${fmtClock(pt.ts)} | ${fmtY(vals[idx])}${avgHint} (${deltaTxt})${evTxt}`,
          hx, padT + 2, padL, plotW, th
        );
        hoverInfo = { idx, point: pt, val: vals[idx], x: hx, y: hy };
      }
      const drawMs = typeof performance !== "undefined" ? Math.max(0.1, Number((performance.now() - t0).toFixed(2))) : 0.2;
      return {
        hoverInfo,
        drawMs,
        stats: {
          min: pMinV,
          max: pMaxV,
          start: baseV,
          last: lastV,
          delta: lastV - baseV,
          step,
        },
      };
    }

    function calcStacked24hWidth(viewportW, bucketCount = 144) {
      const vw = Math.max(200, Math.floor(Number(viewportW) || 460));
      return Math.max(vw * 3, Math.max(144, Number(bucketCount) || 144) * 9);
    }

    /** 旧后端未返回 buckets24h 时的前端无感降级合成：用 cockpit timeline.buckets + live-pulse globalPoints 铺满 24H×10m（144 桶）。 */
    function synthesize24hBucketsFallback(timelineBuckets, globalPoints, nowMs = Date.now()) {
      const STEP_MS = 10 * 60 * 1000;
      const COUNT = 144;
      const endMs = Math.ceil(nowMs / STEP_MS) * STEP_MS;
      const originMs = endMs - COUNT * STEP_MS;
      const out = Array.from({ length: COUNT }, (_, i) => ({
        startMs: originMs + i * STEP_MS,
        endMs: originMs + (i + 1) * STEP_MS,
        pageTok: 0,
        pruneTok: 0,
        recallTok: 0,
        gateChecks: 0,
        pageEvt: 0,
        pruneEvt: 0,
        maxPressure: 0,
        avgPressure: 0,
      }));
      const idxOf = (ts) => {
        const t = Number(ts) || 0;
        if (t < originMs || t > endMs) return -1;
        const idx = Math.floor((t - originMs) / STEP_MS);
        return idx >= COUNT ? COUNT - 1 : idx;
      };
      if (Array.isArray(timelineBuckets)) {
        for (const tb of timelineBuckets) {
          const s = Number(tb && tb.startMs) || 0;
          const e = Number(tb && tb.endMs) || s;
          if (e < originMs || s > endMs) continue;
          const i0 = Math.max(0, Math.floor((Math.max(s, originMs) - originMs) / STEP_MS));
          const i1 = Math.min(COUNT - 1, Math.floor((Math.max(s, Math.min(e - 1, endMs - 1)) - originMs) / STEP_MS));
          const slots = Math.max(1, i1 - i0 + 1);
          const pShare = Math.round((Number(tb.pageTok) || 0) / slots);
          const prShare = Math.round((Number(tb.pruneTok) || 0) / slots);
          const gShare = Math.round((Number(tb.gateChecks) || 0) / slots);
          const rcShare = Math.round(((Number(tb.recallInj) || 0) * 180) / slots);
          for (let k = i0; k <= i1; k++) {
            out[k].pageTok += pShare;
            out[k].pruneTok += prShare;
            out[k].gateChecks += gShare;
            out[k].recallTok += rcShare;
          }
        }
      }
      if (Array.isArray(globalPoints)) {
        for (const p of globalPoints) {
          const bi = idxOf(p && p.ts);
          if (bi < 0) continue;
          const mp = Number(p.maxPressure) || 0;
          const ap = Number(p.avgPressure) || mp;
          if (mp > out[bi].maxPressure) out[bi].maxPressure = mp;
          if (ap > 0) out[bi].avgPressure = out[bi].avgPressure > 0 ? Number(((out[bi].avgPressure + ap) * 0.5).toFixed(4)) : ap;
          out[bi].pageEvt += Number(p.pageEvt) || 0;
          out[bi].pruneEvt += Number(p.pruneEvt) || 0;
          out[bi].gateChecks = Math.max(out[bi].gateChecks, Number(p.turnEvt) || 0);
        }
      }
      return out;
    }

    /**
     * 8H 视口 × 24H 横向可滚动细粒度（10m × 144 桶）堆叠柱状图绘图器：
     *   - mainCanvas：总宽 3×viewportW（严格保证 1 屏 = 8H = 48 根细柱，横向滚动看完整 24H）
     *   - axisCanvas：右侧固定 Y 轴画布（1:1 真实 58px 高分屏，横向滚动时纵轴刻度始终清晰可见）
     */
    function renderLiveStacked24hCanvas(mainCanvas, axisCanvas, opts = {}) {
      const t0 = typeof performance !== "undefined" ? performance.now() : 0;
      const buckets = Array.isArray(opts.buckets) ? opts.buckets : [];
      const metric = opts.metric === "pressure" ? "pressure" : "saved";
      const viewportW = Math.max(200, Math.floor(Number(opts.viewportW) || 460));
      const h = Math.max(140, Math.floor(Number(opts.height) || 226));
      const axisW = 58;
      const softCeil = Number(opts.pressureCeiling) || CLIENT_FALLBACKS.softCeiling;
      const hoverX = opts.hoverX != null ? Number(opts.hoverX) : null;
      const totalW = calcStacked24hWidth(viewportW, buckets.length || 144);

      const prepMain = prepHiDpiCanvas(mainCanvas, totalW, h, 200);
      const prepAxis = axisCanvas ? prepHiDpiCanvas(axisCanvas, axisW, h, 40) : null;
      if (!prepMain) return null;
      const ctx = prepMain.ctx2d;
      const th = readCanvasTheme(mainCanvas);
      const isNet = metric !== "pressure";

      const padL = 8, padR = 10, padT = 14, padB = 22;
      const plotW = Math.max(120, totalW - padL - padR);
      const plotH = Math.max(60, h - padT - padB);

      const fmtClock = (ms) => {
        const d = new Date(Number(ms) || 0), p = (x) => String(x).padStart(2, "0");
        return `${p(d.getHours())}:${p(d.getMinutes())}`;
      };

      if (!buckets.length) {
        ctx.strokeStyle = th.line;
        for (let g = 0; g <= 4; g++) {
          const y = Math.round(padT + (plotH * g) / 4) + 0.5;
          ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(padL + plotW, y); ctx.stroke();
        }
        if (prepAxis) {
          const ax = prepAxis.ctx2d;
          ax.strokeStyle = th.line;
          ax.beginPath(); ax.moveTo(0.5, padT); ax.lineTo(0.5, padT + plotH); ax.stroke();
        }
        ctx.fillStyle = th.ink3;
        ctx.font = "12px -apple-system, BlinkMacSystemFont, sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        const msg = opts.emptyLabel || "";
        ctx.fillText(msg, Math.min(viewportW * 0.5, padL + plotW * 0.5), padT + plotH / 2);
        if (plotW > viewportW * 1.4) {
          ctx.fillText(msg, padL + plotW - viewportW * 0.5, padT + plotH / 2);
        }
        return { totalW, hoverInfo: null, drawMs: 0.1 };
      }

      // 1) 计算纵轴精细刻度（统一 24H 标尺，横向滚动时刻度恒定不跳动）
      let maxVal = 0;
      if (isNet) {
        for (const b of buckets) {
          const tot = (Number(b.pageTok) || 0) + (Number(b.pruneTok) || 0) + (Number(b.recallTok) || 0);
          if (tot > maxVal) maxVal = tot;
        }
        maxVal = Math.max(2000, maxVal);
      } else {
        for (const b of buckets) {
          const p = (Number(b.maxPressure) || 0) * 100;
          if (p > maxVal) maxVal = p;
        }
        maxVal = Math.max(softCeil * 100 + 12, Math.min(100, maxVal + 6));
      }
      const axis = computeFineYAxis(0, maxVal, { isPct: !isNet, softCeilPct: softCeil * 100 });
      const lo = 0;
      const hi = Math.max(axis.hi, isNet ? 2000 : 50);
      const step = axis.step;
      const ticks = axis.ticks.filter((v) => v >= 0);
      const yOf = (v) => padT + plotH - (clampNum(v, lo, hi) / Math.max(1e-6, hi)) * plotH;
      const fmtY = (v) => fmtFineAxisVal(v, step, !isNet);

      const slotW = plotW / buckets.length;
      const barW = Math.max(3, Math.min(11, slotW * 0.68));
      const xCenter = (i) => padL + (i + 0.5) * slotW;

      // 2) 垂直整点时间网格（每 1H 实/虚网格 + 半小时微刻度，覆盖完整 24H）
      for (let i = 0; i < buckets.length; i++) {
        const b = buckets[i];
        const d = new Date(Number(b.startMs) || 0);
        const mins = d.getMinutes();
        const xLeft = Math.round(padL + i * slotW) + 0.5;
        if (mins === 0) {
          ctx.save();
          ctx.strokeStyle = th.line;
          ctx.globalAlpha = 0.62;
          ctx.lineWidth = 1;
          ctx.setLineDash([2, 3]);
          ctx.beginPath();
          ctx.moveTo(xLeft, padT);
          ctx.lineTo(xLeft, padT + plotH);
          ctx.stroke();
          ctx.restore();
          // 底部整点小时刻度（每 1H 标注，24H 全部精确可见）
          ctx.fillStyle = th.ink3;
          ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
          ctx.textAlign = i === 0 ? "left" : "center";
          ctx.textBaseline = "top";
          ctx.fillText(fmtClock(b.startMs), xLeft, padT + plotH + 5);
        } else if (mins === 30) {
          ctx.strokeStyle = th.line;
          ctx.globalAlpha = 0.45;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(xLeft, padT + plotH);
          ctx.lineTo(xLeft, padT + plotH + 3);
          ctx.stroke();
        }
      }
      // 最右端「实时」标记
      ctx.fillStyle = isNet ? th.ok : th.acc;
      ctx.font = "600 11px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx.textAlign = "right";
      ctx.textBaseline = "top";
      ctx.fillText(opts.liveLabel || t("ui.live"), padL + plotW, padT + plotH + 5);

      // 3) 横向精细网格线（主画布）+ 固定右侧纵轴（axisCanvas）
      for (let ti = 0; ti < ticks.length; ti++) {
        const tv = ticks[ti];
        const y = Math.round(yOf(tv)) + 0.5;
        ctx.strokeStyle = th.line;
        ctx.globalAlpha = ti === 0 ? 0.95 : 0.58;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(padL, y);
        ctx.lineTo(padL + plotW, y);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;

      if (prepAxis) {
        const ax = prepAxis.ctx2d;
        ax.strokeStyle = th.line;
        ax.lineWidth = 1;
        ax.beginPath();
        ax.moveTo(0.5, padT);
        ax.lineTo(0.5, padT + plotH);
        ax.stroke();
        ax.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
        ax.textAlign = "left";
        ax.textBaseline = "middle";
        for (const tv of ticks) {
          const y = Math.round(yOf(tv)) + 0.5;
          ax.strokeStyle = th.line;
          ax.beginPath();
          ax.moveTo(0.5, y);
          ax.lineTo(4, y);
          ax.stroke();
          ax.fillStyle = th.ink3;
          ax.fillText(fmtY(tv), 6, y);
        }
      }

      // 4) 压力模式：42% 软阈值参考虚线
      if (!isNet && softCeil * 100 <= hi) {
        const yCeil = yOf(softCeil * 100);
        ctx.save();
        ctx.strokeStyle = th.warn;
        ctx.lineWidth = 1.25;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(padL, yCeil);
        ctx.lineTo(padL + plotW, yCeil);
        ctx.stroke();
        ctx.restore();
        if (prepAxis) {
          const ax = prepAxis.ctx2d;
          const tagY = clampNum(yCeil - 9, padT, padT + plotH - 18);
          ax.fillStyle = th.warn;
          drawRoundRect(ax, 3, tagY, axisW - 6, 17, 4);
          ax.fill();
          ax.fillStyle = "#ffffff";
          ax.font = "600 10px ui-monospace, SFMono-Regular, Menlo, monospace";
          ax.textAlign = "center";
          ax.textBaseline = "middle";
          ax.fillText(`${Math.round(softCeil * 100)}%`, 3 + (axisW - 6) / 2, tagY + 9);
        }
      }

      // 5) 细粒度堆叠柱绘制
      const colPage = th.ok;
      const colPrune = "#06b6d4";
      const colRecall = "#8b5cf6";

      if (isNet) {
        for (let i = 0; i < buckets.length; i++) {
          const b = buckets[i];
          const cx = xCenter(i);
          const x = cx - barW / 2;
          const pTok = Math.max(0, Number(b.pageTok) || 0);
          const prTok = Math.max(0, Number(b.pruneTok) || 0);
          const rcTok = Math.max(0, Number(b.recallTok) || 0);
          const turns = Math.max(0, Number(b.gateChecks) || 0);
          const tot = pTok + prTok + rcTok;

          if (tot > 0) {
            let curBase = 0;
            const segs = [
              { v: pTok, col: colPage },
              { v: prTok, col: colPrune },
              { v: rcTok, col: colRecall },
            ].filter((s) => s.v > 0);
            for (let si = 0; si < segs.length; si++) {
              const s = segs[si];
              const yBottom = yOf(curBase);
              const yTop = yOf(curBase + s.v);
              const segH = Math.max(2, yBottom - yTop);
              ctx.fillStyle = s.col;
              if (si === segs.length - 1) {
                drawRoundRect(ctx, x, yBottom - segH, barW, segH, [2, 2, 0, 0]);
                ctx.fill();
              } else {
                ctx.fillRect(x, yBottom - segH, barW, segH);
              }
              curBase += s.v;
            }
          } else if (turns > 0) {
            // 有活跃对话轮次但暂无换页时，画低矮活跃基点区分「有对话」与「空闲」
            const pipH = clampNum(3 + Math.log2(turns + 1) * 2.2, 3, 12);
            ctx.fillStyle = th.ink3;
            ctx.globalAlpha = 0.36;
            drawRoundRect(ctx, x, padT + plotH - pipH, barW, pipH, [2, 2, 0, 0]);
            ctx.fill();
            ctx.globalAlpha = 1;
          }
        }
      } else {
        // 压力模式：细粒度压力分时柱（健康绿 / 近阈橙 / 超50%红）+ 峰值平滑连接线
        const linePts = [];
        for (let i = 0; i < buckets.length; i++) {
          const b = buckets[i];
          const pPct = (Number(b.maxPressure) || 0) * 100;
          const cx = xCenter(i);
          const x = cx - barW / 2;
          if (pPct > 0) {
            const yTop = yOf(pPct);
            const bh = Math.max(3, padT + plotH - yTop);
            const col = pPct >= 50 ? th.crit : (pPct >= softCeil * 100 ? th.warn : th.ok);
            ctx.fillStyle = col;
            ctx.globalAlpha = 0.72;
            drawRoundRect(ctx, x, padT + plotH - bh, barW, bh, [2, 2, 0, 0]);
            ctx.fill();
            ctx.globalAlpha = 1;
            linePts.push({ x: cx, y: yTop });
          }
        }
        if (linePts.length >= 2) {
          ctx.beginPath();
          for (let k = 0; k < linePts.length; k++) {
            if (k === 0) ctx.moveTo(linePts[k].x, linePts[k].y);
            else ctx.lineTo(linePts[k].x, linePts[k].y);
          }
          ctx.strokeStyle = th.acc;
          ctx.lineWidth = 1.6;
          ctx.lineJoin = "round";
          ctx.stroke();
        }
      }

      // 6) 悬浮高亮柱带 + 读数框
      let hoverInfo = null;
      if (hoverX != null && hoverX >= padL && hoverX <= padL + plotW) {
        const idx = clampNum(Math.floor((hoverX - padL) / slotW), 0, buckets.length - 1);
        const b = buckets[idx];
        const cx = xCenter(idx);
        ctx.fillStyle = th.acc;
        ctx.globalAlpha = 0.1;
        ctx.fillRect(padL + idx * slotW, padT, slotW, plotH);
        ctx.globalAlpha = 1;

        ctx.save();
        ctx.setLineDash([3, 3]);
        ctx.strokeStyle = th.ink3;
        ctx.beginPath();
        ctx.moveTo(cx, padT);
        ctx.lineTo(cx, padT + plotH);
        ctx.stroke();
        ctx.restore();

        const spanLbl = `${fmtClock(b.startMs)}–${fmtClock(b.endMs)}`;
        let readout = "";
        if (isNet) {
          const parts = [];
          if (b.pageTok > 0) parts.push(`${t("ui.page")} ${fmtTok(b.pageTok)}`);
          if (b.pruneTok > 0) parts.push(`${t("ui.prune")} ${fmtTok(b.pruneTok)}`);
          if (b.recallTok > 0) parts.push(`${t("ui.recall")} ${fmtTok(b.recallTok)}`);
          if (b.gateChecks > 0) parts.push(t("ui.turnsSp", { n: b.gateChecks }));
          readout = `${spanLbl} | ${parts.length ? parts.join(" · ") : t("ui.idle")}`;
        } else {
          readout = b.maxPressure > 0
            ? `${spanLbl} | ${t("ui.peakAvg", { max: (b.maxPressure * 100).toFixed(1), avg: (b.avgPressure * 100).toFixed(1) })}${b.gateChecks ? ` · ${t("ui.turnsSp", { n: b.gateChecks })}` : ""}`
            : `${spanLbl} | ${t("ui.noPressure")}`;
        }
        drawCanvasReadout(ctx, readout, cx, padT + 2, padL, plotW, th);
        hoverInfo = { idx, bucket: b, x: cx };
      }

      const drawMs = typeof performance !== "undefined" ? Math.max(0.1, Number((performance.now() - t0).toFixed(2))) : 0.2;
      return { totalW, hoverInfo, drawMs };
    }

    /** 7天 / 30天 / 全部 历史分桶圆角柱状 + 演进折线绘图器（1:1 对齐 v5 原型）。 */
