(function () {
  "use strict";

  const BJ = 8 * 3600 * 1000;          // 北京时间偏移
  const AGG = { 1: 1, 5: 5, 15: 15, 60: 60 };

  /* 数据模式：false=全部内嵌在 html（可离线双击打开）；true=分片放在 data/ 下按需加载 */
  const SPLIT = /*__SPLIT__*/ false;
  const TILE = 14400;                  // 每片 10 天（1 分钟 K 线）
  const tileOn = {};                   // "SYM|片号" -> 已加载
  const tileWait = {};                 // "SYM|片号" -> 进行中的请求

  let sym = "BTCUSDT";
  let mult = 1;
  let S = null;                        // 当前序列
  let cursor = 0;                      // 已揭示到第几根
  let segStart = 0;                    // 回放区间起点
  let shift = 0;                       // 视图相对 cursor 向后偏移
  let visible = 150;                   // 视窗内 K 线数量
  let playing = false, speed = 1, acc = 0, lastTs = 0;
  let hover = -1;
  let showTrades = true;
  let hoverTrade = -1;
  let marginPos = [];                  // 本轮绘制出的买卖点屏幕坐标，用于命中测试

  const cache = {};                    // sym -> 1m 原始序列
  const seriesCache = {};              // "sym|mult" -> 聚合序列

  /* ---------- 数据解压 ---------- */
  const TEXT = {};                     // 解压后的原始串（"o,h,l,c,v;..."）

  async function inflate(b64) {
    const bin = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
    const stream = new Blob([bin]).stream().pipeThrough(new DecompressionStream("gzip"));
    return await new Response(stream).text();
  }

  async function decodeAll() {
    if (typeof DecompressionStream === "undefined") {
      throw new Error("当前浏览器不支持解压，请使用 Chrome / Edge / Safari 16.4 以上版本打开");
    }
    await Promise.all(Object.keys(DATA).map(async (k) => { TEXT[k] = await inflate(DATA[k].b64); }));
  }

  /* ---------- 解析与聚合 ---------- */
  function parseSeries(key) {
    if (cache[key]) return cache[key];
    if (SPLIT) {
      const meta = DATA[key];
      const n = meta.n;
      const o = new Float64Array(n).fill(NaN), h = new Float64Array(n).fill(NaN),
            l = new Float64Array(n).fill(NaN), c = new Float64Array(n).fill(NaN),
            v = new Float64Array(n).fill(NaN), t = new Float64Array(n);
      for (let i = 0; i < n; i++) t[i] = meta.start + i * 60000;
      cache[key] = { o: o, h: h, l: l, c: c, v: v, t: t, n: n };
      return cache[key];
    }
    const parts = TEXT[key].split(";");
    const n = parts.length;
    const o = new Float64Array(n), h = new Float64Array(n),
          l = new Float64Array(n), c = new Float64Array(n),
          v = new Float64Array(n), t = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const p = parts[i].split(",");
      o[i] = +p[0]; h[i] = +p[1]; l[i] = +p[2]; c[i] = +p[3]; v[i] = +p[4];
      t[i] = DATA[key].start + i * 60000;
    }
    cache[key] = { o: o, h: h, l: l, c: c, v: v, t: t, n: n };
    return cache[key];
  }

  /* ---------- 分片按需加载 ---------- */
  function fillTile(key, ti, text) {
    const meta = DATA[key], c0 = cache[key];
    const tile = meta.tile || TILE;
    const i0 = ti * tile;
    const parts = text.split(";");
    for (let j = 0; j < parts.length; j++) {
      const i = i0 + j;
      if (i >= meta.n) break;
      const p = parts[j].split(",");
      c0.o[i] = +p[0]; c0.h[i] = +p[1]; c0.l[i] = +p[2];
      c0.c[i] = +p[3]; c0.v[i] = +p[4];
    }
  }

  function ensureTile(key, ti) {
    const k = key + "|" + ti;
    if (tileOn[k]) return Promise.resolve();
    if (tileWait[k]) return tileWait[k];
    const meta = DATA[key];
    const part = meta.parts[ti];
    if (!part) return Promise.resolve();
    const url = "data/klines/" + key + "/" + part[1];
    tileWait[k] = fetch(url)
      .then((r) => { if (!r.ok) throw new Error(url + " → HTTP " + r.status); return r.arrayBuffer(); })
      .then((buf) => new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"))).text())
      .then((text) => { fillTile(key, ti, text); tileOn[k] = true; delete tileWait[k]; })
      .catch((e) => { delete tileWait[k]; console.warn("分片加载失败", e); });
    return tileWait[k];
  }

  function ensureRange(key, i0, i1) {
    const meta = DATA[key], tile = meta.tile || TILE;
    const t0 = Math.max(0, Math.floor(i0 / tile)), t1 = Math.floor(i1 / tile);
    const ps = [];
    for (let ti = t0; ti <= t1; ti++) ps.push(ensureTile(key, ti));
    return Promise.all(ps);
  }

  /* 视图变化时按需补片：多备半屏，回退时不立刻重拉 */
  let loadTick = 0;
  let loadBusy = null;      // 正在飞的加载，同一时间只跑一批
  let wantPlay = false;     // 播放在等数据
  let lastPos = 0;

  /* 记住看到哪：刷新只读这一片 */
  function savePos() {
    try {
      localStorage.setItem("fupan_pos", JSON.stringify({ sym: sym, mult: mult, t: S.t[cursor] }));
    } catch (e) { /* 隐私模式忽略 */ }
  }
  function readPos() {
    try { return JSON.parse(localStorage.getItem("fupan_pos") || "null"); } catch (e) { return null; }
  }
  function maybeLoad() {
    if (!SPLIT || loadBusy) return;              // 有加载在飞就等它回来，别互相打断
    const meta = DATA[sym], tile = meta.tile || TILE;
    const v = viewRange();                       // v 是聚合后的下标
    const m = Math.max(1, mult);
    const pad = Math.round((v.right - v.left + 1) * m * 0.35);
    const from = Math.max(0, v.left * m - pad);
    const to = Math.min(meta.n - 1, (v.right + 1) * m - 1 + pad * 2);
    const t0 = Math.floor(from / tile), t1 = Math.floor(to / tile);
    const want = [];
    for (let ti = t0; ti <= t1; ti++) if (!tileOn[sym + "|" + ti]) want.push(ti);
    if (!want.length) return;
    const seq = ++loadTick;
    loadBusy = Promise.all(want.map((ti) => ensureTile(sym, ti))).then(() => {
      loadBusy = null;
      if (seq !== loadTick) return;
      refreshSeries();
      if (wantPlay) setPlaying(true);
    }, () => { loadBusy = null; });
  }

  /* 新数据到位后重建聚合序列与盈亏曲线 */
  function refreshSeries() {
    Object.keys(seriesCache).forEach((k) => { delete seriesCache[k]; });
    S = buildSeries(sym, mult);
    Object.keys(DATA).forEach((k) => { if (cache[k]) MTM[k] = buildMtmFor(k); });
    updatePanel();
    draw();
  }

  function buildSeries(key, m) {
    const ck = key + "|" + m;
    if (seriesCache[ck]) return seriesCache[ck];
    const base = parseSeries(key);
    if (m === 1) { seriesCache[ck] = base; return base; }
    const n = Math.floor(base.n / m);
    const o = new Float64Array(n), h = new Float64Array(n),
          l = new Float64Array(n), c = new Float64Array(n),
          v = new Float64Array(n), t = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const s0 = i * m, e = s0 + m - 1;
      let hi = -Infinity, lo = Infinity, vol = 0, first = NaN, last = NaN;
      for (let j = s0; j <= e; j++) {
        const hh = base.h[j];
        if (hh !== hh) continue;                 // 未加载的分钟跳过
        if (hh > hi) hi = hh;
        if (base.l[j] < lo) lo = base.l[j];
        vol += base.v[j];
        if (first !== first) first = base.o[j];
        last = base.c[j];
      }
      if (first !== first) {                     // 整根都没数据 → 留空
        o[i] = NaN; h[i] = NaN; l[i] = NaN; c[i] = NaN; v[i] = NaN; t[i] = base.t[s0];
        continue;
      }
      o[i] = first; c[i] = last;
      h[i] = hi; l[i] = lo; v[i] = vol; t[i] = base.t[s0];
    }
    const s = { o: o, h: h, l: l, c: c, v: v, t: t, n: n };
    seriesCache[ck] = s;
    return s;
  }

  /* ---------- 格式化 ---------- */
  const pad = (x) => String(x).padStart(2, "0");
  function fmtT(ts, withDate) {
    const d = new Date(ts + BJ);
    const hm = pad(d.getUTCHours()) + ":" + pad(d.getUTCMinutes());
    if (!withDate) return hm;
    return pad(d.getUTCMonth() + 1) + "-" + pad(d.getUTCDate()) + " " + hm;
  }
  function fmtP(x) {
    return x.toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  }
  function fmtV(x) {
    if (x >= 1e6) return (x / 1e6).toFixed(2) + "M";
    if (x >= 1e3) return (x / 1e3).toFixed(2) + "K";
    return x.toFixed(2);
  }
  function fmtPct(x) {
    const s = (x >= 0 ? "+" : "") + x.toFixed(2) + "%";
    return s;
  }
  function fmtMoney(x) {
    const s = Math.abs(x).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return (x >= 0 ? "+" : "−") + s;
  }
  function fmtQty(x) {
    return x.toLocaleString("en-US", { maximumFractionDigits: 4 });
  }
  const UNIT = () => (sym === "BTCUSDT" ? "BTC" : "ETH");

  /* ---------- 买卖点 ---------- */
  function tradesOf(s) {
    return (TRADES && TRADES[s]) ? TRADES[s] : [];
  }

  /* 时间戳 -> 当前序列的下标（序列是 1 分钟对齐的连续网格） */
  function idxOfTs(ts) {
    return Math.floor((ts - S.t[0]) / (60000 * mult));
  }

  /* 截至第 untilIdx 根 K 线收盘时的持仓与盈亏（加权平均成本法） */
  function positionAt(untilIdx) {
    const list = tradesOf(sym);
    const untilTs = S.t[untilIdx];
    let qty = 0, avg = 0, realized = 0, fees = 0, closedQty = 0;
    const rows = [];
    for (let k = 0; k < list.length; k++) {
      const tr = list[k];
      const ts = tr[0], dir = tr[1], q = tr[2], price = tr[3], fee = tr[4] || 0, note = tr[5] || "";
      if (ts > untilTs) break;
      const signed = dir * q;
      realized -= fee;
      fees += fee;
      let pnl = null;
      if (qty === 0) {
        qty = signed; avg = price;
      } else if (Math.sign(signed) === Math.sign(qty)) {
        avg = (Math.abs(qty) * avg + q * price) / (Math.abs(qty) + q);
        qty += signed;
      } else {
        const closeQty = Math.min(q, Math.abs(qty));
        pnl = (price - avg) * closeQty * Math.sign(qty);
        realized += pnl;
        closedQty += closeQty;
        const prevQty = qty;
        qty += signed;
        if (qty !== 0 && Math.sign(qty) !== Math.sign(prevQty)) avg = price;  // 反手，新仓按本次成交价
      }
      rows.push({ ts: ts, dir: dir, qty: q, price: price, fee: fee, note: note, pnl: pnl });
    }
    return { qty: qty, avg: avg, realized: realized, fees: fees, closedQty: closedQty, rows: rows };
  }

  /* ---------- 画布 ---------- */
  const cv = document.getElementById("cv");
  const ctx = cv.getContext("2d");
  const wrap = document.getElementById("chartwrap");
  const tip = document.getElementById("tip");
  const eqc = document.getElementById("eqc");
  const ectx = eqc.getContext("2d");
  const eqcv = eqc.parentElement;
  let EW = 0, EH = 0;
  let EQEV = [];                      // 逐笔已实现盈亏事件（BTC+ETH 合并、时间升序、带累计）
  let POS = {};                       // sym -> [{ts, qty, avg}] 每次成交后的持仓状态
  let MTM = {};                       // sym -> Float64Array 逐 K 盈亏（已实现 + 浮盈，含手续费）
  let W = 0, H = 0;

  function resize() {
    const r = wrap.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    W = Math.max(240, r.width); H = Math.max(200, r.height);
    cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
    cv.style.width = W + "px"; cv.style.height = H + "px";
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const er = eqcv.getBoundingClientRect();
    EW = Math.max(240, er.width); EH = Math.max(60, er.height);
    eqc.width = Math.round(EW * dpr); eqc.height = Math.round(EH * dpr);
    eqc.style.width = EW + "px"; eqc.style.height = EH + "px";
    ectx.setTransform(dpr, 0, 0, dpr, 0, 0);
    draw();
  }
  window.addEventListener("resize", resize);

  function viewRange() {
    const right = Math.max(0, cursor - shift);
    const left = Math.max(0, right - visible + 1);
    return { left: left, right: right };
  }

  /* ---------- 累计已实现收益曲线（BTC+ETH 合计） ---------- */
  function buildEquity() {
    const ev = [];
    const POSI = {};
    const T = TRADES || {};
    Object.keys(T).forEach(function (s) {
      let qty = 0, avg = 0;
      const pos = [];
      POSI[s] = pos;
      for (const tr of T[s]) {
        const ts = tr[0], q = tr[2], price = tr[3], fee = tr[4] || 0;
        const signed = tr[1] * q;
        let delta = -fee;                       // 手续费在成交时点直接扣减
        if (qty === 0) { qty = signed; avg = price; }
        else if (Math.sign(signed) === Math.sign(qty)) {
          avg = (Math.abs(qty) * avg + q * price) / (Math.abs(qty) + q);
          qty += signed;
        } else {
          const cq = Math.min(q, Math.abs(qty));
          delta += (price - avg) * cq * Math.sign(qty);
          const prev = qty;
          qty += signed;
          if (qty !== 0 && Math.sign(qty) !== Math.sign(prev)) avg = price;  // 反手重置成本
        }
        pos.push({ ts: ts, qty: qty, avg: avg });
        ev.push({ ts: ts, delta: delta });
      }
    });
    ev.sort((a, b) => a.ts - b.ts);
    let c = 0;
    for (const e of ev) { c += e.delta; e.cum = c; }
    return { EV: ev, POS: POSI };
  }

  /* 逐 K 盈亏：已实现 + 各品种未平仓浮盈（按该品种当根 1 分钟 K 的收盘价计价） */
  function buildMtmFor(symKey) {
    const base = cache[symKey];
    const n = base.n, T = base.t, C = base.c;
    const out = new Float64Array(n);
    const keys = Object.keys(POS);
    const ptr = {}, st = {};
    keys.forEach((k) => { ptr[k] = 0; st[k] = { qty: 0, avg: 0 }; });

    let ei = 0, real = 0;
    for (let i = 0; i < n; i++) {
      const ts = T[i];
      while (ei < EQEV.length && EQEV[ei].ts <= ts) { real = EQEV[ei].cum; ei++; }
      let un = 0;
      for (const k of keys) {
        const arr = POS[k];
        while (ptr[k] < arr.length && arr[ptr[k]].ts <= ts) {
          st[k].qty = arr[ptr[k]].qty;
          st[k].avg = arr[ptr[k]].avg;
          ptr[k]++;
        }
        const q = st[k].qty;
        if (q !== 0) {
          const src = cache[k];
          // 该品种在 ts（对齐到分钟）的收盘价
          const off = Math.round((ts - src.t[0]) / 60000);
          const j = Math.max(0, Math.min(src.n - 1, off));
          un += (src.c[j] - st[k].avg) * q;
        }
      }
      out[i] = real + un;
    }
    return out;
  }

  function drawEquity() {
    if (!S || !EW || !EH) return;
    const L = 10, R = EW - 62, T = 9, B = EH - 16;
    ectx.clearRect(0, 0, EW, EH);
    ectx.fillStyle = "#0b0e13"; ectx.fillRect(0, 0, EW, EH);

    const el = $("eqVal"), dd = $("eqDD");
    const tEnd = S.t[cursor] + 60000 * (mult - 1);        // 当前这根 K 的收盘时刻
    const tFirst = EQEV.length ? EQEV[0].ts : tEnd;

    if (!EQEV.length || tEnd < tFirst) {
      ectx.strokeStyle = "rgba(255,255,255,.14)";
      ectx.setLineDash([3, 4]);
      const y0 = Math.round((T + B) / 2) + 0.5;
      ectx.beginPath(); ectx.moveTo(L, y0); ectx.lineTo(R, y0); ectx.stroke();
      ectx.setLineDash([]);
      ectx.fillStyle = "#6d7889"; ectx.font = "10.5px ui-monospace, Menlo, monospace";
      ectx.textAlign = "left"; ectx.textBaseline = "middle";
      ectx.fillText("尚未发生成交", L + 2, T + 6);
      if (el) { el.textContent = fmtMoney(0); el.style.color = "var(--muted)"; }
      if (dd) dd.textContent = "";
      return;
    }

    const mtm = MTM[sym];
    const i0 = Math.max(0, Math.ceil((tFirst - S.t[0]) / (60000 * mult)));
    const stride = Math.max(1, Math.ceil((cursor - i0 + 1) / 1500));
    const pts = [];
    let ei = 0, real = 0;
    for (let i = i0; i <= cursor; i += stride) {
      const barClose = S.t[i] + 60000 * (mult - 1);
      while (ei < EQEV.length && EQEV[ei].ts <= barClose) { real = EQEV[ei].cum; ei++; }
      const bi = Math.min(mtm.length - 1, i * mult + mult - 1);
      const yv = mtm[bi];
      if (yv !== yv) continue;                  // 未加载段不画
      pts.push({ i: i, t: barClose, y: yv, r: real });
    }
    if (pts.length === 0 || pts[pts.length - 1].i !== cursor) {
      const barClose = tEnd;
      while (ei < EQEV.length && EQEV[ei].ts <= barClose) { real = EQEV[ei].cum; ei++; }
      const bi = Math.min(mtm.length - 1, cursor * mult + mult - 1);
      if (mtm[bi] === mtm[bi]) pts.push({ i: cursor, t: barClose, y: mtm[bi], r: real });
    }

    if (!pts.length) {
      ectx.fillStyle = "#6d7889"; ectx.font = "10.5px ui-monospace, Menlo, monospace";
      ectx.textAlign = "left"; ectx.textBaseline = "middle";
      ectx.fillText("这一段还在载入…", L + 2, T + 6);
      return;
    }

    let mn = Infinity, mx = -Infinity;
    for (const pt of pts) {
      if (pt.y < mn) mn = pt.y;
      if (pt.y > mx) mx = pt.y;
      if (pt.r < mn) mn = pt.r;
      if (pt.r > mx) mx = pt.r;
    }
    if (mx - mn < 1) { const c = (mx + mn) / 2; mx = c + 1; mn = c - 1; }
    const padY = (mx - mn) * 0.14;
    const yHi = mx + padY, yLo = mn - padY;
    const yOf = (v) => B - (v - yLo) / (yHi - yLo) * (B - T);
    const xOf = (i) => L + (cursor === i0 ? 0 : (i - i0) / (cursor - i0)) * (R - L);

    if (yLo < 0 && yHi > 0) {
      const y0 = Math.round(yOf(0)) + 0.5;
      ectx.strokeStyle = "rgba(255,255,255,.16)";
      ectx.setLineDash([3, 4]);
      ectx.beginPath(); ectx.moveTo(L, y0); ectx.lineTo(R, y0); ectx.stroke();
      ectx.setLineDash([]);
    }

    const cur = pts[pts.length - 1].y;
    const curReal = pts[pts.length - 1].r;
    const un = cur - curReal;
    const col = cur >= 0 ? "14,203,129" : "246,70,93";

    /* 含浮盈的面积 + 折线 */
    const grad = ectx.createLinearGradient(0, T, 0, B);
    grad.addColorStop(0, "rgba(" + col + ",.18)");
    grad.addColorStop(1, "rgba(" + col + ",.02)");
    ectx.beginPath();
    ectx.moveTo(xOf(pts[0].i), B);
    for (const pt of pts) ectx.lineTo(xOf(pt.i), yOf(pt.y));
    ectx.lineTo(xOf(pts[pts.length - 1].i), B);
    ectx.closePath();
    ectx.fillStyle = grad;
    ectx.fill();

    /* 已实现（虚线阶梯） */
    ectx.beginPath();
    pts.forEach((pt, idx) => {
      const x = xOf(pt.i), y = yOf(pt.r);
      if (idx === 0) ectx.moveTo(x, y);
      else { ectx.lineTo(x, y); }
    });
    ectx.strokeStyle = "rgba(150,160,178,.75)";
    ectx.lineWidth = 1;
    ectx.setLineDash([4, 3]);
    ectx.stroke();
    ectx.setLineDash([]);

    /* 含浮盈 折线 */
    ectx.beginPath();
    pts.forEach((pt, idx) => {
      const x = xOf(pt.i), y = yOf(pt.y);
      idx === 0 ? ectx.moveTo(x, y) : ectx.lineTo(x, y);
    });
    ectx.strokeStyle = "rgba(" + col + ",.98)";
    ectx.lineWidth = 1.5;
    ectx.stroke();

    /* 平仓点（在虚线上打点） */
    for (const e of EQEV) {
      if (e.ts < tFirst || e.ts > tEnd) continue;
      const i = Math.round((e.ts - S.t[0]) / (60000 * mult));
      const x = xOf(Math.min(cursor, i));
      const y = yOf(e.cum);
      ectx.beginPath();
      ectx.arc(x, y, 1.8, 0, Math.PI * 2);
      ectx.fillStyle = e.delta >= 0 ? "#0ecb81" : "#f6465d";
      ectx.fill();
    }

    /* 图例 */
    ectx.font = "10px ui-monospace, Menlo, monospace";
    ectx.textBaseline = "middle";
    ectx.textAlign = "left";
    ectx.fillStyle = "rgba(" + col + ",.95)";
    ectx.fillRect(L + 2, T + 4, 14, 2);
    ectx.fillStyle = "#93a0b3";
    ectx.fillText("含浮盈（逐 K）", L + 20, T + 5);
    ectx.fillStyle = "rgba(150,160,178,.75)";
    ectx.fillRect(L + 2, T + 16, 14, 2);
    ectx.fillStyle = "#93a0b3";
    ectx.fillText("已实现", L + 20, T + 17);

    /* 纵轴 */
    ectx.font = "10.5px ui-monospace, Menlo, monospace";
    const fmtShort = (v) => {
      const a = Math.abs(v), sign = v < 0 ? "-" : "";
      if (a >= 1e6) return sign + (a / 1e6).toFixed(2) + "M";
      if (a >= 1e3) return sign + (a / 1e3).toFixed(1) + "K";
      return sign + a.toFixed(0);
    };
    ectx.fillStyle = "#6d7889"; ectx.textAlign = "left";
    ectx.fillText(fmtShort(mx), R + 8, Math.max(T + 6, yOf(mx)));
    ectx.fillText(fmtShort(mn), R + 8, Math.min(B - 6, yOf(mn)));

    const yc = Math.min(B - 8, Math.max(T + 8, yOf(cur)));
    const lbl = fmtShort(cur);
    ectx.textAlign = "center";
    const tw = ectx.measureText(lbl).width + 12;
    ectx.fillStyle = cur >= 0 ? "#0ecb81" : "#f6465d";
    ectx.fillRect(R + 2, yc - 8, tw, 16);
    ectx.fillStyle = "#07100c";
    ectx.fillText(lbl, R + 2 + tw / 2, yc);

    /* 横轴 */
    ectx.fillStyle = "#6d7889"; ectx.textAlign = "left";
    ectx.fillText(fmtT(tFirst, true), L + 2, B + 11);
    ectx.textAlign = "right";
    ectx.fillText(fmtT(tEnd, true), R, B + 11);

    if (el) { el.textContent = fmtMoney(cur); el.style.color = cur >= 0 ? "var(--up)" : "var(--down)"; }
    if (dd) {
      let peak = pts[0].y, mdd = 0;
      for (const pt of pts) {
        if (pt.y > peak) peak = pt.y;
        const d = pt.y - peak;
        if (d < mdd) mdd = d;
      }
      dd.textContent = "浮盈 " + fmtMoney(un) + " · 峰值 " + fmtShort(peak) +
        " · 最大回撤 " + fmtShort(mdd) + " · 已成交 " + EQEV.filter(e => e.ts <= tEnd).length + " 笔";
    }
  }

  function draw() {
    if (!S) return;
    maybeLoad();
    const P = { l: 8, r: W - 66, t: 12, b: H - 26 };
    const priceH = (P.b - P.t) * 0.76;
    const volT = P.t + priceH + 16, volB = P.b;

    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = "#0b0e13";
    ctx.fillRect(0, 0, W, H);

    const v = viewRange();
    let hi = -Infinity, lo = Infinity, maxVol = 0;
    for (let i = v.left; i <= v.right; i++) {
      const hh = S.h[i], ll = S.l[i];
      if (hh !== hh || ll !== ll) continue;     // 该根还没加载
      if (hh > hi) hi = hh;
      if (ll < lo) lo = ll;
      if (S.v[i] > maxVol) maxVol = S.v[i];
    }
    if (!isFinite(hi)) { hi = 1; lo = 0; }
    const padY = (hi - lo) * 0.08 || hi * 0.001;
    hi += padY; lo -= padY;
    const n = v.right - v.left + 1;
    const cw = (P.r - P.l) / n;
    const bw = Math.max(1, cw * 0.66);

    const yOf = (p) => P.t + (hi - p) / (hi - lo) * priceH;
    const yVol = (val) => volB - (maxVol ? val / maxVol : 0) * (volB - volT - 6);

    /* --- 网格 + 价格轴 --- */
    ctx.font = "11px ui-monospace, Menlo, monospace";
    ctx.textBaseline = "middle";
    let lastPrice = S.c[v.right];
    for (let i = v.right; i >= v.left && lastPrice !== lastPrice; i--) lastPrice = S.c[i];
    if (!isFinite(hi) || !isFinite(lo)) {
      /* 这一屏一根都没载入：给个明确提示，别让人以为画面坏了 */
      ctx.fillStyle = "#6d7889"; ctx.font = "11px ui-monospace, Menlo, monospace";
      ctx.textAlign = "center"; ctx.textBaseline = "middle";
      ctx.fillText("这一屏还在载入……", (P.l + P.r) / 2, P.t + priceH / 2);
      return;
    }
    if (lastPrice !== lastPrice) lastPrice = (hi + lo) / 2;
    const lastY = yOf(lastPrice);
    const steps = 5;
    for (let k = 0; k <= steps; k++) {
      const p = lo + (hi - lo) * (k / steps);
      const y = Math.round(yOf(p)) + 0.5;
      ctx.strokeStyle = "rgba(255,255,255,.045)";
      ctx.beginPath(); ctx.moveTo(P.l, y); ctx.lineTo(P.r, y); ctx.stroke();
      if (Math.abs(y - lastY) < 11) continue;   // 避开右侧现价标签
      ctx.fillStyle = "#7d8899";
      ctx.textAlign = "left";
      ctx.fillText(fmtP(p), P.r + 8, y);
    }

    /* --- 时间轴 --- */
    const plotW = P.r - P.l;
    const span = S.t[v.right] - S.t[v.left];
    const withDate = span > 20 * 3600 * 1000;
    let ticks = Math.floor(plotW / 92);
    ticks = Math.max(2, Math.min(6, ticks));
    for (let k = 0; k <= ticks; k++) {
      const idx = Math.min(v.right, v.left + Math.round((n - 1) * k / ticks));
      const x = P.l + (idx - v.left + 0.5) * cw;
      const lbl = fmtT(S.t[idx], withDate);
      ctx.fillStyle = "#6d7889";
      if (x < P.l + 28) { ctx.textAlign = "left"; ctx.fillText(lbl, P.l + 2, P.b + 13); }
      else if (x > P.r - 28) { ctx.textAlign = "right"; ctx.fillText(lbl, P.r - 2, P.b + 13); }
      else { ctx.textAlign = "center"; ctx.fillText(lbl, x, P.b + 13); }
    }

    /* --- 成交量 --- */
    for (let i = v.left; i <= v.right; i++) {
      const x = P.l + (i - v.left + 0.5) * cw;
      const up = S.c[i] >= S.o[i];
      ctx.fillStyle = up ? "rgba(14,203,129,.45)" : "rgba(246,70,93,.45)";
      const y1 = yVol(S.v[i]);
      ctx.fillRect(x - bw / 2, y1, bw, volB - y1);
    }
    ctx.strokeStyle = "rgba(255,255,255,.06)";
    ctx.beginPath(); ctx.moveTo(P.l, volT - 6.5); ctx.lineTo(P.r, volT - 6.5); ctx.stroke();
    ctx.fillStyle = "#5f6a7a"; ctx.textAlign = "left";
    ctx.fillText("VOL", P.l + 2, volT + 4);

    /* --- K 线 --- */
    for (let i = v.left; i <= v.right; i++) {
      const x = Math.round(P.l + (i - v.left + 0.5) * cw) + 0.5;
      const up = S.c[i] >= S.o[i];
      const col = up ? "#0ecb81" : "#f6465d";
      ctx.strokeStyle = col;
      ctx.beginPath();
      ctx.moveTo(x, yOf(S.h[i]));
      ctx.lineTo(x, yOf(S.l[i]));
      ctx.stroke();
      const y1 = yOf(Math.max(S.o[i], S.c[i]));
      const y2 = yOf(Math.min(S.o[i], S.c[i]));
      ctx.fillStyle = col;
      ctx.fillRect(x - bw / 2, y1, bw, Math.max(1, y2 - y1));
    }

    /* --- 买卖点标记（只画已经回放到的） --- */
    marginPos = [];
    if (showTrades) {
      const list = tradesOf(sym);
      const rightTs = S.t[v.right];
      for (let k = 0; k < list.length; k++) {
        const tr = list[k];
        if (tr[0] > rightTs) break;
        const i = idxOfTs(tr[0]);
        if (i < v.left - 1 || i > v.right + 1) continue;
        const x = P.l + (i - v.left + 0.5) * cw;
        const isBuy = tr[1] > 0;
        const baseY = isBuy ? yOf(Math.min(S.l[i], tr[3])) : yOf(Math.max(S.h[i], tr[3]));
        const r = 7;
        const y = isBuy ? baseY + r + 4 : baseY - r - 4;
        /* 与 K 线的细连线，指向成交的那一根 */
        ctx.strokeStyle = isBuy ? "rgba(14,203,129,.5)" : "rgba(246,70,93,.5)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x, isBuy ? y - r : y + r);
        ctx.lineTo(x, baseY);
        ctx.stroke();
        /* 三角标记 */
        ctx.beginPath();
        if (isBuy) {
          ctx.moveTo(x, y - r);
          ctx.lineTo(x + r * 0.86, y + r * 0.82);
          ctx.lineTo(x - r * 0.86, y + r * 0.82);
        } else {
          ctx.moveTo(x, y + r);
          ctx.lineTo(x + r * 0.86, y - r * 0.82);
          ctx.lineTo(x - r * 0.86, y - r * 0.82);
        }
        ctx.closePath();
        ctx.fillStyle = isBuy ? "#0ecb81" : "#f6465d";
        ctx.fill();
        ctx.strokeStyle = "rgba(6,9,13,.9)";
        ctx.lineWidth = 1.2;
        ctx.stroke();
        /* 买卖文字标签，缩得太小时省略 */
        if (cw >= 7) {
          ctx.font = "bold 9.5px ui-monospace, Menlo, monospace";
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillStyle = isBuy ? "#0ecb81" : "#f6465d";
          ctx.fillText(isBuy ? "买" : "卖", x, isBuy ? y + r + 10 : y - r - 10);
        }
        marginPos.push({ x: x, y: y, tr: tr });
      }
    }

    /* --- 当前收盘价线 --- */
    const last = lastPrice;
    const yl = Math.round(lastY) + 0.5;
    ctx.strokeStyle = "rgba(240,185,11,.55)";
    ctx.setLineDash([4, 4]);
    ctx.beginPath(); ctx.moveTo(P.l, yl); ctx.lineTo(P.r, yl); ctx.stroke();
    ctx.setLineDash([]);
    const label = fmtP(last);
    ctx.font = "11px ui-monospace, Menlo, monospace";
    const tw = ctx.measureText(label).width + 12;
    ctx.fillStyle = "#f0b90b";
    ctx.fillRect(P.r + 2, yl - 9, tw, 18);
    ctx.fillStyle = "#0b0e13"; ctx.textAlign = "center";
    ctx.fillText(label, P.r + 2 + tw / 2, yl);

    /* --- 十字光标 --- */
    if (hover >= v.left && hover <= v.right) {
      const x = Math.round(P.l + (hover - v.left + 0.5) * cw) + 0.5;
      const y = yOf(S.c[hover]);
      ctx.strokeStyle = "rgba(255,255,255,.22)";
      ctx.setLineDash([2, 3]);
      ctx.beginPath(); ctx.moveTo(x, P.t); ctx.lineTo(x, volB); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(P.l, y); ctx.lineTo(P.r, y); ctx.stroke();
      ctx.setLineDash([]);
    }

    drawEquity();
  }

  /* ---------- 图上左侧：实时持仓 + 最近成交 ---------- */
  const SYM_NAME = { BTCUSDT: "BTC", ETHUSDT: "ETH" };
  const fmtQ2 = (v) => (Math.round(v * 100) / 100).toLocaleString("en-US", { maximumFractionDigits: 2 });

  function stateAt(key, untilTs) {
    let qty = 0, avg = 0, real = 0;
    for (const tr of tradesOf(key)) {
      if (tr[0] > untilTs) break;
      const q = tr[2], price = tr[3], signed = tr[1] * q, fee = tr[4] || 0;
      real -= fee;
      if (qty === 0) { qty = signed; avg = price; }
      else if (Math.sign(signed) === Math.sign(qty)) {
        avg = (Math.abs(qty) * avg + q * price) / (Math.abs(qty) + q);
        qty += signed;
      } else {
        const closeQty = Math.min(q, Math.abs(qty));
        real += (price - avg) * closeQty * Math.sign(qty);
        const prev = qty;
        qty += signed;
        if (qty !== 0 && Math.sign(qty) !== Math.sign(prev)) avg = price;
      }
    }
    return { qty: qty, avg: avg, real: real };
  }

  function closeAt(key, ts) {
    parseSeries(key);
    const src = cache[key];
    const j = Math.max(0, Math.min(src.n - 1, Math.round((ts - src.t[0]) / 60000)));
    return src.c[j];
  }

  function updateHud() {
    if (!S) return;
    const i = cursor;
    const ts = S.t[i] + 60000 * (mult - 1);
    const o = S.o[i], h = S.h[i], l = S.l[i], c = S.c[i], vol = S.v[i];
    const prev = i > 0 ? S.c[i - 1] : o;
    const chg = prev ? (c / prev - 1) * 100 : 0;
    const cls = chg >= 0 ? "up" : "down";
    const unit = UNIT();

    /* --- 图上 HUD：当前 K 线 --- */
    const hTime = $("hudTime");
    if (hTime) hTime.textContent = fmtT(S.t[i], true);
    const kC = $("kC");
    if (kC && c !== c) {
      kC.textContent = "—";
      kC.className = "hk-p";
      $("kChg").textContent = "";
      ["kO", "kH", "kL", "kCl", "kV"].forEach((id) => { $(id).textContent = "—"; });
    } else if (kC) {
      kC.textContent = fmtP(c);
      kC.className = "hk-p " + cls;
      const kChg = $("kChg");
      kChg.textContent = fmtPct(chg);
      kChg.className = "hk-chg " + cls;
      $("kO").textContent = fmtP(o);
      $("kH").textContent = fmtP(h);
      $("kL").textContent = fmtP(l);
      $("kCl").textContent = fmtP(c);
      $("kV").textContent = fmtV(vol) + " " + unit;
    }

    /* --- 侧栏：实时持仓（两品种 + 合计） --- */
    const rowsEl = $("posRows");
    if (!rowsEl) return;
    let rows = "", tot = 0, real = 0, any = false;
    Object.keys(DATA).forEach((k) => {
      const st = stateAt(k, ts);
      const nm = SYM_NAME[k] || k;
      real += st.real;
      if (st.qty === 0) {
        rows += '<div class="pr"><div class="pr1"><span class="sym">' + nm + '</span>' +
          '<span class="flat">空仓</span></div></div>';
        return;
      }
      any = true;
      const mark = closeAt(k, ts);
      const up = (mark - st.avg) * st.qty;
      if (mark === mark) tot += up;
      const isLong = st.qty > 0;
      rows += '<div class="pr"><div class="pr1">' +
        '<span class="sym">' + nm + '</span>' +
        '<span class="dir ' + (isLong ? "up" : "down") + '">' + (isLong ? "多" : "空") + '</span>' +
        '<span class="q">' + fmtQ2(Math.abs(st.qty)) + ' ' + nm + '</span>' +
        '<span class="p ' + (mark !== mark ? "" : up >= 0 ? "up" : "down") + '">' +
        (mark !== mark ? "—" : fmtMoney(up)) + '</span>' +
        '</div><div class="pr2">均价 ' + fmtP(st.avg) + '</div></div>';
    });
    rowsEl.innerHTML = rows;
    const totEl = $("posTot");
    totEl.textContent = any ? fmtMoney(tot) : "—";
    totEl.className = "v " + (any ? (tot >= 0 ? "up" : "down") : "flat");
    const realEl = $("posReal");
    realEl.textContent = real === 0 ? "—" : fmtMoney(real);
    realEl.className = "v " + (real === 0 ? "flat" : real >= 0 ? "up" : "down");
    const pt = $("posTime");
    if (pt) pt.textContent = fmtT(ts, true);
    if (ts + 0 && (!lastPos || ts - lastPos > 1500)) { lastPos = ts; savePos(); }

    /* --- 侧栏：交易活动（最近成交） --- */
    const ev = [];
    Object.keys(DATA).forEach((k) => {
      for (const tr of tradesOf(k)) {
        if (tr[0] > ts) break;
        ev.push([tr[0], k, tr]);
      }
    });
    ev.sort((a, b) => b[0] - a[0]);
    const actEl = $("actList"), hint = $("actHint");
    if (hint) hint.textContent = ev.length ? "共 " + ev.length + " 笔" : "—";
    if (!actEl) return;
    if (!ev.length) { actEl.innerHTML = '<div class="empty">到当前 K 线还没有成交</div>'; return; }
    actEl.innerHTML = ev.slice(0, 8).map((e, idx) => {
      const tr = e[2], isBuy = tr[1] > 0;
      const act = (tr[5] || "").match(/开多|开空|平多|平空/);
      return '<div class="ha' + (idx === 0 ? " on" : "") + '">' +
        '<span class="tm">' + fmtT(e[0], true) + '</span>' +
        '<span class="tag ' + (isBuy ? "up" : "down") + '">' + (isBuy ? "买" : "卖") + '</span>' +
        '<span class="q">' + fmtQ2(tr[2]) + ' ' + (SYM_NAME[e[1]] || e[1]) + '</span>' +
        '<span class="avg">@' + fmtP(tr[3]) + '</span>' +
        '<span class="avg" style="margin-left:auto">' + (act ? act[0] : "") + '</span></div>';
    }).join("");
  }

  /* ---------- 侧栏 ---------- */
  function updatePanel() {
    if (!S) return;
    const i = cursor;
    if (segStart > i) segStart = i;
    const o = S.o[i], h = S.h[i], l = S.l[i], c = S.c[i], vol = S.v[i];
    const loaded = c === c;
    const prev = i > 0 ? S.c[i - 1] : o;
    const chg = prev ? (c / prev - 1) * 100 : 0;
    const cls = chg >= 0 ? "up" : "down";


    updateHud();

    const total = S.n - segStart;
    const done = i - segStart + 1;
    document.getElementById("progress").textContent =
      fmtT(S.t[i], true) + "  ·  " + done.toLocaleString() + " / " + total.toLocaleString();
    const scrub = document.getElementById("scrub");
    scrub.max = String(S.n - 1);
    scrub.value = String(i);

    /* 移动端紧凑信息条 */
    const mp = document.getElementById("mPrice");
    if (mp) {
      mp.textContent = loaded ? fmtP(c) : "读取中…";
      mp.className = "m-price " + cls;
      const mc = document.getElementById("mChg");
      mc.textContent = fmtPct(chg);
      mc.className = "m-chg " + cls;
      document.getElementById("mMeta").textContent =
        fmtT(S.t[i], true) + "  ·  " + done.toLocaleString() + "/" + total.toLocaleString();
    }

    renderPositionAndTrades(i, c);

    /* 移动端把持仓压进信息条（侧栏在窄屏是隐藏的） */
    if (mp) {
      const st = positionAt(i);
      const posTxt = st.qty > 0 ? "多 " + fmtQty(st.qty)
        : st.qty < 0 ? "空 " + fmtQty(-st.qty) : "空仓";
      document.getElementById("mMeta").textContent +=
        "  ·  " + posTxt + (st.qty === 0 ? "" : " @ " + fmtP(st.avg));
    }
  }

  /* 持仓 + 成交记录 */
  let tradeSig = "";
  function renderPositionAndTrades(i, close) {
    const st = positionAt(i);
    const unit = UNIT();

    /* 持仓统一在 updateHud 里渲染（侧栏顶部 + 图上 HUD） */

    document.getElementById("tradeCount").textContent =
      st.rows.length ? "（" + st.rows.length + " 笔 / 共 " + tradesOf(sym).length + " 笔）" : "";

    /* --- 成交记录：只在内容变化时重建，避免滚动位置乱跳 --- */
    const sig = sym + "|" + st.rows.length;
    if (sig !== tradeSig) {
      tradeSig = sig;
      const box = document.getElementById("tradeList");
      if (!st.rows.length) {
        box.innerHTML = '<div class="empty">到当前这根 K 线为止还没有成交</div>';
      } else {
        const html = st.rows.map((r, k) => {
          const isBuy = r.dir > 0;
          const amt = r.price * r.qty;
          const pnlHtml = r.pnl === null ? "" :
            '<span class="pnl ' + (r.pnl >= 0 ? "up" : "down") + '">' +
            (r.pnl >= 0 ? "+" : "−") + Math.abs(r.pnl).toFixed(2) + "</span>";
          const noteHtml = r.note ? '<div class="note">' + r.note + '</div>' : "";
          return '<div class="tr' + (k === st.rows.length - 1 ? " latest" : "") + '">' +
            '<span class="tag ' + (isBuy ? "buy" : "sell") + '">' + (isBuy ? "买入" : "卖出") + '</span>' +
            '<div class="main">' +
              '<div class="line1"><span><span class="q">' + fmtQty(r.qty) + " " + unit + '</span>' +
              ' <span class="p">@ ' + fmtP(r.price) + '</span></span>' + pnlHtml + '</div>' +
              '<div class="line2">' + fmtT(r.ts, true) + "  ·  " + amt.toLocaleString("en-US", { maximumFractionDigits: 0 }) + " USDT" + '</div>' +
              noteHtml +
            '</div></div>';
        }).reverse().join("");
        box.innerHTML = html;
      }
      box.scrollTop = 0;   // 最新一笔在最上面
    }
  }

  /* ---------- 交互 ---------- */
  const $ = (id) => document.getElementById(id);

  function setPlaying(on) {
    playing = on;
    wantPlay = on;
    const b = $("play");
    b.textContent = on ? "⏸ 暂停" : "▶ 播放";
    b.classList.toggle("playing", on);
    if (on) { lastTs = 0; acc = 0; }
  }

  function step(n) {
    cursor = Math.max(0, Math.min(S.n - 1, cursor + n));
    shift = 0;
    draw(); updatePanel();
  }

  function setFromDate(str) {
    if (!str) return;
    const t0 = Date.parse(str + "T00:00:00+08:00");
    let idx = 0;
    for (let i = 0; i < S.n; i++) { if (S.t[i] >= t0) { idx = i; break; } }
    cursor = idx; segStart = idx; shift = 0;
    setPlaying(false);
    savePos();
    draw(); updatePanel();
  }

  $("play").addEventListener("click", () => {
    if (cursor >= S.n - 1) { cursor = Math.max(0, S.n - 2); }
    setPlaying(!playing);
  });
  $("next").addEventListener("click", () => { setPlaying(false); step(1); });
  $("prev").addEventListener("click", () => { setPlaying(false); step(-1); });
  $("next10").addEventListener("click", () => { setPlaying(false); step(10); });
  $("prev10").addEventListener("click", () => { setPlaying(false); step(-10); });
  $("toStart").addEventListener("click", () => {
    setPlaying(false); cursor = segStart; shift = 0; draw(); updatePanel();
  });
  $("jumpBtn").addEventListener("click", () => setFromDate($("jumpDate").value));
  $("jumpDate").addEventListener("change", () => setFromDate($("jumpDate").value));

  $("scrub").addEventListener("input", (e) => {
    setPlaying(false);
    cursor = parseInt(e.target.value, 10);
    if (cursor < segStart) segStart = cursor;
    shift = 0; draw(); updatePanel();
  });

  document.getElementById("symSeg").addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    [...e.currentTarget.children].forEach((x) => x.classList.remove("on"));
    b.classList.add("on");
    sym = b.dataset.sym;
    setPlaying(false);
    S = buildSeries(sym, mult);
    cursor = Math.min(cursor, S.n - 1);
    segStart = Math.min(segStart, cursor);
    shift = 0;
    lastPos = 0; draw(); updatePanel();
  });

  document.getElementById("tfSeg").addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    [...e.currentTarget.children].forEach((x) => x.classList.remove("on"));
    b.classList.add("on");
    mult = parseInt(b.dataset.mult, 10);
    setPlaying(false);
    /* 保持时间位置：按时间戳重新定位 */
    const tCur = S.t[cursor];
    const tSeg = S.t[segStart];
    S = buildSeries(sym, mult);
    let ci = 0, si = 0;
    for (let i = 0; i < S.n; i++) { if (S.t[i] <= tCur) ci = i; }
    for (let i = 0; i < S.n; i++) { if (S.t[i] <= tSeg) si = i; }
    cursor = ci; segStart = si; shift = 0;
    lastPos = 0; draw(); updatePanel();
  });

  document.getElementById("speedSeg").addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    [...e.currentTarget.children].forEach((x) => x.classList.remove("on"));
    b.classList.add("on");
    speed = parseInt(b.dataset.speed, 10);
  });

  /* 滚轮缩放 */
  wrap.addEventListener("wheel", (e) => {
    e.preventDefault();
    const f = e.deltaY > 0 ? 1.15 : 1 / 1.15;
    visible = Math.round(Math.min(600, Math.max(20, visible * f)));
    draw();
  }, { passive: false });

  /* 拖动看历史 */
  let dragging = false, lastX = 0;
  wrap.addEventListener("pointerdown", (e) => {
    dragging = true; lastX = e.clientX; wrap.setPointerCapture(e.pointerId);
  });
  wrap.addEventListener("pointermove", (e) => {
    const r = wrap.getBoundingClientRect();
    if (dragging) {
      const v = viewRange();
      const cw = (W - 74) / (v.right - v.left + 1);
      const d = e.clientX - lastX;
      const bars = Math.round(d / cw);
      if (bars !== 0) {
        shift = Math.max(0, Math.min(cursor, shift + bars));
        lastX = e.clientX;
        draw();
      }
      return;
    }
    /* hover：先判买卖点，再判 K 线 */
    const mx = e.clientX - r.left, my = e.clientY - r.top;
    let hit = null;
    for (let k = 0; k < marginPos.length; k++) {
      const m = marginPos[k];
      if (Math.abs(mx - m.x) <= 9 && Math.abs(my - m.y) <= 9) { hit = m; break; }
    }
    if (hit) {
      const tr = hit.tr;
      const isBuy = tr[1] > 0;
      const amt = tr[3] * tr[2];
      hover = -1;
      tip.style.opacity = "1";
      tip.innerHTML =
        '<b style="color:' + (isBuy ? "#0ecb81" : "#f6465d") + '">' +
        (isBuy ? "买入" : "卖出") + " " + fmtQty(tr[2]) + " " + UNIT() + '</b><br>' +
        '<span class="k">价格</span>' + fmtP(tr[3]) + '<br>' +
        '<span class="k">金额</span>' + amt.toLocaleString("en-US", { maximumFractionDigits: 0 }) + " USDT<br>" +
        '<span class="k">时间</span>' + fmtT(tr[0], true) + '<br>' +
        (tr[4] ? '<span class="k">手续</span>' + tr[4].toFixed(2) + ' USDT<br>' : "") +
        (tr[5] ? '<span style="color:#8b97a8;display:block;margin-top:4px;max-width:210px;white-space:normal">' + tr[5] + '</span>' : "");
      placeTip(mx, my);
      draw();
      return;
    }
    const v = viewRange();
    const n = v.right - v.left + 1;
    const cw = (W - 74) / n;
    const idx = v.left + Math.floor((e.clientX - r.left - 8) / cw);
    if (idx >= v.left && idx <= v.right && idx < S.n) {
      hover = idx;
      const i = idx;
      tip.style.opacity = "1";
      tip.innerHTML =
        '<b>' + fmtT(S.t[i], true) + '</b><br>' +
        '<span class="k">开</span>' + fmtP(S.o[i]) + '<br>' +
        '<span class="k">高</span>' + fmtP(S.h[i]) + '<br>' +
        '<span class="k">低</span>' + fmtP(S.l[i]) + '<br>' +
        '<span class="k">收</span>' + fmtP(S.c[i]) + '<br>' +
        '<span class="k">量</span>' + fmtV(S.v[i]);
      placeTip(mx, my);
    } else {
      hover = -1; tip.style.opacity = "0";
    }
    draw();
  });

  function placeTip(mx, my) {
    const tw = tip.offsetWidth, th = tip.offsetHeight;
    let x = mx + 14, y = my + 14;
    if (x + tw > W - 4) x = mx - tw - 14;
    if (y + th > H - 4) y = my - th - 14;
    tip.style.left = x + "px"; tip.style.top = y + "px";
  }
  wrap.addEventListener("pointerup", () => { dragging = false; });
  wrap.addEventListener("pointerleave", () => { dragging = false; hover = -1; tip.style.opacity = "0"; draw(); });

  /* 买卖点显隐 */
  $("tradeToggle").addEventListener("click", () => {
    showTrades = !showTrades;
    $("tradeToggle").classList.toggle("on", showTrades);
    draw();
  });

  /* 键盘 */
  window.addEventListener("keydown", (e) => {
    if (e.target.tagName === "INPUT") return;
    if (e.code === "Space") { e.preventDefault(); $("play").click(); }
    else if (e.code === "ArrowRight") { e.preventDefault(); setPlaying(false); step(e.shiftKey ? 10 : 1); }
    else if (e.code === "ArrowLeft") { e.preventDefault(); setPlaying(false); step(e.shiftKey ? -10 : -1); }
    else if (e.code === "Home") { e.preventDefault(); $("toStart").click(); }
    else if (e.key === "t" || e.key === "T") { e.preventDefault(); $("tradeToggle").click(); }
  });

  /* ---------- 播放循环 ---------- */
  function loop(ts) {
    try {
      if (playing) {
        if (!lastTs) lastTs = ts;
        const dt = Math.min(2000, ts - lastTs); lastTs = ts;
        acc += (dt / 1000) * speed;
        if (acc >= 1) {
          const inc = Math.floor(acc);
          acc -= inc;
          const next = Math.min(S.n - 1, cursor + inc);
          if (SPLIT && S.c[next] !== S.c[next]) {
            /* 这一根还没到：停在原地等分片，加载完自动续播 */
            acc = 0;
            maybeLoad();
          } else {
            cursor = next;
            shift = 0;
            draw(); updatePanel();
          }
          if (cursor >= S.n - 1) setPlaying(false);
        }
      } else {
        lastTs = 0;
      }
    } catch (e) {
      console.error("回放绘制异常", e);
    } finally {
      requestAnimationFrame(loop);
    }
  }

  /* ---------- 启动 ---------- */
  async function boot() {
    const loading = $("loading");
    if (SPLIT) {
      if (typeof DecompressionStream === "undefined") {
        loading.textContent = "当前浏览器不支持解压，请使用 Chrome / Edge / Safari 16.4 以上版本打开";
        return;
      }
      loading.textContent = "正在按需载入行情…";
    } else {
      try {
        await decodeAll();
      } catch (e) {
        loading.textContent = e.message || "数据加载失败";
        return;
      }
    }

    const pos = readPos();
    let resumeTs = 0;
    if (pos && DATA[pos.sym]) {
      sym = pos.sym;
      mult = parseInt(pos.mult, 10) || 1;
      resumeTs = pos.t || 0;
      const bs = document.querySelector('#symSeg button[data-sym="' + sym + '"]');
      if (bs) { Array.prototype.forEach.call(bs.parentNode.children, (x) => x.classList.remove("on")); bs.classList.add("on"); }
      const bt = document.querySelector('#tfSeg button[data-mult="' + mult + '"]');
      if (bt) { Array.prototype.forEach.call(bt.parentNode.children, (x) => x.classList.remove("on")); bt.classList.add("on"); }
    }

    const eqBuilt = buildEquity();
    EQEV = eqBuilt.EV;
    POS = eqBuilt.POS;
    Object.keys(DATA).forEach((k) => { parseSeries(k); });
    if (SPLIT) {
      /* 只拉要显示的那一片，后面滚到哪再拉哪 */
      const meta = DATA[sym];
      const idx = resumeTs ? Math.max(0, Math.min(meta.n - 1, Math.round((resumeTs - meta.start) / 60000))) : 0;
      await ensureRange(sym, Math.max(0, idx - 16), Math.min(meta.n - 1, idx + 600));
    }
    loading.style.display = "none";
    Object.keys(DATA).forEach((k) => { MTM[k] = buildMtmFor(k); });
    S = buildSeries(sym, mult);
    cursor = Math.min(S.n - 1, 200);
    if (resumeTs) {
      for (let i = S.n - 1; i >= 0; i--) { if (S.t[i] <= resumeTs) { cursor = i; break; } }
    }
    segStart = cursor;

    /* 日期边界按北京时间取，和页内显示保持一致 */
    const dateOf = (ts) => {
      const d = new Date(ts + BJ);
      return d.getUTCFullYear() + "-" + pad(d.getUTCMonth() + 1) + "-" + pad(d.getUTCDate());
    };
    const inp = $("jumpDate");
    inp.min = dateOf(S.t[0]);
    inp.max = dateOf(S.t[S.n - 1]);
    inp.value = dateOf(S.t[Math.min(S.n - 1, 40000)]);

    resize();
    updatePanel();
    requestAnimationFrame(loop);
  }

  boot();
})();
