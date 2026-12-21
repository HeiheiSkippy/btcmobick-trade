import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHours, parseTrades, parseVolumes, parseMovnHour, parseLists, pickChart, collect } from '../src/uni-gecko.mjs';
import { POOLS } from '../src/uni-history.mjs';

const TX = '0x' + 'ab'.repeat(32), WALLET = '0x' + 'cd'.repeat(20);

test('1시간 봉: 종가·거래량만 시각순으로 남긴다', () => {
  const j = { data: { attributes: { ohlcv_list: [[7200, 1, 1, 1, 0.99, 50], [3600, 1, 1, 1, 0.98, 20], [10800, 1, 1, 1, 0, 0]] } } };
  assert.deepEqual(parseHours(j), [[3600, 0.98, 20], [7200, 0.99, 50]]);
  assert.throws(() => parseHours({ data: { attributes: {} } }), /형식/);
});

test('큰 거래: 매수는 받은 양, 매도는 낸 양, 형식이 틀린 주소·해시는 뺀다', () => {
  const t = (kind, extra = {}) => ({ attributes: { kind, block_timestamp: '2026-10-01T00:00:00Z', to_token_amount: '10', from_token_amount: '3',
    volume_in_usd: '1000', tx_from_address: WALLET, tx_hash: TX, ...extra } });
  const rows = parseTrades({ data: [t('buy'), t('sell'), t('buy', { tx_hash: '<script>' })] }, 'mu05');
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => [r.buy, r.qty]), [[true, 10], [false, 3]]);
  assert.equal(rows[0].t, Date.parse('2026-10-01T00:00:00Z') / 1000);
});

test('24시간 거래량: 풀 주소로 키를 찾는다', () => {
  const j = { data: [{ attributes: { address: POOLS.mu05.id, volume_usd: { h24: '123.5' } } }, { attributes: { address: '0xother', volume_usd: { h24: '9' } } }] };
  assert.deepEqual(parseVolumes(j), { mu05: 123.5 });
});

test('MOVN 1시간 거래량: MOVN/USDT·WBMB/MOVN 풀만 주소별로 남긴다', () => {
  const p = (address, base, quote, h1) => ({ attributes: { address, volume_usd: { h1 } },
    relationships: { base_token: { data: { id: 'bsc_' + base } }, quote_token: { data: { id: 'bsc_' + quote } } } });
  const MOVN = '0x200b63AA750c901892d4DCf82439860F9C270274', USDT = '0x55d398326f99059ff775485246999027b3197955', WBMB = '0x9E4c611B834672c3643D9818249366bf65ae4C86', OTHER = '0x' + '11'.repeat(20);
  assert.deepEqual(parseMovnHour({ data: [p('0xAA', MOVN, USDT, '5375.4'), p('0xbb', USDT, MOVN, '0.0'), p('0xcc', MOVN, WBMB, '99'), p('0xdd', MOVN, OTHER, '7')] }),
    { '0xaa': 5375.4, '0xbb': 0, '0xcc': 99 });
  assert.throws(() => parseMovnHour({ data: [p('0xdd', MOVN, OTHER, '7')] }), /h1/);
});

test('받지 못한 부분은 이전 값을 두고, 429는 고장으로 치지 않는다', async () => {
  const chart = [{ key: 'wm10', pair: 'WBMB/MOVN', fee: 1000, flip: false }, { key: 'mu05', pair: 'MOVN/USDT', fee: 500, flip: false }];
  const prev = { chart, hours: { wm10: [[1, 2, 3]], mu05: [[1, 1, 1]] }, hoursAt: 'old', trades: [{ tx: 'old' }], tradesAt: 'old', volume: { mu05: 1 }, volumeAt: 'old', movnHour: { '0xaa': 1 }, movnHourAt: 'old' };
  const get = async (path) => {
    if (path.includes('ohlcv')) throw new Error('요청 제한(429)');
    if (path.includes('trades')) return { data: [] };
    throw new Error('GeckoTerminal 404');
  };
  const { state, problems, limited } = await collect(structuredClone(prev), get);
  assert.equal(state.hoursAt, 'old');
  assert.deepEqual(state.trades, []);
  assert.notEqual(state.tradesAt, 'old');
  assert.equal(state.volumeAt, 'old');
  assert.deepEqual([state.chart.map(({ at, ...c }) => c), state.hours], [chart, prev.hours]);
  assert.equal(limited.length, 1);
  assert.equal(state.movnHourAt, 'old');
  assert.equal(problems.length, 3);
});

const W = '0x9e4c611b834672c3643d9818249366bf65ae4c86', M = '0x200b63aa750c901892d4dcf82439860f9c270274';
const DAY = 86400, NOW = 1000 * DAY;
const pool = (id, pair, fee = 100) => ({ id, pair, fee });

