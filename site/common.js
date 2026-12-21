"use strict";
// Values and helpers shared by both pages. Loaded after engine.js and before the page script,
// which calls commonStart() at the end to begin the shared refresh loops.

var RPC = "https://bsc-dataseed.binance.org";
// Backup node, raced against RPC when it has not answered within RPC_HEDGE_MS (requests sometimes stall for 2-6 s).
var RPC_BACKUP = "https://bsc-rpc.publicnode.com", RPC_HEDGE_MS = 1000;
var BITHUMB_TICKER = "https://api.bithumb.com/v1/ticker?markets=KRW-USDT";

// Uniswap v4 quoter on BSC.
var QUOTER = "0x9F75dD27D6664c475B90e105573E550ff69437B0";
var QUOTE_SELECTOR = "0xaa9d21cb";  // quoteExactInputSingle(((address,address,uint24,int24,address),bool,uint128,bytes))
var QUOTE_EXACT_OUTPUT_SELECTOR = "0x58733073";  // quoteExactOutputSingle, same arguments

var WBMB = "0x9E4c611B834672c3643D9818249366bf65ae4C86";
var MOVN = "0x200b63AA750c901892d4DCf82439860F9C270274";
var USDT = "0x55d398326f99059fF775485246999027B3197955";
var PM   = "0x28e2ea090877bf75740558f6bfb36a5ffee9e9df";

// keccak256(poolId ‖ uint256(6)): storage slot of the pool mapping. Constant, so precomputed.
var SLOT_WBMB_MOVN = "0x918f38e4c2935e49e74d32d294b4e4caa569014f56cf489cde9aa91e1de38b3d";
var SLOT_USDT_WBMB = "0xd0f5f2db549e8effe04d768dd6d78a628cc512c16321835a4c088b276ce1c460";

var FEE = {
  bithumbTrade: 0.0004,
  binanceTrade: 0.001,
  lbankTrade: 0.001,
  maniaSell: 0.005  // Mobickmania charges 0.5% on BMB sells only, taken from the BMB sold
};

var DAYS = ["일", "월", "화", "수", "목", "금", "토"];
var $ = function (id) { return document.getElementById(id); };

function fmt(n, d) {
  if (n === null || n === undefined || !isFinite(n)) return "—";
  return n.toLocaleString("en-US", { minimumFractionDigits: d || 0, maximumFractionDigits: d === undefined ? 2 : d });
}
function pct(x) { return !isFinite(x) ? "—" : (x >= 0 ? "+" : "") + (x * 100).toFixed(2) + "%"; }

function settle(promise) {
  return promise.then(function (v) { return { ok: true, v: v }; }, function () { return { ok: false }; });
}
function json(r) { if (!r.ok) throw new Error(r.status); return r.json(); }

// POSTs a JSON-RPC body and resolves with the parsed reply from whichever node answers first.
// The backup is sent only if RPC is slow or fails, so normal load on it stays near zero.
function rpcPost(body) {
  return new Promise(function (resolve, reject) {
    var settled = false, pending = 0, backupSent = false, timer;
    function send(url) {
      pending++;
      fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: body })
        .then(function (r) { return r.json(); })
        .then(function (j) {
          if (settled) return;
          settled = true; clearTimeout(timer); resolve(j);
        }, function (err) {
          pending--;
          if (settled) return;
          if (!backupSent) { clearTimeout(timer); backup(); return; }
          if (pending === 0) { settled = true; reject(err); }
        });
    }
    function backup() { backupSent = true; send(RPC_BACKUP); }
    send(RPC);
    timer = setTimeout(function () { if (!settled && !backupSent) backup(); }, RPC_HEDGE_MS);
  });
}
function rpc(method, params) {
  return rpcPost(JSON.stringify({ jsonrpc: "2.0", id: 1, method: method, params: params })).then(function (j) {
    if (j.error) throw new Error(j.error.message);
    return j.result;
  });
}
function pad32(a) { return a.toLowerCase().replace("0x", "").padStart(64, "0"); }
function call(to, data) { return rpc("eth_call", [{ to: to, data: data }, "latest"]); }
function scaled(hex, dec) { return Number(BigInt(hex)) / Math.pow(10, dec); }

function poolPrice(slot, dec0, dec1) {
  return call(PM, "0x1e2eaeaf" + slot.slice(2)).then(function (word) {
    var w = BigInt(word);
    if (w === 0n) throw new Error("빈 풀");
    var sqrt = w & ((1n << 160n) - 1n);
    return (Math.pow(Number(sqrt), 2) / Math.pow(2, 192)) * Math.pow(10, dec0 - dec1);
  });
}

// Reference pool for the header MOVN price and the peg view, among the hookless MOVN/USDT v4 pools in the pool list (pegPoolList):
// the one with the most volume in the last hour (GeckoTerminal, via data/uni-gecko.json), which matched the price the Uniswap app shows.
// Without fresh volume data, or with no volume in the last hour, it falls back to the pool a small MOVN sell is filled in (movnPoolPick).
// Re-picked on every read. Before the list loads, only the 0.05% pool is used. Both tokens have 18 decimals, so raw price equals display price.
// Resolves to the pool price (no fees), which the header shows and the calculations use.
var MOVN_POOL = { id: "0x5de52159724f0d421445f4a5eeccc047bb6cc7821a008b7a171d896256d3a217", fee: 500 };
var MOVN_HOUR_MAX_AGE_MS = 30 * 60000;
function feeLabel(pool) { return pool.fee / 1e4 + "%"; }
function movnUsdtPrice() {
  var list = pegPoolList();
  if (!list.length) list = [MOVN_POOL];
  return Promise.all([
    svBatch(list.reduce(function (a, p) { return a.concat([SV_SLOT0 + p.id.slice(2), SV_LIQ + p.id.slice(2)]); }, [])),
    loadUniGecko().catch(function () { return null; })
  ]).then(function (res) {
    var r = res[0], g = res[1];
    // getSlot0 words: sqrtPriceX96, tick, protocolFee, lpFee.
    var cands = list.map(function (p, i) {
      var s0 = r[2 * i].slice(2), word = function (n) { return Number(BigInt("0x" + s0.slice(64 * n, 64 * n + 64))); };
      return { pool: p, sqrt: word(0) / Math.pow(2, 96), L: Number(BigInt(r[2 * i + 1])), protoFee: word(2), lpFee: word(3) || p.fee };
    });
    var best = movnPoolPick(cands);
    if (!best) throw new Error("빈 풀");
    var top = hourTopPool(cands, g);
    if (top) best = { pool: top.pool, price: top.sqrt * top.sqrt };
    // When the reference pool changes, recompute the peg view with the new pool (only if it is on screen).
    if (best.pool.id !== MOVN_POOL.id && typeof PEG !== "undefined" && PEG.at) {
      PEG.at = 0;
      if (onMarketPage()) setTimeout(loadPeg, 0);
    }
    MOVN_POOL = best.pool;
    return best.price;
  });
}

// Among read pools [{ pool, sqrt }], the one with the most volume in the last hour (data/uni-gecko.json movnHour);
// null without fresh volume data or with no volume in the last hour.
function hourTopPool(cands, g) {
  var vol = g && g.movnHour && Date.now() - Date.parse(g.movnHourAt) < MOVN_HOUR_MAX_AGE_MS ? g.movnHour : null, top = null;
  if (vol) cands.forEach(function (c) {
    var v = vol[c.pool.id.toLowerCase()];
    if (c.sqrt > 0 && v > 0 && (!top || v > top.v)) top = { pool: c.pool, sqrt: c.sqrt, v: v };
  });
  return top;
}
// WBMB/MOVN price (WBMB per MOVN, as poolPrice returns) from the hookless v4 pool with the most volume in the last hour,
// else the 0.1% pool. MOVN is token0 (18 decimals) and WBMB token1 (8 decimals).
var WBMB_POOL = null;
function wbmbMovnPrice() {
  var list = poolsBetween(MOVN, WBMB);
  if (!list.length) return poolPrice(SLOT_WBMB_MOVN, 18, 8);
  return Promise.all([
    svBatch(list.map(function (p) { return SV_SLOT0 + p.id.slice(2); })),
    loadUniGecko().catch(function () { return null; })
  ]).then(function (res) {
    var cands = list.map(function (p, i) { return { pool: p, sqrt: Number(BigInt(res[0][i].slice(0, 66))) / Math.pow(2, 96) }; });
    var top = hourTopPool(cands, res[1]) || cands.filter(function (c) { return c.pool.id === MARKET_POOLS.wm10.id && c.sqrt > 0; })[0];
    if (!top) return poolPrice(SLOT_WBMB_MOVN, 18, 8);
    WBMB_POOL = top.pool;
    return top.sqrt * top.sqrt * 1e10;
  });
}

// Rounds to units of 10^4 or 10^8 (Korean man/eok), marking inexact values as approximate.
function man(x) {
  var unit = x >= 1e8 ? 1e8 : 1e4, name = x >= 1e8 ? "억" : "만";
  var v = Math.round(x / unit * 10) / 10;
  return (Math.abs(x - v * unit) < 1 ? "" : "약 ") + v + name;
}

