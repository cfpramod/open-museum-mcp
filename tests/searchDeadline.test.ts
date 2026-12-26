import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFederation, SearchParamsSchema, type CacheStore, type FederationOptions } from '../src/core/index.js';
import { Cache } from '../src/db.js';
import { totalFailureResult } from '../src/totalFailure.js';
import type { Fetcher, SearchOptions } from '../src/fetchers/types.js';
import type { Artwork } from '../src/types.js';

function makeArtwork(id: string): Artwork {
  const code = id.slice(0, id.indexOf(':'));
  return {
    id,
    museum: { code, name: code.toUpperCase(), url: `https://${code}.example` },
    title: `Work ${id}`,
    artist: { name: 'Anon', attributionType: 'named' },
    displayDate: '1700',
    yearStart: 1700,
    yearEnd: 1700,
    medium: 'oil',
    mediumCategory: 'painting',
    region: null,
    period: null,
    imageUrls: { full: `https://img.example/${id}.jpg` },
    imageOpenAccess: true,
    metadataOpenAccess: true,
    license: { type: 'CC0', rawValue: 'true', verificationSource: `${code}.test`, verifiedAt: '2026-01-01T00:00:00.000Z', confidence: 'high' },
    source: { apiUrl: `https://${code}.example/api/${id}`, pageUrl: `https://${code}.example/${id}` },
  };
}

function memoryCache() {
  const queries = new Map<string, string[]>();
  const objects = new Map<string, Artwork>();
  const rejections = new Map<string, string>();
  const store: CacheStore = {
    getObject: (id) => objects.get(id) ?? null,
    upsertObject: (a) => {
      objects.set(a.id, a);
    },
    getQuery: (k) => queries.get(k) ?? null,
    putQuery: (k, ids) => {
      queries.set(k, ids);
    },
    getRejection: (id) => rejections.get(id) ?? null,
    putRejection: (id, reason) => {
      rejections.set(id, reason);
    },
  };
  return { store, queries, objects, rejections };
}

interface SourceSpec {
  /** Milliseconds the ID search takes. `Infinity` never answers. */
  searchMs?: number;
  ids: string[];
  /** Milliseconds each record takes, by id. Default 0. `Infinity` never answers. */
  recordMs?: (id: string) => number;
  rejects?: (id: string) => boolean;
  throws?: (id: string) => boolean;
}

const wait = (ms: number) =>
  ms === Infinity ? new Promise<void>(() => undefined) : new Promise<void>((r) => setTimeout(r, ms));

function source(code: string, spec: SourceSpec) {
  const fetched: string[] = [];
  const seen: { signal?: AbortSignal } = {};
  const fetcher = {
    code,
    name: code,
    async search(_q: string, _l: number, options?: SearchOptions) {
      seen.signal = options?.signal;
      await wait(spec.searchMs ?? 0);
      return spec.ids;
    },
    async getRaw(id: string) {
      fetched.push(id);
      await wait(spec.recordMs?.(id) ?? 0);
      if (spec.throws?.(id)) throw new Error('upstream 503');
      return { id };
    },
    normalize(raw: unknown) {
      const id = (raw as { id: string }).id;
      return spec.rejects?.(id)
        ? { status: 'rejected' as const, rejection: { id, museumCode: code, reason: 'not open', rawSnapshot: raw } }
        : { status: 'accepted' as const, artwork: makeArtwork(id) };
    },
  } as Fetcher;
  return { fetcher, fetched, seen };
}

const ids = (code: string, n: number) => Array.from({ length: n }, (_, i) => `${code}:${i + 1}`);

function federation(sources: { fetcher: Fetcher }[], opts: Partial<FederationOptions> = {}) {
  const cache = memoryCache();
  const fed = createFederation({
    fetchers: Object.fromEntries(sources.map((s) => [s.fetcher.code, s.fetcher])),
    cache: cache.store,
    searchDeadlineMs: 1_000,
    ...opts,
  });
  return { fed, ...cache };
}

const params = (extra: Record<string, unknown> = {}) => SearchParamsSchema.parse({ query: 'unused word', limit: 5, ...extra });

