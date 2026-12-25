import { parseDisplayDate } from '../dateParser.js';
import { firstIiif2Canvas, validateYcbaLicense, YCBA_MANIFEST_BASE } from '../licenseGate.js';
import { normalizeRegion } from '../mappings.js';
import { normalizeMedium } from '../medium.js';
import type { Artwork, ValidationResult } from '../types.js';
import { asFiniteNumber, asString, derivePeriodFromYears, httpGet, rejectFor } from './helpers.js';
import { sanitizeArtistName, sanitizeDescription, sanitizeTitle } from './sanitize.js';
import type { Fetcher, SearchOptions } from './types.js';

// The Yale Center for British Art is an ingest-backed source. Search runs over
// a bundled index of catalogue metadata harvested from the museum's OAI-PMH
// (LIDO) service (`scripts/harvest-ycba.ts`, `scripts/build-ycba-index.ts`).
// The index decides nothing about rights: getRaw reads the object's own IIIF v2
// manifest from Yale, live, and the gate (validateYcbaLicense) and the image
// both come from that response.
//
// Ids are `ycba:<object number>`, the number in the museum's collection URL
// (collections.britishart.yale.edu/catalog/tms:5007).
const YALE_IMAGE_SERVICE_RE = /^https:\/\/images\.collections\.yale\.edu\/iiif\/2\/ycba:[0-9a-f-]+$/;
const OBJECT_NUMBER_RE = /^\d{1,10}$/;
// The id form this adapter issued before the bundled index existed.
const LEGACY_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PAGE_BASE = 'https://collections.britishart.yale.edu/catalog/tms:';

const MUSEUM = { code: 'ycba', name: 'Yale Center for British Art', url: 'https://britishart.yale.edu' } as const;

/** One bundled object (compact keys to keep the shipped file small). */
export interface YcbaRecord {
  i: string; // object number
  n: string; // accession number
  t: string; // title
  r: string; // artist line, empty when anonymous
  y: Artwork['artist']['attributionType'];
  o: string; // classification
  m: string; // materials
  x: string; // dimensions
  d: string; // display date
  a: number | null; // earliest year
  b: number | null; // latest year
  c: string; // culture
  k: string; // subject terms, places and other names, for search
}

export interface YcbaBundle {
  meta: Record<string, unknown>;
  objects: YcbaRecord[];
}

/**
 * Supplies the index to a fetcher instance. The default loader reads the
 * package-shipped `ycba.json.gz`; a Workers host injects its own.
 */
export type YcbaBundleLoader = () => YcbaBundle | Promise<YcbaBundle>;

async function defaultBundleLoader(): Promise<YcbaBundle> {
  let readFileSync: (typeof import('node:fs'))['readFileSync'];
  let fileURLToPath: (typeof import('node:url'))['fileURLToPath'];
  let gunzipSync: (typeof import('node:zlib'))['gunzipSync'];
  try {
    ({ readFileSync } = await import('node:fs'));
    ({ fileURLToPath } = await import('node:url'));
    ({ gunzipSync } = await import('node:zlib'));
  } catch {
    throw new Error(
      'ycba: the default bundle loader needs Node (node:fs/node:zlib). In a Workers ' +
        'runtime, construct the fetcher with createYcbaFetcher(loadBundle) and ' +
        'inject the ycba.json.gz index yourself.',
    );
  }
  const bundlePath = fileURLToPath(new URL('../data/ycba.json.gz', import.meta.url));
  return JSON.parse(gunzipSync(readFileSync(bundlePath)).toString('utf-8')) as YcbaBundle;
}

