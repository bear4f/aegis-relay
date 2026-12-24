// Last five minutes of the panel-wide forwarding rate, kept in memory only, so a freshly opened
// dashboard draws a full trace at once. Nothing is written to disk and agents are not involved:
// the values come from the telemetry the panel already holds.
// Mbps the way every layer passes them on: one decimal is plenty for playback, but a few KB a second
// has to survive the trip too instead of rounding away to nothing.
export const roundRate = mbps => mbps >= 1 ? Math.round(mbps * 10) / 10 : Math.round(mbps * 10000) / 10000;

const healthy = m => m?.status === 'online' && m?.proxyHealthy === true;

// Same rule as the dashboard counter: only healthy machines contribute live rate; with no machines
// at all, fall back to the panel's own aggregate.
export function liveRate(machines = [], fallback = 0) {
  if (!machines.length) return Number(fallback) || 0;
  return machines.filter(healthy).reduce((sum, m) => sum + (Number(m.telemetry?.perf?.currentMbps) || 0), 0);
}

export function createRateHistory({ windowMs = 300_000, minGapMs = 2_000 } = {}) {
  const points = [];
  const trim = now => { while (points.length && points[0][0] < now - windowMs) points.shift(); };
  return {
    record(mbps, at = Date.now()) {
      const value = Number.isFinite(Number(mbps)) && Number(mbps) > 0 ? roundRate(Number(mbps)) : 0;
      // A clock step backwards would leave points out of order; start over instead.
      if (points.length && at < points.at(-1)[0]) points.length = 0;
      if (points.length && at - points.at(-1)[0] < minGapMs) return false;
      points.push([at, value]);
      trim(at);
      return true;
    },
    lastAt() { return points.at(-1)?.[0] || 0; },
    list(now = Date.now()) { trim(now); return points.map(p => [p[0], p[1]]); },
  };
}
