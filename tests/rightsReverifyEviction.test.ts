import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createFederation, type CacheStore } from '../src/core/index.js';
import { Cache } from '../src/db.js';
import { pickDiscoverable } from '../src/discover.js';
import type { Fetcher } from '../src/fetchers/types.js';
import type { Artwork } from '../src/types.js';

// Two ways a re-verification of a record past the rights bound could still serve it after it should stop:
// (1) the gate rejects it, the cached row survives, and a later read finds the source down or backed off and
//     serves the rejected row marked stale; (2) the source accepts the connection and never answers, so the read
//     hangs and the backoff, which starts only on a throw, never starts.

const DAY = 24 * 60 * 60 * 1000;
const START = Date.parse('2026-11-22T12:00:00.000Z');
const OLD = new Date(START - 60 * DAY).toISOString();

type Mode = 'accept' | 'throw' | 'reject' | 'hang';

function artwork(id: string, verifiedAt: string, title = 'Cached'): Artwork {
  const code = id.slice(0, id.indexOf(':'));
  return {
    id,
    museum: { code, name: code, url: 'https://example.org' },
    title,
    artist: { name: 'Test Artist', attributionType: 'named' },
    displayDate: '1900',
    yearStart: 1900,
    yearEnd: 1900,
    medium: 'Oil on canvas',
    region: 'netherlands',
    period: null,
    imageUrls: { full: 'https://example.org/img.jpg' },
    imageOpenAccess: true,
    metadataOpenAccess: true,
    license: { type: 'CC0', rawValue: 'x', verificationSource: 'test', verifiedAt, confidence: 'high' },
    citation: { full: 'x', caption: 'x', short: 'x' },
  } as unknown as Artwork;
}

function makeFetcher(code: string, state: { mode: Mode; calls: number; signals: (AbortSignal | undefined)[] }): Fetcher {
  return {
    code,
    name: code,
    async search() {
      return [];
    },
    getRaw(id: string, options?: { signal?: AbortSignal }) {
      state.calls += 1;
      state.signals.push(options?.signal);
      if (state.mode === 'throw') return Promise.reject(new Error('upstream down'));
      if (state.mode === 'hang') return new Promise<unknown>(() => {});
      return Promise.resolve({ id });
    },
    normalize(raw: unknown) {
      const id = (raw as { id: string }).id;
      if (state.mode === 'reject') {
        return { status: 'rejected', rejection: { id, museumCode: code, reason: `${code}: no longer open`, rawSnapshot: raw } };
      }
      return { status: 'accepted', artwork: artwork(id, new Date(START).toISOString(), 'Re-verified') };
    },
  };
}

function memoryStore(rows: Map<string, Artwork>, opts: { canDelete: boolean; deleteThrows?: boolean; queryIds?: string[] }) {
  const deleted: string[] = [];
  const store: CacheStore = {
    getObject: (id: string) => rows.get(id) ?? null,
    upsertObject: (art: Artwork) => {
      rows.set(art.id, art);
    },
    getCachedAt: (id: string) => (rows.has(id) ? '2026-09-23T08:00:00.000Z' : null),
    getQuery: () => opts.queryIds ?? null,
    putQuery: () => {},
  };
  if (opts.canDelete) {
    store.deleteObject = (id: string) => {
      if (opts.deleteThrows) throw new Error('disk full');
      deleted.push(id);
      rows.delete(id);
    };
  }
  return { store, deleted };
}

function setup(opts: { canDelete: boolean; deleteThrows?: boolean; queryIds?: string[]; sourceTimeoutMs?: number }) {
  const rows = new Map<string, Artwork>([
    ['met:1', artwork('met:1', OLD)],
    ['met:2', artwork('met:2', OLD)],
  ]);
  const { store, deleted } = memoryStore(rows, opts);
  const met = { mode: 'accept' as Mode, calls: 0, signals: [] as (AbortSignal | undefined)[] };
  const federation = createFederation({
    fetchers: { met: makeFetcher('met', met) },
    cache: store,
    clock: () => new Date(START).toISOString(),
    engineVersion: '9.9.9',
    ...(opts.sourceTimeoutMs !== undefined ? { sourceTimeoutMs: opts.sourceTimeoutMs } : {}),
  });
  return { federation, rows, deleted, met };
}

