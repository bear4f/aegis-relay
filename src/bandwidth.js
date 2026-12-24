import { Transform } from 'node:stream';

// Machine-wide egress cap shared by every playback stream this process serves. Off (cap 0) it costs
// nothing: open() returns null and the relay keeps its zero-transform fast path.
//
// Sharing is weighted max-min fair, recomputed every REALLOCATE_MS from what each stream actually
// moved: a stream held back by its own player or origin keeps only what it uses, and the rest is
// split among the streams that want more, priority nodes counting PRIORITY_WEIGHT times a normal one.
// So a full line slows normal nodes first, and no share sits idle while another stream is starved.
// What nobody claims is handed out on top: a share is a ceiling, not a reservation. A player whose
// buffer is full reads nothing for a while, and that must not cost it its speed once it reads again.
export const PRIORITY_WEIGHT = 4;
const REALLOCATE_MS = 500;
const MIN_STREAM_BPS = 32 * 1024;      // never starve a stream below 256 kbit/s
const BURST_MS = 250;                   // how far ahead a stream may run before it has to wait
const WAIT_SLICE_MS = 100;              // a held stream looks again this often, so a better share counts at once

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
      weight: priority ? PRIORITY_WEIGHT : 1, rate: 0, debt: 0, at: this.now(), moved: 0, closed: false,
      // Bytes taken but not yet paid for at the current rate; below zero is unused burst.
      settle() { const now = limiter.now(); s.debt = Math.max(s.debt - s.rate * (now - s.at) / 1000, -s.rate * BURST_MS / 1000); s.at = now; },
      // Milliseconds to wait before asking again; 0 = send now.
      wait() {
        if (s.closed || !limiter.cap || !s.rate) return 0;
        s.settle();
        return s.debt > 0 ? Math.min(WAIT_SLICE_MS, Math.round(s.debt / s.rate * 1000)) : 0;
      },
      // Books `bytes` and returns the first wait(); the caller keeps asking until it is 0.
      take(bytes) {
        if (s.closed || !limiter.cap || !s.rate) return 0;
        s.settle(); s.moved += bytes; s.debt += bytes;
        return s.wait();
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
    // Time already passed is paid at the old rate. A stream still in debt is being held back by us, so
    // it wants more, however little it moved.
    for (const s of list) s.settle();
    // A stream that used under 80% of its last share is limited by something else: its demand is
    // what it used plus headroom to grow. Everyone else (and every brand-new stream) wants it all.
    const demand = new Map();
    for (const s of list) {
      const used = s.moved * 1000 / REALLOCATE_MS;
      demand.set(s, measured && s.rate && s.debt <= 0 && used < s.rate * 0.8 ? Math.max(MIN_STREAM_BPS, used * 1.5) : Infinity);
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
    if (!open.length && left > 0) {
      const weights = list.reduce((n, s) => n + s.weight, 0);
      for (const s of list) s.rate += left * s.weight / weights;
    }
  }
}

export const machineLimiter = new MachineLimiter();

// A node's own speed limit for one stream, asked the same way as a share of the machine's cap.
export class StreamPacer {
  constructor(bytesPerSecond, { now = Date.now } = {}) { this.rate = bytesPerSecond; this.now = now; this.free = now(); this.due = 0; }
  take(bytes) { this.due = Math.max(this.now(), this.free); this.free = this.due + bytes / this.rate * 1000; return this.wait(); }
  wait() { return Math.min(WAIT_SLICE_MS, Math.max(0, Math.ceil(this.due - this.now()))); }
}

// Pipeline stage for streams that are not byte-resumable.
export class MachineThrottle extends Transform {
  constructor(share, waiting = () => {}) { super(); this.share = share; this.waiting = waiting; this.held = false; this.timer = null; }
  _transform(chunk, encoding, callback) {
    const send = wait => {
      if (this.destroyed) return callback();
      if (!!wait !== this.held) { this.held = !!wait; this.waiting(wait ? 'cap' : 'up'); }
      if (!wait) { this.push(chunk); return callback(); }
      this.timer = setTimeout(() => { this.timer = null; send(this.share.wait()); }, wait);
    };
    send(this.share.take(chunk.length));
  }
  _destroy(error, callback) { if (this.timer) { clearTimeout(this.timer); this.timer = null; } this.share.close(); callback(error); }
  _final(callback) { this.share.close(); callback(); }
}