function nextAnnouncement(now) {
  for (var i = 0; i < 8; i++) {
    var kst = new Date(now.getTime() + i * 86400000 + 9 * 3600000);
    var day = kst.getUTCDay();
    if (day === 1 || day === 3 || day === 6) {
      var t = Date.UTC(kst.getUTCFullYear(), kst.getUTCMonth(), kst.getUTCDate(), 3, 0, 0);
      if (t > now.getTime()) return new Date(t);
    }
  }
  return null;
}

// Fetched values. A value never fetched since page load stays null and shows as not received.
// If a later refresh fails, the previous value is kept and shown with its last fetch time and a failure note.
var D = {
  lbank: null,
  usdtKrw: null, usdtAsk: null, usdtBid: null, wbmbInMovn: null, movnUsdt: null,
  wbmbSupply: null, movnSupply: null,
  lbankAsk: null, lbankBid: null, lbankAsks: null, lbankBids: null
};
var loaded = false;

var SRC = {
  bithumb:   { at: null, ok: false },
  pools:     { at: null, ok: false },
  chain:     { at: null, ok: false }
};
function mark(key, ok) { SRC[key].tried = true; SRC[key].ok = ok; if (ok) SRC[key].at = new Date(); }
// Fresh timestamps are green; failed or stale values are orange (.fail, .stale).
function fresh(text) { return '<span class="fresh">' + text + "</span>"; }
function stamp(key, seconds) {
  var s = SRC[key];
  if (s.live) return fresh(hmss(s.at) + " 갱신");
  if (!s.tried) return "불러오는 중";
  if (!s.at) return '<span class="fail">받지 못함</span>';
  var t = seconds ? hmss(s.at) : hm(s.at);
  return s.ok ? fresh(t + " 갱신") : '<span class="fail">' + t + " 값 · 갱신 실패</span>";
}
function has(v) { return typeof v === "number" && isFinite(v); }
// Collapsible help (details.help). Sections that are re-rendered often remember their open state by the data-help key.
var HELP_OPEN = {};
document.addEventListener("toggle", function (e) {
  var key = e.target.getAttribute && e.target.getAttribute("data-help");
  if (key) HELP_OPEN[key] = e.target.open;
}, true);
function helpHtml(key, label, inner) {
  return '<details class="help" data-help="' + key + '"' + (HELP_OPEN[key] ? " open" : "") + "><summary>" + label + "</summary>" + inner + "</details>";
}

function n64(v) { return BigInt(v).toString(16).padStart(64, "0"); }

// Asks how much of the other token comes out for token0 in (zeroForOne) or token1 in.
function quoteData(c0, c1, pool, zeroForOne, amount, exactOutput) {
  return (exactOutput ? QUOTE_EXACT_OUTPUT_SELECTOR : QUOTE_SELECTOR) + n64(0x20)
    + pad32(c0) + pad32(c1) + n64(pool.fee) + n64(pool.tickSpacing) + pad32("0x0")
    + n64(zeroForOne ? 1 : 0) + n64(amount) + n64(0x100) + n64(0);
}
function quote(c0, c1, pool, zeroForOne, amount, exactOutput) {
  return call(QUOTER, quoteData(c0, c1, pool, zeroForOne, amount, exactOutput)).then(function (r) {
    if (!r || r === "0x") throw new Error("빈 견적");
    return BigInt("0x" + r.slice(2, 66));
  });
}

// Uniswap pool and route list from data/uni-pools.json (built by src/uni-pools.mjs).
// If it fails to load, Uniswap quote cells show UNI_FAIL_NOTE and the list is retried every minute.
var UNI = { pools: {}, routes: {}, fromFile: false, loadedAt: 0 }, uniRetryTimer = null;
var UNI_FAIL_NOTE = "유니스왑 풀 목록을 불러오지 못했습니다. 유니스왑 견적은 낼 수 없습니다. 1분 후에 다시 시도합니다.";
function loadUniPools() {
  clearTimeout(uniRetryTimer);
  UNI.loadedAt = Date.now();
  return fetch("data/uni-pools.json", { cache: "no-cache" }).then(json).then(function (j) {
    var list = uniNormalizeList(j);
    list.at = j.generatedAt; list.fromFile = true; list.loadedAt = UNI.loadedAt;
    var wasFailed = UNI.failed;
    UNI = list; UNI_CACHE = {};
  }).catch(function () {
    UNI.failed = true;
    uniRetryTimer = setTimeout(loadUniPools, 60000);
  }).then(function () {
    // Quotes computed before the list arrived are empty, so request them again.
    if (typeof loadPoolSizes === "function") loadPoolSizes();
    // The peg view can run before the list arrives on first open, so read it again once the list is in.
    if (onMarketPage() && PEG && !pegBusy) { PEG.at = 0; loadPeg(); }
  });
}

// Quote calls are batched 20 per Multicall3 eth_call, with up to 8 batches in flight (stays under the public node's rate limit).
// A batch that fails twice falls back to JSON-RPC batch requests of 10. Returns a BigInt or null per call.
var UNI_CHUNK = 20, UNI_CONCURRENCY = 8;
function uniWait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
function uniBatchOld(chunk) {
  var out = [], i = 0;
  function next() {
    if (i >= chunk.length) return Promise.resolve(out);
    var part = chunk.slice(i, i + 10), base = i;
    i += 10;
    return rpcPost(JSON.stringify(part.map(function (c, k) { return { jsonrpc: "2.0", id: k, method: "eth_call", params: [{ to: c.to, data: c.data }, "latest"] }; })))
      .then(function (arr) {
        if (!Array.isArray(arr)) throw new Error("일괄 응답이 아닙니다");
        arr.forEach(function (j) { if (!j.error && j.result && j.result !== "0x") out[base + j.id] = uniReadWord(j.result.slice(2), part[j.id].word); });
        return uniWait(300).then(next);
      });
  }
  return next().then(function () { return chunk.map(function (c, k) { return out[k] === undefined ? null : out[k]; }); });
}
function uniMulticall(calls, size) {
  var chunks = [], out = new Array(calls.length).fill(null), next = 0, n = size || UNI_CHUNK;
  for (var i = 0; i < calls.length; i += n) chunks.push(calls.slice(i, i + n));
  function one(chunk) {
    return call(MULTICALL3, uniEncodeAggregate3(chunk)).then(function (hex) {
      return uniDecodeAggregate3(hex).map(function (b, k) { return uniReadWord(b, chunk[k].word); });
    });
  }
  function worker() {
    if (next >= chunks.length) return Promise.resolve();
    var ci = next++, chunk = chunks[ci];
    return one(chunk).catch(function () { return uniWait(700).then(function () { return one(chunk); }); })
      .catch(function () { return uniBatchOld(chunk); })
      .then(function (res) { res.forEach(function (v, k) { out[ci * n + k] = v; }); }, function () {})
      .then(worker);
  }
  var workers = [];
  for (var w = 0; w < Math.min(UNI_CONCURRENCY, chunks.length); w++) workers.push(worker());
  return Promise.all(workers).then(function () { return out; });
}
// items: [{ hops, amount }], one per route. Calls are grouped by hop index (first pool, then second, then third).
// When buying (exactIn = false), work backwards from the output amount to the required input.
function uniQuotePaths(items, exactIn) {
  var jobs = items.map(function (it) { return { hops: exactIn ? it.hops : it.hops.slice().reverse(), x: it.amount }; });
  var maxHops = Math.max.apply(null, jobs.map(function (j) { return j.hops.length; }));
  var step = Promise.resolve();
  for (var h = 0; h < maxHops; h++) (function (h) {
    step = step.then(function () {
      var live = jobs.filter(function (j) { return j.x !== null && j.x > 0n && h < j.hops.length; });
      if (!live.length) return;
      return uniMulticall(live.map(function (j) { var hop = j.hops[h]; return uniCall(hop.pool, hop.tin, hop.tout, j.x, exactIn); }))
        .then(function (res) { live.forEach(function (j, k) { j.x = res[k]; }); });
    });
  })(h);
  return step.then(function () { return jobs.map(function (j) { return j.x; }); });
}
// Split quote. exactIn: amount of `to` received for raw `from`; otherwise amount of `from` needed for raw `to` (quote).
// Identical requests are reused for 10 seconds (route steps are shared across many paths); no result rejects.
// Two passes to cut the number of calls: first quote 5%, 95% and 100% per route, then drop routes whose 5% is worse than
// the best route's last 5% (the gain from 95% to 100%), since splitting cannot help them. Only the rest get every 5% step.
var UNI_CACHE = {}, UNI_PROBE = [5, 95, 100];
// Route math feeds slightly different amounts into the same swap many times because of earlier fees. With `near`, reuse a
// same-direction quote from the last 10 seconds whose amount is within 1%, scaled proportionally (error < 0.01% on a $100 trade).
var UNI_NEAR = [], UNI_NEAR_TOL = 0.01;
function uniScaled(r, ratio) {
  var k = function (v) { return BigInt(Math.round(Number(v) * ratio)); };
  return { quote: k(r.quote), parts: r.parts.map(function (p) { return { percent: p.percent, route: p.route, q: k(p.q), hops: p.hops }; }) };
}
function uniSplit(from, to, raw, exactIn, near) {
  var key = [from, to, raw, exactIn].join(":").toLowerCase(), hit = UNI_CACHE[key];
  if (hit && Date.now() - hit.at < 10000) return hit.promise;
  var dir = [from, to, exactIn].join(":").toLowerCase(), now = Date.now();
  UNI_NEAR = UNI_NEAR.filter(function (e) { return now - e.at < 10000; });
  if (near) {
    var close = UNI_NEAR.find(function (e) { return e.dir === dir && Math.abs(Number(raw) / e.raw - 1) <= UNI_NEAR_TOL; });
    if (close) return Promise.resolve(uniScaled(close.result, Number(raw) / close.raw));
  }
  if (!UNI.fromFile) return Promise.reject(new Error("유니스왑 풀 목록을 못 불러왔습니다"));
  var routes = uniRouteHops(UNI, from, to);
  var better = function (a, b) { return exactIn ? a > b : a < b; };
  var quotes = {};
  function ask(routeIds, percents) {
    var items = [];
    routeIds.forEach(function (ri) {
      percents.forEach(function (p) { items.push({ hops: routes[ri], amount: raw * BigInt(p) / 100n, route: ri, percent: p }); });
    });
    return uniQuotePaths(items, exactIn).then(function (res) {
      items.forEach(function (it, k) {
        if (res[k] === null || res[k] <= 0n) return;
        (quotes[it.percent] = quotes[it.percent] || []).push({ q: res[k], percent: it.percent, route: it.route,
          pools: routes[it.route].map(function (hop) { return hop.pool.id; }) });
      });
    });
  }
  var quoteOf = function (p, ri) { var x = (quotes[p] || []).find(function (e) { return e.route === ri; }); return x ? x.q : null; };
  var promise = ask(routes.map(function (r, i) { return i; }), UNI_PROBE).then(function () {
    var top = (quotes[100] || []).reduce(function (b, e) { return !b || better(e.q, b.q) ? e : b; }, null);
    var q95 = top && quoteOf(95, top.route);
    var edge = top && q95 !== null ? top.q - q95 : null;
    var keep = routes.map(function (r, i) { return i; }).filter(function (ri) {
      var q5 = quoteOf(5, ri);
      return q5 !== null && (edge === null || (top && ri === top.route) || (exactIn ? q5 >= edge : q5 <= edge));
    });
    var rest = UNI_PERCENTS.filter(function (p) { return UNI_PROBE.indexOf(p) < 0; });
    // Drop the 5%, 95% and 100% quotes of pruned routes from the split search.
    UNI_PROBE.forEach(function (p) { if (quotes[p]) quotes[p] = quotes[p].filter(function (e) { return keep.indexOf(e.route) >= 0; }); });
    return keep.length > 1 ? ask(keep, rest) : null;
  }).then(function () {
    var best = uniBestSplit(quotes, exactIn);
    if (!best) throw new Error("유니스왑 견적을 받지 못했습니다");
    best.parts.forEach(function (part) { part.hops = routes[part.route]; });
    UNI_NEAR.push({ dir: dir, raw: Number(raw), at: Date.now(), result: best });
    return best;
  });
  promise.catch(function () { delete UNI_CACHE[key]; });
  UNI_CACHE[key] = { at: Date.now(), promise: promise };
  return promise;
}

