/**
 * Writes `clowderHostSections.upstream.json`: the upstream render of the
 * host views (see clowderHostSections.scenarios.tsx). Run ONLY on the code
 * before 1.2 A5 (fe838fc) or on merged upstream files without the A5 hooks:
 * `node --import tsx components/clowderHostSections.writeUpstream.ts` (`--dump <file>` also
 * writes the full markup, to diff a failing SEC-5 by hand).
 */
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const map = new Map<string, string>();
const storage: Storage = {
  get length() { return map.size; },
  clear: () => map.clear(),
  getItem: (key: string) => (map.has(key) ? map.get(key)! : null),
  key: (index: number) => [...map.keys()][index] ?? null,
  removeItem: (key: string) => { map.delete(key); },
  setItem: (key: string, value: string) => { map.set(key, String(value)); },
};
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });

const { renderUpstreamScenarios } = await import('./clowderHostSections.scenarios.tsx');
const { readTeamSyncConfig } = await import('../infrastructure/services/teamSyncConfig.ts');
const markup = renderUpstreamScenarios(storage, () => { readTeamSyncConfig(); });
// The sha256 and the length of each markup (the markup itself is ~1 MB).
const digests = Object.fromEntries(Object.entries(markup).map(([name, html]) => [
  name,
  { sha256: createHash('sha256').update(html).digest('hex'), length: html.length },
]));
writeFileSync(new URL('./clowderHostSections.upstream.json', import.meta.url), `${JSON.stringify(digests, null, 1)}\n`);
if (process.argv.includes('--dump')) {
  writeFileSync(process.argv[process.argv.indexOf('--dump') + 1], JSON.stringify(markup, null, 1));
}
console.log(`wrote ${Object.keys(markup).length} scenarios`);
