import { z } from 'zod';
import { cite as citeArtwork, type CiteStyle } from '../cite.js';
import { dedupeWikimediaUploads } from '../dedupe.js';
import type { Fetcher } from '../fetchers/types.js';
import { MEDIUM_CATEGORIES } from '../medium.js';
import {
  COLOR_FAMILY_NAMES,
  ciede2000,
  hexToLab,
  type ColorData,
} from '../color/colorMath.js';
import type { Artwork } from '../types.js';
import { filterByYearRange } from '../yearFilter.js';
import type { CacheStore } from './cache.js';
import { wrapTier0, type Tier0Envelope } from './clearance/envelope.js';
import { buildClearancePayload } from './clearance/manifest.js';
import {
  failedRecords,
  failedSource,
  isMissingRecord,
  sanitizeSourceError,
  type SourceStatus,
} from './sourceStatus.js';
import { ownValue } from '../ownValue.js';

// Museum IDs follow `<code>:<segment>(/<segment>)*`. Each segment is
// alphanumeric, underscore, or hyphen. The four numeric-ID museums (Met,
// Cleveland, AIC, Wikimedia) match a single all-digit segment; Europeana's
// hierarchical IDs (`9200338/BibliographicResource_3000093834108`) match
// multiple slash-separated segments. The negative lookahead blocks `..`
// path-traversal attempts cleanly.
export const ID_REGEX = /^[a-z]+:(?!.*\.\.)[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/;

// Cap on record fetches in flight across one search, shared equally between the
// sources: each has its own slots, so records stuck at one museum do not hold
// back another's, and no museum is asked harder for there being several. The Met has no batch endpoint,
// so a search of limit 50 fans out into up to 50 object fetches; without a
// cap, we'd hammer the upstream and risk rate-limit errors. 8 is empirically
// gentle and keeps wall-clock time within the same order of magnitude.
const DEFAULT_FETCH_CONCURRENCY = 8;

// Upper bound on one source's search. Measured live (2026-10-20), a source's
// search answers in 40 ms to 1.2 s; 15 s is more than ten times the slowest, so
// it never trims a healthy answer, and it keeps one hung upstream from holding
// the whole federated query. The object fetches that follow a search (the
// slow part of a cold query) are covered by the search deadline below.
const DEFAULT_SOURCE_TIMEOUT_MS = 15_000;
// Upper bound on a whole search or facets call: the ID searches and the record
// fetches together. A host with its own response cap passes something shorter.
const DEFAULT_SEARCH_DEADLINE_MS = 30_000;
/** Largest delay `setTimeout` honours (2^31 - 1 ms, about 24.8 days); above it the timer fires at once. */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

// Overfetch buffer: how many candidate IDs to pull per requested result before
// the rights gate and image filter thin them down. Bumped from 2x to 3x after
// the Met search stopped pre-filtering to public-domain upstream — more fetched
// records are now rejected by the gate post-fetch, so a larger candidate pool is
// needed to still fill a page. Applied only when has_image is set (the common
// path); the cache key carries the resolved overfetch count.
const OVERFETCH_FACTOR = 3;

// Facets aggregate over a much larger candidate window than a single search page,
// so the counts are trustworthy rather than a 10-record sample. 50 candidates ×
// OVERFETCH_FACTOR = up to ~150 fetched records per museum; fetch concurrency is
// capped at DEFAULT_FETCH_CONCURRENCY, so this stays gentle upstream. It is a
// bounded window, not the whole corpus — the facets tool description says so.
const FACET_SAMPLE_SIZE = 50;

/**
 * Parsed parameters for a federation search. Shared by every front door (MCP
 * tool, HTTP endpoint) so validation lives in one place. The date bounds gate
 * the *result set*, not the upstream search call — each museum's free-text
 * search runs unchanged, and records whose [yearStart, yearEnd] fall outside
 * the window are dropped after the fact. BCE is a negative integer.
 */
export const SearchParamsSchema = z.object({
  query: z.string().min(1),
  museum: z.string().optional(),
  has_image: z.boolean().default(true),
  limit: z.number().int().min(1).max(50).default(10),
  year_min: z.number().int().optional(),
  year_max: z.number().int().optional(),
  medium: z.enum(MEDIUM_CATEGORIES).optional(),
  /** Hex (`#rrggbb` or `rrggbb`). Ranks results by CIEDE2000 nearest to this colour. */
  color: z
    .string()
    .regex(/^#?[0-9a-fA-F]{6}$/)
    .optional(),
  /** Coarse colour-family filter (one of the controlled bins). */
  color_family: z.enum(COLOR_FAMILY_NAMES).optional(),
  /** When true, restrict to records with at least one openly-licensed 3D scan. */
  has_3d: z.boolean().optional(),
});
export type SearchParams = z.infer<typeof SearchParamsSchema>;

export interface SearchResult {
  count: number;
  results: Artwork[];
  /**
   * One entry per source queried. A source that errored or timed out is listed
   * here with the reason; it is NOT silently folded into "no results".
   */
  sources: SourceStatus[];
}

/** One facet value and how many records in the query set carry it. */
export interface FacetCount {
  value: string;
  count: number;
}

/**
 * Available facet values + counts for a query, aggregated over a BOUNDED window
 * of the accepted (rights-verified) candidate set — up to FACET_SAMPLE_SIZE ×
 * OVERFETCH_FACTOR records per museum, not the whole corpus. Counts reflect the
 * head of the result set, not exhaustive totals. Only values actually present in
 * that window appear, so a facet UI renders no empty buckets. Pure aggregation —
 * Workers-safe, no native deps.
 */
export interface FacetResult {
  /** Medium categories present, by count (descending). */
  medium: FacetCount[];
  /** Century buckets (e.g. "1800–1899"), chronological. */
  dateBucket: FacetCount[];
  /** Top-N named artists, by count (descending). Anonymous works are excluded. */
  artist: FacetCount[];
  /** Colour families present, by count (descending). Records without colour are skipped. */
  colorFamily: FacetCount[];
  /** One entry per source queried, as on {@link SearchResult}. */
  sources: SourceStatus[];
}

// Cap on the artist facet — a swatch/chip list, not the full long tail.
const TOP_ARTISTS = 10;

export type FetchOutcome =
  | { ok: true; artwork: Artwork }
  | { ok: false; reason: string };

export type CiteOutcome =
  | { ok: true; citation: string }
  | { ok: false; reason: string };

/**
 * Thrown when a search or lookup names a museum code that is not in the
 * registry. Hosts catch this to render their own error shape (MCP error
 * result, HTTP 400, etc.) rather than leaking an empty result set.
 */
export class UnknownMuseumError extends Error {
  constructor(public readonly museum: string) {
    super(`unknown museum: ${museum}`);
    this.name = 'UnknownMuseumError';
  }
}

export interface FederationOptions {
  fetchers: Record<string, Fetcher>;
  cache: CacheStore;
  /**
   * Override how many record fetches a search runs at once, across all the
   * sources queried (default 8). Sources share the slots evenly while they all
   * have records to fetch; a finished source's slots pass to the others.
   */
  concurrency?: number;
  /**
   * Longest a single source's search may take, in milliseconds (default 15000).
   * A source still running at the bound is aborted (its request is cancelled
   * through `SearchOptions.signal`, and the federation stops waiting even if a
   * fetcher ignores the signal) and reported as `timeout` in the result's
   * `sources`, while the other sources answer normally. Must be a positive,
   * finite number; `createFederation` throws a `RangeError` otherwise.
   * `searchDeadlineMs` bounds it too: the smaller of the two applies.
   */
  sourceTimeoutMs?: number;
  /**
   * Longest a whole `search` or `facets` call may take, in milliseconds
   * (default 30000), counting both the ID searches and the record fetches that
   * follow. At the deadline the call answers with the records that have arrived;
   * each source still owing records, or still searching, is reported as
   * `timeout` in `sources`. No further record fetch is started. Set it below the
   * host's own response cap. Must be a positive, finite number;
   * `createFederation` throws a `RangeError` otherwise.
   */
  searchDeadlineMs?: number;
  /**
   * Invoked when a fetched record is rejected by its rights gate. Rejections
   * are expected — strict-default-deny is the project's spine — so this is a
   * diagnostic hook, not an error path. The MCP server logs to stderr here.
   */
  onReject?: (id: string, reason: string) => void;
  /**
   * Invoked once for each source whose search failed (error or timeout), or
   * whose records were not all fetched, because a fetch failed or the search
   * deadline passed. Like
   * {@link FederationOptions.onReject} it is a diagnostic hook: the failure is
   * also returned in the result's `sources`. The message is already sanitised
   * (no URLs beyond the origin, no keys, tokens, headers or stack traces).
   */
  onSourceFailure?: (source: SourceStatus) => void;
  /**
   * Engine version string stamped into a Clearance Manifest's
   * `verification.tool` provenance field. The host (MCP server) supplies its
   * real package version; defaults to a placeholder so the core stays usable
   * without one.
   */
  engineVersion?: string;
  /**
   * Clock for the generation timestamp used where no determination timestamp
   * exists in the data (the clearance deny path has no `license.verifiedAt`).
   * Injectable so emitted manifests are deterministic in tests and fixtures.
   */
  clock?: () => string;
  /**
   * Node-only colour-extraction capability. When provided, the federation runs
   * it on each accepted record (after the rights gate, before caching) and
   * stores the result's colour on the artwork. INJECTED, not built-in, so the
   * core never imports `sharp`: Workers and the `.mcpb` bundle pass nothing and
   * read precomputed colour only. It fails OPEN — a null result or a thrown
   * error leaves colour unset and the record valid (colour is an enrichment,
   * not a gate). The MCP server wires in `createColorExtractor()`.
   */
  extractColor?: (artwork: Artwork) => Promise<ColorData | null>;
}

export interface Federation {
  readonly fetchers: Record<string, Fetcher>;
  search(params: SearchParams): Promise<SearchResult>;
  /**
   * Available facet values + counts (medium, century date-buckets, top-N artist)
   * for a query, aggregated over a bounded window of the rights-verified
   * candidate set (see {@link FacetResult}). Workers-safe.
   */
  facets(params: SearchParams): Promise<FacetResult>;
  getArtwork(id: string): Promise<FetchOutcome>;
  cite(id: string, style: CiteStyle): Promise<CiteOutcome>;
  /**
   * Emit a portable, fail-closed Clearance Manifest (rights-clearance +
   * provenance + citation) for an artwork id, wrapped in a Tier-0 integrity
   * envelope. A non-cleared work — rejected by the rights gate, an unknown
   * museum, or an invalid id — returns a definitive *deny* manifest, never an
   * error: a deny is a valid answer.
   */
  clearanceManifest(id: string): Promise<Tier0Envelope>;
}

// The cache key includes the overfetch count, not the user-facing `limit`.
// That means limit:5 and limit:6 produce different keys (since 5*3=15 vs
// 6*3=18). The trade-off: more cache rows, but each row is guaranteed to
// hold enough IDs to satisfy a request at its overfetch tier even after
// rights-gate rejections. Bucketing would need explicit refill logic.
function searchCacheKey(
  query: string,
  museum: string | undefined,
  hasImage: boolean,
  overFetch: number,
  sources: string[],
): string {
  // The sorted source codes are part of the key: a cached list is only valid for
  // the exact set of sources that produced it. Without them, a source registered
  // (or restored) after the entry was written would be reported `ok` for a query
  // it never ran.
  return JSON.stringify({ q: query, m: museum ?? '*', hi: hasImage, of: overFetch, s: [...sources].sort() });
}

// Merge per-museum ID lists round-robin (museum 0's first, museum 1's first,
// ... then everyone's second, ...) so a federated search returns a museum MIX.
// `flat()` would concatenate the lists in fetcher order, letting whichever
// fetcher runs first (Met) fill the limited result page before the others are
// ever fetched — the cause of "search is Met-only" even when every museum
// returns matches. Each museum's own list stays in its relevance order; we just
// interleave across museums. Empty lists contribute nothing and are skipped.
function interleaveRoundRobin<T>(lists: T[][]): T[] {
  const merged: T[] = [];
  const longest = lists.reduce((max, list) => Math.max(max, list.length), 0);
  for (let rank = 0; rank < longest; rank++) {
    for (const list of lists) {
      if (rank < list.length) merged.push(list[rank]);
    }
  }
  return merged;
}

// --- Facet aggregation (pure, Workers-safe) ---

function sortByCountThenName(a: FacetCount, b: FacetCount): number {
  return b.count - a.count || a.value.localeCompare(b.value);
}

function countMedium(arts: Artwork[]): FacetCount[] {
  const counts = new Map<string, number>();
  for (const a of arts) {
    const m = a.mediumCategory ?? 'other';
    counts.set(m, (counts.get(m) ?? 0) + 1);
  }
  return [...counts.entries()].map(([value, count]) => ({ value, count })).sort(sortByCountThenName);
}

// Bucket a signed year into its century. -500 -> -500 (the 500–401 BCE century).
function centuryStart(year: number): number {
  return Math.floor(year / 100) * 100;
}

function centuryLabel(start: number): string {
  const end = start + 99;
  // CE: "1800–1899". BCE: earlier year first, e.g. start -500 -> "500–401 BCE".
  return start >= 0 ? `${start}–${end}` : `${-start}–${-end} BCE`;
}

function countDateBuckets(arts: Artwork[]): FacetCount[] {
  const counts = new Map<number, number>();
  for (const a of arts) {
    if (a.yearStart === null || a.yearStart === undefined) continue;
    const start = centuryStart(a.yearStart);
    counts.set(start, (counts.get(start) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((x, y) => x[0] - y[0]) // chronological
    .map(([start, count]) => ({ value: centuryLabel(start), count }));
}

function countColorFamily(arts: Artwork[]): FacetCount[] {
  const counts = new Map<string, number>();
  for (const a of arts) {
    if (!a.colorFamily) continue; // colourless records (Workers / sharp-less) skipped
    counts.set(a.colorFamily, (counts.get(a.colorFamily) ?? 0) + 1);
  }
  return [...counts.entries()].map(([value, count]) => ({ value, count })).sort(sortByCountThenName);
}

function countArtists(arts: Artwork[]): FacetCount[] {
  const counts = new Map<string, number>();
  for (const a of arts) {
    // Anonymous works are not a usable artist filter value.
    if (a.artist.attributionType === 'anonymous') continue;
    const name = a.artist.name?.trim();
    if (!name) continue;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([value, count]) => ({ value, count }))
    .sort(sortByCountThenName)
    .slice(0, TOP_ARTISTS);
}

/**
 * Build a federation over a set of museum fetchers and a cache. This is the
 * shared engine behind every front door: the MCP server wraps it for stdio
 * JSON-RPC; an HTTP service wraps it for the web. All rights-gate enforcement
 * lives in `fetcher.normalize`, so a rejected record never reaches the cache
 * or a caller — regardless of which front door asked.
 */
export function createFederation(opts: FederationOptions): Federation {
  const { fetchers, cache } = opts;
  const concurrency = opts.concurrency ?? DEFAULT_FETCH_CONCURRENCY;
  // setTimeout stores its delay in a signed 32-bit integer; anything larger fires
  // after 1ms, which would time every source out at once. A bound that long means
  // "effectively none", so it is held at the largest delay a timer accepts.
  function timerBound(name: string, value: number): number {
    if (!Number.isFinite(value) || value <= 0) {
      throw new RangeError(`${name} must be a positive, finite number of milliseconds (got ${String(value)})`);
    }
    return Math.min(value, MAX_TIMER_DELAY_MS);
  }
  const sourceTimeoutMs = timerBound('sourceTimeoutMs', opts.sourceTimeoutMs ?? DEFAULT_SOURCE_TIMEOUT_MS);
  const searchDeadlineMs = timerBound('searchDeadlineMs', opts.searchDeadlineMs ?? DEFAULT_SEARCH_DEADLINE_MS);
  const onReject = opts.onReject;
  const onSourceFailure = opts.onSourceFailure;
  const engineVersion = opts.engineVersion ?? '0.0.0';
  const clock = opts.clock ?? (() => new Date().toISOString());
  const extractColor = opts.extractColor;

  // The hook is a diagnostic for the host, never a gate: a hook that throws (or
  // returns a rejecting promise) must not turn a partial failure into a failed
  // search, so both are swallowed.
  function notifySourceFailure(status: SourceStatus): void {
    if (!onSourceFailure) return;
    try {
      const out: unknown = onSourceFailure(status);
      if (out && typeof (out as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(out).catch(() => undefined);
      }
    } catch {
      // ignored by design
    }
  }

  // Our cache failing is not a museum failing: a read becomes a miss and a write
  // is skipped, so a fetched and cleared record is never lost to it.
  async function cacheTry<T>(op: string, call: () => T | Promise<T>): Promise<T | undefined> {
    try {
      return await call();
    } catch (err) {
      console.error(`[open-museum-mcp] cache ${op} failed: ${sanitizeSourceError(err)}`);
      return undefined;
    }
  }

  // One source's search under the time bound. At the bound the signal is aborted
  // (so a cooperating fetcher tears its request down) AND the wait is abandoned
  // (so a fetcher that ignores the signal cannot hold the federation either).
  // The abort reason is a TimeoutError, which `classifyFailure` reads as `timeout`.
  async function searchWithinBound(f: Fetcher, params: SearchParams, overFetch: number): Promise<string[]> {
    const boundMs = Math.min(sourceTimeoutMs, searchDeadlineMs);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const reason = new DOMException(`${f.code} search timed out after ${boundMs}ms`, 'TimeoutError');
        controller.abort(reason);
        reject(reason);
      }, boundMs);
    });
    try {
      return await Promise.race([
        f.search(params.query, overFetch, { hasImage: params.has_image, signal: controller.signal }),
        bound,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function getArtwork(id: string): Promise<FetchOutcome> {
    if (!ID_REGEX.test(id)) {
      return { ok: false, reason: `invalid artwork id: ${id}` };
    }

    // ID_REGEX guarantees a non-empty `[a-z]+` segment before ':'.
    const code = id.slice(0, id.indexOf(':'));
    const fetcher = ownValue(fetchers, code);

    // Some sources' terms forbid caching their records (e.g. Harvard Art Museums:
    // no caching beyond two weeks). Those fetchers set `noCache`, so we never read
    // or write their full records to the object cache — they're fetched live every
    // time. (The query-cache holds only object IDs, not the copyrighted records.)
    // A cached record whose fetcher is no longer registered is still served.
    if (!fetcher?.noCache) {
      const cached = await cacheTry('read', () => cache.getObject(id));
      if (cached) {
        // Backfill colour onto a record cached before it had any — a pre-v0.8b row
        // still within the 90-day TTL, or one written by a sharp-less/Workers
        // process. Without this, such rows would stay colourless until natural
        // expiry and silently under-return from colour search/facets.
        if (await enrichColor(cached)) await cacheTry('write', () => cache.upsertObject(cached));
        // Backfill hotlinkRestricted onto records cached before v0.16 added it.
        if (fetcher?.hotlinkRestricted) cached.imageUrls.hotlinkRestricted = true;
        return { ok: true, artwork: cached };
      }
      // A record the rights gate turned down a short while ago is not fetched
      // again: without this every repeat of a query re-downloads all of them.
      const rejected = fetcher ? await cacheTry('read', () => cache.getRejection?.(id)) : null;
      if (rejected != null) return { ok: false, reason: rejected };
    }

    if (!fetcher) return { ok: false, reason: `unknown museum code: ${code}` };

    const raw = await fetcher.getRaw(id);
    const result = fetcher.normalize(raw);
    if (result.status === 'rejected') {
      onReject?.(id, result.rejection.reason);
      if (!fetcher.noCache) await cacheTry('write', () => cache.putRejection?.(id, result.rejection.reason));
      return { ok: false, reason: result.rejection.reason };
    }

    // Apply per-fetcher hotlink flag centrally so every adapter stays flag-free.
    if (fetcher.hotlinkRestricted) result.artwork.imageUrls.hotlinkRestricted = true;

    await enrichColor(result.artwork);
    if (!fetcher.noCache) await cacheTry('write', () => cache.upsertObject(result.artwork));
    return { ok: true, artwork: result.artwork };
  }

  // Node-only colour enrichment. Runs the injected extractor on a record that has
  // no colour yet, mutating it in place. Returns true if colour was added (so the
  // caller can persist it). Fails open: a null result or a thrown error leaves
  // colour unset and the record valid. A no-op in Workers / the .mcpb bundle,
  // which inject no extractor, and for records that already carry colour.
  async function enrichColor(artwork: Artwork): Promise<boolean> {
    if (!extractColor || artwork.dominantColor !== undefined) return false;
    try {
      const color = await extractColor(artwork);
      if (!color) return false;
      artwork.dominantColor = color.dominantColor;
      artwork.palette = color.palette;
      artwork.colorFamily = color.colorFamily;
      return true;
    } catch {
      return false; // enrichment failure is non-fatal
    }
  }

  // Search every source and fetch the records it named, all under one deadline.
  // Each source runs on its own: its record fetches start as soon as its own
  // search answers, so a slow search delays nobody else. `records[i][rank]` is
  // source i's record at that rank, or a hole if it was rejected, failed or had
  // not arrived when the deadline passed.
  //
  // A fetcher's search can throw (museum outage, rate limit, network). We degrade
  // gracefully (it contributes no ids and the rest still answer) but the failure
  // is reported in `sources` (and to onSourceFailure), never dropped: a dead
  // museum must not read as "no results". The ID list is cached only when every
  // source's search answered: `putQuery` has a 14-day TTL, so a list missing a
  // museum would be served degraded for that long. A list is complete once the
  // searches are, however many records are still on their way, so a repeat of the
  // query picks up where the deadline cut this one off.
  async function fetchWithinDeadline(
    fetcherList: Fetcher[],
    params: SearchParams,
    overFetch: number,
    cacheKey: string,
  ): Promise<{ records: (Artwork | undefined)[][]; sources: SourceStatus[] }> {
    const started = Date.now();
    let expired = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        expired = true;
        resolve();
      }, searchDeadlineMs);
    });

    interface Track {
      fetcher: Fetcher;
      ids?: string[];
      /** Set once the search has answered or failed. */
      status?: SourceStatus;
      records: (Artwork | undefined)[];
      /** What each failed record fetch threw, at the record's rank. */
      failures: unknown[];
      /** IDs handed to a fetch, fetches running now, and fetches finished. */
      next: number;
      inFlight: number;
      settled: number;
      /** Fetches that returned a record or a rights-gate rejection. */
      answered: number;
      /** Called once, when the last of the source's records has settled. */
      done?: () => void;
    }
    const tracks: Track[] = fetcherList.map((fetcher) => ({
      fetcher,
      records: [],
      failures: [],
      next: 0,
      inFlight: 0,
      settled: 0,
      answered: 0,
    }));

    async function searchTrack(t: Track): Promise<void> {
      try {
        const ids = await searchWithinBound(t.fetcher, params, overFetch);
        t.ids = ids;
        t.status = { museum: t.fetcher.code, status: 'ok', ms: Date.now() - started };
      } catch (err) {
        // Past the deadline the source has already been reported.
        if (expired) return;
        t.ids = [];
        t.status = failedSource(t.fetcher.code, err, Date.now() - started);
        notifySourceFailure(t.status);
      }
    }

    // One pool of `concurrency` record fetches for the whole call. A free slot
    // goes to the source with the fewest fetches running, so slots that finished
    // sources no longer need pass to those still owing records. A source holds
    // more than its share only out of what is not reserved for sources still
    // searching, so an early, stuck source cannot take a late one's place.
    const share = Math.max(1, Math.floor(concurrency / tracks.length));
    let running = 0;

    function nextTrack(): Track | undefined {
      const reserved = tracks.filter((t) => t.ids === undefined).length * share;
      let best: Track | undefined;
      for (const t of tracks) {
        if (!t.ids || t.next >= t.ids.length) continue;
        if (t.inFlight >= share && running >= concurrency - reserved) continue;
        if (!best || t.inFlight < best.inFlight) best = t;
      }
      return best;
    }

    function fillSlots(): void {
      while (!expired && running < concurrency) {
        const t = nextTrack();
        if (!t?.ids) return;
        const rank = t.next++;
        const id = t.ids[rank];
        t.inFlight += 1;
        running += 1;
        void getArtwork(id)
          .catch((err: unknown) => {
            if (!isMissingRecord(err)) t.failures[rank] = err;
            return undefined;
          })
          .then((out) => {
            t.inFlight -= 1;
            running -= 1;
            t.settled += 1;
            if (out) t.answered += 1;
            if (out?.ok) t.records[rank] = out.artwork;
            if (t.settled === t.ids?.length) t.done?.();
            fillSlots();
          });
      }
    }

    // Resolves when every record the source named has settled. Past the
    // deadline no further fetch starts, and the call no longer waits on this.
    function fetchTrack(t: Track): Promise<void> {
      return new Promise<void>((resolve) => {
        t.done = resolve;
        if (!t.ids?.length) resolve();
        fillSlots();
      });
    }

    async function run(): Promise<void> {
      const cached = await cacheTry('read', () => cache.getQuery(cacheKey));
      // A slow cache can answer after the deadline: nothing is left to start.
      if (expired) return;
      if (cached) {
        // A cached list is only ever written when every source answered, and the
        // key carries the exact source set, so each queried source was ok when it
        // was stored. No timing: no search ran.
        for (const t of tracks) {
          t.ids = cached.filter((id) => id.startsWith(`${t.fetcher.code}:`));
          t.status = { museum: t.fetcher.code, status: 'ok' };
        }
        await Promise.all(tracks.map(fetchTrack));
        return;
      }
      const searches = tracks.map(searchTrack);
      // A genuine empty result (every source resolved with no matches) is still
      // cacheable; only an actual failure suppresses the write.
      const remember = Promise.all(searches).then(async () => {
        if (tracks.every((t) => t.status?.status === 'ok')) {
          const ids = interleaveRoundRobin(tracks.map((t) => t.ids ?? []));
          await cacheTry('write', () => cache.putQuery(cacheKey, ids));
        }
      });
      await Promise.all([remember, ...tracks.map((t, i) => searches[i].then(() => fetchTrack(t)))]);
    }

    try {
      await Promise.race([run(), deadline]);
    } finally {
      clearTimeout(timer);
    }

    // Snapshot now: work still in flight may finish (and warm the cache) later,
    // and must not change what this call returns.
    const ms = Date.now() - started;
    const sources = tracks.map((t): SourceStatus => {
      const left = t.ids ? t.ids.length - t.settled : undefined;
      if (t.status && t.status.status !== 'ok') return t.status;
      // `filter` skips the holes, leaving the failures in result order.
      const errors = t.failures.filter(() => true);
      const asked = t.ids?.length ?? 0;
      const counts = { asked, answered: t.answered, failed: errors.length };
      // A missing record is ignored only when the source answered for another:
      // if it has none of several, its record lookups are what is broken.
      const noneFound = asked >= 2 && t.settled === asked && t.answered === 0;
      const failed =
        errors.length || noneFound ? failedRecords(t.fetcher.code, errors, counts, t.status?.ms) : undefined;
      if (t.status && left === 0) {
        if (!failed) return t.status;
        notifySourceFailure(failed);
        return failed;
      }
      const owing = left === undefined ? 'the search still running' : `${left} of ${t.ids?.length} records still to fetch`;
      const late: SourceStatus = {
        museum: t.fetcher.code,
        status: 'timeout',
        error: `search deadline of ${searchDeadlineMs}ms reached with ${owing}${failed ? `; ${failed.error}` : ''}`,
        ...(t.ids && { records: counts }),
        ms,
      };
      notifySourceFailure(late);
      return late;
    });
    return { records: tracks.map((t) => [...t.records]), sources };
  }

  // Gather the accepted, image/dedup/year-filtered candidate set for a query.
  // Shared by search() (which then medium-filters + slices) and facets() (which
  // aggregates over it). Deliberately does NOT apply the medium filter or slice,
  // so the medium facet reflects every medium present in the query.
  async function gatherCandidates(
    params: SearchParams,
  ): Promise<{ candidates: Artwork[]; sources: SourceStatus[] }> {
    const named = params.museum ? ownValue(fetchers, params.museum) : undefined;
    const fetcherList = params.museum ? (named ? [named] : []) : Object.values(fetchers);
    if (fetcherList.length === 0) {
      throw new UnknownMuseumError(params.museum ?? '');
    }

    const overFetch = params.has_image ? params.limit * OVERFETCH_FACTOR : params.limit;
    const cacheKey = searchCacheKey(
      params.query,
      params.museum,
      params.has_image,
      overFetch,
      fetcherList.map((f) => (f.searchRevision ? `${f.code}@${f.searchRevision}` : f.code)),
    );

    const { records, sources } = await fetchWithinDeadline(fetcherList, params, overFetch, cacheKey);
    // Interleave by rank, as for the IDs, then drop what was rejected, failed or late.
    const accepted = interleaveRoundRobin(records).filter((a): a is Artwork => a !== undefined);
    const filtered = accepted.filter((a) => !params.has_image || Boolean(a.imageUrls.full));
    const deduped = dedupeWikimediaUploads(filtered);
    return { candidates: filterByYearRange(deduped, params.year_min, params.year_max), sources };
  }

  async function search(params: SearchParams): Promise<SearchResult> {
    const { candidates: dated, sources } = await gatherCandidates(params);
    // Medium is a post-fetch filter on the normalized category (like the year
    // filter), not an upstream search constraint. Because it runs over the
    // bounded overfetch window, a medium that is sparse in that window can leave
    // the page under `limit` — that is expected (we don't re-fetch to top up).
    // `?? 'other'` defends against any pre-v0.8a cached record predating the field.
    const byMedium = params.medium
      ? dated.filter((a) => (a.mediumCategory ?? 'other') === params.medium)
      : dated;

    // color_family is a post-fetch filter (like medium); a record without colour
    // (Workers / sharp-less enrichment) simply doesn't match.
    const byFamily = params.color_family
      ? byMedium.filter((a) => a.colorFamily === params.color_family)
      : byMedium;

    // has_3d is a post-fetch filter (like medium/color_family); only records
    // with at least one gate-verified 3D scan match. Currently populated by
    // the Cleveland adapter only.
    const by3d = params.has_3d
      ? byFamily.filter((a) => Array.isArray(a.models3d) && a.models3d.length > 0)
      : byFamily;

    // `color` re-orders the survivors by CIEDE2000 nearness to the query colour.
    // Colourless records can't be ranked by colour, so they're dropped from a
    // colour-ranked search.
    let ordered = by3d;
    if (params.color) {
      const queryLab = hexToLab(params.color);
      ordered = by3d
        .filter((a): a is Artwork & { dominantColor: string } => Boolean(a.dominantColor))
        .map((a) => ({ a, d: ciede2000(queryLab, hexToLab(a.dominantColor)) }))
        .sort((x, y) => x.d - y.d)
        .map((x) => x.a);
    }

    // Stable-sort the final page by id when no ranking override (colour) is active.
    // Colour ranking is already deterministic by CIEDE2000 distance. For plain
    // searches, this guarantees the same query always returns the same ordered set.
    const page = ordered.slice(0, params.limit);
    const results = params.color ? page : page.sort((a, b) => a.id.localeCompare(b.id));

    return { count: results.length, results, sources };
  }

  async function facets(params: SearchParams): Promise<FacetResult> {
    // Override the caller's page `limit` with the larger facet sample window so
    // counts reflect a meaningful slice of the query, not one search page.
    const { candidates, sources } = await gatherCandidates({ ...params, limit: FACET_SAMPLE_SIZE });
    return {
      medium: countMedium(candidates),
      dateBucket: countDateBuckets(candidates),
      artist: countArtists(candidates),
      colorFamily: countColorFamily(candidates),
      sources,
    };
  }

  async function cite(id: string, style: CiteStyle): Promise<CiteOutcome> {
    const out = await getArtwork(id);
    if (!out.ok) return { ok: false, reason: out.reason };
    return { ok: true, citation: citeArtwork(out.artwork, style) };
  }

  async function clearanceManifest(
    id: string,
  ): Promise<Tier0Envelope> {
    const buildOpts = { engineVersion, now: clock() };
    const code = id.includes(':') ? id.slice(0, id.indexOf(':')) : '';

    const deny = (reason: string) =>
      wrapTier0(
        buildClearancePayload(
          { status: 'rejected', rejection: { id, museumCode: code, reason, rawSnapshot: null } },
          buildOpts,
        ),
      );

    if (!ID_REGEX.test(id)) return deny(`invalid artwork id: ${id}`);

    const fetcher = ownValue(fetchers, code);
    if (!fetcher) return deny(`unknown museum code: ${code}`);

    // Determinations are cheap and version-bound, so the manifest path does not
    // touch the object cache — it always reflects the current rights gate.
    const raw = await fetcher.getRaw(id);
    const result = fetcher.normalize(raw);
    if (result.status === 'rejected') onReject?.(id, result.rejection.reason);
    return wrapTier0(buildClearancePayload(result, buildOpts));
  }

  return { fetchers, search, facets, getArtwork, cite, clearanceManifest };
}