test('그래프 풀: 24시간 거래가 있거나 7일 안에 그려진 풀만, 쌍마다 거래량순 상한까지 고른다', () => {
  const pools = { a: pool('0xa', 'WBMB/USDT'), idle: pool('0xi', 'WBMB/USDT'), ...Object.fromEntries([1, 2, 3, 4].map((n) => ['m' + n, pool('0xm' + n, 'WBMB/MOVN')])) };
  const listed = { '0xa': { h24: 5, base: W }, '0xi': { h24: 0, base: W }, '0xm1': { h24: 10, base: W }, '0xm2': { h24: 20, base: M }, '0xm3': { h24: 30, base: W }, '0xm4': { h24: 1, base: W } };
  // m4 is quiet today but traded 700 over the week, so it outranks m1.
  const state = { chart: [{ key: 'm4', pair: 'WBMB/MOVN', fee: 100, flip: false }], hours: { m4: [[NOW - 2 * DAY, 60, 700]] } };
  const got = pickChart(pools, listed, state, NOW);
  assert.deepEqual(got.map((c) => c.key), ['a', 'm4', 'm3', 'm2']);
  assert.equal(got.find((c) => c.key === 'm2').flip, true);
  assert.equal(got.find((c) => c.key === 'm3').flip, false);
});

test('그래프 풀: 풀 목록에서 빠져도 7일 안의 봉이 있으면 남기고, 그 뒤에는 뺀다', () => {
  const chart = [{ key: '0xgone', pair: 'WBMB/USDT', fee: 9000, flip: true }];
  const at = (days) => pickChart({}, {}, { chart, hours: { '0xgone': [[NOW - days * DAY, 60, 5]] } }, NOW);
  assert.deepEqual(at(6), [{ key: '0xgone', id: '0xgone', pair: 'WBMB/USDT', fee: 9000, flip: true }]);
  assert.deepEqual(at(8), []);
});

test('새로 고른 풀의 봉을 받고, 뒤집힌 풀은 token=quote로 묻는다', async () => {
  const p = (address, base, quote, h24) => ({ attributes: { address, volume_usd: { h1: '1', h24 } }, relationships: { base_token: { data: { id: 'bsc_' + base } }, quote_token: { data: { id: 'bsc_' + quote } } } });
  const asked = [];
  const get = async (path) => {
    asked.push(path);
    if (path.startsWith('tokens/')) return { data: [p('0xNEW', M, W, '50')] };
    if (path.includes('ohlcv')) return { data: { attributes: { ohlcv_list: [[3600, 1, 1, 1, 64, 9]] } } };
    return { data: [{ attributes: { address: POOLS.mu05.id, volume_usd: { h24: '1' } } }] };
  };
  const { state } = await collect(null, get, { trades: false, pools: { '0xnew': pool('0xnew', 'WBMB/MOVN', 49000) } });
  assert.deepEqual(state.chart, [{ key: '0xnew', pair: 'WBMB/MOVN', fee: 49000, flip: true, at: state.hoursAt }]);
  assert.deepEqual(state.hours, { '0xnew': [[3600, 64, 9]] });
  assert.ok(asked.some((x) => x.startsWith('pools/0xnew/ohlcv') && x.endsWith('&token=quote')));
  assert.deepEqual(parseLists([null, { data: [p('0xAB', W, M, '3')] }]), { '0xab': { h24: 3, base: W } });
});

test('봉은 한 번에 5개까지, 받은 지 오래된 풀부터 돌아가며 받는다', async () => {
  const pairs = ['WBMB/USDT', 'WBMB/USDT', 'WBMB/USDT', 'WBMB/USDT', 'WBMB/MOVN', 'WBMB/MOVN', 'WBMB/MOVN'];
  const pools = Object.fromEntries(pairs.map((pair, i) => ['0x' + i, pool('0x' + i, pair)]));
  const asked = [];
  const get = async (path) => {
    if (path.startsWith('tokens/')) return { data: pairs.map((x, i) => ({ attributes: { address: '0x' + i, volume_usd: { h24: String(100 - i) } }, relationships: { base_token: { data: { id: 'bsc_' + W } } } })) };
    if (path.includes('ohlcv')) { asked.push(path.split('/')[1]); return { data: { attributes: { ohlcv_list: [[Math.floor(Date.now() / 1000), 1, 1, 1, 64, 9]] } } }; }
    return { data: [] };
  };
  const first = await collect(null, get, { trades: false, pools });
  assert.deepEqual(asked.splice(0), ['0x0', '0x1', '0x2', '0x3', '0x4']);
  await collect(first.state, get, { trades: false, pools });
  assert.deepEqual(asked.slice(0, 2), ['0x5', '0x6']);
  assert.equal(asked.length, 5);
});
