import test from 'node:test';
import assert from 'node:assert/strict';
import { aggregateTelemetry, sanitizeTelemetry, telemetryFromMetrics } from '../src/telemetry.js';

test('agent telemetry is bounded and totals are recomputed from node counters',()=>{
  const telemetry=sanitizeTelemetry({totalBytes:999999,nodes:[{id:'route-a',alias:'alpha',name:'Alpha',requests:3,playbackRequests:2,bytesIn:12,bytesOut:1200,monthBytes:800,active:1,errors:-4,upstream:'must-not-pass'}],daily:{'2026-07-21':1200,'invalid':9}});
  assert.equal(telemetry.totalBytes,1200);assert.equal(telemetry.totalRequests,3);assert.equal(telemetry.errors,0);assert.deepEqual(telemetry.daily,{'2026-07-21':1200});assert.equal('upstream' in telemetry.nodes[0],false);
});

test('telemetry carries per-node viewers and distinct counts, capped and cleaned',()=>{
  const many=Array.from({length:80},(_,i)=>({ip:`10.0.0.${i}`,deviceName:'x\ny',client:'c',deviceId:`d${i}`,ua:'u',firstSeen:1,lastSeen:i,hits:i+1}));
  const telemetry=sanitizeTelemetry({nodes:[{id:'n',alias:'a',name:'N',distinctIps:80,distinctDevices:80,viewers:many}]});
  const node=telemetry.nodes[0];
  assert.equal(node.distinctIps,80);
  assert.equal(node.viewers.length,50); // capped to the report cap
  assert.equal(node.viewers[0].deviceName,'xy'); // newline stripped
  assert.equal(node.viewers[0].ip,'10.0.0.0');
});

test('control plane aggregates daily and per-machine traffic without double counting',()=>{
  const first=telemetryFromMetrics({startedAt:'2026-07-20T00:00:00Z',nodes:[{id:'local',requests:2,playbackRequests:1,bytesOut:100,monthBytes:100,active:0}],daily:{'2026-07-21':100}}),second=sanitizeTelemetry({nodes:[{id:'remote',requests:4,playbackRequests:3,bytesOut:250,monthBytes:200,active:1}],daily:{'2026-07-21':250}}),all=aggregateTelemetry([first,second]);
  assert.equal(all.totalBytes,350);assert.equal(all.monthBytes,300);assert.equal(all.totalRequests,6);assert.equal(all.playbackRequests,4);assert.equal(all.active,1);assert.equal(all.daily['2026-07-21'],350);
});
test('perf fields are sanitized and merged sample-weighted across machines',async()=>{
  const {mergePerf}=await import('../src/telemetry.js');
  const t=sanitizeTelemetry({nodes:[{id:'n',ttfbP50:'120',ttfbP90:1e12,ttfbSamples:4,currentMbps:-5,peakMbps:'88.88',avgMbps:Infinity,avgSamples:2}],daily:{},perf:{ttfbP50:120,ttfbSamples:4,peakMbps:88.8}});
  const n=t.nodes[0];
  assert.equal(n.ttfbP50,120);assert.equal(n.ttfbP90,600000);assert.equal(n.currentMbps,0);assert.equal(n.peakMbps,88.9);assert.equal(n.avgMbps,0);
  assert.equal(t.perf.peakMbps,88.8);
  const merged=mergePerf([{ttfbP50:100,ttfbSamples:3,currentMbps:10,peakMbps:50,peakAt:1,avgMbps:20,avgSamples:1},{ttfbP50:300,ttfbSamples:1,currentMbps:5,peakMbps:80,peakAt:2,avgMbps:40,avgSamples:3}]);
  assert.equal(merged.ttfbP50,150);assert.equal(merged.currentMbps,15);assert.equal(merged.peakMbps,80);assert.equal(merged.peakAt,2);assert.equal(merged.avgMbps,35);
  // An old agent without a perf block yields zeros, never NaN.
  const old=sanitizeTelemetry({nodes:[{id:'x'}],daily:{}});assert.equal(old.perf.ttfbP50,0);assert.equal(old.perf.peakMbps,0);
  assert.equal(aggregateTelemetry([t,old]).perf.peakMbps,88.8);
});

test('traffic page counters add up every machine that serves the node, not just the panel itself', async () => {
  const { nodeCounters } = await import('../src/telemetry.js');
  const machine = (nodes) => ({ telemetry: { nodes } });
  const machines = [
    machine([{ id: 'a', requests: 10, playbackRequests: 2, errors: 1, bytesIn: 5, bytesOut: 100, month: '2026-12', monthBytes: 80 }]),
    machine([{ id: 'a', requests: 30, playbackRequests: 4, errors: 0, bytesIn: 7, bytesOut: 300, month: '2026-12', monthBytes: 200 }, { id: 'b', requests: 9 }]),
    machine([{ id: 'a', requests: 5, bytesOut: 50, month: '2026-11', monthBytes: 50 }]),
    { telemetry: null },
  ];
  assert.deepEqual(nodeCounters('a', machines, '2026-12'), { requests: 45, playbackRequests: 6, errors: 1, bytesIn: 12, bytesOut: 450, monthBytes: 280 });
  assert.deepEqual(nodeCounters('missing', machines, '2026-12'), { requests: 0, playbackRequests: 0, errors: 0, bytesIn: 0, bytesOut: 0, monthBytes: 0 });
});

test('dashboard lists every configured node even when the panel host serves none of them', async () => {
  const { dashboardNodes } = await import('../src/telemetry.js');
  const routes = [{ id: 'a', alias: 'magpie', name: '喜鹊', enabled: true, monthlyQuotaGB: 1 }, { id: 'b', alias: 'uhd', name: 'UHD', enabled: true }];
  const month = new Date().toISOString().slice(0, 7);
  const machines = [
    { status: 'online', proxyHealthy: true, telemetry: { nodes: [{ id: 'a', requests: 12, bytesOut: 900, month, monthBytes: 900, active: 2, ttfbP50: 300, ttfbSamples: 4 }] } },
    { status: 'offline', proxyHealthy: false, telemetry: { nodes: [{ id: 'a', requests: 3, bytesOut: 100, month, monthBytes: 100, active: 5 }] } },
  ];
  const [a, b] = dashboardNodes(routes, [], machines);
  assert.equal(a.id, 'a'); assert.equal(a.requests, 15); assert.equal(a.bytesOut, 1000); assert.equal(a.monthBytes, 1000);
  assert.equal(a.active, 2, 'live connections only from healthy machines');
  assert.equal(a.quotaBytes, 1024 ** 3); assert.equal(a.ttfbP50, 300);
  assert.equal(b.id, 'b'); assert.equal(b.requests, 0);
});

test('open-request list is bounded and carries no addresses',()=>{
  const t=sanitizeTelemetry({nodes:[{id:'n',alias:'magpie',active:3,idle:2,waiting:1}],daily:{},inflight:[...Array(30)].map((_,i)=>({node:'magpie',kind:i?'stream':'evil',ageSec:i,idleSec:-1,bytes:100,ip:'1.2.3.4'}))});
  assert.equal(t.inflight.length,20);assert.deepEqual(t.inflight[0],{node:'magpie',kind:'request',ageSec:0,idleSec:0,bytes:100,mbps:0,limit:''});
  assert.equal(JSON.stringify(t).includes('1.2.3.4'),false);
  assert.deepEqual([t.active,t.idle,t.waiting],[3,2,1]);
});