// KST M/D(weekday) HH:MM
function mdhm(d) {
  var k = new Date(d.getTime() + 9 * 3600000);
  return (k.getUTCMonth() + 1) + "/" + k.getUTCDate() + "(" + DAYS[k.getUTCDay()] + ") " + hm(d);
}

// KST HH:MM
function hm(d) {
  var k = new Date(d.getTime() + 9 * 3600000);
  return String(k.getUTCHours()).padStart(2, "0") + ":" + String(k.getUTCMinutes()).padStart(2, "0");
}

// One source: title, update time, bar, and price (native unit → USDT → KRW).
function hmss(d) {
  var k = new Date(d.getTime() + 9 * 3600000);
  return hm(d) + ":" + String(k.getUTCSeconds()).padStart(2, "0");
}

function load() {
  Promise.all([
    USDT_WS.state === "live" ? Promise.resolve({ ok: true, v: null, live: true })
      : settle(Promise.all([
        fetch(BITHUMB_TICKER).then(json).then(function (j) { return Number(j[0].trade_price); }),
        fetch(BITHUMB_USDT_BOOK).then(json).then(function (j) { return j[0].orderbook_units; }, function () { return null; })
      ])),
    settle(Promise.all([wbmbMovnPrice(), movnUsdtPrice()])),
    settle(Promise.all([
      call(WBMB, "0x18160ddd"),
      call(MOVN, "0x18160ddd")
    ]))
  ]).then(function (r) {
    if (!r[0].live) {
      if (r[0].ok) { D.usdtKrw = r[0].v[0]; setUsdtBook(r[0].v[1]); }
      mark("bithumb", r[0].ok);
    }
    if (r[1].ok) { D.wbmbInMovn = 1 / r[1].v[0]; D.movnUsdt = r[1].v[1]; }
    mark("pools", r[1].ok);
    if (r[2].ok) {
      var c = r[2].v;
      D.wbmbSupply = scaled(c[0], 8);
      D.movnSupply = scaled(c[1], 18);
    }
    mark("chain", r[2].ok);

    loaded = true;
    applyLbank();
    lbankRequest();
    renderAll();

    // refresh may rebuild the pool list file, so reload it every 30 minutes.
    if (Date.now() - UNI.loadedAt > 30 * 60 * 1000) loadUniPools();
  });
}


// ── Market price chart: last 7 days of BMB price in USDT, one line each for Uniswap and LBank ──
// Uniswap = hourly closes of the WBMB pools picked by the collector (uni-gecko.json chart), converted to USDT and averaged by volume,
// so a change in which pool trades most does not show up as a jump (a high-fee pool can sit a few % away from the others).
// WBMB/USDT needs no conversion; WBMB/MOVN uses the MOVN/USDT pools and WBMB/ETH uses Binance ETH/USDT, at or before that hour.
// LBank = BMB/USDT hourly close. LBank REST blocks browser requests, so read data/lbank-kline.json saved by the collector.
// Only past hourly candles are drawn; the current 1-unit prices are in the table above the chart (renderMarketNow).
// Bars are hourly volume in USDT. Uniswap = volume of the same WBMB pools, converted the same way;
// LBank = BMB traded × that hour's close. Points are [time ms, price, volume].
var CHART_DAYS = 7;
var CHART = { uni: null, lbank: null, btc: null, eth: null, at: 0, stale: false }, chartHover = false;
// Uniswap rows of the price table: real 1-unit quotes in USDT ({ sell, buy }) over every listed route, split like the trade page,
// price impact included. Each refresh is several RPC calls, so it runs every 30 seconds while the page is visible.
var UNI_LIVE = { wbmb: null, movn: null }, UNI_LIVE_MS = 30000;
function loadUniLive() {
  if (!loaded || !Object.keys(UNI.routes).length) return;
  function pair(token, raw) {
    return Promise.all([uniSplit(token, USDT, raw, true), uniSplit(USDT, token, raw, false)]).then(function (r) {
      return { sell: Number(r[0].quote) / 1e18, buy: Number(r[1].quote) / 1e18 };
    }, function () { return null; });
  }
  Promise.all([pair(WBMB, BigInt("100000000")), pair(MOVN, BigInt("1000000000000000000"))]).then(function (r) {
    if (r[0]) UNI_LIVE.wbmb = r[0];
    if (r[1]) UNI_LIVE.movn = r[1];
    renderMarketNow();
  });
}
// Current BTC and ETH prices (one Binance ticker request, every 10 seconds while visible), shown under the price table.
var BTC_NOW = null, ETH_NOW = null;
function loadBtcNow() {
  fetch("https://data-api.binance.vision/api/v3/ticker/price?symbols=%5B%22BTCUSDT%22%2C%22ETHUSDT%22%5D", { cache: "no-store" }).then(json).then(function (j) {
    (Array.isArray(j) ? j : []).forEach(function (x) {
      var v = Number(x && x.price);
      if (!(v > 0)) return;
      if (x.symbol === "BTCUSDT") BTC_NOW = v; else if (x.symbol === "ETHUSDT") ETH_NOW = v;
    });
    renderMarketNow();
  }, function () {});
}
function binanceHours(symbol) {
  return fetch("https://data-api.binance.vision/api/v3/klines?symbol=" + symbol + "&interval=1h&limit=" + (CHART_DAYS * 24 + 1), { cache: "no-store" })
    .then(json).then(function (k) {
      return (Array.isArray(k) ? k : []).map(function (c) { return [Number(c[0]), Number(c[4])]; })
        .filter(function (c) { return isFinite(c[0]) && c[1] > 0; });
    }, function () { return null; });
}

