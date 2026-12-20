import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NodeIcons, imageKind, isIconName, parseLibrary, normalizeLibraryUrl, DEFAULT_ICON_LIBRARIES } from '../src/node-icons.js';

const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24, 1)]);
const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

test('image format comes from the bytes and SVG is refused', () => {
  assert.equal(imageKind(png), 'png');
  assert.equal(imageKind(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(12)])), 'jpg');
  assert.equal(imageKind(Buffer.concat([Buffer.from('RIFF0000WEBP'), Buffer.alloc(4)])), 'webp');
  assert.equal(imageKind(svg), '');
});

test('libraries parse the player icon-subscription format and drop unusable entries', () => {
  const lib = parseLibrary(JSON.stringify({ name:'测试库', icons:[{ name:'喜鹊', url:'https://example.com/a.png' }, { name:'bad', url:'javascript:alert(1)' }, { url:'https://example.com/b.png' }] }));
  assert.equal(lib.name, '测试库');
  assert.deepEqual(lib.icons.map(i => i.name), ['喜鹊', 'icon-2']);
  assert.throws(() => parseLibrary('{"icons":[]}'), /没有可用的图标/);
  assert.throws(() => normalizeLibraryUrl('http://example.com/x.json'), /https/);
  assert.ok(DEFAULT_ICON_LIBRARIES.every(l => l.url.startsWith('https://raw.githubusercontent.com/')));
});

test('a picked icon is fetched by the panel, stored under its hash and pruned once unused', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-icons-'));
  const calls = [];
  const fetch = async url => { calls.push(url); if (url.endsWith('.json')) return Buffer.from(JSON.stringify({ name:'库', icons:[{ name:'a', url:'https://img.example/a.png' }, { name:'evil', url:'https://img.example/x.svg' }] })); return url.endsWith('.svg') ? svg : png; };
  const icons = new NodeIcons({ dir, fetch });
  const lib = icons.list(['https://example.com/mine.json']).find(l => l.id === 'c0');
  assert.equal(lib.custom, true);
  const name = await icons.save(lib, 0);
  assert.ok(isIconName(name) && name.endsWith('.png'));
  assert.ok(icons.has(name));
  assert.deepEqual(icons.read(name), png);
  await icons.image(lib, 0);
  assert.equal(calls.filter(u => u.endsWith('a.png')).length, 1, 'thumbnails are cached in memory');
  assert.equal(calls.filter(u => u.endsWith('.json')).length, 1, 'the library is cached');
  await assert.rejects(icons.save(lib, 1), /PNG、JPG、GIF 或 WebP/);
  await assert.rejects(icons.image(lib, 9), /图标不存在/);
  assert.equal(icons.read('../etc/passwd'), null);
  assert.equal(icons.prune(new Set([name])), 0);
  assert.equal(icons.prune(new Set()), 1);
  assert.equal(icons.has(name), false);
  fs.rmSync(dir, { recursive:true, force:true });
});

test('thumbnails download a few at a time, share duplicates and remember failures briefly', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'icons-')); let active = 0, peak = 0, calls = 0, t = 0;
  const icons = Array.from({ length: 20 }, (_, i) => ({ name: `n${i}`, url: `https://img.example/${i}.png` }));
  const fetch = async url => {
    if (url.endsWith('.json')) return Buffer.from(JSON.stringify({ name: 'L', icons }));
    calls++; active++; peak = Math.max(peak, active); await new Promise(r => setTimeout(r, 5)); active--;
    if (url.endsWith('/19.png')) throw new Error('下载超时');
    return png;
  };
  const store = new NodeIcons({ dir, fetch, now: () => t, warm: false }), lib = { id: 'x', url: 'https://lib.example/l.json' };
  const results = await Promise.allSettled([...Array.from({ length: 20 }, (_, i) => store.image(lib, i)), store.image(lib, 0), store.image(lib, 1)]);
  assert.ok(peak <= 8, `peak ${peak}`); assert.equal(calls, 20);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 21);
  await assert.rejects(store.image(lib, 19), /下载超时/); assert.equal(calls, 20, 'a recent failure is not retried');
  t += 61_000; await assert.rejects(store.image(lib, 19)); assert.equal(calls, 21);
});

test('thumbnails are kept on disk and background warming never delays what the admin is looking at', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'icons-')); let calls = 0; const order = [];
  const icons = Array.from({ length: 30 }, (_, i) => ({ name: `n${i}`, url: `https://img.example/${i}.png` }));
  const fetch = async url => { if (url.endsWith('.json')) return Buffer.from(JSON.stringify({ name: 'L', icons })); calls++; order.push(url); await new Promise(r => setTimeout(r, 5)); return png; };
  const lib = { id: 'x', url: 'https://lib.example/l.json' };
  const a = new NodeIcons({ dir, fetch });
  await a.library(lib); a.warm(lib);
  await a.image(lib, 29);
  assert.ok(order.indexOf('https://img.example/29.png') < 8, 'a foreground request jumps the warm-up queue');
  while (calls < 30) await new Promise(r => setTimeout(r, 10));
  await new Promise(r => setTimeout(r, 20));
  const b = new NodeIcons({ dir, fetch, warm: false }); const before = calls;
  const img = await b.image(lib, 3); assert.equal(img.kind, 'png'); assert.equal(calls, before, 'served from the disk cache after a restart');
  assert.equal(b.prune(new Set()), 0, 'the cache folder is not treated as stored icons');
});

test('images still downloading share one memory budget and are dropped from caching past it', async () => {
  const { collectImage, imageInflightBytes, IMAGE_INFLIGHT_MAX_BYTES } = await import('../src/image-cache.js');
  const { PassThrough } = await import('node:stream');
  const streams = [], done = []; const chunk = Buffer.alloc(3 * 1024 * 1024, 1);
  for (let i = 0; i < 16; i++) { const s = new PassThrough(); s.resume(); collectImage(s, body => done.push(body.length)); s.write(chunk); streams.push(s); }
  await new Promise(r => setImmediate(r));
  assert.ok(imageInflightBytes() <= IMAGE_INFLIGHT_MAX_BYTES, `in flight ${imageInflightBytes()}`);
  for (const s of streams) s.end();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(imageInflightBytes(), 0);
  assert.equal(done.length, Math.floor(IMAGE_INFLIGHT_MAX_BYTES / chunk.length));
});