describe('a record the gate rejects on re-verification is not served again (F1)', () => {
  it.each([true, false])('rejected, then the source goes down: not served (store can delete: %s)', async (canDelete) => {
    const s = setup({ canDelete });
    s.met.mode = 'reject';
    expect((await s.federation.getArtwork('met:1')).ok).toBe(false);

    s.met.mode = 'throw';
    const again = await s.federation.getArtwork('met:1');
    expect(again.ok).toBe(false);
  });

  it.each([true, false])(
    'rejected, then another record backs the source off: not served (store can delete: %s)',
    async (canDelete) => {
      const s = setup({ canDelete });
      s.met.mode = 'reject';
      expect((await s.federation.getArtwork('met:1')).ok).toBe(false);

      s.met.mode = 'throw';
      const other = await s.federation.getArtwork('met:2');
      expect(other.ok && other.freshness.rightsStale).toBe(true);

      const again = await s.federation.getArtwork('met:1');
      expect(again.ok).toBe(false);
    },
  );

  it('evicts the cached row through the store when it can delete', async () => {
    const s = setup({ canDelete: true });
    s.met.mode = 'reject';
    await s.federation.getArtwork('met:1');
    expect(s.deleted).toEqual(['met:1']);
    expect(s.rows.has('met:1')).toBe(false);
    expect(s.rows.has('met:2')).toBe(true);
  });

  it('fails closed when the delete throws', async () => {
    const s = setup({ canDelete: true, deleteThrows: true });
    s.met.mode = 'reject';
    expect((await s.federation.getArtwork('met:1')).ok).toBe(false);
    expect(s.rows.has('met:1')).toBe(true);
    s.met.mode = 'throw';
    expect((await s.federation.getArtwork('met:1')).ok).toBe(false);
  });

  it('serves the record again once a later re-verification accepts it', async () => {
    const s = setup({ canDelete: false });
    s.met.mode = 'reject';
    await s.federation.getArtwork('met:1');
    s.met.mode = 'accept';
    const back = await s.federation.getArtwork('met:1');
    expect(back.ok && back.artwork.title).toBe('Re-verified');
    expect(back.ok && back.freshness.rightsStale).toBe(false);
    s.met.mode = 'throw';
    // Accepted and stored again, so the cache serves it again (inside the bound now, no live call).
    const calls = s.met.calls;
    const cached = await s.federation.getArtwork('met:1');
    expect(cached.ok).toBe(true);
    expect(s.met.calls).toBe(calls);
  });

  it('leaves a search with cached ids without the rejected record', async () => {
    const s = setup({ canDelete: false, queryIds: ['met:1', 'met:2'] });
    s.met.mode = 'reject';
    await s.federation.getArtwork('met:1');
    s.met.mode = 'throw';
    const out = await s.federation.search({ query: 'x', limit: 10 });
    expect(out.results.map((r) => r.id)).toEqual(['met:2']);
  });
});

describe('the built-in cache evicts a row rejected on re-verification (F1)', () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('deletes the row, so discover_random cannot pick it again', async () => {
    dir = mkdtempSync(join(tmpdir(), 'omm-evict-'));
    const cache = new Cache({ path: join(dir, 'cache.db') });
    cache.upsertObject(artwork('met:1', OLD));
    const met = { mode: 'reject' as Mode, calls: 0, signals: [] as (AbortSignal | undefined)[] };
    const federation = createFederation({
      fetchers: { met: makeFetcher('met', met) },
      cache,
      clock: () => new Date(START).toISOString(),
      engineVersion: '9.9.9',
    });
    expect((await federation.getArtwork('met:1')).ok).toBe(false);
    expect(cache.getCachedAt('met:1')).toBeNull();
    expect(await pickDiscoverable({ cache, federation, lookup: {} })).toBeNull();
    expect(met.calls).toBe(1);
  });
});

describe('a re-verification that never answers is bounded (F2)', () => {
  it('serves the cached record marked stale at the bound, and starts the backoff', async () => {
    const s = setup({ canDelete: true, sourceTimeoutMs: 30 });
    s.met.mode = 'hang';
    const out = await s.federation.getArtwork('met:1');
    expect(out.ok && out.freshness.rightsStale).toBe(true);
    expect(s.met.calls).toBe(1);

    const other = await s.federation.getArtwork('met:2');
    expect(other.ok && other.freshness.rightsStale).toBe(true);
    expect(s.met.calls).toBe(1);
  });

  it('aborts the fetcher signal at the bound', async () => {
    const s = setup({ canDelete: true, sourceTimeoutMs: 30 });
    s.met.mode = 'hang';
    await s.federation.getArtwork('met:1');
    const signal = s.met.signals[0];
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal?.aborted).toBe(true);
    expect((signal?.reason as DOMException).name).toBe('TimeoutError');
  });

  it('answers a search with cached ids at the bound', async () => {
    const s = setup({ canDelete: true, sourceTimeoutMs: 30, queryIds: ['met:1', 'met:2'] });
    s.met.mode = 'hang';
    const out = await s.federation.search({ query: 'x', limit: 10 });
    expect(out.results.map((r) => r.id).sort()).toEqual(['met:1', 'met:2']);
    for (const r of out.results) expect(out.freshness[r.id]?.rightsStale).toBe(true);
  });
});

describe('every search result carries a freshness entry (L3)', () => {
  it('has one entry per result id', async () => {
    const s = setup({ canDelete: true, queryIds: ['met:1', 'met:2'] });
    const out = await s.federation.search({ query: 'x', limit: 10 });
    expect(out.results.length).toBe(2);
    expect(Object.keys(out.freshness).sort()).toEqual(out.results.map((r) => r.id).sort());
  });
});

describe('discover_random tries the next pick when one read throws (L2)', () => {
  it('skips a pick whose read throws', async () => {
    const picks = [{ id: 'met:1' }, { id: 'met:2' }];
    const cache = {
      getRandomObject: (f: { notIds?: string[] }) => picks.find((p) => !f.notIds?.includes(p.id)) ?? null,
    } as unknown as Cache;
    const good = artwork('met:2', new Date(START).toISOString());
    const federation = {
      async getArtwork(id: string) {
        if (id === 'met:1') throw new Error('upstream down on a cache miss');
        return { ok: true, artwork: good, freshness: { servedFrom: 'cache', rightsStale: false } };
      },
    } as unknown as Parameters<typeof pickDiscoverable>[0]['federation'];
    const out = await pickDiscoverable({ cache, federation, lookup: {} });
    expect(out?.artwork.id).toBe('met:2');
  });
});