// ── Uniswap hourly candles, large trades and 24h volume, from two files written by the collector ──
// Visitors' browsers never call GeckoTerminal directly (30 requests/min per IP). Use data/uni-gecko.json, refreshed every 5 minutes,
// and fall back to data/uni-history.json (built from on-chain swaps) when it is missing or empty.
var UNI_GECKO = null, uniGeckoAt = 0;
function loadUniGecko() {
  if (UNI_GECKO && Date.now() - uniGeckoAt < 60000) return Promise.resolve(UNI_GECKO);
  return fetch("data/uni-gecko.json", { cache: "no-cache" }).then(json).then(function (j) {
    if (j && j.at) { UNI_GECKO = j; uniGeckoAt = Date.now(); }
    return UNI_GECKO;
  }, function () { return UNI_GECKO; });
}
// Whether one part of a saved file (candles, large trades, volume) was fetched within maxMin minutes.
function freshAt(iso, maxMin) { var t = Date.parse(iso || ""); return isFinite(t) && Date.now() - t < maxMin * 60000; }
function uniGeckoHours(key) {
  var h = UNI_GECKO && UNI_GECKO.hours && UNI_GECKO.hours[key];
  return (Array.isArray(h) ? h : []).map(function (x) { return [x[0] * 1000, Number(x[1]), Number(x[2])]; })
    .filter(function (x) { return isFinite(x[0]) && x[1] > 0; });
}
var UNI_HIST = null, uniHistAt = 0;
function loadUniHistory() {
  if (UNI_HIST && Date.now() - uniHistAt < 60000) return Promise.resolve(UNI_HIST);
  return fetch("data/uni-history.json", { cache: "no-cache" }).then(json).then(function (j) {
    if (j && j.pools) { UNI_HIST = j; uniHistAt = Date.now(); }
    return UNI_HIST;
  }, function () { return UNI_HIST; });
}
// Hourly candles for one pool as [time ms, close, volume (quote asset)], the same shape as GeckoTerminal currency=token candles.
function uniHistHours(key) {
  var p = UNI_HIST && UNI_HIST.pools && UNI_HIST.pools[key];
  return (p && Array.isArray(p.hours) ? p.hours : []).map(function (h) { return [h[0] * 1000, Number(h[1]), Number(h[2])]; })
    .filter(function (h) { return isFinite(h[0]) && h[1] > 0; });
}
// Last 24h volume in USD. WBMB/MOVN volume is in MOVN, so multiply by the current MOVN price.
function uniHistVolume24(key) {
  var since = Date.now() - 86400000, sum = 0, hours = uniHistHours(key);
  if (!hours.length) return null;
  hours.forEach(function (h) { if (h[0] + 3600000 > since && h[2] > 0) sum += h[2]; });
  return MARKET_POOLS[key].quote === "MOVN" ? (has(D.movnUsdt) ? sum * D.movnUsdt : null) : sum;
}
// Last 7 days of hourly candles for one pool (saved GeckoTerminal candles, else on-chain history), for 7-day averages and time in range.
function uniHours7(key) {
  var since = Date.now() - 7 * 86400000, h = uniGeckoHours(key);
  if (!h.length) h = uniHistHours(key);
  return h.filter(function (x) { return x[0] >= since; });
}
// Average daily USD volume over the last 7 days; null if there is less than a day of candles.
function uniVolumeDay7(key) {
  var h = uniHours7(key), q = usdOf(MARKET_POOLS[key].quote);
  if (h.length < 24 || !has(q)) return null;
  var sum = h.reduce(function (t, x) { return t + (x[2] > 0 ? x[2] : 0); }, 0);
  return sum * q / Math.min(7, (Date.now() - h[0][0]) / 86400000);
}
// Used until the collector has written its own pick.
var CHART_DEFAULT = [{ key: "wm10", pair: "WBMB/MOVN", fee: 1000 }, { key: "wm29", pair: "WBMB/MOVN", fee: 29000 },
  { key: "mu05", pair: "MOVN/USDT", fee: 500 }, { key: "mu30", pair: "MOVN/USDT", fee: 3000 }];
