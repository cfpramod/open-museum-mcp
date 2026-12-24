/**
 * Harvest the Yale Center for British Art's LIDO records over OAI-PMH into a
 * directory of gzipped raw pages, one file per response. This is the network
 * half of the YCBA ingest; the index is built from the saved pages, so a
 * parsing change never needs a second harvest.
 *
 *   npx tsx scripts/harvest-ycba.ts <output-dir>
 *
 * Resumable: each page is saved as <set>-<nnnnn>.xml.gz and carries the token
 * for the next one, so a rerun continues after the last saved page. A set is
 * finished when its `<set>.done` marker exists. Yale answers in 20 to 40
 * seconds per page, so a full run takes hours. One request at a time.
 *
 * Sets: paintings and sculpture (ps), prints and drawings (pd). The frame
 * collection is not harvested.
 */
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { httpGet } from '../src/fetchers/helpers.js';

const BASE = 'https://harvester-bl.britishart.yale.edu/oaicatmuseum/OAIHandler';
const SETS = ['ps', 'pd'];
const REQUEST_TIMEOUT_MS = 180_000;
const RETRY_DELAYS_MS = [5_000, 30_000, 120_000, 600_000];

const TOKEN_RE = /<resumptionToken[^>]*>([^<]*)<\/resumptionToken>/;

async function fetchPage(url: string): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await httpGet(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const xml = await res.text();
      // A truncated body or an OAI error must never be saved as a page: it
      // would end the set early and silently shorten the index.
      if (!xml.includes('</ListRecords>') || !xml.trimEnd().endsWith('</OAI-PMH>')) {
        throw new Error(`not a complete ListRecords response: ${xml.slice(-300)}`);
      }
      return xml;
    } catch (err) {
      if (attempt >= RETRY_DELAYS_MS.length) throw err;
      console.error(`  retry ${attempt + 1} after: ${String(err).slice(0, 200)}`);
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt]));
    }
  }
}

async function harvestSet(dir: string, set: string): Promise<void> {
  const done = join(dir, `${set}.done`);
  const files = readdirSync(dir);
  if (files.includes(`${set}.done`)) return;

  const saved = files
    .filter((f) => f.startsWith(`${set}-`) && f.endsWith('.xml.gz'))
    .sort();
  let page = saved.length;
  let token: string | undefined;
  if (page > 0) {
    token = TOKEN_RE.exec(gunzipSync(readFileSync(join(dir, saved[page - 1]))).toString('utf-8'))?.[1];
    if (!token) {
      writeFileSync(done, '');
      return;
    }
  }

  for (;;) {
    // The token goes back exactly as issued: it already holds percent escapes,
    // and encoding it again makes Yale answer 500.
    if (token && !/^[A-Za-z0-9:.%_-]+$/.test(token)) throw new Error(`unexpected resumption token: ${token}`);
    const query = token ? `resumptionToken=${token}` : `metadataPrefix=lido&set=ycba:${set}`;
    const xml = await fetchPage(`${BASE}?verb=ListRecords&${query}`);
    const name = `${set}-${String(page).padStart(5, '0')}.xml.gz`;
    writeFileSync(join(dir, `${name}.part`), gzipSync(xml));
    renameSync(join(dir, `${name}.part`), join(dir, name));
    page++;
    token = TOKEN_RE.exec(xml)?.[1];
    console.error(`${new Date().toISOString()} ${set} page ${page}${token ? '' : ' (last)'}`);
    if (!token) break;
  }
  writeFileSync(done, '');
}

async function main(): Promise<void> {
  const dir = process.argv[2];
  if (!dir) throw new Error('usage: harvest-ycba.ts <output-dir>');
  mkdirSync(dir, { recursive: true });
  for (const set of SETS) await harvestSet(dir, set);
  console.error('harvest complete');
}

await main();
