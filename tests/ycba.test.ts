import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseYcbaLidoPage } from '../scripts/ycba-lido.js';
import {
  createYcbaFetcher,
  YCBA_MAX_CONCURRENCY,
  ycbaFetcher,
  type YcbaBundle,
  type YcbaRecord,
} from '../src/fetchers/ycba.js';
import { createFederation, SearchParamsSchema } from '../src/core/index.js';
import { validateLicense } from '../src/licenseGate.js';
import { normalizeRegion } from '../src/mappings.js';

const here = dirname(fileURLToPath(import.meta.url));

type Manifest = Record<string, unknown>;

function json5(name: string): Manifest {
  return JSON.parse(readFileSync(join(here, 'fixtures', name), 'utf-8')) as Manifest;
}

// The bundled records, parsed from real LIDO records, plus each object's live
// YCBA IIIF v2 manifest:
//   5007: George Stubbs, "Horse Frightened by a Lion", public domain.
//   72202: David Hockney, "Panama Hat", "© The Artist" (in-copyright control).
//   1965: a print after John Augustus Atkinson, public domain.
//   1686: "Copyright Undetermined".
const records = parseYcbaLidoPage(readFileSync(join(here, 'fixtures', 'ycba-lido-listrecords.xml'), 'utf-8'));
const bundle: YcbaBundle = { meta: {}, objects: records };
const fetcher = createYcbaFetcher(() => bundle);

interface Fixture {
  record: YcbaRecord;
  manifest: Manifest;
}

const ACCEPTED_ID = 'ycba:5007';
const ACCEPTED_MANIFEST = 'https://manifests.collections.yale.edu/v2/ycba/obj/5007';
const HOCKNEY_MANIFEST = 'https://manifests.collections.yale.edu/v2/ycba/obj/72202';

function fixture(name: 'accepted' | 'hockney'): Fixture {
  const record = records.find((r) => r.i === '5007')!;
  return name === 'accepted'
    ? clone({ record, manifest: json5('ycba-manifest-5007.json') })
    : clone({ record: { ...record, i: '72202' }, manifest: json5('ycba-manifest-72202.json') });
}

function rawOf(f: Fixture, manifestUrl: string): unknown {
  return { record: f.record, manifest: f.manifest, manifestUrl };
}

/** Deep copy so per-test mutations never leak between tests. */
function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

function firstCanvas(manifest: Record<string, unknown>): Record<string, unknown> {
  const seq = (manifest.sequences as Array<Record<string, unknown>>)[0];
  return (seq.canvases as Array<Record<string, unknown>>)[0];
}

function setCopyrightStatement(manifest: Record<string, unknown>, value: unknown): void {
  const md = manifest.metadata as Array<Record<string, unknown>>;
  const entry = md.find((e) => e.label === 'Copyright Statement');
  if (!entry) throw new Error('fixture has no Copyright Statement');
  entry.value = value;
}

function canvasesOf(manifest: Record<string, unknown>): Array<Record<string, unknown>> {
  const seq = (manifest.sequences as Array<Record<string, unknown>>)[0];
  return seq.canvases as Array<Record<string, unknown>>;
}

function imageUseRightsEntry(canvas: Record<string, unknown>): Record<string, unknown> {
  const entry = (canvas.metadata as Array<Record<string, unknown>>).find((e) => e.label === 'Image Use Rights');
  if (!entry) throw new Error('canvas has no Image Use Rights');
  return entry;
}

function rejectionReason(raw: unknown): string {
  const result = fetcher.normalize(raw);
  expect(result.status).toBe('rejected');
  if (result.status !== 'rejected') return '';
  expect(result.rejection.museumCode).toBe('ycba');
  return result.rejection.reason;
}