function chartList() { return UNI_GECKO && Array.isArray(UNI_GECKO.chart) && UNI_GECKO.chart.length ? UNI_GECKO.chart : CHART_DEFAULT; }
// Several pools' hourly candles [time, close, volume] -> one series: per hour, closes averaged by volume (plain average if all
// volumes are zero) and volumes summed. Volumes must be in the same asset.
function weightedHours(lists) {
  var by = {};
  lists.forEach(function (list) {
    list.forEach(function (h) {
      var row = by[h[0]] || (by[h[0]] = { pv: 0, v: 0, p: 0, n: 0 }), v = h[2] > 0 ? h[2] : 0;
      row.pv += h[1] * v; row.v += v; row.p += h[1]; row.n++;
    });
  });
  return Object.keys(by).map(Number).sort(function (a, b) { return a - b; }).map(function (t) {
    var r = by[t];
    return [t, r.v > 0 ? r.pv / r.v : r.p / r.n, r.v];
  });
}
// Candles priced in another asset -> USDT, using that asset's latest USDT candle at or before each one. Volume is converted the same way.
function toUsdtHours(list, rate) {
  return list.map(function (x) {
    var m = null;
    for (var i = rate.length - 1; i >= 0; i--) if (rate[i][0] <= x[0]) { m = rate[i]; break; }
    return m ? [x[0], x[1] * m[1], x[2] >= 0 ? x[2] * m[1] : null] : null;
  }).filter(Boolean);
}
// WBMB in USDT per hour over the picked pools. ethHours: Binance ETH/USDT candles; without them the ETH pools are left out.
function chartUniHours(hoursOf, list, ethHours) {
  function of(pair) { return list.filter(function (c) { return c.pair === pair; }).map(function (c) { return hoursOf(c.key); }); }
  var movn = weightedHours(of("MOVN/USDT"));
  return weightedHours(of("WBMB/USDT")
    .concat(of("WBMB/MOVN").map(function (h) { return toUsdtHours(h, movn); }))
    .concat(of("WBMB/ETH").map(function (h) { return toUsdtHours(h, ethHours || []); })));
}
function loadMarketChart() {
  Promise.all([
    loadUniGecko(),
    loadUniHistory(),
    fetch("data/lbank-kline.json", { cache: "no-cache" }).then(json).then(function (j) {
      return (j.candles || []).map(function (c) { return [c[0] * 1000, Number(c[1]), c[2] >= 0 ? Number(c[2]) * Number(c[1]) : null]; })
        .filter(function (c) { return c[1] > 0; });
    }, function () { return null; }),
    binanceHours("BTCUSDT"),
    binanceHours("ETHUSDT")
  ]).then(function (r) {
    // Base series is the saved GeckoTerminal candles, else the last GeckoTerminal candles remembered in this browser.
    // From the base's last (possibly incomplete) candle onward, on-chain history replaces and extends it when available.
    var btc = r[3] && r[3].length ? r[3] : CHART.btc;
    var eth = r[4] && r[4].length ? r[4] : CHART.eth;
    var pools = chartList(), base = chartUniHours(uniGeckoHours, pools, eth), uni;
    if (base.length) {
      try { localStorage.setItem("chart-uni-v4", JSON.stringify(base)); } catch (e) {}
    } else {
      try { base = JSON.parse(localStorage.getItem("chart-uni-v4") || "null"); } catch (e) {}
    }
    var chain = chartUniHours(uniHistHours, pools, eth);
    if (base && base.length) {
      var cutoff = base[base.length - 1][0], tail = chain.filter(function (p) { return p[0] >= cutoff; });
      uni = tail.length ? base.filter(function (p) { return p[0] < cutoff; }).concat(tail) : base;
    } else {
      uni = chain;
    }
    // If neither file has been refreshed for over an hour, warn that recent candles may be missing.
    var stale = !(UNI_GECKO && freshAt(UNI_GECKO.hoursAt, 60)) && !(UNI_HIST && freshAt(UNI_HIST.at, 60));
    if (!has(BTC_NOW) && btc && btc.length) BTC_NOW = btc[btc.length - 1][1];
    if (!has(ETH_NOW) && eth && eth.length) ETH_NOW = eth[eth.length - 1][1];
    CHART = { uni: uni, lbank: r[2], btc: btc, eth: eth, at: Date.now(), stale: stale };
    renderMarketChart();
    renderMarketNow();
  });
}
// Drawn WBMB pools for the note, e.g. " (현재 WBMB/USDT 0.15%·0.5%, WBMB/ETH 0.25%)".
function chartPoolText() {
  var by = {}, order = [];
  chartList().forEach(function (c) {
    if (c.pair === "MOVN/USDT") return;
    if (!by[c.pair]) { by[c.pair] = []; order.push(c.pair); }
    by[c.pair].push(feeLabel(c));
  });
  return order.length ? "(현재 " + order.map(function (k) { return k + " " + by[k].join("·"); }).join(", ") + ")" : "";
}
// Note under the price table and chart, full width: how the table and the chart are computed.
function renderMarketNote() {
  var box = $("market-note");
  if (box) box.innerHTML = helpHtml("market-note", "참고", "<ul><li>위 표는 지금 1개를 살 때·팔 때 가격(수수료 포함)입니다. USDT는 빗썸 최우선 호가에 거래 수수료" +
      "(설정값, 기본 0.04%: 국내 최저 수수료 신청 기준, 미신청 0.25%)를, BMB는 LBank 최우선 호가에 거래 수수료(설정값, 기본 0.1%)를 반영한 값입니다. " +
      "MOVN·WBMB는 거래 비교 화면과 같은 유니스왑 실제 견적(USDT 기준, 여러 경로로 나눠 거래, 1개만큼의 가격 밀림 포함, 가스비 제외)입니다. " +
      "원화 환산은 빗썸 USDT 최근 체결가 기준입니다. 갱신 주기: 유니스왑 30초, 빗썸·LBank·BTC·ETH 10초.</li>" +
      "<li>그래프의 유니스왑은 최근 7일 안에 거래된 주요 WBMB 풀의 1시간 종가를 USDT로 환산해 거래량으로 가중 평균한 값입니다. " +
      "대상 풀은 거래량에 따라 자동으로 정해집니다" + chartPoolText() + ". MOVN은 유니스왑 MOVN/USDT, ETH는 바이낸스 ETH/USDT 가격으로 환산합니다.</li>" +
      "<li>LBank는 BMB/USDT 체결가, BTC·ETH는 바이낸스 BTC/USDT·ETH/USDT 체결가입니다. BTC·ETH 선은 첫 시각을 BMB 선 높이에 맞춘 것이며, 왼쪽 축 숫자는 위가 BTC, 아래가 ETH 가격입니다.</li>" +
      "<li>세로축은 로그 눈금이며, 양쪽 축의 눈금 간격은 같은 변동률입니다.</li>" +
      "<li>거래대금(USDT 환산): 유니스왑은 위 WBMB 풀의 거래량 합, LBank는 BMB 거래량 × 종가입니다. 막대는 두 곳을 쌓은 것입니다.</li></ul>");
}
function renderMarketChart() {
  renderMarketNote();
  var box = $("market-chart");
  if (!CHART.at || chartHover) return;
  var now = Date.now(), x0 = now - CHART_DAYS * 86400000, x1 = now;
  function recent(list) { return (list || []).filter(function (p) { return p[0] >= x0; }); }
  var uni = recent(CHART.uni), lb = recent(CHART.lbank), btc = recent(CHART.btc), eth = recent(CHART.eth);
  if (!uni.length && !lb.length) { box.innerHTML = '<p class="loading">그래프 자료를 받지 못했습니다.</p>'; return; }
  // Price on top (T..PB), volume bars below (VT..VB), dates at the bottom.
  // Narrow screens have no axis numbers; a scrub track at TK between the two charts picks the hour so the finger covers neither.
  var W = Math.max(260, Math.round(box.clientWidth || 320)), narrow = W < 480;
  // BMB price numbers sit on the right axis, BTC on the left. The left margin also holds the volume axis numbers.
  var L = narrow ? 8 : btc.length > 1 || eth.length > 1 ? 50 : 44, R = narrow ? 8 : 44, T = 28, PB = 150, TK = 186;
  var VT = narrow ? 236 : 206, VB = VT + 46, H = VB + 46;
  // Log scale shared by both axes, so equal heights mean equal % moves. BTC and ETH are shifted to start at the BMB line's height.
  var hasBtc = btc.length > 1, hasEth = eth.length > 1, ref = Math.log((uni[0] || lb[0])[1]);
  var off = hasBtc ? ref - Math.log(btc[0][1]) : 0, offE = hasEth ? ref - Math.log(eth[0][1]) : 0;
  var logs = uni.concat(lb).map(function (p) { return Math.log(p[1]); })
    .concat(hasBtc ? btc.map(function (p) { return Math.log(p[1]) + off; }) : [])
    .concat(hasEth ? eth.map(function (p) { return Math.log(p[1]) + offE; }) : []);
  var lo = Math.min.apply(null, logs), hi = Math.max.apply(null, logs), pad = Math.max((hi - lo) * 0.06, 0.004);
  lo -= pad; hi += pad;
  var X = function (t) { return L + (t - x0) / (x1 - x0) * (W - L - R); };
  var Y = function (v) { return T + (hi - Math.log(v)) / (hi - lo) * (PB - T); };
  var YB = function (v) { return T + (hi - Math.log(v) - off) / (hi - lo) * (PB - T); };
  var YE = function (v) { return T + (hi - Math.log(v) - offE) / (hi - lo) * (PB - T); };
  var stepPct = [1, 2, 5, 10, 20, 50].filter(function (s) { return (hi - lo) / Math.log(1 + s / 100) <= 6; })[0] || 100;
  var step = Math.log(1 + stepPct / 100);
  // Hourly volume: merge both venues keyed by candle start hour.
  var vol = {}, volUni = 0, volLb = 0;
  function addVol(list, side) {
    list.forEach(function (p) {
      if (!has(p[2])) return;
      var h = Math.floor(p[0] / 3600000);
      vol[h] = vol[h] || { u: 0, l: 0 };
      vol[h][side] += p[2];
      if (side === "u") volUni += p[2]; else volLb += p[2];
    });
  }
  addVol(uni, "u"); addVol(lb, "l");
  var volMax = Math.max.apply(null, Object.keys(vol).map(function (h) { return vol[h].u + vol[h].l; }).concat([0]));
  // 7-day totals per venue, bigger venue first. Returned as two lines to fit phone width: [label, (amounts)].
  function volCompare() {
    var bigLb = volLb >= volUni;
    return ["7일 합계",
      "(" + (bigLb ? "LBank " + fmt(volLb, 0) + " · 유니스왑 " + fmt(volUni, 0) : "유니스왑 " + fmt(volUni, 0) + " · LBank " + fmt(volLb, 0)) + " USDT)"];
  }
  var svg = '<svg viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="유니스왑과 LBank의 BMB 시장가, BTC·ETH 가격, 시간별 거래대금, USDT, 최근 7일">';
  if (volMax > 0) {
    var bw = Math.max(0.6, (W - L - R) / (CHART_DAYS * 24) - 0.4), VY = function (v) { return (VB - VT) * v / volMax; };
    svg += '<line class="grid" x1="' + L + '" x2="' + (W - R) + '" y1="' + VB + '" y2="' + VB + '"/>' +
      '<line class="grid" x1="' + L + '" x2="' + (W - R) + '" y1="' + VT + '" y2="' + VT + '"/>' +
      (narrow ? "" : '<text x="' + (L - 4) + '" y="' + (VT + 3.5) + '" text-anchor="end">' + fmt(volMax, 0) + "</text>" +
          '<text x="' + (L - 4) + '" y="' + (VB) + '" text-anchor="end">0</text>') +
      '<text class="ax-title" x="4" y="' + (VT - 12) + '">↑ 거래대금 (USDT)</text>';
    Object.keys(vol).forEach(function (h) {
      var x = X(h * 3600000);
      if (x < L || x > W - R) return;
      var hu = VY(vol[h].u), hl = VY(vol[h].l);
      if (hu > 0) svg += '<rect x="' + x.toFixed(1) + '" y="' + (VB - hu).toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + hu.toFixed(1) + '" fill="var(--c-uni)"/>';
      if (hl > 0) svg += '<rect x="' + x.toFixed(1) + '" y="' + (VB - hu - hl).toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + hl.toFixed(1) + '" fill="var(--c-lbank)"/>';
    });
  }
  for (var k = Math.ceil((lo - ref) / step); !narrow && ref + k * step <= hi; k++) {
    var v = Math.exp(ref + k * step), y = Y(v), yv = y.toFixed(1);
    svg += '<line class="grid" x1="' + L + '" x2="' + (W - R) + '" y1="' + yv + '" y2="' + yv + '"/>' +
      '<text x="' + (W - R + 4) + '" y="' + (y + 3.5).toFixed(1) + '">' + v.toFixed(1) + "</text>";
    // With both BTC and ETH, the left axis shows two numbers per grid line: BTC just above, ETH just below.
    var two = hasBtc && hasEth;
    if (hasBtc) svg += '<text class="btc" x="' + (L - 4) + '" y="' + (y + (two ? -1 : 3.5)).toFixed(1) + '" text-anchor="end">' + fmt(v * Math.exp(-off), 0) + "</text>";
    if (hasEth) svg += '<text class="eth" x="' + (L - 4) + '" y="' + (y + (two ? 9 : 3.5)).toFixed(1) + '" text-anchor="end">' + fmt(v * Math.exp(-offE), 0) + "</text>";
  }
  if (hasBtc || hasEth) svg += '<text class="ax-title" x="4" y="' + (T - 12) + '">↑ ' + (hasBtc ? '<tspan class="btc">BTC</tspan>' : "") +
    (hasBtc && hasEth ? " · " : "") + (hasEth ? '<tspan class="eth">ETH</tspan>' : "") + "</text>";
  svg += '<text class="ax-title" x="' + (W - 4) + '" y="' + (T - 12) + '" text-anchor="end">BMB ↑</text>' +
    '<text class="ax-title" x="' + (W - R) + '" y="' + (PB + 16) + '" text-anchor="end">USDT' + (narrow ? "" : " · 눈금 간격 " + stepPct + "%") + " · 1시간 종가</text>";
  if (volMax > 0) svg += '<text class="ax-title" x="' + (W - R) + '" y="' + (H - 18) + '" text-anchor="end">1시간 거래대금 · ' + volCompare()[0] + '</text>' +
    '<text class="ax-title" x="' + (W - R) + '" y="' + (H - 4) + '" text-anchor="end">' + volCompare()[1] + "</text>";
  // Date ticks at KST midnight, counted back from the latest one. A label like "10/10" is about 32px wide,
  // so on narrow screens every other day is labeled to keep them from running together.
  var dayStep = (W - L - R) / CHART_DAYS < 38 ? 2 : 1;
  for (var t = Math.floor((x1 + 9 * 3600000) / 86400000) * 86400000 - 9 * 3600000; t >= x0; t -= dayStep * 86400000) {
    var dt = new Date(t + 9 * 3600000);
    if (X(t) - L < 16 || W - R - X(t) < 16) continue;
    svg += '<text x="' + X(t).toFixed(1) + '" y="' + (VB + 14) + '" text-anchor="middle">' + (dt.getUTCMonth() + 1) + "/" + dt.getUTCDate() + "</text>";
  }
  function line(list, color) {
    return list.length > 1 ? '<polyline fill="none" stroke="' + color + '" stroke-width="2" stroke-linejoin="round" points="' +
      list.map(function (p) { return X(p[0]).toFixed(1) + "," + Y(p[1]).toFixed(1); }).join(" ") + '"/>' : "";
  }
  if (btc.length > 1) svg += '<polyline fill="none" stroke="var(--c-btc)" stroke-width="1.5" stroke-dasharray="4 3" stroke-linejoin="round" points="' +
    btc.map(function (p) { return X(p[0]).toFixed(1) + "," + YB(p[1]).toFixed(1); }).join(" ") + '"/>';
  if (hasEth) svg += '<polyline fill="none" stroke="var(--c-eth)" stroke-width="1.5" stroke-dasharray="1.5 2.5" stroke-linejoin="round" points="' +
    eth.map(function (p) { return X(p[0]).toFixed(1) + "," + YE(p[1]).toFixed(1); }).join(" ") + '"/>';
  svg += line(lb, "var(--c-lbank)") + line(uni, "var(--c-uni)");
  svg += '<line id="mc-cross" x1="0" x2="0" y1="' + T + '" y2="' + VB + '" stroke="var(--faint)" stroke-dasharray="3 3" visibility="hidden"/>' +
    (narrow ? '<line id="mc-hl-l" class="mc-hl" x1="' + L + '" x2="' + (W - R) + '" stroke="var(--c-lbank)" visibility="hidden"/>' +
      '<line id="mc-hl-u" class="mc-hl" x1="' + L + '" x2="' + (W - R) + '" stroke="var(--c-uni)" visibility="hidden"/>' +
      '<line class="mc-track" x1="' + L + '" x2="' + (W - R) + '" y1="' + TK + '" y2="' + TK + '"/>' +
      '<g class="mc-knob"><rect id="mc-knob-r" y="' + (TK - 11) + '" height="22" rx="11"/><text id="mc-knob-t" y="' + (TK + 4) + '" text-anchor="middle"></text></g>' : "") +
    '<circle id="mc-dot-b" r="3" fill="var(--c-btc)" visibility="hidden"/><circle id="mc-dot-e" r="3" fill="var(--c-eth)" visibility="hidden"/><circle id="mc-dot-l" r="3.5" fill="var(--c-lbank)" visibility="hidden"/>' +
    '<circle id="mc-dot-u" r="3.5" fill="var(--c-uni)" visibility="hidden"/>' +
    (narrow ? '<rect id="mc-hit" x="0" y="' + (TK - 22) + '" width="' + W + '" height="44" fill="transparent"/></svg>'
      : '<rect id="mc-hit" x="' + L + '" y="0" width="' + (W - L - R) + '" height="' + H + '" fill="transparent"/></svg>');
  // The current-price line above the chart (#market-now) serves as the legend.
  box.innerHTML = '<div class="tip" id="mc-tip"></div>' + svg + '<figcaption>' + (lb.length ? "" : "LBank 봉을 받지 못함 · ") +
    // Values filled from on-chain history come from the same trades, so no notice; warn only when both files are stale.
    (CHART.stale ? "유니스왑 최근 봉을 받지 못함 · " : "") +
    'On-chain data powered by <a href="https://www.geckoterminal.com/" target="_blank" rel="noopener">GeckoTerminal</a></figcaption>';
  var hit = $("mc-hit"), cross = $("mc-cross"), tip = $("mc-tip"), svgEl = box.querySelector("svg");
  var dots = [["mc-dot-u", Y], ["mc-dot-l", Y], ["mc-dot-b", YB], ["mc-dot-e", YE]].map(function (d) { return { el: $(d[0]), y: d[1] }; });
  function before(list, t) {
    var best = null;
    list.forEach(function (p) { if (p[0] <= t && (!best || p[0] > best[0])) best = p; });
    return best;
  }
  function move(e) {
    chartHover = true;
    var rect = svgEl.getBoundingClientRect(), px = (e.clientX - rect.left) / rect.width * W;
    var t = x0 + (Math.min(Math.max(px, L), W - R) - L) / (W - L - R) * (x1 - x0);
    t = Math.floor(t / 3600000) * 3600000;
    var u = before(uni, t), l = before(lb, t), b = before(btc, t), e = before(eth, t), dt = new Date(t + 9 * 3600000);
    cross.setAttribute("x1", X(t)); cross.setAttribute("x2", X(t)); cross.setAttribute("visibility", "visible");
    [u, l, b, e].forEach(function (p, i) {
      var d = dots[i].el;
      if (!p || (i === 2 && !hasBtc) || (i === 3 && !hasEth)) { d.setAttribute("visibility", "hidden"); return; }
      d.setAttribute("cx", X(t).toFixed(1)); d.setAttribute("cy", dots[i].y(p[1]).toFixed(1)); d.setAttribute("visibility", "visible");
    });
    if (narrow) {
      knob(X(t), (dt.getUTCMonth() + 1) + "/" + dt.getUTCDate() + " " + String(dt.getUTCHours()).padStart(2, "0") + "시");
      [["mc-hl-u", u], ["mc-hl-l", l]].forEach(function (h) {
        var el = $(h[0]);
        if (!h[1]) { el.setAttribute("visibility", "hidden"); return; }
        el.setAttribute("y1", Y(h[1][1]).toFixed(1)); el.setAttribute("y2", Y(h[1][1]).toFixed(1)); el.setAttribute("visibility", "visible");
      });
    }
    var v = vol[Math.floor(t / 3600000)];
    tip.innerHTML = [(dt.getUTCMonth() + 1) + "/" + dt.getUTCDate() + " " + String(dt.getUTCHours()).padStart(2, "0") + "시",
      u ? "유니스왑 <b>" + u[1].toFixed(2) + "</b>" : "",
      l ? "LBank <b>" + l[1].toFixed(2) + "</b>" + (u ? " <small>(" + pct(l[1] / u[1] - 1) + ")</small>" : "") : "",
      b ? "BTC <b>" + fmt(b[1], 0) + "</b>" : "",
      e ? "ETH <b>" + fmt(e[1], 2) + "</b>" : "",
      v && (v.u > 0 || v.l > 0) ? "거래대금 유니스왑 <b>" + fmt(v.u, 0) + "</b> · LBank <b>" + fmt(v.l, 0) + "</b> USDT" : ""]
      .filter(Boolean).map(function (x) { return "<span>" + x + "</span>"; }).join("");
    tip.style.visibility = "visible";
  }
  function knob(x, label) {
    var r = $("mc-knob-r"), txt = $("mc-knob-t");
    txt.textContent = label;
    var w = txt.getComputedTextLength() + 18, kx = Math.min(Math.max(x, L + w / 2), W - R - w / 2);
    txt.setAttribute("x", kx.toFixed(1)); r.setAttribute("x", (kx - w / 2).toFixed(1)); r.setAttribute("width", w.toFixed(1));
  }
  function clear() {
    chartHover = false;
    cross.setAttribute("visibility", "hidden");
    dots.forEach(function (d) { d.el.setAttribute("visibility", "hidden"); });
    tip.style.visibility = "hidden";
    if (narrow) {
      $("mc-hl-u").setAttribute("visibility", "hidden"); $("mc-hl-l").setAttribute("visibility", "hidden");
      knob(W - R, "최근");
    }
  }
  marketChartTipClose = clear;
  if (narrow) {
    // Values show only while the finger is down; releasing returns the knob to the latest hour.
    knob(W - R, "최근");
    hit.addEventListener("pointerdown", function (e) { hit.setPointerCapture(e.pointerId); move(e); });
    hit.addEventListener("pointermove", function (e) { if (hit.hasPointerCapture(e.pointerId)) move(e); });
    hit.addEventListener("pointerup", clear);
    hit.addEventListener("pointercancel", clear);
    return;
  }
  hit.addEventListener("pointermove", move);
  hit.addEventListener("pointerdown", move);
  hit.addEventListener("pointerleave", function (e) { if (e.pointerType === "mouse") clear(); });
}
var marketChartTipClose = null;
document.addEventListener("pointerdown", function (e) {
  if (marketChartTipClose && chartHover && !(e.target.closest && e.target.closest("#mc-hit"))) marketChartTipClose();
});
window.addEventListener("resize", function () { clearTimeout(renderMarketChart.t); renderMarketChart.t = setTimeout(renderMarketChart, 200); });

