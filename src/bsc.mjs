// Shared BSC helpers: token addresses, batched contract calls and Uniswap v4 pool ids.
import { keccak256, toHex, fromHex } from './keccak.mjs';

const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11';
const RPC = 'https://bsc-dataseed.binance.org';
const ZERO = '0x0000000000000000000000000000000000000000';

export const T = {
  WBMB: '0x9e4c611b834672c3643d9818249366bf65ae4c86',
  MOVN: '0x200b63aa750c901892d4dcf82439860f9c270274',
  USDT: '0x55d398326f99059ff775485246999027b3197955',
  WBNB: '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c',
  USDC: '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d',
  // Some v4 pools use native BNB (address 0) instead of WBNB; the Uniswap app routes through them (e.g. USDT -> BNB -> ETH -> WBMB).
  BNB: '0x0000000000000000000000000000000000000000',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const word = (hex) => hex.toLowerCase().replace('0x', '').padStart(64, '0');
const int24 = (v) => (v < 0 ? BigInt(v) + (1n << 256n) : BigInt(v)).toString(16).padStart(64, '0');
export const v4Id = (c0, c1, fee, ts, hooks = ZERO) =>
  toHex(keccak256(fromHex(word(c0) + word(c1) + word(fee.toString(16)) + int24(ts) + word(hooks))));

async function rpcCall(to, data) {
  for (let attempt = 0; ; attempt++) {
    try {
      const j = await fetch(RPC, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(20000),
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to, data }, 'latest'] }) }).then((r) => r.json());
      if (j.error) throw new Error(j.error.message);
      return j.result;
    } catch (e) {
      if (attempt >= 2) throw e;
      await sleep(1000 * (attempt + 1));
    }
  }
}
// Batches calls through Multicall3 aggregate3, 100 per eth_call. Returns each call's result hex ('0x...') or null (reverted).
export async function multicall(calls) {
  const out = [];
  for (let i = 0; i < calls.length; i += 100) {
    const chunk = calls.slice(i, i + 100);
    const elems = chunk.map(([to, data]) => {
      const d = data.replace('0x', ''), len = d.length / 2;
      return word(to) + word('1') + word('60') + word(len.toString(16)) + d.padEnd(Math.ceil(len / 32) * 64, '0');
    });
    let off = chunk.length * 32, heads = '';
    for (const e of elems) { heads += word(off.toString(16)); off += e.length / 2; }
    const hex = (await rpcCall(MULTICALL3, '0x82ad56cb' + word('20') + word(chunk.length.toString(16)) + heads + elems.join(''))).slice(2);
    const w = (byte) => Number(BigInt('0x' + hex.slice(byte * 2, byte * 2 + 64)));
    const arr = w(0), n = w(arr), base = arr + 32;
    for (let k = 0; k < n; k++) {
      const e = base + w(base + 32 * k), ok = w(e) === 1, bo = e + w(e + 32), len = w(bo);
      out.push(ok && len > 0 ? '0x' + hex.slice((bo + 32) * 2, (bo + 32 + len) * 2) : null);
    }
  }
  return out;
}