describe('YCBA adapter normalization', () => {
  it('normalizes a public-domain record (real: Stubbs, B1977.14.73) into the Artwork shape', () => {
    const result = fetcher.normalize(rawOf(fixture('accepted'), ACCEPTED_MANIFEST));
    expect(result.status).toBe('accepted');
    if (result.status !== 'accepted') return;
    const a = result.artwork;

    expect(a.id).toBe(ACCEPTED_ID);
    expect(a.museum).toEqual({ code: 'ycba', name: 'Yale Center for British Art', url: 'https://britishart.yale.edu' });
    expect(a.title).toBe('Horse Frightened by a Lion');
    expect(a.artist.name).toBe('George Stubbs');
    expect(a.artist.attributionType).toBe('named');
    expect(a.displayDate).toBe('between 1762 and 1768');
    expect(a.yearStart).toBe(1762);
    expect(a.yearEnd).toBe(1768);
    expect(a.medium).toBe('Oil on canvas');
    expect(a.mediumCategory).toBe('painting');
    expect(a.period).toBe('18th century');
    expect(a.objectType).toBe('Painting');
    expect(a.region).toBe(normalizeRegion('British'));
    expect(a.dimensions).toBe('27 3/4 × 41 inches (70.5 × 104.1 cm)');
    expect(a.description).toBe('B1977.14.73');

    expect(a.license.type).toBe('CC0');
    expect(a.license.confidence).toBe('high');
    expect(a.license.verificationSource).toBe('ycba.iiif-manifest (Copyright Statement + canvas Image Use Rights)');
    expect(a.imageOpenAccess).toBe(true);
    expect(a.metadataOpenAccess).toBe(true);

    expect(a.imageUrls.full).toBe(
      'https://images.collections.yale.edu/iiif/2/ycba:19504a99-09b0-4810-bb04-31ff694953f5/full/full/0/default.jpg',
    );
    expect(a.imageUrls.large).toBe(
      'https://images.collections.yale.edu/iiif/2/ycba:19504a99-09b0-4810-bb04-31ff694953f5/full/!1200,1200/0/default.jpg',
    );
    expect(a.imageUrls.thumbnail).toBe(
      'https://images.collections.yale.edu/iiif/2/ycba:19504a99-09b0-4810-bb04-31ff694953f5/full/!400,400/0/default.jpg',
    );
    expect(a.imageUrls.width).toBe(7240);
    expect(a.imageUrls.height).toBe(4871);
    expect(a.imageUrls.maxResolution).toEqual({ width: 7240, height: 4871 });

    expect(a.source.apiUrl).toBe(ACCEPTED_MANIFEST);
    expect(a.source.pageUrl).toBe('https://collections.britishart.yale.edu/catalog/tms:5007');
  });

  it('is registered with the per-museum license dispatcher', () => {
    const decision = validateLicense('ycba', rawOf(fixture('accepted'), ACCEPTED_MANIFEST));
    expect(decision.accepted).toBe(true);
    expect(decision.license?.type).toBe('CC0');
  });

  it('rejects the in-copyright control (real: Hockney, "Panama Hat", "© The Artist")', () => {
    const reason = rejectionReason(rawOf(fixture('hockney'), HOCKNEY_MANIFEST));
    expect(reason).toContain('© The Artist');
    expect(reason).toContain('strict default reject');
  });

  it('rejects when the Copyright Statement says Public Domain but the canvas says In Copyright', () => {
    const f = clone(fixture('accepted'));
    // Take the real "In Copyright" canvas statement from the Hockney manifest.
    firstCanvas(f.manifest).metadata = clone(firstCanvas(fixture('hockney').manifest).metadata);
    const reason = rejectionReason(rawOf(f, ACCEPTED_MANIFEST));
    expect(reason).toContain('In Copyright');
    expect(reason).toContain('both signals must agree');
  });

  it('rejects when the canvas says CC0 but the Copyright Statement does not say Public Domain', () => {
    const f = clone(fixture('accepted'));
    setCopyrightStatement(f.manifest, '© The Artist');
    expect(rejectionReason(rawOf(f, ACCEPTED_MANIFEST))).toContain('© The Artist');
  });

  it('matches the Copyright Statement exactly (case and surrounding text matter)', () => {
    for (const variant of ['Public domain', 'public domain', ' Public Domain', 'Public Domain (verify)']) {
      const f = clone(fixture('accepted'));
      setCopyrightStatement(f.manifest, variant);
      expect(fetcher.normalize(rawOf(f, ACCEPTED_MANIFEST)).status).toBe('rejected');
    }
  });

  it('rejects a non-string Copyright Statement value', () => {
    const f = clone(fixture('accepted'));
    setCopyrightStatement(f.manifest, ['Public Domain']);
    expect(fetcher.normalize(rawOf(f, ACCEPTED_MANIFEST)).status).toBe('rejected');
  });

  it('rejects when the Copyright Statement entry is missing', () => {
    const f = clone(fixture('accepted'));
    f.manifest.metadata = (f.manifest.metadata as Array<Record<string, unknown>>).filter(
      (e) => e.label !== 'Copyright Statement',
    );
    expect(rejectionReason(rawOf(f, ACCEPTED_MANIFEST))).toContain('Copyright Statement=null');
  });

  it('rejects two Copyright Statement entries that disagree', () => {
    const f = clone(fixture('accepted'));
    (f.manifest.metadata as Array<Record<string, unknown>>).push({ label: 'Copyright Statement', value: '© The Artist' });
    expect(fetcher.normalize(rawOf(f, ACCEPTED_MANIFEST)).status).toBe('rejected');
  });

  it('rejects when the canvas Image Use Rights entry is missing', () => {
    const f = clone(fixture('accepted'));
    delete firstCanvas(f.manifest).metadata;
    expect(rejectionReason(rawOf(f, ACCEPTED_MANIFEST))).toContain('Image Use Rights=null');
  });

  it('matches the canvas Image Use Rights exactly (surrounding whitespace, case and wording matter)', () => {
    const statement = imageUseRightsEntry(firstCanvas(fixture('accepted').manifest)).value as string;
    for (const variant of [
      ` ${statement}`,
      `${statement} `,
      `${statement}\n`,
      statement.toLowerCase(),
      statement.replace('(CC0 1.0)', '(CC0)'),
    ]) {
      const f = clone(fixture('accepted'));
      imageUseRightsEntry(firstCanvas(f.manifest)).value = variant;
      expect(rejectionReason(rawOf(f, ACCEPTED_MANIFEST))).toContain('Image Use Rights=');
    }
  });

  it('emits the image of the canvas whose rights were checked, never a later canvas', () => {
    // Canvas 0 is the real CC0 Stubbs canvas (image A); canvas 1 is the real
    // In Copyright Hockney canvas (image B). Only image A may be emitted.
    const f = clone(fixture('accepted'));
    canvasesOf(f.manifest).push(clone(firstCanvas(fixture('hockney').manifest)));
    const result = fetcher.normalize(rawOf(f, ACCEPTED_MANIFEST));
    expect(result.status).toBe('accepted');
    if (result.status !== 'accepted') return;
    for (const url of [result.artwork.imageUrls.full, result.artwork.imageUrls.large, result.artwork.imageUrls.thumbnail]) {
      expect(url).toContain('ycba:19504a99-09b0-4810-bb04-31ff694953f5');
      expect(url).not.toContain('ycba:3b5ed3d8-7485-4050-919c-46cff2a2322a');
    }
  });

  it('rejects when the first canvas is In Copyright, even if a later canvas is CC0', () => {
    const f = clone(fixture('accepted'));
    canvasesOf(f.manifest).unshift(clone(firstCanvas(fixture('hockney').manifest)));
    expect(rejectionReason(rawOf(f, ACCEPTED_MANIFEST))).toContain('In Copyright');
  });

  it('never treats the manifest-level CC0 license as a rights signal', () => {
    // The accepted fixture's manifest already carries `license` = CC0; strip
    // both per-object signals and the record must still reject.
    const f = clone(fixture('accepted'));
    expect(f.manifest.license).toBe('https://creativecommons.org/publicdomain/zero/1.0/');
    f.manifest.metadata = [];
    delete firstCanvas(f.manifest).metadata;
    expect(fetcher.normalize(rawOf(f, ACCEPTED_MANIFEST)).status).toBe('rejected');
  });

  it('fails closed when the manifest is missing or unreadable', () => {
    const f = fixture('accepted');
    expect(rejectionReason({ record: f.record, manifest: null, manifestUrl: ACCEPTED_MANIFEST })).toContain(
      'missing or unreadable',
    );
    expect(fetcher.normalize({ record: f.record, manifest: 'not json', manifestUrl: ACCEPTED_MANIFEST }).status).toBe(
      'rejected',
    );
  });

  it('rejects a manifest that is not the one the record links to', () => {
    const f = fixture('accepted');
    // The Hockney manifest is a valid YCBA manifest, but not this record's.
    const raw = { record: f.record, manifest: fixture('hockney').manifest, manifestUrl: ACCEPTED_MANIFEST };
    expect(rejectionReason(raw)).toContain('not the IIIF v2 manifest the record links to');
  });

  it('rejects a manifest that is not IIIF Presentation v2', () => {
    const f = clone(fixture('accepted'));
    f.manifest['@context'] = 'http://iiif.io/api/presentation/3/context.json';
    expect(fetcher.normalize(rawOf(f, ACCEPTED_MANIFEST)).status).toBe('rejected');
  });

  it('rejects a manifest URL outside the YCBA manifest path', () => {
    const f = fixture('accepted');
    for (const url of [
      'https://manifests.collections.yale.edu/yuag/obj/5007',
      'http://manifests.collections.yale.edu/v2/ycba/obj/5007',
      'https://manifests.collections.yale.edu.evil.com/v2/ycba/obj/5007',
    ]) {
      expect(fetcher.normalize({ record: f.record, manifest: { ...f.manifest, '@id': url }, manifestUrl: url }).status).toBe(
        'rejected',
      );
    }
  });

  it('rejects a manifest whose Institution is not the Yale Center for British Art', () => {
    const f = fixture('accepted');
    const md = f.manifest.metadata as Array<Record<string, unknown>>;
    md.find((e) => e.label === 'Institution')!.value = 'Yale University Art Gallery';
    expect(rejectionReason(rawOf(f, ACCEPTED_MANIFEST))).toContain('outside federated scope');
  });

  it("rejects a manifest URL that is not the bundled record's own", () => {
    const f = fixture('accepted');
    f.record.i = '7';
    expect(rejectionReason(rawOf(f, ACCEPTED_MANIFEST))).toContain("record's own");
  });

  it('rejects an accepted-rights record whose painting image is not on the Yale image server', () => {
    const f = clone(fixture('accepted'));
    const images = firstCanvas(f.manifest).images as Array<Record<string, unknown>>;
    const resource = images[0].resource as Record<string, unknown>;
    resource['@id'] = 'https://evil.example/full/full/0/default.jpg';
    (resource.service as Record<string, unknown>)['@id'] = 'https://evil.example/iiif/2/x';
    expect(rejectionReason(rawOf(f, ACCEPTED_MANIFEST))).toContain('Yale image server');
  });

  it('rejects a well-formed ycba: image service on any host but the Yale image server', () => {
    const path = '/iiif/2/ycba:19504a99-09b0-4810-bb04-31ff694953f5';
    for (const origin of [
      'https://images.evil.example',
      'https://images.collections.yale.edu.evil.com',
      'http://images.collections.yale.edu',
    ]) {
      const f = clone(fixture('accepted'));
      const resource = (firstCanvas(f.manifest).images as Array<Record<string, unknown>>)[0].resource as Record<
        string,
        unknown
      >;
      (resource.service as Record<string, unknown>)['@id'] = `${origin}${path}`;
      expect(rejectionReason(rawOf(f, ACCEPTED_MANIFEST))).toContain('Yale image server');
    }
  });

  it('rejects garbage input gracefully', () => {
    for (const garbage of [null, 'not an object', 42, {}, { record: null }]) {
      expect(fetcher.normalize(garbage).status).toBe('rejected');
    }
  });

  it('caps and strips HTML from an oversized, tag-laden title', () => {
    const f = fixture('accepted');
    f.record.t = `<script>alert(1)</script>${'A'.repeat(1000)}`;
    const result = fetcher.normalize(rawOf(f, ACCEPTED_MANIFEST));
    expect(result.status).toBe('accepted');
    if (result.status !== 'accepted') return;
    expect(result.artwork.title).not.toContain('<script>');
    expect(result.artwork.title.length).toBeLessThanOrEqual(256);
  });
});

