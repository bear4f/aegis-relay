import crypto from 'node:crypto';
import fs from 'node:fs';

// Fingerprint of the code actually running: a hash of every src/*.js file. The panel and the agent
// images both ship the same src/ tree, so equal fingerprints mean the same code, even while the
// package version number stays the same across updates. Computed once at startup.
let cached = null;
export function buildId() {
  if (cached) return cached;
  try {
    const dir = new URL('./', import.meta.url);
    const hash = crypto.createHash('sha256');
    for (const name of fs.readdirSync(dir).filter(file => file.endsWith('.js')).sort()) {
      hash.update(name).update('\0').update(fs.readFileSync(new URL(name, dir))).update('\0');
    }
    cached = hash.digest('hex').slice(0, 12);
  } catch { cached = ''; }
  return cached;
}
export const isBuildId = value => typeof value === 'string' && /^[0-9a-f]{12}$/.test(value);
