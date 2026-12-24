/**
 * Build the bundled YCBA search index (`src/data/ycba.json.gz`) from the pages
 * saved by `harvest-ycba.ts`.
 *
 *   npx tsx scripts/harvest-ycba.ts <harvest-dir>
 *   npx tsx scripts/build-ycba-index.ts <harvest-dir>
 *
 * Refuses to build from an unfinished harvest, which would silently ship a
 * partial collection.
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { YcbaRecord } from '../src/fetchers/ycba.js';
import { parseYcbaLidoPage } from './ycba-lido.js';

const SETS = ['ps', 'pd'];
const OUT = fileURLToPath(new URL('../src/data/ycba.json.gz', import.meta.url));

const dir = process.argv[2];
if (!dir) throw new Error('usage: build-ycba-index.ts <harvest-dir>');
for (const set of SETS) {
  if (!existsSync(join(dir, `${set}.done`))) throw new Error(`harvest of set ${set} is not finished (no ${set}.done)`);
}

const byId = new Map<string, YcbaRecord>();
const pages = readdirSync(dir)
  .filter((f) => f.endsWith('.xml.gz'))
  .sort();
let harvested = 0;
const unread = new Set<string>();
for (const name of pages) {
  const xml = gunzipSync(readFileSync(join(dir, name))).toString('utf-8');
  harvested += xml.split('<record>').length - 1;
  for (const record of parseYcbaLidoPage(xml, unread)) byId.set(record.i, record);
}

if (unread.size > 0) {
  const listed = [...unread].sort().map((q) => JSON.stringify(q)).join(', ');
  throw new Error(`unread attribution qualifiers, add each to scripts/ycba-lido.ts: ${listed}`);
}

const objects = [...byId.values()].sort((a, b) => Number(a.i) - Number(b.i));
const bundle = {
  meta: {
    source: 'Yale Center for British Art, OAI-PMH (LIDO)',
    harvested: statSync(join(dir, `${SETS[SETS.length - 1]}.done`)).mtime.toISOString().slice(0, 10),
    recordsHarvested: harvested,
    recordsBundled: objects.length,
  },
  objects,
};
writeFileSync(OUT, gzipSync(JSON.stringify(bundle), { level: 9 }));
console.error(`${pages.length} pages, ${harvested} records, ${objects.length} bundled -> ${OUT}`);