describe('YCBA search over the bundled index', () => {
  const realFetch = globalThis.fetch;
  beforeEach(() => {
    globalThis.fetch = vi.fn(async () => {
      throw new Error('search must not use the network');
    }) as unknown as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('matches title, artist and subject words', async () => {
    expect(await fetcher.search('lion', 10)).toContain(ACCEPTED_ID);
    expect(await fetcher.search('Stubbs', 10)).toEqual([ACCEPTED_ID]);
    expect((await fetcher.search('canal boats', 10))[0]).toBe('ycba:7');
  });

  it('finds a print by the artist it was made after', async () => {
    expect(await fetcher.search('atkinson', 10)).toEqual(['ycba:1965']);
  });

  it('matches from the start of a word only', async () => {
    expect(await fetcher.search('ubbs', 10)).toEqual([]);
  });

  it('ranks by distinct query words matched, and honours the limit', async () => {
    expect(await fetcher.search('canal horse lion', 1)).toEqual([ACCEPTED_ID]);
  });

  it('ranks a match on the artist, then the title, above repeated mentions elsewhere', async () => {
    const base = records.find((r) => r.i === '5007')!;
    const blank = { ...base, t: '', r: '', k: '', o: '', m: '', c: '', d: '', n: '' };
    const own = createYcbaFetcher(() => ({
      meta: {},
      objects: [
        { ...blank, i: '1', k: 'blake; blake; blake' },
        { ...blank, i: '2', t: 'Portrait of Blake' },
        { ...blank, i: '3', r: 'William Blake' },
      ],
    }));
    expect(await own.search('blake', 3)).toEqual(['ycba:3', 'ycba:2', 'ycba:1']);
  });

  it('returns nothing for an empty or punctuation-only query', async () => {
    expect(await fetcher.search('  ?! ', 10)).toEqual([]);
  });

  it('loads the bundle once', async () => {
    const load = vi.fn(() => bundle);
    const own = createYcbaFetcher(load);
    await own.search('lion', 1);
    await own.search('canal', 1);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('exports a default instance that is ingest-backed', () => {
    expect(ycbaFetcher.code).toBe('ycba');
  });
});

type FetchHandler = (url: string) => Response | Promise<Response>;

function stubFetch(handler: FetchHandler): string[] {
  const calls: string[] = [];
  globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push(url);
    return handler(url);
  }) as unknown as typeof fetch;
  return calls;
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('YCBA getRaw: live rights manifest', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('reads the record from the bundle and only its manifest from Yale', async () => {
    const f = fixture('accepted');
    const calls = stubFetch(() => json(f.manifest));
    const raw = await fetcher.getRaw(ACCEPTED_ID);
    expect(calls).toEqual([ACCEPTED_MANIFEST]);
    expect(fetcher.normalize(raw).status).toBe('accepted');
  });

  it('sends the identifying User-Agent, the 20s timeout, and refuses redirects', async () => {
    const f = fixture('accepted');
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    let init: RequestInit | undefined;
    globalThis.fetch = vi.fn(async (_input: string | URL | Request, i?: RequestInit) => {
      init = i;
      return json(f.manifest);
    }) as unknown as typeof fetch;
    await fetcher.getRaw(ACCEPTED_ID);
    expect(new Headers(init?.headers).get('User-Agent')).toContain('open-museum-mcp');
    expect(timeout.mock.calls).toEqual([[20_000]]);
    expect(init?.redirect).toBe('error');
  });

  it('answers an old-form (LUX UUID) id with a clear not-found and no network call', async () => {
    const calls = stubFetch(() => json({}));
    const raw = await fetcher.getRaw('ycba:8853c843-03b5-4ad0-afe0-d3e6bfec1d3f');
    const reason = rejectionReason(raw);
    expect(reason).toContain('not found');
    expect(reason).toContain('object numbers');
    expect(reason).not.toMatch(/copyright|rights|CC0/i);
    expect(calls).toHaveLength(0);
  });

  it('answers an id outside the index with not-found and no network call', async () => {
    const calls = stubFetch(() => json({}));
    expect(rejectionReason(await fetcher.getRaw('ycba:999999999'))).toContain('not found');
    expect(calls).toHaveLength(0);
  });

  it('rejects a malformed id without any network call', async () => {
    const calls = stubFetch(() => json({}));
    await expect(fetcher.getRaw('ycba:../../etc')).rejects.toThrow('invalid id');
    expect(calls).toHaveLength(0);
  });

  it('treats a manifest that is gone (404/410) as no rights signal', async () => {
    for (const status of [404, 410]) {
      stubFetch(() => new Response('gone', { status }));
      const raw = (await fetcher.getRaw(ACCEPTED_ID)) as { manifest: unknown };
      expect(raw.manifest).toBeNull();
      expect(rejectionReason(raw)).toContain('missing or unreadable');
    }
  });

  it('throws on any other upstream error, so the source is reported as failing', async () => {
    stubFetch(() => new Response('Forbidden', { status: 403 }));
    await expect(fetcher.getRaw(ACCEPTED_ID)).rejects.toThrow('403');
  });
});

describe('YCBA resilience: backoff and bounded concurrency', () => {
  const realFetch = globalThis.fetch;
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('retries a 500 after 500ms, then after a further 1500ms, then succeeds', async () => {
    const f = fixture('accepted');
    let recordAttempts = 0;
    stubFetch((url) => {
      expect(url).toBe(ACCEPTED_MANIFEST);
      recordAttempts++;
      return recordAttempts < 3 ? new Response('err', { status: 500 }) : json(f.manifest);
    });
    const pending = fetcher.getRaw(ACCEPTED_ID);
    await vi.advanceTimersByTimeAsync(0);
    expect(recordAttempts).toBe(1);
    await vi.advanceTimersByTimeAsync(499);
    expect(recordAttempts).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(recordAttempts).toBe(2);
    await vi.advanceTimersByTimeAsync(1499);
    expect(recordAttempts).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(recordAttempts).toBe(3);
    const raw = await pending;
    expect(fetcher.normalize(raw).status).toBe('accepted');
  });

  it('retries a 429, then succeeds', async () => {
    const f = fixture('accepted');
    let recordAttempts = 0;
    stubFetch((url) => {
      expect(url).toBe(ACCEPTED_MANIFEST);
      recordAttempts++;
      return recordAttempts < 2 ? new Response('slow down', { status: 429 }) : json(f.manifest);
    });
    const pending = fetcher.getRaw(ACCEPTED_ID);
    await vi.runAllTimersAsync();
    const raw = await pending;
    expect(recordAttempts).toBe(2);
    expect(fetcher.normalize(raw).status).toBe('accepted');
  });

  it('retries a network error, then succeeds', async () => {
    const f = fixture('accepted');
    let recordAttempts = 0;
    stubFetch((url) => {
      expect(url).toBe(ACCEPTED_MANIFEST);
      recordAttempts++;
      if (recordAttempts < 2) throw new TypeError('fetch failed');
      return json(f.manifest);
    });
    const pending = fetcher.getRaw(ACCEPTED_ID);
    await vi.runAllTimersAsync();
    const raw = await pending;
    expect(recordAttempts).toBe(2);
    expect(fetcher.normalize(raw).status).toBe('accepted');
  });

  it('gives up after the retry budget on a persistent 500', async () => {
    let attempts = 0;
    stubFetch(() => {
      attempts++;
      return new Response('err', { status: 500 });
    });
    const pending = fetcher.getRaw(ACCEPTED_ID);
    const assertion = expect(pending).rejects.toThrow('500');
    await vi.runAllTimersAsync();
    await assertion;
    expect(attempts).toBe(3);
  });

  it('never has more than YCBA_MAX_CONCURRENCY (< 8) requests in flight to Yale', async () => {
    expect(YCBA_MAX_CONCURRENCY).toBeLessThan(8);
    const f = fixture('accepted');
    let inFlight = 0;
    let peak = 0;
    stubFetch(async (url) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 10));
      inFlight--;
      return url === ACCEPTED_MANIFEST ? json(f.manifest) : json({});
    });
    const all = Promise.all(Array.from({ length: 24 }, () => fetcher.getRaw(ACCEPTED_ID)));
    await vi.runAllTimersAsync();
    const raws = await all;
    expect(raws).toHaveLength(24);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(YCBA_MAX_CONCURRENCY);
  });
});

