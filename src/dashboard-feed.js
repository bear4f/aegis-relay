// The live feed behind an open dashboard (server-sent events). Every page shares one build of each
// update. A page gets the full picture when it connects and only the differences from then on.
import { delta } from './json-delta.js';

// The rate goes out within a quarter second of each report; the full dashboard (counters, health,
// startup times) at most every 3 seconds, since nothing on it needs to move faster than that.
const DASHBOARD_GAP_MS = 3000, RATE_GAP_MS = 250, REFRESH_MS = 15_000;
// A page that stopped reading is dropped instead of piling up updates in memory; it reconnects by itself.
const MAX_BACKLOG = 1024 * 1024;

export class DashboardFeed {
  constructor({ dashboard, rate }) {
    this.clients = new Map();
    const channel = (name, build, gap) => ({ name, build, gap, last:null, sentAt:0, timer:null });
    this.dashboard = channel('dashboard', dashboard, DASHBOARD_GAP_MS); this.rate = channel('rate', rate, RATE_GAP_MS);
  }
  get size() { return this.clients.size; }
  start() { setInterval(() => { if (this.size) this.push(this.dashboard); }, REFRESH_MS).unref?.(); }
  schedule(channel) {
    if (channel.timer || !this.size) return;
    channel.timer = setTimeout(() => this.push(channel), Math.max(0, channel.gap - (Date.now() - channel.sentAt))); channel.timer.unref?.();
  }
  scheduleDashboard = () => this.schedule(this.dashboard);
  scheduleRate = () => this.schedule(this.rate);
  push(channel) {
    clearTimeout(channel.timer); channel.timer = null; channel.sentAt = Date.now();
    const text = JSON.stringify(channel.build()), value = JSON.parse(text);
    // The rate trace is only read when a page opens; after that the page extends it by itself.
    delete value.rateHistory;
    const patch = channel.last && JSON.stringify(delta(channel.last, value) ?? {}); channel.last = value;
    const full = `event: ${channel.name}\ndata: ${text}\n\n`, part = patch && `event: ${channel.name}-delta\ndata: ${patch}\n\n`;
    for (const [res, wantsDelta] of this.clients) {
      if (res.writableLength > MAX_BACKLOG) { this.clients.delete(res); res.destroy(); continue; }
      // Without a previous picture there is nothing to patch, and a page from before this feed needs it whole.
      if (wantsDelta.has(channel.name) && part) res.write(part);
      else { res.write(full); if (wantsDelta.enabled) wantsDelta.add(channel.name); }
    }
  }
  // `wantsDelta`: the page can apply patches. A page left open across an update of the panel cannot.
  add(res, wantsDelta) {
    const synced = new Set(); synced.enabled = wantsDelta; this.clients.set(res, synced);
    res.on('close', () => { this.clients.delete(res); if (!this.size) this.dashboard.last = this.rate.last = null; });
    this.push(this.dashboard); this.push(this.rate);
  }
}