// Balances of reference addresses: BSC via WBMB/MOVN balanceOf, Mobick chain via the explorer's chain_stats.
// funded_txo_sum − spent_txo_sum matches balanceSat on explorer.mobick.info (checked 2026-09-27).
// Only blockchain.mobick.info allows browser requests, so it is used.
function renderAll() {
  renderMovn();

  if (!$("stamp-supply")) return;  // Supply is shown on the market structure page only.
  $("stamp-supply").innerHTML = stamp("chain");
  var extra = has(D.wbmbSupply) && D.wbmbSupply !== 500000;
  $("wbmb-supply-c").innerHTML = has(D.wbmbSupply) ? "총 발행량 " + man(D.wbmbSupply) +
    (extra ? ' <span style="color:var(--warn)">추가 발행됨</span>' : "") : "받지 못함";
  $("movn-supply-c").textContent = has(D.movnSupply) ? "총 발행량 " + man(D.movnSupply) : "받지 못함";

}

// Bithumb USDT/KRW over websocket: the last trade (the KRW conversion basis) and the best ask/bid (the buy/sell table).
// If disconnected, the 2-minute load() covers both and the socket reconnects after 30 seconds.
// Updates are frequent, so the screen is redrawn at most every 10 seconds.
var USDT_WS_URL = "wss://ws-api.bithumb.com/websocket/v1";
var USDT_WS = { state: "connecting", ws: null, drawTimer: null };
var BITHUMB_USDT_BOOK = "https://api.bithumb.com/v1/orderbook?markets=KRW-USDT";
// Best KRW-USDT ask and bid from Bithumb orderbook units (REST and websocket share the shape); false if unusable.
function setUsdtBook(units) {
  var u = Array.isArray(units) && units[0];
  if (!u || !(u.ask_price > 0) || !(u.bid_price > 0)) return false;
  D.usdtAsk = Number(u.ask_price);
  D.usdtBid = Number(u.bid_price);
  return true;
}

