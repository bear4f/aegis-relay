import { Transform } from 'node:stream';

// Machine-wide egress cap shared by every playback stream this process serves. Off (cap 0) it costs
// nothing: open() returns null and the relay keeps its zero-transform fast path.
//
// Sharing is weighted max-min fair, recomputed every REALLOCATE_MS from what each stream actually
// moved: a stream held back by its own player or origin keeps only what it uses, and the rest is
// split among the streams that want more, priority nodes counting PRIORITY_WEIGHT times a normal one.
// So a full line slows normal nodes first, and no share sits idle while another stream is starved.
export const PRIORITY_WEIGHT = 4;
const REALLOCATE_MS = 500;
const MIN_STREAM_BPS = 32 * 1024;      // never starve a stream below 256 kbit/s
const BURST_MS = 250;                   // how far ahead a stream may run before it has to wait

export class MachineLimiter {
  constructor({ now = Date.now } = {}) {
    this.now = now; this.cap = 0; this.streams = new Set(); this.timer = null;
  }
  setCapMbps(mbps) {
    const value = Number(mbps), cap = Number.isFinite(value) && value > 0 ? value * 1024 * 1024 / 8 : 0;
    if (cap === this.cap) return;
    this.cap = cap;
    if (!this.cap) { for (const s of this.streams) s.rate = 0; this.stopTimer(); }
    else if (this.streams.size) { this.reallocate(); this.startTimer(); }
  }
  get active() { return this.streams.size; }
  open({ priority = false } = {}) {
    if (!this.cap) return null;
    const limiter = this, s = {
      weight: priority ? PRIORITY_WEIGHT : 1, rate: 0, next: this.now(), moved: 0, closed: false,
      // Returns the milliseconds the caller should wait before sending `bytes` (0 = send now).
      take(bytes) {
        if (s.closed || !limiter.cap || !s.rate) return 0;
        s.moved += bytes;
        const now = limiter.now(), start = Math.max(now - BURST_MS, s.next);
        s.next = start + bytes / s.rate * 1000;
        return Math.max(0, Math.round(s.next - now));
      },
      close() { if (s.closed) return; s.closed = true; limiter.streams.delete(s); if (!limiter.streams.size) limiter.stopTimer(); else limiter.reallocate(); },
    };
    this.streams.add(s); this.reallocate(); this.startTimer();
    return s;
  }
  startTimer() {
    if (this.timer || !this.cap) return;
    this.timer = setInterval(() => this.reallocate(true), REALLOCATE_MS); this.timer.unref?.();
  }
  stopTimer() { clearInterval(this.timer); this.timer = null; }
  reallocate(measured = false) {
    const list = [...this.streams]; if (!list.length || !this.cap) return;
    // A stream that used under 80% of its last share is limited by something else: its demand is
    // what it used plus headroom to grow. Everyone else (and every brand-new stream) wants it all.
    const demand = new Map();
    for (const s of list) {
      const used = s.moved * 1000 / REALLOCATE_MS;
      demand.set(s, measured && s.rate && used < s.rate * 0.8 ? Math.max(MIN_STREAM_BPS, used * 1.5) : Infinity);
      if (measured) s.moved = 0;
    }
    let left = this.cap, open = list;
    while (open.length) {
      const weights = open.reduce((n, s) => n + s.weight, 0), unit = left / weights;
      const satisfied = open.filter(s => demand.get(s) <= unit * s.weight);
      if (!satisfied.length) { for (const s of open) s.rate = Math.max(MIN_STREAM_BPS, unit * s.weight); break; }
      for (const s of satisfied) { s.rate = demand.get(s); left -= s.rate; }
      open = open.filter(s => !satisfied.includes(s));
      if (left <= 0) { for (const s of open) s.rate = MIN_STREAM_BPS; break; }
    }
  }
}

export const machineLimiter = new MachineLimiter();

// Pipeline stage for streams that are not byte-resumable (or carry a node speed limit).
export class MachineThrottle extends Transform {
  constructor(share) { super(); this.share = share; this.timer = null; }
  _transform(chunk, encoding, callback) {
    const wait = this.share.take(chunk.length);
    if (!wait) { this.push(chunk); return callback(); }
    this.timer = setTimeout(() => { this.timer = null; if (this.destroyed) return callback(); this.push(chunk); callback(); }, wait);
  }
  _destroy(error, callback) { if (this.timer) { clearTimeout(this.timer); this.timer = null; } this.share.close(); callback(error); }
  _final(callback) { this.share.close(); callback(); }
}
