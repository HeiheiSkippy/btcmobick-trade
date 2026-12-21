// Finds Uniswap v4 pools holding WBMB or MOVN directly on chain, for src/uni-pools.mjs.
//
// GeckoTerminal reports no reserves for a pool until its first swap, so a newly funded pool can be missing from its data.
// PositionManager ids are sequential, so every pool funded through it is found by reading each new id's pool key.
// Pools funded by other contracts are not covered.
import { multicall, v4Id, T } from './bsc.mjs';
import { selector } from './keccak.mjs';

const POSM = '0x7a4a5c919ae2541aed11041a1aeee68f1287f95b';
const QUOTER = '0x9f75dd27d6664c475b90e105573e550ff69437b0';
const ZERO = '0x0000000000000000000000000000000000000000';
const BATCH = 400, WORKERS = 8;
// Ids read per run; a longer backlog continues on the next run.
const MAX_SCAN = 100000;
// A lagging node returns empty data for the newest ids, so the last ones are read again on the next run.
const OVERLAP = 500;
const PROBE_USD = 100, PROBE_MIN_USD = 50;

const word = (v) => BigInt(v).toString(16).padStart(64, '0');
const addrOf = (w) => '0x' + w.slice(-40);

// poolKeys(bytes25) result -> verified pool, or null when it holds neither token.
export function decodeKey(hex, prefix) {
  if (!hex || hex.length < 2 + 64 * 5) return null;
  const w = (k) => hex.slice(2 + 64 * k, 66 + 64 * k);
  const pool = { t0: addrOf(w(0)), t1: addrOf(w(1)), fee: parseInt(w(2), 16), ts: Number(BigInt.asIntN(24, BigInt('0x' + w(3)))), hooks: addrOf(w(4)) };
  if (![pool.t0, pool.t1].some((t) => t === T.WBMB || t === T.MOVN)) return null;
  const id = v4Id(pool.t0, pool.t1, pool.fee, pool.ts, pool.hooks);
  return id.slice(2, 52) === prefix ? { id, ...pool } : null;
}

// Continues from state { scannedTo, pools } and returns the updated state.
export async function discover(state, read = multicall, maxScan = MAX_SCAN) {
  const next = Number(BigInt((await read([[POSM, selector('nextTokenId()')]]))[0]));
  const from = Math.max(1, state.scannedTo - OVERLAP), to = Math.min(next, from + maxScan);
  const starts = [], prefixes = new Set();
  for (let s = from; s < to; s += BATCH) starts.push(s);
  await Promise.all(Array.from({ length: WORKERS }, async () => {
    while (starts.length) {
      const s = starts.shift(), calls = [];
      for (let i = s; i < Math.min(s + BATCH, to); i++) calls.push([POSM, selector('positionInfo(uint256)') + word(i)]);
      for (const r of await read(calls)) if (r && BigInt(r) !== 0n) prefixes.add(r.slice(2, 52));
    }
  }));
  const known = new Set(state.pools.map((p) => p.id.slice(2, 52)));
  const fresh = [...prefixes].filter((p) => !known.has(p));
  const keys = await read(fresh.map((p) => [POSM, selector('poolKeys(bytes25)') + p.padEnd(64, '0')]));
  const found = fresh.map((p, i) => decodeKey(keys[i], p)).filter(Boolean);
  return { at: new Date().toISOString(), scannedTo: Math.max(state.scannedTo, to), behind: next - to, pools: [...state.pools, ...found] };
}

const DECIMALS = { [T.WBMB]: 8, [T.MOVN]: 18, [T.USDT]: 18, [T.USDC]: 18 };
export function quoteCall(pool, tokenIn, raw) {
  return [QUOTER, '0xaa9d21cb' + word(0x20) + word(pool.t0) + word(pool.t1) + word(pool.fee) + word(pool.ts) + word(pool.hooks) +
    word(tokenIn === pool.t0 ? 1 : 0) + word(raw) + word(0x100) + word(0)];
}

// Pools that return at least PROBE_MIN_USD for a PROBE_USD swap in either direction.
// Hooked pools and pools with a token of unknown USD price are left to GeckoTerminal.
export async function usable(pools, read = multicall) {
  const plain = pools.filter((p) => p.hooks === ZERO && DECIMALS[p.t0] && DECIMALS[p.t1]);
  const movnIn = BigInt(PROBE_USD) * 10n ** 18n;
  const pair = plain.filter((p) => [p.t0, p.t1].includes(T.WBMB) && [p.t0, p.t1].includes(T.MOVN));
  const got = (await read(pair.map((p) => quoteCall(p, T.MOVN, movnIn)))).map((r) => (r ? Number(BigInt(r.slice(0, 66))) / 1e8 : 0));
  const bestWbmb = Math.max(0, ...got);
  const usd = { [T.MOVN]: 1, [T.USDT]: 1, [T.USDC]: 1, ...(bestWbmb > 0 ? { [T.WBMB]: PROBE_USD / bestWbmb } : {}) };
  const asks = plain.filter((p) => usd[p.t0] && usd[p.t1]).flatMap((p) => [[p, p.t0, p.t1], [p, p.t1, p.t0]]);
  const res = await read(asks.map(([p, a]) => quoteCall(p, a, BigInt(Math.round(PROBE_USD / usd[a] * 1e8)) * 10n ** BigInt(DECIMALS[a] - 8))));
  const ok = new Set();
  asks.forEach(([p, , out], i) => {
    if (res[i] && Number(BigInt(res[i].slice(0, 66))) / 10 ** DECIMALS[out] * usd[out] >= PROBE_MIN_USD) ok.add(p.id);
  });
  return pools.filter((p) => ok.has(p.id));
}

const SYMBOL = Object.fromEntries(Object.entries(T).map(([k, v]) => [v, k]));
export const poolName = (p) => `${SYMBOL[p.t0] || p.t0.slice(0, 6)} / ${SYMBOL[p.t1] || p.t1.slice(0, 6)} ${p.fee / 10000}%`;