describe('YCBA search query size', () => {
  it('reads no more than the first 32 distinct words', async () => {
    const filler = Array.from({ length: 32 }, (_, i) => `zz${i}`).join(' ');
    await expect(fetcher.search(`${filler} stubbs`, 5)).resolves.toEqual([]);
    await expect(fetcher.search(`stubbs ${filler}`, 5)).resolves.toContain(ACCEPTED_ID);
  });
});

describe('cached query answers from the earlier YCBA search', () => {
  // 0.22.0 searched Yale's LUX API. Its cached ID lists carry this key shape, so
  // one without a YCBA id must not stand in for a search of the bundled index.
  it('are not reused for the bundled index', async () => {
    const earlierKey = JSON.stringify({ q: 'stubbs', m: 'ycba', hi: true, of: 15, s: ['ycba'] });
    const asked: string[] = [];
    const written: string[] = [];
    const federation = createFederation({
      fetchers: { ycba: fetcher },
      cache: {
        getObject: () => null,
        upsertObject: () => undefined,
        getQuery: (key) => (key === earlierKey ? [] : null),
        putQuery: (key) => void written.push(key),
      },
    });
    stubFetch((url) => {
      asked.push(url);
      return new Response('', { status: 404 });
    });

    await federation.search(SearchParamsSchema.parse({ query: 'stubbs', museum: 'ycba', limit: 5 }));

    expect(asked.length).toBeGreaterThan(0);
    expect(written).toHaveLength(1);
    expect(written[0]).not.toBe(earlierKey);
  });
});

describe('the bundled index', () => {
  it('is loaded again after a load that failed, once for all callers, and then kept', async () => {
    let loads = 0;
    const flaky = createYcbaFetcher(async () => {
      if (++loads === 1) throw new Error('asset store unavailable');
      return { meta: {}, objects: [] };
    });
    await expect(flaky.search('horse', 5)).rejects.toThrow('asset store unavailable');
    await expect(Promise.all([flaky.search('horse', 5), flaky.search('dog', 5)])).resolves.toEqual([[], []]);
    await flaky.search('cat', 5);
    expect(loads).toBe(2);
  });

  // A rebuilt index must not be answered for by ID lists cached for the last one.
  it('has a search revision that names its harvest and its contents', () => {
    const file = join(dirname(fileURLToPath(import.meta.url)), '../src/data/ycba.json.gz');
    const { meta, objects } = JSON.parse(gunzipSync(readFileSync(file)).toString('utf-8')) as {
      meta: { harvested: string };
      objects: unknown[];
    };
    const digest = createHash('sha256').update(JSON.stringify(objects)).digest('hex').slice(0, 12);
    expect(ycbaFetcher.searchRevision).toBe(`index-${meta.harvested}-${digest}`);
  });
});