function connectUsdtWs() {
  var ws;
  try { ws = new WebSocket(USDT_WS_URL); } catch (e) { USDT_WS.state = "failed"; return; }
  ws.binaryType = "arraybuffer";
  USDT_WS.ws = ws;
  var ping = null;
  ws.onopen = function () {
    ws.send(JSON.stringify([{ ticket: "btcmobick-" + Math.random().toString(36).slice(2) },
                            { type: "ticker", codes: ["KRW-USDT"] }, { type: "orderbook", codes: ["KRW-USDT"] }]));
    ping = setInterval(function () { if (ws.readyState === 1) ws.send("PING"); }, 60000);
  };
  ws.onmessage = function (ev) {
    var m;
    try {
      m = JSON.parse(typeof ev.data === "string" ? ev.data : new TextDecoder().decode(ev.data));
    } catch (e) { return; }
    if (m.type === "orderbook") {
      if (!setUsdtBook(m.orderbook_units)) return;
    } else if (m.type === "ticker" && m.trade_price > 0) {
      D.usdtKrw = Number(m.trade_price);
    } else {
      return;
    }
    USDT_WS.state = "live";
    SRC.bithumb.live = true;
    mark("bithumb", true);
    if (!USDT_WS.drawTimer) USDT_WS.drawTimer = setTimeout(function () {
      USDT_WS.drawTimer = null;
      if (loaded) renderAll();
    }, 10000);
  };
  ws.onclose = function () {
    clearInterval(ping);
    USDT_WS.ws = null; USDT_WS.state = "failed"; SRC.bithumb.live = false;
    if (loaded) renderAll();
    setTimeout(connectUsdtWs, 30000);
  };
}

var LBANK_WS = "wss://api.lbank.info/ws/V2/";

// Only Uniswap pool prices are re-read every 10 seconds: two requests, light on the public node.
// Supply stays in the 2-minute load().
var POOL_POLL_MS = 10000;
function pollPools() {
  if (!loaded) return;
  Promise.all([wbmbMovnPrice(), movnUsdtPrice()])
    .then(function (r) {
      D.wbmbInMovn = 1 / r[0];
      D.movnUsdt = r[1];
      mark("pools", true);
    }, function () { mark("pools", false); })
    .then(function () {
      renderMovn();
    });
}

function renderMovn() {
  renderMarketNow();
}
// Trading fees from the trade page's inputs when valid, else those inputs' defaults (the market page has no inputs).
// LBank 0.1% (its spot fee table, base tier); Bithumb 0.04% (KRW market rate after opting in; 0.25% without).
function tradeFeeRate(venue, def) {
  try { if (typeof routeTradeFee === "function") return routeTradeFee(venue); } catch (e) {}
  return def;
}
// Price table above the chart: what 1 unit costs to buy and pays to sell right now, fees included.
// USDT = Bithumb best ask × (1 + fee) / best bid × (1 − fee) in KRW; MOVN and WBMB = real 1-unit Uniswap quotes (UNI_LIVE, price
// impact included); BMB on LBank = best ask/bid with its fee. Between the WBMB and BMB rows the cheaper buy and the higher sell are marked.
// Refresh intervals (Uniswap 30 s, Bithumb and LBank websockets redrawn every 10 s) are listed in the chart's note, not per row.
// WBMB, BMB, BTC and ETH also show KRW, converted at Bithumb's last USDT trade.
function renderMarketNow() {
  var w = UNI_LIVE.wbmb, m = UNI_LIVE.movn, live = LBK.state === "live";
  var lf = tradeFeeRate("lbank", 0.001), bf = tradeFeeRate("bithumb", 0.0004);
  var lbMissing = live ? "호가 기다리는 중" : LBK.state === "failed" ? "연결 안 됨" : "연결 중";
  var rows = [
    { name: "USDT", src: "빗썸 · 원", digits: 2,
      buy: has(D.usdtAsk) ? D.usdtAsk * (1 + bf) : null, sell: has(D.usdtBid) ? D.usdtBid * (1 - bf) : null, missing: "받는 중" },
    { name: "MOVN", src: "유니스왑", digits: 4,
      buy: m ? m.buy : null, sell: m ? m.sell : null, missing: "견적 받는 중" },
    { name: "WBMB", cls: "uni", src: "유니스왑", digits: 2, bmb: true,
      buy: w ? w.buy : null, sell: w ? w.sell : null, missing: "견적 받는 중" },
    { name: "BMB", cls: "lbank", src: "LBank", digits: 2, bmb: true,
      buy: live && LBK.ask ? LBK.ask * (1 + lf) : null, sell: live && LBK.bid ? LBK.bid * (1 - lf) : null, missing: lbMissing }
  ];
  var bmb = rows.filter(function (r) { return r.bmb; });
  var buys = bmb.map(function (r) { return r.buy; }).filter(has), sells = bmb.map(function (r) { return r.sell; }).filter(has);
  var bestBuy = buys.length > 1 ? Math.min.apply(null, buys) : null, bestSell = sells.length > 1 ? Math.max.apply(null, sells) : null;
  function krw(v) { return has(D.usdtKrw) ? "<small>₩" + fmt(v * D.usdtKrw, 0) + "</small>" : ""; }
  function cell(r, v, best, missing) {
    if (!has(v)) return '<td><small>' + missing + "</small></td>";
    return "<td" + (r.bmb && v === best ? ' class="best"' : "") + "><b>" + fmt(v, r.digits) + "</b>" + (r.bmb ? krw(v) : "") + "</td>";
  }
  $("market-now").innerHTML = '<table class="now-table"><thead><tr><th>1개 · 수수료 포함</th><th>살 때</th><th>팔 때</th></tr></thead><tbody>' +
    rows.map(function (r) {
      return '<tr><th><i class="' + (r.cls || "none") + '"></i>' + r.name + " <small>" + r.src + "</small></th>" +
        cell(r, r.buy, bestBuy, r.missing) + cell(r, r.sell, bestSell, "") + "</tr>";
    }).join("") + "</tbody></table>" +
    [["btc", "BTC", BTC_NOW, 0], ["eth", "ETH", ETH_NOW, 2]].map(function (c) {
      return has(c[2]) ? '<span class="now-item"><i class="' + c[0] + '"></i><span class="asset">' + c[1] + '</span> <span class="now-val"><b>' + fmt(c[2], c[3]) +
        "</b> USDT" + krw(c[2]) + "</span>" + '<small class="src">바이낸스 최근 체결가</small></span>' : "";
    }).join("");
}
var LBK = { state: "connecting", last: null, ask: null, asks: null, bids: null, depthAt: null, bid: null, ws: null, drawTimer: null, books: {} };

function lbankSend(obj) {
  if (LBK.ws && LBK.ws.readyState === 1) LBK.ws.send(JSON.stringify(obj));
}
function lbankRequest() {
  lbankSend({ action: "request", request: "tick", pair: "bmb_usdt" });
  ["bmb_usdt"].forEach(function (pair) {
    lbankSend({ action: "request", request: "depth", depth: "100", pair: pair });
  });
}

