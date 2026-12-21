import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeKey, discover, usable, poolName } from '../src/uni-v4-discover.mjs';
import { addPools, chainState } from '../src/uni-pools.mjs';
import { T, v4Id } from '../src/bsc.mjs';
import { selector } from '../src/keccak.mjs';

const ZERO = T.BNB;
const word = (v) => BigInt(v).toString(16).padStart(64, '0');
const make = (t0, t1, fee, ts, hooks = ZERO) => ({ id: v4Id(t0, t1, fee, ts, hooks), t0, t1, fee, ts, hooks });
const keyHex = (p) => '0x' + word(p.t0) + word(p.t1) + word(p.fee) + word(p.ts) + word(p.hooks);
const MU69 = make(T.MOVN, T.USDT, 69000, 690);
const OTHER = make(T.USDT, T.USDC, 100, 1);
const WM = make(T.MOVN, T.WBMB, 1000, 10);

test('풀 키에서 계산한 id가 실제 MOVN/USDT 6.9% 풀과 같다', () => {
  assert.equal(MU69.id, '0xc10a2070821ce3576cfd0d411f29313d55955e9813aa68bfd48d56651efb6709');
  assert.equal(poolName(MU69), 'MOVN / USDT 6.9%');
});

test('WBMB·MOVN이 없는 풀과 id가 맞지 않는 키는 버린다', () => {
  assert.deepEqual(decodeKey(keyHex(MU69), MU69.id.slice(2, 52)), MU69);
  assert.equal(decodeKey(keyHex(OTHER), OTHER.id.slice(2, 52)), null);
  assert.equal(decodeKey(keyHex(MU69), OTHER.id.slice(2, 52)), null);
  assert.equal(decodeKey(null, MU69.id.slice(2, 52)), null);
});

// Position number -> pool; numbers not listed are empty.
function chain(next, positions) {
  const asked = [];
  const read = async (calls) => calls.map(([, data]) => {
    if (data === selector('nextTokenId()')) return '0x' + word(next);
    if (data.startsWith(selector('positionInfo(uint256)'))) {
      const id = Number(BigInt('0x' + data.slice(10)));
      asked.push(id);
      return positions[id] ? '0x' + positions[id].id.slice(2, 52) + '0'.repeat(14) : '0x' + word(0);
    }
    const pool = Object.values(positions).find((p) => data.slice(10, 60) === p.id.slice(2, 52));
    return pool ? keyHex(pool) : null;
  });
  return { read, asked };
}

test('지난 번호 뒤를 이어 읽어 새 풀만 더하고, 끝 500개는 다시 읽는다', async () => {
  const { read, asked } = chain(10050, { 9600: WM, 10010: MU69, 10020: OTHER, 10030: MU69 });
  const s = await discover({ scannedTo: 10000, pools: [WM] }, read);
  assert.deepEqual(s.pools.map((p) => p.id), [WM.id, MU69.id]);
  assert.equal(Math.min(...asked), 9500);
  assert.equal(Math.max(...asked), 10049);
  assert.equal(s.scannedTo, 10050);
  assert.equal(s.behind, 0);
});

test('밀린 번호가 많으면 한도까지만 읽고 다음에 이어 간다', async () => {
  const { read } = chain(20000, { 15000: MU69 });
  const a = await discover({ scannedTo: 10000, pools: [] }, read, 3000);
  assert.deepEqual([a.scannedTo, a.behind, a.pools.length], [12500, 7500, 0]);
  const b = await discover(a, read, 3000);
  assert.deepEqual([b.scannedTo, b.pools.length], [15000, 0]);
  const c = await discover(b, read, 3000);
  assert.deepEqual([c.scannedTo, c.pools.length], [17500, 1]);
});

test('100달러를 넣어 한쪽이라도 50달러 넘게 받는 풀만 쓴다', async () => {
  const thin = make(T.MOVN, T.USDT, 100, 1), hooked = make(T.MOVN, T.USDT, 500, 10, '0x00000000000000000000000000000000000000aa');
  const unknown = make('0x1111111111111111111111111111111111111111', T.MOVN, 3000, 60);
  // USD received for $100 by [pool, zeroForOne]; MOVN -> WBMB at 50 USD per WBMB.
  const out = { [MU69.fee]: [92, 0], [WM.fee]: [99, 98], [thin.fee]: [3, 2] };
  const read = async (calls) => calls.map(([, d]) => {
    const w = (k) => BigInt('0x' + d.slice(10 + 64 * k, 74 + 64 * k)), fee = Number(w(3)), zfo = w(6) === 1n;
    if (!out[fee]) throw new Error('묻지 않아야 할 풀');
    const usd = out[fee][zfo ? 0 : 1], toWbmb = fee === WM.fee && zfo;
    return usd ? '0x' + word(toWbmb ? BigInt(usd) * 10n ** 8n / 50n : BigInt(usd) * 10n ** 18n) : null;
  });
  assert.deepEqual((await usable([MU69, WM, thin, hooked, unknown], read)).map((p) => p.id), [MU69.id, WM.id]);
});

test('새 풀을 목록에 넣으면 경로에도 들어가고, 이미 있으면 그대로 둔다', () => {
  const base = { generatedAt: 'x', pools: [{ ...WM, proto: 'v4' }], routes: {} };
  const { data, added } = addPools(base, [MU69, WM]);
  assert.deepEqual(added, [MU69]);
  assert.equal(data.generatedAt, 'x');
  assert.deepEqual(data.routes['MOVN>USDT'], [{ pools: [MU69.id], tokens: [T.MOVN, T.USDT] }]);
  assert.deepEqual(data.routes['WBMB>USDT'], [{ pools: [WM.id, MU69.id], tokens: [T.WBMB, T.MOVN, T.USDT] }]);
  assert.equal(addPools(data, [MU69]).added.length, 0);
});

test('목록 파일의 기록이 시작 목록보다 뒤처지면 시작 목록에서 잇는다', () => {
  const seed = { scannedTo: 100, pools: [] };
  assert.equal(chainState(null, seed), seed);
  assert.equal(chainState({ chain: { scannedTo: 50, pools: [] } }, seed), seed);
  assert.equal(chainState({ chain: { scannedTo: 150, pools: [] } }, seed).scannedTo, 150);
});
