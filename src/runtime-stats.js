// Lightweight process health for the heartbeat: event-loop delay, memory against the heap limit, the
// relay's connection pools and failure counters. Numbers only — no URLs, tokens or viewer addresses.
import { monitorEventLoopDelay } from 'node:perf_hooks';
import v8 from 'node:v8';
import { dataPlaneStats } from './proxy.js';
import { sharedImageCache } from './image-cache.js';

const MB = 1024 * 1024;
let loop = null;
function loopMonitor() {
  if (!loop) { loop = monitorEventLoopDelay({ resolution: 20 }); loop.enable(); }
  return loop;
}

// P99 and max since the previous call (the histogram is reset each time), in milliseconds.
export function runtimeStats() {
  const h = loopMonitor(), mem = process.memoryUsage(), heap = v8.getHeapStatistics(), cache = sharedImageCache.stats();
  const ms = ns => Math.round(Number(ns || 0) / 1e5) / 10;
  const out = {
    loopP99Ms: ms(h.percentile(99)), loopMaxMs: ms(h.max),
    rssMB: Math.round(mem.rss / MB), heapUsedMB: Math.round(mem.heapUsed / MB), heapLimitMB: Math.round(heap.heap_size_limit / MB),
    externalMB: Math.round(mem.external / MB), imageCacheMB: Math.round(cache.bytes / MB),
    ...dataPlaneStats(),
  };
  h.reset();
  return out;
}