/** Runs `p` on fake timers, returning its value and the fake time it settled at. */
async function atDeadline<T>(p: Promise<T>, ms = 1_000): Promise<T> {
  let settled = false;
  const out = p.finally(() => {
    settled = true;
  });
  await vi.advanceTimersByTimeAsync(ms);
  expect(settled, `still pending after ${ms}ms`).toBe(true);
  return out;
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('the search deadline covers the record fetches', () => {
  it('answers at the deadline with the records that arrived, naming the late source', async () => {
    const fast = source('met', { ids: ids('met', 2) });
    const slow = source('europeana', { ids: ids('europeana', 3), recordMs: (id) => (id === 'europeana:1' ? 10 : Infinity) });
    const failures: string[] = [];
    const { fed } = federation([fast, slow], { onSourceFailure: (s) => failures.push(s.museum) });

    const out = await atDeadline(fed.search(params()));

    expect(out.results.map((r) => r.id)).toEqual(['europeana:1', 'met:1', 'met:2']);
    expect(out.sources[0]).toMatchObject({ museum: 'met', status: 'ok' });
    expect(out.sources[1]).toMatchObject({ museum: 'europeana', status: 'timeout', ms: 1_000 });
    expect(out.sources[1].error).toBe('search deadline of 1000ms reached with 2 of 3 records still to fetch');
    expect(failures).toEqual(['europeana']);
  });

  it('fetches one source\'s records while another source is still searching', async () => {
    const quick = source('met', { ids: ids('met', 2), recordMs: () => 500 });
    const slowSearch = source('wikimedia', { ids: ids('wikimedia', 1), searchMs: 900, recordMs: () => 500 });
    const { fed } = federation([quick, slowSearch]);

    const out = await atDeadline(fed.search(params()));

    expect(out.results.map((r) => r.id)).toEqual(['met:1', 'met:2']);
    expect(out.sources.map((s) => s.status)).toEqual(['ok', 'timeout']);
  });

  it('leaves a healthy source its share, so a stuck source starves no other', async () => {
    const stuck = source('aic', { ids: ids('aic', 6), recordMs: () => Infinity });
    const healthy = source('met', { ids: ids('met', 6), recordMs: () => 10 });
    const { fed } = federation([stuck, healthy], { concurrency: 4 });

    const out = await atDeadline(fed.search(params({ limit: 10 })));

    expect(out.results).toHaveLength(6);
    expect(stuck.fetched).toEqual(['aic:1', 'aic:2', 'aic:3', 'aic:4']);
  });

  // Records in flight across every source, and the most there ever were.
  function counted(code: string, n: number, ms: number, gauge: { now: number; peak: number }) {
    const s = source(code, { ids: ids(code, n) });
    s.fetcher.getRaw = async (id: string) => {
      s.fetched.push(id);
      gauge.peak = Math.max(gauge.peak, ++gauge.now);
      await wait(ms);
      gauge.now -= 1;
      return { id };
    };
    return s;
  }
  const codes = (n: number) => 'abcdefghijklm'.slice(0, n).split('');

  it.each([1, 3, 5, 7, 8, 13])('never has more than 8 record fetches in flight with %i sources', async (n) => {
    const gauge = { now: 0, peak: 0 };
    const { fed } = federation(codes(n).map((c) => counted(c, 10, 5, gauge)));

    const out = await atDeadline(fed.search(params()));

    expect(gauge.peak).toBe(8);
    expect(out.sources.map((s) => s.status)).toEqual(codes(n).map(() => 'ok'));
  });

  it.each([5, 11])('hands the slots of finished sources to a slow one among %i', async (n) => {
    const gauge = { now: 0, peak: 0 };
    const sources = codes(n).map((c, i) => counted(c, 24, i === 0 ? 100 : 1, gauge));
    const { fed } = federation(sources);

    // 24 records at 100ms: 3 rounds on 8 slots, 12 or more on a fixed share.
    const out = await atDeadline(fed.search(params({ limit: 20 })), 500);

    expect(out.sources[0].status).toBe('ok');
    expect(sources[0].fetched).toHaveLength(24);
  });

  it('keeps a slot for a source whose search answers late', async () => {
    const stuck = source('aic', { ids: ids('aic', 20), recordMs: () => Infinity });
    const late = source('met', { ids: ids('met', 2), searchMs: 500, recordMs: () => 10 });
    const { fed } = federation([stuck, late]);

    const out = await atDeadline(fed.search(params({ limit: 10 })));

    expect(out.results.map((r) => r.id)).toEqual(['met:1', 'met:2']);
  });

  it('gives a source that stops searching with nothing its reserved slots back', async () => {
    const busy = source('aic', { ids: ids('aic', 8), recordMs: () => Infinity });
    const empty = source('met', { ids: [], searchMs: 100 });
    const { fed } = federation([busy, empty]);

    await atDeadline(fed.search(params()));

    expect(busy.fetched).toHaveLength(8);
  });

  it('does not start the searches when the cache answered after the deadline', async () => {
    const src = source('met', { ids: ids('met', 1) });
    const slow = memoryCache().store;
    slow.getQuery = async () => {
      await wait(1_500);
      return null;
    };
    let searched = 0;
    const search = src.fetcher.search;
    src.fetcher.search = (...args) => {
      searched += 1;
      return search(...args);
    };
    const { fed } = federation([src], { cache: slow });

    const out = await atDeadline(fed.search(params()));
    await vi.advanceTimersByTimeAsync(2_000);

    expect(out.sources[0].status).toBe('timeout');
    expect(searched).toBe(0);
  });

  it('starts no further record fetch once the deadline has passed', async () => {
    const slow = source('met', { ids: ids('met', 6), recordMs: () => 600 });
    const { fed } = federation([slow], { concurrency: 1 });

    await atDeadline(fed.search(params()));
    await vi.advanceTimersByTimeAsync(10_000);

    expect(slow.fetched).toEqual(['met:1', 'met:2']);
  });

  it('caches a record that arrives late without changing the result already returned', async () => {
    const slow = source('met', { ids: ids('met', 1), recordMs: () => 1_500 });
    const { fed, objects } = federation([slow]);

    const out = await atDeadline(fed.search(params()));
    await vi.advanceTimersByTimeAsync(1_000);

    expect(out.results).toEqual([]);
    expect(out.sources[0].status).toBe('timeout');
    expect(objects.has('met:1')).toBe(true);
  });

  it('keeps the ID list when every search answered, so a repeat search gets further', async () => {
    const slow = source('met', { ids: ids('met', 2), recordMs: (id) => (id === 'met:1' ? 0 : 1_500) });
    const { fed, queries } = federation([slow], { concurrency: 1 });

    const first = await atDeadline(fed.search(params()));
    expect(queries.size).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    const second = await atDeadline(fed.search(params()));

    expect(first.results.map((r) => r.id)).toEqual(['met:1']);
    expect(second.results.map((r) => r.id)).toEqual(['met:1', 'met:2']);
    expect(second.sources[0]).toMatchObject({ status: 'ok' });
  });

  it('applies the deadline to a cached ID list too', async () => {
    const stuck = source('met', { ids: ids('met', 2), recordMs: () => Infinity });
    const { fed } = federation([stuck]);

    await atDeadline(fed.search(params()));
    const again = await atDeadline(fed.search(params()));

    expect(again.sources[0].status).toBe('timeout');
  });

  it('aborts a search still running at the deadline and caches no partial ID list', async () => {
    const hung = source('aic', { ids: [], searchMs: Infinity });
    const fine = source('met', { ids: ids('met', 1) });
    const { fed, queries } = federation([hung, fine], { sourceTimeoutMs: 15_000 });

    const out = await atDeadline(fed.search(params()));

    expect(out.results.map((r) => r.id)).toEqual(['met:1']);
    expect(out.sources[0]).toMatchObject({ museum: 'aic', status: 'timeout' });
    expect(hung.seen.signal?.aborted).toBe(true);
    expect(queries.size).toBe(0);
  });

  it('returns the same order whether the IDs came from the sources or the cache', async () => {
    const a = source('met', { ids: ids('met', 4) });
    const b = source('aic', { ids: ids('aic', 4) });
    const { fed } = federation([a, b]);

    const cold = await atDeadline(fed.search(params({ limit: 3 })));
    const warm = await atDeadline(fed.search(params({ limit: 3 })));

    expect(cold.results.map((r) => r.id)).toEqual(['aic:1', 'met:1', 'met:2']);
    expect(warm.results).toEqual(cold.results);
  });

  it('bounds facets the same way', async () => {
    const slow = source('met', { ids: ids('met', 2), recordMs: (id) => (id === 'met:1' ? 0 : Infinity) });
    const { fed } = federation([slow]);

    const out = await atDeadline(fed.facets(params()));

    expect(out.medium).toEqual([{ value: 'painting', count: 1 }]);
    expect(out.sources[0].status).toBe('timeout');
  });

  it('bounds a search at 30 seconds when no deadline is given', async () => {
    const stuck = source('met', { ids: ids('met', 1), recordMs: () => Infinity });
    const { fed } = federation([stuck], { searchDeadlineMs: undefined });
    let done = false;
    const p = fed.search(params()).then((r) => {
      done = true;
      return r;
    });

    await vi.advanceTimersByTimeAsync(29_999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await p).sources[0].status).toBe('timeout');
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('refuses a deadline of %s', (bad) => {
    expect(() => createFederation({ fetchers: {}, cache: memoryCache().store, searchDeadlineMs: bad })).toThrow(RangeError);
  });

  it('clamps a deadline too long for a timer instead of expiring at once', async () => {
    const slow = source('met', { ids: ids('met', 1), recordMs: () => 50 });
    const { fed } = federation([slow], { searchDeadlineMs: 1e12 });

    const out = await atDeadline(fed.search(params()));

    expect(out.results).toHaveLength(1);
  });

  it('is not reported as a total failure when late sources had answered for some records', async () => {
    const slow = source('met', { ids: ids('met', 2), recordMs: (id) => (id === 'met:1' ? 0 : Infinity) });
    const { fed } = federation([slow]);

    const out = await atDeadline(fed.search(params()));

    expect(totalFailureResult('search_artworks', out.sources, out.count)).toBeNull();
    // Nor when a filter leaves nothing to show: the source did answer.
    expect(totalFailureResult('search_artworks', out.sources, 0)).toBeNull();
  });
});

describe('rejected records are remembered for a while', () => {
  it('does not fetch a rejected record again', async () => {
    const src = source('europeana', { ids: ids('europeana', 3), rejects: (id) => id !== 'europeana:1' });
    const reasons: string[] = [];
    const { fed } = federation([src], { onReject: (id) => reasons.push(id) });

    await atDeadline(fed.search(params()));
    const again = await atDeadline(fed.search(params()));

    expect(again.results.map((r) => r.id)).toEqual(['europeana:1']);
    expect(src.fetched).toEqual(['europeana:1', 'europeana:2', 'europeana:3']);
    expect(reasons).toEqual(['europeana:2', 'europeana:3']);
    expect(await fed.getArtwork('europeana:2')).toEqual({ ok: false, reason: 'not open' });
  });

  it('records nothing for a source that forbids caching', async () => {
    const src = source('harvard', { ids: ids('harvard', 1), rejects: () => true });
    src.fetcher.noCache = true;
    const { fed, rejections } = federation([src]);

    await atDeadline(fed.search(params()));

    expect(rejections.size).toBe(0);
  });

  it('does not remember a failed fetch as a rejection', async () => {
    const src = source('met', { ids: ids('met', 1), throws: () => true });
    const { fed, rejections } = federation([src]);

    await atDeadline(fed.search(params()));
    await atDeadline(fed.search(params()));

    expect(rejections.size).toBe(0);
    expect(src.fetched).toEqual(['met:1', 'met:1']);
  });
});

describe('the SQLite cache holds a rejection for one hour', () => {
  it('returns it within the hour and forgets it after', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omm-rej-'));
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const cache = new Cache({ path: join(dir, 'cache.db') });
      cache.putRejection('met:1', 'not open');
      vi.setSystemTime(new Date('2026-01-01T00:59:00Z'));
      expect(cache.getRejection('met:1')).toBe('not open');
      vi.setSystemTime(new Date('2026-01-01T01:01:00Z'));
      expect(cache.getRejection('met:1')).toBeNull();
      expect(cache.getRejection('met:2')).toBeNull();
      cache.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