/** Lowercase, strip accents and apostrophes, and space-separate the words. */
function normalizeText(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/[\u0300-\u036f'\u2019]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const JSON_ACCEPT = { Accept: 'application/json' };

/**
 * Upper bound on simultaneous manifest requests to Yale, below the federation's
 * per-museum fan-out cap of 8.
 */
export const YCBA_MAX_CONCURRENCY = 4;

// Transient upstream statuses retried with backoff; anything else is final.
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const RETRY_DELAYS_MS = [500, 1500];
/**
 * Distinct words a search reads. Scoring is one synchronous pass over the index
 * per word, so an unbounded query would block the process.
 */
export const YCBA_MAX_QUERY_WORDS = 32;
const REQUEST_TIMEOUT_MS = 20_000;

let inFlight = 0;
const waiting: Array<() => void> = [];

async function acquireSlot(): Promise<void> {
  if (inFlight < YCBA_MAX_CONCURRENCY) {
    inFlight++;
    return;
  }
  // The releasing request hands its slot straight to us, so inFlight is unchanged.
  await new Promise<void>((resolve) => waiting.push(resolve));
}

function releaseSlot(): void {
  const next = waiting.shift();
  if (next) next();
  else inFlight--;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * GET a manifest inside the concurrency limit, retrying transient failures
 * (network errors and RETRYABLE_STATUS) with backoff. Resolves with the final
 * status and, for a 2xx, the parsed body. Redirects are refused, so the URL
 * built from the object number is the address actually read.
 */
async function getManifest(url: string): Promise<{ status: number; body: unknown }> {
  for (let attempt = 0; ; attempt++) {
    const canRetry = attempt < RETRY_DELAYS_MS.length;
    await acquireSlot();
    let outcome: { status: number; body: unknown };
    try {
      const res = await httpGet(url, {
        headers: JSON_ACCEPT,
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      outcome = { status: res.status, body: res.ok ? await res.json() : null };
    } catch (err) {
      if (!canRetry) throw err;
      outcome = { status: 0, body: null };
    } finally {
      releaseSlot();
    }
    if (canRetry && (outcome.status === 0 || RETRYABLE_STATUS.has(outcome.status))) {
      await sleep(RETRY_DELAYS_MS[attempt]);
      continue;
    }
    return outcome;
  }
}

function asRecordArray(v: unknown): Array<Record<string, unknown>> {
  return Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === 'object') : [];
}

/** The painting image of a IIIF v2 canvas: its image resource and IIIF service id. */
function findPaintingImage(
  canvas: Record<string, unknown> | undefined,
): { full: string; service: string; width?: number; height?: number } | undefined {
  if (!canvas) return undefined;
  const annotation = asRecordArray(canvas.images).find((a) => a.motivation === 'sc:painting');
  const resource = annotation?.resource;
  if (!resource || typeof resource !== 'object') return undefined;
  const r = resource as Record<string, unknown>;
  const service = r.service && typeof r.service === 'object' ? (r.service as Record<string, unknown>) : undefined;
  const serviceId = asString(service?.['@id']);
  if (!YALE_IMAGE_SERVICE_RE.test(serviceId)) return undefined;
  const width = asFiniteNumber(r.width) ?? asFiniteNumber(canvas.width) ?? undefined;
  const height = asFiniteNumber(r.height) ?? asFiniteNumber(canvas.height) ?? undefined;
  return { full: `${serviceId}/full/full/0/default.jpg`, service: serviceId, width, height };
}

/** A IIIF manifest of either Presentation version. Which one is the gate's decision. */
function isManifest(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false;
  const b = body as Record<string, unknown>;
  return b['@type'] === 'sc:Manifest' || b.type === 'Manifest';
}

interface YcbaRaw {
  record: YcbaRecord;
  /** The object's IIIF v2 manifest, or null when Yale no longer publishes one. */
  manifest: unknown;
  manifestUrl: string;
}

interface YcbaNotFound {
  notFound: true;
  id: string;
  reason: string;
}

const reject = (id: string, reason: string, rawSnapshot: unknown): ValidationResult =>
  rejectFor('ycba', id, reason, rawSnapshot);

interface LoadedIndex {
  byId: Map<string, YcbaRecord>;
  records: YcbaRecord[];
  /** Parallel to records: the searchable words, each preceded by a space. */
  blobs: string[];
  artists: string[];
  titles: string[];
}

/**
 * Build a YCBA fetcher over an injectable index. Each instance loads and
 * indexes the bundle once, on first use.
 */
export function createYcbaFetcher(loadBundle: YcbaBundleLoader = defaultBundleLoader): Fetcher {
  let indexPromise: Promise<LoadedIndex> | null = null;

  function loadIndex(): Promise<LoadedIndex> {
    // Concurrent callers share one load and a successful load is kept. A failed
    // one is forgotten, so the next call asks the loader again.
    indexPromise ??= (async () => {
      const records = (await loadBundle()).objects ?? [];
      return {
        byId: new Map(records.map((r) => [r.i, r])),
        records,
        blobs: records.map((r) => ` ${normalizeText(`${r.t} ${r.r} ${r.k} ${r.o} ${r.m} ${r.c} ${r.d} ${r.n}`)}`),
        artists: records.map((r) => ` ${normalizeText(r.r)}`),
        titles: records.map((r) => ` ${normalizeText(r.t)}`),
      };
    })().catch((err: unknown) => {
      indexPromise = null;
      throw err;
    });
    return indexPromise;
  }

  return {
    code: MUSEUM.code,
    name: MUSEUM.name,
    // Search is a bundled snapshot. Rights and images are still read live.
    ingestOnly: true,
    // The harvest date and a digest of the package's index entries, so ID lists
    // cached for another index (or for the LUX search before it) do not answer for
    // this one, even one rebuilt from the same harvest. A test holds it to the
    // bundled file; a host injecting its own snapshot sets its own.
    searchRevision: 'index-2026-12-24-dea2bc6eb6e8',

    // Keyword search over the bundled index. A query word matches the start of
    // a word; records are ranked by how many distinct query words they match,
    // then by how many of those are in the artist line, then in the title, then
    // by total matches. Every bundled record has an image.
    async search(query: string, limit: number, _options: SearchOptions = {}): Promise<string[]> {
      const tokens = [...new Set(normalizeText(query).split(' ').filter(Boolean))].slice(0, YCBA_MAX_QUERY_WORDS);
      if (tokens.length === 0) return [];
      const { records, blobs, artists, titles } = await loadIndex();
      const scored: Array<{ id: string; distinct: number; artist: number; title: number; hits: number }> = [];
      for (let idx = 0; idx < records.length; idx++) {
        let distinct = 0;
        let hits = 0;
        let artist = 0;
        let title = 0;
        for (const token of tokens) {
          const n = blobs[idx].split(` ${token}`).length - 1;
          if (n > 0) {
            distinct++;
            hits += n;
            if (artists[idx].includes(` ${token}`)) artist++;
            if (titles[idx].includes(` ${token}`)) title++;
          }
        }
        if (distinct > 0) scored.push({ id: records[idx].i, distinct, artist, title, hits });
      }
      scored.sort(
        (a, b) => b.distinct - a.distinct || b.artist - a.artist || b.title - a.title || b.hits - a.hits,
      );
      return scored.slice(0, limit).map((s) => `ycba:${s.id}`);
    },

    async getRaw(id: string): Promise<unknown> {
      const number = id.replace(/^ycba:/, '');
      const missing = (reason: string): YcbaNotFound => ({ notFound: true, id, reason });
      if (LEGACY_UUID_RE.test(number)) {
        return missing(
          'ycba: not found. Ids for this museum are now object numbers (such as ycba:5007); search again to get the current id',
        );
      }
      if (!OBJECT_NUMBER_RE.test(number)) throw new Error(`ycba: invalid id ${id}`);

      const record = (await loadIndex()).byId.get(number);
      if (!record) return missing('ycba: not found in the bundled index');

      const manifestUrl = `${YCBA_MANIFEST_BASE}${record.i}`;
      const { status, body } = await getManifest(manifestUrl);
      // A withdrawn manifest is the absence of a rights signal, which the gate
      // rejects. Any other failure is Yale's, and is thrown so that the source
      // is reported as failing rather than as having nothing.
      if (status !== 404 && status !== 410 && (status < 200 || status >= 300)) {
        throw new Error(`YCBA manifest request failed for ${id}: ${status}`);
      }
      // A 2xx that is not a manifest at all (an error object, say) says nothing
      // about the work's rights, so it is a failed request and not a rejection.
      if (status >= 200 && status < 300 && !isManifest(body)) {
        throw new Error(`YCBA manifest request failed for ${id}: the response is not a IIIF manifest`);
      }
      const raw: YcbaRaw = { record, manifest: body, manifestUrl };
      return raw;
    },

    normalize(raw: unknown): ValidationResult {
      if (!raw || typeof raw !== 'object') {
        return reject('ycba:unknown', 'ycba: response not an object', raw);
      }
      const combined = raw as Partial<YcbaRaw> & Partial<YcbaNotFound>;
      if (combined.notFound === true) {
        return reject(asString(combined.id) || 'ycba:unknown', asString(combined.reason) || 'ycba: not found', raw);
      }
      const r = combined.record;
      if (!r || typeof r !== 'object' || !OBJECT_NUMBER_RE.test(asString(r.i))) {
        return reject('ycba:unknown', 'ycba: record missing or without an object number', raw);
      }
      const id = `ycba:${r.i}`;

      const decision = validateYcbaLicense(raw);
      if (!decision.accepted || !decision.license) {
        return reject(id, decision.reason, raw);
      }

      // The gate verified the rights of this exact canvas; the emitted image is
      // taken from the same canvas, and only from Yale's own image server.
      const image = findPaintingImage(firstIiif2Canvas(combined.manifest as Record<string, unknown>));
      if (!image) {
        return reject(id, 'ycba: painting canvas has no image on the Yale image server', raw);
      }

      const displayDate = sanitizeTitle(asString(r.d));
      const dateRange =
        typeof r.a === 'number' && typeof r.b === 'number'
          ? { yearStart: r.a, yearEnd: r.b }
          : parseDisplayDate(displayDate);
      const artistName = sanitizeArtistName(asString(r.r));
      const medium = sanitizeDescription(asString(r.m));
      const objectType = sanitizeTitle(asString(r.o));

      const artwork: Artwork = {
        id,
        museum: { ...MUSEUM },
        title: sanitizeTitle(asString(r.t)) || '(Untitled)',
        artist: {
          name: artistName || 'Unknown',
          attributionType: artistName ? r.y : 'anonymous',
        },
        displayDate,
        yearStart: dateRange.yearStart,
        yearEnd: dateRange.yearEnd,
        medium,
        mediumCategory: normalizeMedium(medium || objectType),
        region: normalizeRegion(asString(r.c)),
        period: derivePeriodFromYears(dateRange.yearStart, dateRange.yearEnd),
        imageUrls: {
          full: image.full,
          large: `${image.service}/full/!1200,1200/0/default.jpg`,
          thumbnail: `${image.service}/full/!400,400/0/default.jpg`,
          width: image.width,
          height: image.height,
          maxResolution: image.width && image.height ? { width: image.width, height: image.height } : undefined,
        },
        imageOpenAccess: decision.imageOpenAccess,
        metadataOpenAccess: decision.metadataOpenAccess,
        license: decision.license,
        source: {
          apiUrl: `${YCBA_MANIFEST_BASE}${r.i}`,
          pageUrl: `${PAGE_BASE}${r.i}`,
        },
        description: sanitizeTitle(asString(r.n)) || undefined,
        objectType: objectType || undefined,
        dimensions: sanitizeDescription(asString(r.x)) || undefined,
      };

      return { status: 'accepted', artwork };
    },
  };
}

/** The default YCBA fetcher: package-shipped index via the Node fs loader. */
export const ycbaFetcher: Fetcher = createYcbaFetcher();
