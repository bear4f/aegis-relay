import test from 'node:test';
import assert from 'node:assert/strict';
import { createRateHistory, liveRate } from '../src/rate-history.js';

test('rate history keeps five minutes in memory, spaced at least two seconds apart', () => {
  const h = createRateHistory();
  const t0 = 1_000_000;
  assert.equal(h.record(10, t0), true);
  assert.equal(h.record(99, t0 + 500), false, 'bursts within the gap are dropped');
  for (let k = 1; k <= 200; k++) h.record(k, t0 + k * 2000);
  const list = h.list(t0 + 400_000);
  assert.ok(list.every(([at]) => at >= t0 + 100_000), 'older than five minutes is trimmed');
  assert.deepEqual(list.at(-1), [t0 + 400_000, 200]);
  assert.equal(h.record(-5, t0 + 402_000), true);
  assert.equal(h.list(t0 + 402_000).at(-1)[1], 0, 'negative or invalid readings are stored as zero');
});

test('a clock stepping backwards restarts the trace instead of reordering it', () => {
  const h = createRateHistory();
  h.record(1, 10_000); h.record(2, 20_000); h.record(3, 5_000);
  assert.deepEqual(h.list(5_000), [[5_000, 3]]);
});

test('live rate counts only healthy machines, like the dashboard counter', () => {
  const m = (status, proxyHealthy, mbps) => ({ status, proxyHealthy, telemetry: { perf: { currentMbps: mbps } } });
  assert.equal(liveRate([m('online', true, 40), m('online', false, 30), m('offline', true, 20), m('online', true, 2.5)]), 42.5);
  assert.equal(liveRate([], 7), 7);
});
