// Some adapters make a second request to complete a record: Getty for the
// image's rights, Wellcome for its pixel size, the Rijksmuseum for the name of
// the place it was made. A record is cached for 90 days, so a second request
// that failed for the moment must fail the whole fetch; read as "nothing there",
// it would be served as fact until the row expired. Only 404 and 410 are an
// answer. Runs the real adapters through the real federation, with a stubbed network.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFederation, type CacheStore } from '../src/core/index.js';
import { gettyFetcher } from '../src/fetchers/getty.js';
import { rijksmuseumFetcher } from '../src/fetchers/rijksmuseum.js';
import type { Fetcher } from '../src/fetchers/types.js';
import { wellcomeFetcher } from '../src/fetchers/wellcome.js';
import type { Artwork } from '../src/types.js';

const here = dirname(fileURLToPath(import.meta.url));
function fixture(name: string): any {
  return JSON.parse(readFileSync(join(here, 'fixtures', name), 'utf-8'));
}

interface Case {
  fetcher: Fetcher;
  id: string;
  /** URL of the second request. */
  lookup: string;
  /** Every response the record needs, the second request's included. */
  responses: Record<string, unknown>;
  error: RegExp;
  /** The field the second request supplies, as read from the record. */
  read: (a: Artwork) => unknown;
  whenAnswered: unknown;
  whenGone: unknown;
}

const GETTY_ID = '11271ba2-af4a-4062-aba3-35bc24c5428e';
const GETTY_MEDIA = 'https://data.getty.edu/media/image/a8f22509-9a55-5328-a2dc-dda0b250a4e0';
const WELLCOME_INFO = 'https://iiif.wellcomecollection.org/image/V0002221/info.json';
const RIJKS_PLACE = 'https://id.rijksmuseum.nl/230143';

const CASES: Record<string, Case> = {
  'Getty image rights': {
    fetcher: gettyFetcher,
    id: `getty:${GETTY_ID}`,
    lookup: GETTY_MEDIA,
    responses: {
      [`https://data.getty.edu/museum/collection/object/${GETTY_ID}`]: fixture('getty-object-accepted-image-not-first.json'),
      [GETTY_MEDIA]: fixture('getty-media-accepted-image-not-first.json'),
    },
    error: /Getty image rights request failed for getty:11271ba2/,
    read: (a) => a.imageOpenAccess,
    whenAnswered: true,
    whenGone: false,
  },
  'Wellcome image size': {
    fetcher: wellcomeFetcher,
    id: 'wellcome:t2wgxnxy',
    lookup: WELLCOME_INFO,
    responses: {
      'https://api.wellcomecollection.org/catalogue/v2/works/t2wgxnxy?include=items%2Cproduction%2Ccontributors':
        fixture('wellcome-accepted.json').work,
      [WELLCOME_INFO]: { '@context': 'http://iiif.io/api/image/2/context.json', width: 2400, height: 3600 },
    },
    error: /Wellcome image size request failed for wellcome:t2wgxnxy/,
    read: (a) => a.imageUrls.width,
    whenAnswered: 2400,
    whenGone: undefined,
  },
  'Rijksmuseum production place': {
    fetcher: rijksmuseumFetcher,
    id: 'rijksmuseum:200489255',
    lookup: RIJKS_PLACE,
    responses: {
      ...fixture('rijksmuseum-attributed-dodo.json').responses,
      // The recorded place (the Northern Netherlands) maps to no region, so a
      // lost lookup would look the same; one that maps shows the difference.
      [RIJKS_PLACE]: { type: 'Place', identified_by: [{ type: 'Name', content: 'Amsterdam' }] },
    },
    error: /Rijksmuseum place request failed for rijksmuseum:200489255/,
    read: (a) => a.region,
    whenAnswered: 'netherlands',
    whenGone: null,
  },
};

const FAILURES: Record<string, () => Response> = {
  'a 503': () => new Response('busy', { status: 503 }),
  'a 429': () => new Response('slow down', { status: 429 }),
  'a 403': () => new Response('forbidden', { status: 403 }),
  'a network error': () => {
    throw new TypeError('fetch failed');
  },
  'a 200 that is not JSON': () => new Response('<html>maintenance</html>', { status: 200 }),
  'a 200 holding null': () => new Response('null', { status: 200 }),
  'a 200 holding a list': () => new Response('[]', { status: 200 }),
  'a 200 holding an error object': () => new Response('{"error":"backend unavailable"}', { status: 200 }),
};

function setUp(c: Case) {
  const state: { answer: (() => Response) | undefined; lookups: number } = { answer: undefined, lookups: 0 };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === c.lookup) {
        state.lookups += 1;
        if (state.answer) return state.answer();
      }
      if (!Object.hasOwn(c.responses, url)) throw new Error(`unexpected request: ${url}`);
      return new Response(JSON.stringify(c.responses[url]), { status: 200 });
    }),
  );
  const objects = new Map<string, Artwork>();
  const cache: CacheStore = {
    getObject: (id) => objects.get(id) ?? null,
    upsertObject: (a) => {
      objects.set(a.id, a);
    },
    getQuery: () => null,
    putQuery: () => {},
  };
  const federation = createFederation({ fetchers: { [c.fetcher.code]: c.fetcher }, cache });
  return { state, objects, federation };
}

describe.each(Object.entries(CASES))('%s: a failed second request', (_name, c) => {
  afterEach(() => vi.unstubAllGlobals());

  it.each(Object.entries(FAILURES))('%s fails the fetch and caches nothing, and the next call gets the full record', async (_f, fail) => {
    const { state, objects, federation } = setUp(c);

    state.answer = fail;
    await expect(federation.getArtwork(c.id)).rejects.toThrow(c.error);
    expect(state.lookups).toBe(1);
    expect(objects.size).toBe(0);

    state.answer = undefined;
    const outcome = await federation.getArtwork(c.id);
    if (!outcome.ok) throw new Error(outcome.reason);
    expect(c.read(outcome.artwork)).toBe(c.whenAnswered);
    expect(objects.has(c.id)).toBe(true);
  });

  it.each([404, 410])('a %i is an answer: the record is kept without the field, and cached', async (status) => {
    const { state, objects, federation } = setUp(c);
    state.answer = () => new Response('gone', { status });
    const outcome = await federation.getArtwork(c.id);
    if (!outcome.ok) throw new Error(outcome.reason);
    expect(c.read(outcome.artwork)).toBe(c.whenGone);
    expect(objects.has(c.id)).toBe(true);
  });
});