function connectLbank() {
  var ws;
  try { ws = new WebSocket(LBANK_WS); } catch (e) { LBK.state = "failed"; refreshLbank(); return; }
  LBK.ws = ws;
  var giveUp = setTimeout(function () {
    if (LBK.state !== "live") { LBK.state = "failed"; refreshLbank(); }
  }, 10000);
  ws.onopen = function () {
    lbankRequest();
    lbankSend({ action: "subscribe", subscribe: "tick", pair: "bmb_usdt" });
    ["bmb_usdt"].forEach(function (pair) {
      lbankSend({ action: "subscribe", subscribe: "depth", depth: "100", pair: pair });
    });
  };
  ws.onmessage = function (ev) {
    var m;
    try { m = JSON.parse(ev.data); } catch (e) { return; }
    if (m.action === "ping") { lbankSend({ action: "pong", pong: m.ping }); return; }
    if (m.type === "tick" && m.tick && m.tick.latest) {
      LBK.last = Number(m.tick.latest);
    } else if (m.type === "depth") {
      var book = m.depth || m;
      var pair = m.pair || "bmb_usdt";
      var current = LBK.books[pair] || {};
      if (Array.isArray(book.asks)) {
        current.asks = book.asks.map(function (row) { return [Number(row[0]), Number(row[1])]; })
          .filter(function (row) { return has(row[0]) && row[0] > 0 && has(row[1]) && row[1] > 0; })
          .sort(function (a, b) { return a[0] - b[0]; });
      }
      if (Array.isArray(book.bids)) {
        current.bids = book.bids.map(function (row) { return [Number(row[0]), Number(row[1])]; })
          .filter(function (row) { return has(row[0]) && row[0] > 0 && has(row[1]) && row[1] > 0; })
          .sort(function (a, b) { return b[0] - a[0]; });
      }
      if (Array.isArray(book.asks) || Array.isArray(book.bids)) {
        current.at = new Date();
        LBK.books[pair] = current;
      }
      if (pair === "bmb_usdt") {
        // Draw immediately on the first order book instead of waiting 10 seconds, so the fill table does not stay in its loading state.
        var firstBook = !LBK.asks && current.asks;
        LBK.asks = current.asks || null;
        LBK.bids = current.bids || null;
        LBK.ask = LBK.asks && LBK.asks.length ? LBK.asks[0][0] : null;
        LBK.bid = LBK.bids && LBK.bids.length ? LBK.bids[0][0] : null;
        LBK.depthAt = new Date();
        if (firstBook && LBK.state === "live") { LBK.at = new Date(); refreshLbank(); return; }
      }
    } else {
      return;
    }
    // Draw immediately on first connect, then at most every 10 seconds like the Bithumb rate.
    LBK.at = new Date();
    if ((LBK.last || LBK.asks) && LBK.state !== "live") { LBK.state = "live"; clearTimeout(giveUp); refreshLbank(); return; }
    if (!LBK.drawTimer) LBK.drawTimer = setTimeout(function () { LBK.drawTimer = null; refreshLbank(); }, 10000);
  };
  ws.onclose = function () {
    clearTimeout(giveUp);
    LBK.ws = null; LBK.state = "failed"; LBK.last = null; LBK.ask = null; LBK.asks = null; LBK.bids = null; LBK.depthAt = null; LBK.bid = null; LBK.books = {};
    refreshLbank();
    setTimeout(connectLbank, 30000);
  };
}

function applyLbank() {
  var live = LBK.state === "live";
  D.lbank = live && LBK.last ? LBK.last : null;
  D.lbankAsk = live && LBK.ask ? LBK.ask : null;
  D.lbankAsks = live ? LBK.asks : null;
  D.lbankBids = live ? LBK.bids : null;
  D.lbankBid = live && LBK.bid ? LBK.bid : null;
}
function refreshLbank() {
  if (!loaded) return;
  applyLbank();
  renderMarketNow();
}

// Runs periodic jobs only while the page is visible. Hidden tabs make no requests; on return, overdue jobs run once right away.
// This keeps idle tabs from polling the BSC public node, Bithumb and the Mobick explorer.
function everyVisible(fn, ms) {
  var last = Date.now();
  function run() { last = Date.now(); fn(); }
  setInterval(function () { if (!document.hidden) run(); }, ms);
  document.addEventListener("visibilitychange", function () { if (!document.hidden && Date.now() - last >= ms) run(); });
}
// ── Shared by both pages: pool state reads, MOVN reference pool, pool definitions, number formatting ──
// ── Market structure: pool state and liquidity provision calculator ──
// Reads pool state and per-tick liquidity from Uniswap v4 StateView (BSC).
var STATE_VIEW = "0xd13dd3d6e93f276fafc9db9e6bb47c1180aee0c4";

var SV_SLOT0 = "0xc815641c", SV_LIQ = "0xfa6793d5", SV_BITMAP = "0x1c7ccb4c", SV_TICKLIQ = "0xcaedab54";

function int256Hex(v) { return (v < 0 ? (1n << 256n) + BigInt(v) : BigInt(v)).toString(16).padStart(64, "0"); }

function signedWord(hex, from) {
  var v = BigInt("0x" + hex.slice(from, from + 64));
  return v >= (1n << 255n) ? v - (1n << 256n) : v;
}

// Sends StateView calls in batches of 10. If the node briefly rejects or returns empty, that batch is retried after 0.8 s and 1.6 s.
function svBatch(datas) {
  var chunks = [];
  for (var k = 0; k < datas.length; k += 10) chunks.push(datas.slice(k, k + 10));
  function send(chunk, tries) {
    return rpcPost(JSON.stringify(chunk.map(function (d, i) { return { jsonrpc: "2.0", id: i, method: "eth_call", params: [{ to: STATE_VIEW, data: d }, "latest"] }; })))
      .then(function (arr) {
        if (!Array.isArray(arr)) throw new Error("일괄 응답이 아닙니다");
        var out = [];
        arr.forEach(function (j) { out[j.id] = j.result; });
        if (out.length < chunk.length || out.some(function (v) { return typeof v !== "string"; })) throw new Error("빠진 답이 있습니다");
        return out;
      }).catch(function (err) {
        if (tries <= 0) throw err;
        return uniWait(800 * (3 - tries)).then(function () { return send(chunk, tries - 1); });
      });
  }
  return chunks.reduce(function (acc, chunk, ci) {
    return acc.then(function (all) {
      return send(chunk, 2).then(function (out) { out.forEach(function (v, i) { all[ci * 10 + i] = v; }); return all; });
    });
  }, Promise.resolve([]));
}

// Pools holding less than PEG_MIN_RESERVE_USD are left out: the Uniswap router skipped such a pool (0.27%, about $471)
// even though its spot price was higher, so its price could not actually be traded at.
var PEG_MIN_RESERVE_USD = 500;
function poolsBetween(t0, t1) {
  return Object.keys(UNI.pools).map(function (id) { return UNI.pools[id]; }).filter(function (p) {
    return p.proto === "v4" && /^0x0+$/.test(p.hooks) && p.t0 === t0.toLowerCase() && p.t1 === t1.toLowerCase() &&
      !(p.reserveUsd < PEG_MIN_RESERVE_USD);
  });
}
function pegPoolList() { return poolsBetween(MOVN, USDT); }

// Uniswap pools used by the market structure features. The 0.01% and 0.25% MOVN/USDT pools are nearly empty and left out.
// invert: the display price (quote per base) is the inverse of the pool's raw price (token1/token0).
var MARKET_POOLS = {
  mu05: { pair: "MOVN/USDT", name: "MOVN/USDT 0.05%", fee: 500, ts: 10, id: "0x5de52159724f0d421445f4a5eeccc047bb6cc7821a008b7a171d896256d3a217",
    dec0: 18, dec1: 18, base: "MOVN", quote: "USDT", invert: false },
  mu29: { pair: "MOVN/USDT", name: "MOVN/USDT 2.9%", fee: 29000, ts: 290, id: "0x68ed65f5029ed3b40fdb23baadb1ee3b2327eefdb5f08e5d31715a8d8e4ff7f6",
    dec0: 18, dec1: 18, base: "MOVN", quote: "USDT", invert: false },
  wm10: { pair: "WBMB/MOVN", name: "WBMB/MOVN 0.1%", fee: 1000, ts: 10, id: "0x56e0a9b160ade73e83d236e31ef9cb3527905a820c8cb61aba6c949e9472cab6",
    dec0: 18, dec1: 8, base: "WBMB", quote: "MOVN", invert: true }
};

// USD value of one token.
function usdOf(asset) {
  if (asset === "USDT") return 1;
  if (asset === "MOVN") return has(D.movnUsdt) ? D.movnUsdt : null;
  if (asset === "WBMB") return has(D.movnUsdt) && has(D.wbmbInMovn) ? D.movnUsdt * D.wbmbInMovn : null;
  return null;
}

function boardQty(v) { return Number(v.toFixed(v >= 100 ? 2 : 4)).toLocaleString("en-US", { maximumFractionDigits: 4 }); }

// Withdraw fee for sending USDT on one network: { fee, basis }, { missing } if the input is empty, or { skip } if unusable.
// The fee source is shown in parentheses on the fee line, e.g. LBank public value with its time.
function routeWhen(d) {
  var k = new Date(d.getTime() + 9 * 3600000);
  return (k.getUTCMonth() + 1) + "/" + k.getUTCDate() + " " + hm(d);
}

function onMarketPage() { return !!document.getElementById("tab-market"); }
function onTradePage() { return !!document.getElementById("tab-trade"); }
function commonStart() {
  connectLbank();
  connectUsdtWs();
  load();
  everyVisible(load, 120000);
  everyVisible(pollPools, POOL_POLL_MS);
  setTimeout(loadUniLive, 3000);
  everyVisible(loadUniLive, UNI_LIVE_MS);
  // Market price chart: once at start, then candles every 10 minutes.
  setTimeout(loadMarketChart, 1200);
  everyVisible(loadBtcNow, 10000);
  setInterval(function () { if (!document.hidden) loadMarketChart(); }, 10 * 60000);
}
