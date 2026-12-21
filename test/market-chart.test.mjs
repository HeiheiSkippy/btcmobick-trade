import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const src = readFileSync(new URL('../site/common.js', import.meta.url), 'utf8');
const fn = (name) => src.match(new RegExp('^function ' + name + '\\([\\s\\S]*?^}', 'm'))[0];
const chartUniHours = runInNewContext(['weightedHours', 'toUsdtHours', 'chartUniHours'].map(fn).join('\n') + '\nchartUniHours');

const HOURS = { u: [[1, 60, 100]], m: [[1, 64, 100]], e: [[1, 0.02, 1]], mu: [[0, 0.5, 1]] };
const LIST = [{ key: 'u', pair: 'WBMB/USDT' }, { key: 'm', pair: 'WBMB/MOVN' }, { key: 'e', pair: 'WBMB/ETH' }, { key: 'mu', pair: 'MOVN/USDT' }];
const run = (eth) => JSON.parse(JSON.stringify(chartUniHours((k) => HOURS[k], LIST, eth)));

test('상대 자산이 다른 풀을 USDT로 환산해 거래량으로 가중 평균하고 거래대금을 더한다', () => {
  // USDT 60 × 100, MOVN 64 × 0.5 = 32 × 50, ETH 0.02 × 3000 = 60 × 3000.
  const [[t, price, volume]] = run([[1, 3000]]);
  assert.deepEqual([t, volume], [1, 3150]);
  assert.ok(Math.abs(price - (60 * 100 + 32 * 50 + 60 * 3000) / 3150) < 1e-9);
});

test('ETH 가격을 받지 못하면 ETH 풀만 뺀다', () => {
  assert.equal(run(null)[0][2], 150);
});
