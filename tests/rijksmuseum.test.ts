import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cite } from '../src/cite.js';
import { buildClearancePayload } from '../src/core/clearance/manifest.js';
import { rijksmuseumFetcher } from '../src/fetchers/rijksmuseum.js';

const here = dirname(fileURLToPath(import.meta.url));
function fixture(): Record<string, unknown> {
  return JSON.parse(readFileSync(join(here, 'fixtures', 'rijksmuseum-accepted-milkmaid.json'), 'utf-8'));
}
/** deep-clone so per-test mutations don't bleed. */
const clone = (o: unknown) => JSON.parse(JSON.stringify(o));

describe('Rijksmuseum direct (Linked-Art + Micrio IIIF) normalization', () => {
  it('normalizes The Milkmaid (Vermeer) into the Artwork shape', () => {
    const result = rijksmuseumFetcher.normalize(fixture());
    expect(result.status).toBe('accepted');
    if (result.status !== 'accepted') return;
    const a = result.artwork;
    expect(a.id).toBe('rijksmuseum:200108369');
    expect(a.museum.code).toBe('rijksmuseum');
    expect(a.title).toBe('The Milkmaid');
    expect(a.artist.name).toBe('Johannes Vermeer');
    expect(a.artist.attributionType).toBe('named');
    expect(a.yearStart).toBe(1660);
    expect(a.yearEnd).toBe(1660);
    // image rights is the PD Mark on the VisualItem
    expect(a.license.type).toBe('PD');
    expect(a.imageOpenAccess).toBe(true);
    expect(a.imageUrls.full).toBe('https://iiif.micr.io/QkOGy/full/max/0/default.jpg');
    expect(a.imageUrls.width).toBe(4649);
    expect(a.imageUrls.height).toBe(5177);
    // Faceting: period is derived from the parsed years; The Milkmaid carries no
    // production place, so region is honestly null.
    expect(a.period).toBe('17th century');
    expect(a.region).toBeNull();
  });

  it('facets region from the dereferenced production place (normalizeRegion + city gazetteer)', () => {
    for (const [place, region] of [
      ['China', 'china'], // normalizeRegion direct
      ['Jingdezhen', 'china'], // city gazetteer
      ['Amsterdam', 'netherlands'],
      ['Java', 'southeast asia'],
      ['Arita', 'japan'],
      ['Isfahan', 'iran'],
    ] as const) {
      const b = clone(fixture());
      b.place = place;
      const r = rijksmuseumFetcher.normalize(b);
      if (r.status !== 'accepted') throw new Error(`expected accepted for ${place}`);
      expect(r.artwork.region, place).toBe(region);
    }
  });

  it('leaves region null for an unmapped place rather than guessing', () => {
    const b = clone(fixture());
    b.place = 'Someplace Unmapped';
    const r = rijksmuseumFetcher.normalize(b);
    if (r.status !== 'accepted') throw new Error('expected accepted');
    expect(r.artwork.region).toBeNull();
  });

  it('REJECTS when image rights are NonCommercial (commercial-POD gate)', () => {
    const b = clone(fixture());
    b.visualItem.subject_to[0].classified_as[0].id = 'https://creativecommons.org/licenses/by-nc/4.0/';
    const result = rijksmuseumFetcher.normalize(b);
    expect(result.status).toBe('rejected');
    if (result.status !== 'rejected') return;
    expect(result.rejection.reason).toMatch(/non-?commercial|nc/i);
  });

  it('REJECTS sub-print-resolution images (<3000px long edge)', () => {
    const b = clone(fixture());
    b.image.width = 1800;
    b.image.height = 1400;
    const result = rijksmuseumFetcher.normalize(b);
    expect(result.status).toBe('rejected');
    if (result.status !== 'rejected') return;
    expect(result.rejection.reason).toMatch(/resolution|3000|print/i);
  });

  it('REJECTS when no image was resolved', () => {
    const b = clone(fixture());
    delete b.image;
    expect(rijksmuseumFetcher.normalize(b).status).toBe('rejected');
  });

  it('REJECTS when rights are missing entirely (strict default deny)', () => {
    const b = clone(fixture());
    b.visualItem.subject_to = [];
    expect(rijksmuseumFetcher.normalize(b).status).toBe('rejected');
  });

  it('rejects garbage input gracefully', () => {
    expect(rijksmuseumFetcher.normalize(null).status).toBe('rejected');
    expect(rijksmuseumFetcher.normalize('nope').status).toBe('rejected');
    expect(rijksmuseumFetcher.normalize({}).status).toBe('rejected');
  });
});

// RP-P-OB-75.463, a print of local animals with a dodo: the museum names its maker
// only through an attribution ("attributed to Adriaen Matham", a bare person
// reference under produced_by.part[].assigned_by), and records two production
// timespans (1632-1634, then 1646). Upstream responses captured live.
const DODO_ID = 'rijksmuseum:200489255';
const MATHAM = 'https://id.rijksmuseum.nl/2108277';
const AAT_ATTRIBUTED_TO = 'http://vocab.getty.edu/aat/300404269';
const AAT_CREDIT_TEXT = 'http://vocab.getty.edu/aat/300435417';
const AAT_POSSIBLY = 'http://vocab.getty.edu/aat/300435722';

type Responses = Record<string, unknown>;
function dodoResponses(): Responses {
  const f = JSON.parse(readFileSync(join(here, 'fixtures', 'rijksmuseum-attributed-dodo.json'), 'utf-8'));
  return f.responses as Responses;
}

function stubFetch(responses: Responses): string[] {
  const calls: string[] = [];
  globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push(url);
    if (!Object.hasOwn(responses, url)) return new Response('not found', { status: 404 });
    return new Response(JSON.stringify(responses[url]), {
      status: 200,
      headers: { 'Content-Type': 'application/ld+json' },
    });
  }) as unknown as typeof fetch;
  return calls;
}

/** The dodo's single production part, for per-test edits to its attribution. */
function dodoPart(responses: Responses): Record<string, any> {
  return (responses['https://id.rijksmuseum.nl/200489255'] as any).produced_by.part[0];
}

async function normalizeDodo(responses: Responses) {
  stubFetch(responses);
  const result = rijksmuseumFetcher.normalize(await rijksmuseumFetcher.getRaw(DODO_ID));
  if (result.status !== 'accepted') throw new Error(`expected accepted, got ${JSON.stringify(result)}`);
  return result.artwork;
}

describe('Rijksmuseum makers named by attribution, and records with several timespans', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.restoreAllMocks();
  });

  it('names an attributed maker from the person record, as the museum does', async () => {
    const calls = stubFetch(dodoResponses());
    const raw = await rijksmuseumFetcher.getRaw(DODO_ID);
    expect(calls).toContain(MATHAM);
    const result = rijksmuseumFetcher.normalize(raw);
    if (result.status !== 'accepted') throw new Error('expected accepted');
    expect(result.artwork.artist.name).toBe('Adriaen Matham');
    expect(result.artwork.artist.attributionType).toBe('attributed');
  });

  it('removes markup from the name in the person record', async () => {
    const responses = dodoResponses();
    for (const n of (responses[MATHAM] as any).identified_by) n.content = `<b title="${'x'.repeat(250)}">${n.content}</b>`;
    stubFetch(responses);
    const result = rijksmuseumFetcher.normalize(await rijksmuseumFetcher.getRaw(DODO_ID));
    if (result.status !== 'accepted') throw new Error('expected accepted');
    expect(result.artwork.artist.name).toBe('Adriaen Matham');
  });

  it('dates by the first production timespan, the one the museum displays', async () => {
    const a = await normalizeDodo(dodoResponses());
    expect(a.displayDate).toBe('1632 - 1634');
    expect(a.yearStart).toBe(1632);
    expect(a.yearEnd).toBe(1634);
    expect(a.period).toBe('17th century');
  });

  it('keeps the museum order and the qualifier when an attributed maker sits beside a named one', async () => {
    const responses = dodoResponses();
    const object = responses['https://id.rijksmuseum.nl/200489255'] as any;
    object.produced_by.part.push({
      type: 'Production',
      carried_out_by: [{ id: 'https://id.rijksmuseum.nl/1', type: 'Person', notation: [{ '@language': 'en', '@value': 'Pieter van den Broecke' }] }],
    });
    const a = await normalizeDodo(responses);
    expect(a.artist.name).toBe('attributed to Adriaen Matham, Pieter van den Broecke');
    expect(a.artist.attributionType).toBe('named');
  });

  it('credits a maker once, plainly, when the museum also credits them directly in another role', async () => {
    // As on RP-P-OB-75.463's neighbours by Romeyn de Hooghe (200204458): attributed
    // for the design, credited directly as printmaker; the museum shows the bare name.
    const responses = dodoResponses();
    const object = responses['https://id.rijksmuseum.nl/200489255'] as any;
    object.produced_by.part.push({
      type: 'Production',
      referred_to_by: [{ type: 'LinguisticObject', content: 'Adriaen Matham', classified_as: [{ id: AAT_CREDIT_TEXT, type: 'Type' }] }],
      carried_out_by: [{ id: MATHAM, type: 'Person', notation: [{ '@language': 'en', '@value': 'Adriaen Matham' }] }],
    });
    const a = await normalizeDodo(responses);
    expect(a.artist.name).toBe('Adriaen Matham');
    expect(a.artist.attributionType).toBe('named');
  });

  it('uses a name carried on the attribution itself without fetching the person', async () => {
    const responses = dodoResponses();
    dodoPart(responses).assigned_by[0].assigned[0].notation = [{ '@language': 'en', '@value': 'Adriaen Matham' }];
    delete responses[MATHAM];
    const calls = stubFetch(responses);
    const result = rijksmuseumFetcher.normalize(await rijksmuseumFetcher.getRaw(DODO_ID));
    expect(calls).not.toContain(MATHAM);
    if (result.status !== 'accepted') throw new Error('expected accepted');
    expect(result.artwork.artist.name).toBe('Adriaen Matham');
  });

  it('falls back to Unknown when the museum no longer has the attributed person (404)', async () => {
    const responses = dodoResponses();
    delete responses[MATHAM];
    const a = await normalizeDodo(responses);
    expect(a.artist.name).toBe('Unknown');
    expect(a.artist.attributionType).toBe('anonymous');
  });

  it('falls back to Unknown when the museum answers 200 with a person record that carries no name', async () => {
    const responses = dodoResponses();
    responses[MATHAM] = { type: 'Person' };
    const a = await normalizeDodo(responses);
    expect(a.artist.name).toBe('Unknown');
    expect(a.artist.attributionType).toBe('anonymous');
  });

  // Not mapped: no attribution type says "possibly" without claiming more than
  // the museum does, so it must not surface as a named or attributed maker.
  it('does not credit a maker the museum gives only as "possibly"', async () => {
    const responses = dodoResponses();
    dodoPart(responses).assigned_by[0].classified_as = [{ id: AAT_POSSIBLY, type: 'Type' }];
    const a = await normalizeDodo(responses);
    expect(a.artist.name).toBe('Unknown');
    expect(a.artist.attributionType).toBe('anonymous');
  });

  it('does not credit an unqualified assignment whose credit text does not say what the name means', async () => {
    // Without a qualifier the assignment alone does not say it: the museum uses this
    // form both for "(mentioned on object)" and for "(signed by artist)".
    const responses = dodoResponses();
    delete dodoPart(responses).assigned_by[0].classified_as;
    const a = await normalizeDodo(responses);
    expect(a.artist.name).toBe('Unknown');
    expect(a.artist.attributionType).toBe('anonymous');
  });

  it('does not credit an attribution from a part the museum does not credit', async () => {
    // The museum's credit line is built from the parts that carry a short credit
    // text (AAT 300435417); a role part such as "after own design by" has none.
    // On 200204468 the design is attributed to Romeyn de Hooghe, but the museum
    // shows him only as "mentioned on object" on the printmaker part.
    const responses = dodoResponses();
    const part = dodoPart(responses);
    part.referred_to_by = part.referred_to_by.filter(
      (r: any) => !r.classified_as.some((c: any) => c.id === 'http://vocab.getty.edu/aat/300435417'),
    );
    const a = await normalizeDodo(responses);
    expect(a.artist.name).toBe('Unknown');
  });

  it('reads only an attribution of who carried out the work', async () => {
    const responses = dodoResponses();
    dodoPart(responses).assigned_by[0].assigned_property = 'influenced_by';
    const a = await normalizeDodo(responses);
    expect(a.artist.name).toBe('Unknown');
  });

  it('ignores a prototype key where a person URI is expected', async () => {
    const responses = dodoResponses();
    dodoPart(responses).assigned_by[0].assigned[0].id = 'constructor';
    const a = await normalizeDodo(responses);
    expect(a.artist.name).toBe('Unknown');
  });

  it('never fetches a person reference outside the museum\'s own numeric ids', async () => {
    for (const uri of [
      'https://evil.example/2108277',
      'http://id.rijksmuseum.nl/2108277',
      'https://id.rijksmuseum.nl.evil.example/2108277',
      'https://id.rijksmuseum.nl/2108277?next=https://evil.example',
      'https://id.rijksmuseum.nl/2108277/../../x',
    ]) {
      const responses = dodoResponses();
      dodoPart(responses).assigned_by[0].assigned[0].id = uri;
      const calls = stubFetch(responses);
      const result = rijksmuseumFetcher.normalize(await rijksmuseumFetcher.getRaw(DODO_ID));
      expect(calls, uri).not.toContain(uri);
      expect(calls.filter((c) => !Object.hasOwn(dodoResponses(), c)), uri).toEqual([]);
      if (result.status !== 'accepted') throw new Error('expected accepted');
      expect(result.artwork.artist.name, uri).toBe('Unknown');
    }
  });

  it('fetches at most six people for one record, all at once', async () => {
    const responses = dodoResponses();
    const object = responses['https://id.rijksmuseum.nl/200489255'] as any;
    const credit = dodoPart(responses).referred_to_by;
    for (let n = 1; n <= 10; n++) {
      const uri = `https://id.rijksmuseum.nl/90000${n}`;
      object.produced_by.part.push({
        type: 'Production',
        referred_to_by: credit,
        assigned_by: [{ type: 'AttributeAssignment', assigned: [{ id: uri, type: 'Person' }], assigned_property: 'carried_out_by', classified_as: [{ id: AAT_ATTRIBUTED_TO, type: 'Type' }] }],
      });
      responses[uri] = { type: 'Person', identified_by: [{ type: 'Name', content: `Maker ${n}`, classified_as: [{ id: 'http://vocab.getty.edu/aat/300404670' }] }] };
    }
    let inFlight = 0;
    let peak = 0;
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      calls.push(url);
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return new Response(JSON.stringify(responses[url]), { status: 200 });
    }) as unknown as typeof fetch;
    const result = rijksmuseumFetcher.normalize(await rijksmuseumFetcher.getRaw(DODO_ID));
    const personCalls = calls.filter((c) => c === MATHAM || c.includes('/90000'));
    expect(personCalls).toEqual([MATHAM, ...[1, 2, 3, 4, 5].map((n) => `https://id.rijksmuseum.nl/90000${n}`)]);
    expect(peak).toBeGreaterThanOrEqual(6);
    if (result.status !== 'accepted') throw new Error('expected accepted');
    expect(result.artwork.artist.name).toBe(
      ['attributed to Adriaen Matham', ...[1, 2, 3, 4, 5].map((n) => `attributed to Maker ${n}`)].join(', '),
    );
  });

  it('bounds every person fetch with the 10s timeout and refuses redirects', async () => {
    const responses = dodoResponses();
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const seen = new Map<string, RequestInit | undefined>();
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      seen.set(String(input), init);
      return new Response(JSON.stringify(responses[String(input)]), { status: 200 });
    }) as unknown as typeof fetch;
    await rijksmuseumFetcher.getRaw(DODO_ID);
    expect(timeout).toHaveBeenCalledWith(10_000);
    expect(seen.get(MATHAM)?.signal).toBe(timeout.mock.results[0]?.value);
    expect(seen.get(MATHAM)?.redirect).toBe('error');
  });

  it('fails the fetch, so nothing is cached, when a person fetch fails transiently', async () => {
    for (const fail of [
      () => new Response('busy', { status: 503 }),
      () => new Response('slow down', { status: 429 }),
      () => {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      },
      () => {
        throw new TypeError('fetch failed');
      },
      // A 200 whose body parses but is not a JSON object is a failure, not a nameless person.
      () => new Response('[]', { status: 200 }),
      () => new Response('null', { status: 200 }),
      () => new Response('"Adriaen Matham"', { status: 200 }),
    ]) {
      const responses = dodoResponses();
      globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
        if (String(input) === MATHAM) return fail();
        return new Response(JSON.stringify(responses[String(input)]), { status: 200 });
      }) as unknown as typeof fetch;
      await expect(rijksmuseumFetcher.getRaw(DODO_ID)).rejects.toThrow(/Rijksmuseum person/);
    }
  });

  it('types a work credited directly and by attribution as named, with the qualifier kept on its name', async () => {
    const responses = dodoResponses();
    const object = responses['https://id.rijksmuseum.nl/200489255'] as any;
    object.produced_by.part.unshift({
      type: 'Production',
      carried_out_by: [{ id: 'https://id.rijksmuseum.nl/1', type: 'Person', notation: [{ '@language': 'en', '@value': 'Pieter van den Broecke' }] }],
    });
    const a = await normalizeDodo(responses);
    expect(a.artist.name).toBe('Pieter van den Broecke, attributed to Adriaen Matham');
    expect(a.artist.attributionType).toBe('named');
  });

  it('still dates a record whose timespan is a single object', () => {
    const r = rijksmuseumFetcher.normalize(fixture());
    if (r.status !== 'accepted') throw new Error('expected accepted');
    expect([r.artwork.yearStart, r.artwork.yearEnd]).toEqual([1660, 1660]);
  });
});

// Two prints whose maker the museum knows only from a name on the object:
// 200135019 (Kuniyoshi, a bare person reference) and 200248127 (Sadeler, whom the
// museum also lists as writer, on a part outside its credit line). Upstream
// responses captured live.
describe('Rijksmuseum names "mentioned on object"', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const KUNIYOSHI = 'Utagawa Kuniyoshi (mentioned on object)';
  const SADELER = 'Johann Sadeler (I) (mentioned on object)';
  const RATELBAND = 'Ratelband en J. Bouwer, De erven de weduwe J. (mentioned on object)';
  const recorded = (name: string): Responses =>
    JSON.parse(readFileSync(join(here, 'fixtures', `rijksmuseum-mentioned-${name}.json`), 'utf-8')).responses;
  const objectOf = (responses: Responses, id: string): any => responses[`https://id.rijksmuseum.nl/${id}`];
  const parts = (responses: Responses, id: string): any[] => objectOf(responses, id).produced_by.part;
  const creditTexts = (part: any): any[] =>
    (part.referred_to_by ?? []).filter((r: any) => r.classified_as.some((c: any) => c.id === AAT_CREDIT_TEXT));
  const creditedPart = (responses: Responses, id: string): any =>
    parts(responses, id).find((p) => creditTexts(p).length > 0);
  const creditText = (content: string) => ({
    type: 'LinguisticObject',
    content,
    classified_as: [{ id: AAT_CREDIT_TEXT, type: 'Type' }],
    language: [{ id: 'http://vocab.getty.edu/aat/300388277', type: 'Language' }],
  });
  const person = (id: string, name: string) => ({
    id: `https://id.rijksmuseum.nl/${id}`,
    type: 'Person',
    notation: [{ '@language': 'en', '@value': name }],
  });

  async function artworkOf(responses: Responses, id: string) {
    const calls = stubFetch(responses);
    const result = rijksmuseumFetcher.normalize(await rijksmuseumFetcher.getRaw(`rijksmuseum:${id}`));
    if (result.status !== 'accepted') throw new Error(`expected accepted, got ${JSON.stringify(result)}`);
    return { artwork: result.artwork, calls };
  }

  for (const [fixtureName, id, credit] of [
    ['kuniyoshi', '200135019', KUNIYOSHI],
    ['sadeler', '200248127', SADELER],
    // The museum also lists an anonymous printmaker, outside its credit line.
    ['ratelband', '200101170', RATELBAND],
  ] as const) {
    it(`keeps the museum's wording in the record, the clearance manifest and every citation (${fixtureName})`, async () => {
      const { artwork } = await artworkOf(recorded(fixtureName), id);
      expect(artwork.artist).toEqual({ name: credit, nationality: undefined, lifespan: undefined, attributionType: 'named' });
      const payload = buildClearancePayload({ status: 'accepted', artwork }, { engineVersion: '0.0.0' } as any);
      expect(payload.work.artist).toEqual(artwork.artist);
      expect(cite(artwork, 'full').startsWith(`${credit}, `)).toBe(true);
      expect(cite(artwork, 'caption').startsWith(`${credit}, `)).toBe(true);
      expect(cite(artwork, 'short')).toContain(`(${credit}, `);
    });
  }

  it('asks the museum for no person record, since the credit text already names them', async () => {
    const { calls } = await artworkOf(recorded('kuniyoshi'), '200135019');
    expect(calls).not.toContain('https://id.rijksmuseum.nl/2107113');
  });

  it('leaves out a name on a part outside the museum credit line (the publisher Iseya Rihei)', async () => {
    const { artwork } = await artworkOf(recorded('kuniyoshi'), '200135019');
    expect(artwork.artist.name).not.toContain('Iseya');
  });

  it('credits the bare name when the museum also credits that person directly in its credit line', async () => {
    const responses = recorded('sadeler');
    parts(responses, '200248127').push({
      type: 'Production',
      referred_to_by: [creditText('Johann Sadeler (I)')],
      carried_out_by: [person('21023730', 'Johann Sadeler (I)')],
    });
    const { artwork } = await artworkOf(responses, '200248127');
    expect(artwork.artist.name).toBe('Johann Sadeler (I)');
    expect(artwork.artist.attributionType).toBe('named');
  });

  it('matches the person by name when the two references differ', async () => {
    const responses = recorded('sadeler');
    const direct = parts(responses, '200248127').find((p) => p.carried_out_by);
    direct.carried_out_by[0].id = 'https://id.rijksmuseum.nl/999';
    const { artwork } = await artworkOf(responses, '200248127');
    expect(artwork.artist.name).toBe(SADELER);
  });

  it('does not let an uncredited role turn an attribution into the plain maker', async () => {
    const responses = recorded('sadeler');
    const part = creditedPart(responses, '200248127');
    part.referred_to_by = [creditText('attributed to Johann Sadeler (I)')];
    part.assigned_by[0].classified_as = [{ id: AAT_ATTRIBUTED_TO, type: 'Type' }];
    delete part.assigned_by[0].assigned[0].notation;
    const { artwork } = await artworkOf(responses, '200248127');
    expect(artwork.artist.name).toBe('Johann Sadeler (I)');
    expect(artwork.artist.attributionType).toBe('attributed');
  });

  it('keeps the qualifier on its own name beside another maker', async () => {
    const responses = recorded('kuniyoshi');
    parts(responses, '200135019').push({
      type: 'Production',
      referred_to_by: [creditText('Hendrick Goltzius')],
      carried_out_by: [person('1', 'Hendrick Goltzius')],
    });
    const { artwork } = await artworkOf(responses, '200135019');
    expect(artwork.artist.name).toBe(`${KUNIYOSHI}, Hendrick Goltzius`);
    expect(artwork.artist.attributionType).toBe('named');
  });

  it('types a work by its attribution when one maker is attributed and another only mentioned', async () => {
    const responses = recorded('kuniyoshi');
    parts(responses, '200135019').push({
      type: 'Production',
      referred_to_by: [creditText('attributed to Hendrick Goltzius')],
      assigned_by: [{
        type: 'AttributeAssignment',
        assigned: [person('1', 'Hendrick Goltzius')],
        assigned_property: 'carried_out_by',
        classified_as: [{ id: AAT_ATTRIBUTED_TO, type: 'Type' }],
      }],
    });
    const { artwork } = await artworkOf(responses, '200135019');
    expect(artwork.artist.name).toBe(`${KUNIYOSHI}, attributed to Hendrick Goltzius`);
    expect(artwork.artist.attributionType).toBe('attributed');
  });

  it('still cites the name when the museum also lists an anonymous maker', async () => {
    const responses = recorded('kuniyoshi');
    parts(responses, '200135019').push({
      type: 'Production',
      referred_to_by: [creditText('anonymous')],
      carried_out_by: [person('210640', 'anonymous')],
    });
    const { artwork } = await artworkOf(responses, '200135019');
    // This one is in the museum's credit line, so it stays.
    expect(artwork.artist.name).toBe(`${KUNIYOSHI}, anonymous`);
    expect(cite(artwork, 'caption')).toContain(KUNIYOSHI);
  });

  it('gives the English wording when only the Dutch credit text exists', async () => {
    const responses = recorded('kuniyoshi');
    const part = creditedPart(responses, '200135019');
    part.referred_to_by = part.referred_to_by.filter((r: any) => !r.content.includes('mentioned on object'));
    const { artwork } = await artworkOf(responses, '200135019');
    expect(artwork.artist.name).toBe(KUNIYOSHI);
  });

  it('reads the English credit text alone when the Dutch one spells the name differently', async () => {
    const responses = recorded('kuniyoshi');
    creditTexts(creditedPart(responses, '200135019')).find((r) => r.content.includes('vermeld op object')).content =
      'Kuniyoshi Utagawa (vermeld op object)';
    const { artwork } = await artworkOf(responses, '200135019');
    expect(artwork.artist.name).toBe(KUNIYOSHI);
  });

  it('does not credit a "possibly" assignment even when the credit text says "mentioned on object"', async () => {
    const responses = recorded('kuniyoshi');
    creditedPart(responses, '200135019').assigned_by[0].classified_as = [{ id: AAT_POSSIBLY, type: 'Type' }];
    const { artwork } = await artworkOf(responses, '200135019');
    expect(artwork.artist.name).toBe('Unknown');
  });

  it('does not let an uncredited role turn a "possibly" into the plain maker', async () => {
    const responses = recorded('sadeler');
    const part = creditedPart(responses, '200248127');
    part.referred_to_by = [creditText('Johann Sadeler (I) (possibly)')];
    part.assigned_by[0].classified_as = [{ id: AAT_POSSIBLY, type: 'Type' }];
    const { artwork } = await artworkOf(responses, '200248127');
    expect(artwork.artist.name).toBe('Unknown');
    expect(artwork.artist.attributionType).toBe('anonymous');
  });

  it('knows a "possibly" maker by the reference alone, as the museum usually gives it', async () => {
    const responses = recorded('sadeler');
    const part = creditedPart(responses, '200248127');
    part.referred_to_by = [creditText('Johann Sadeler (I) (possibly)')];
    part.assigned_by[0].classified_as = [{ id: AAT_POSSIBLY, type: 'Type' }];
    part.assigned_by[0].assigned = [{ id: part.assigned_by[0].assigned[0].id, type: 'Person' }];
    const { artwork } = await artworkOf(responses, '200248127');
    expect(artwork.artist.name).toBe('Unknown');
    expect(artwork.artist.attributionType).toBe('anonymous');
  });

  it('keeps the plain name of a "possibly" maker whom the credit line also names plainly', async () => {
    const responses = recorded('sadeler');
    const part = creditedPart(responses, '200248127');
    part.referred_to_by = [creditText('Johann Sadeler (I) (possibly)')];
    part.assigned_by[0].classified_as = [{ id: AAT_POSSIBLY, type: 'Type' }];
    parts(responses, '200248127').push({
      type: 'Production',
      referred_to_by: [creditText('Johann Sadeler (I)')],
      carried_out_by: [person('21023730', 'Johann Sadeler (I)')],
    });
    const { artwork } = await artworkOf(responses, '200248127');
    expect(artwork.artist.name).toBe('Johann Sadeler (I)');
  });

  it('keeps an anonymous maker outside the credit line when nobody else is credited', async () => {
    const responses = recorded('ratelband');
    const part = creditedPart(responses, '200101170');
    part.referred_to_by = [];
    const { artwork } = await artworkOf(responses, '200101170');
    expect(artwork.artist.name).toBe('anonymous');
    expect(artwork.artist.attributionType).toBe('anonymous');
  });

  it('keeps every word of a lone mentioned credit', async () => {
    const responses = recorded('kuniyoshi');
    creditedPart(responses, '200135019').referred_to_by = [creditText('workshop of Utagawa Kuniyoshi (mentioned on object)')];
    const { artwork } = await artworkOf(responses, '200135019');
    expect(artwork.artist.name).toBe('workshop of Utagawa Kuniyoshi (mentioned on object)');
  });

  it.each([
    ['one text for two people', ['Gerard Valck (mentioned on object)'], ['1', '2']],
    ['two texts for one person', ['Gerard Valck (mentioned on object)', 'Pieter Schenk (mentioned on object)'], ['1']],
  ])('does not tie a name to a reference that may be someone else\'s: %s', async (_case, texts, assigned) => {
    const responses = recorded('kuniyoshi');
    const part = creditedPart(responses, '200135019');
    part.referred_to_by = texts.map(creditText);
    part.assigned_by[0].assigned = assigned.map((id) => ({ id: `https://id.rijksmuseum.nl/${id}`, type: 'Person' }));
    parts(responses, '200135019').push({
      type: 'Production',
      referred_to_by: [creditText('Pieter Schenk')],
      carried_out_by: [person('1', 'Pieter Schenk')],
    });
    const { artwork } = await artworkOf(responses, '200135019');
    expect(artwork.artist.name).toBe('Gerard Valck (mentioned on object), Pieter Schenk');
  });

  it('matches the person by reference when the credit text spells the name differently', async () => {
    const responses = recorded('sadeler');
    parts(responses, '200248127').push({
      type: 'Production',
      referred_to_by: [creditText('Johannes Sadeler')],
      carried_out_by: [person('21023730', 'Johannes Sadeler')],
    });
    parts(responses, '200248127').find((p) => p.carried_out_by && !creditTexts(p).length).carried_out_by = [];
    const { artwork } = await artworkOf(responses, '200248127');
    expect(artwork.artist.name).toBe('Johannes Sadeler');
  });

  it('adds no marker the credit text does not have', async () => {
    const responses = recorded('sadeler');
    creditedPart(responses, '200248127').referred_to_by = [creditText('Johann Sadeler (I) (signed by artist)')];
    const { artwork } = await artworkOf(responses, '200248127');
    expect(artwork.artist.name).toBe('Johann Sadeler (I)');
  });

  it('credits nobody when the credit text holds the qualifier but no name', async () => {
    const responses = recorded('kuniyoshi');
    creditedPart(responses, '200135019').referred_to_by = [creditText(' (mentioned on object)')];
    const { artwork } = await artworkOf(responses, '200135019');
    expect(artwork.artist.name).toBe('Unknown');
    expect(artwork.artist.attributionType).toBe('anonymous');
  });

  it('never cuts the qualifier off a long credit', async () => {
    const responses = recorded('kuniyoshi');
    creditedPart(responses, '200135019').referred_to_by = [creditText(`${'K'.repeat(195)} (mentioned on object)`)];
    const lone = await artworkOf(responses, '200135019');
    expect(lone.artwork.artist.name).toHaveLength(200);
    expect(lone.artwork.artist.name).toMatch(/^K+ \(mentioned on object\)$/);

    const several = recorded('kuniyoshi');
    parts(several, '200135019').unshift({
      type: 'Production',
      referred_to_by: [creditText('G')],
      carried_out_by: [person('1', 'G'.repeat(170))],
    });
    const beside = await artworkOf(several, '200135019');
    // The second credit does not fit whole, so it is left out, never shown as a bare name.
    expect(beside.artwork.artist.name).toBe('G'.repeat(170));
  });

  it('counts the comma between two credits when it checks their length', async () => {
    for (const [length, fits] of [[200, true], [201, false]] as const) {
      const responses = recorded('kuniyoshi');
      const first = 'G'.repeat(length - ', '.length - KUNIYOSHI.length);
      parts(responses, '200135019').unshift({
        type: 'Production',
        referred_to_by: [creditText('G')],
        carried_out_by: [person('1', first)],
      });
      const { artwork } = await artworkOf(responses, '200135019');
      expect(artwork.artist.name).toBe(fits ? `${first}, ${KUNIYOSHI}` : first);
    }
  });

  it('cuts a single name that is too long, and does not drop it', async () => {
    const responses = recorded('kuniyoshi');
    creditedPart(responses, '200135019').referred_to_by = [creditText('G')];
    creditedPart(responses, '200135019').assigned_by = [];
    creditedPart(responses, '200135019').carried_out_by = [person('1', 'G'.repeat(250))];
    const { artwork } = await artworkOf(responses, '200135019');
    expect(artwork.artist.name).toBe('G'.repeat(200));
  });

  it('keeps the lead maker, cut to the limit, rather than crediting the work to the second one alone', async () => {
    const responses = recorded('kuniyoshi');
    parts(responses, '200135019').unshift({
      type: 'Production',
      referred_to_by: [creditText('G')],
      carried_out_by: [person('1', 'G'.repeat(250))],
    });
    const { artwork } = await artworkOf(responses, '200135019');
    expect(artwork.artist.name).toBe('G'.repeat(200));
  });

  it.each([
    ['inside the name', '<b>Utagawa</b> Kuniyoshi<img src=x onerror="a()"> (mentioned on object)'],
    ['around the whole text', '<p>Utagawa Kuniyoshi (mentioned on object)</p>'],
    ['longer than the length limit', `<b title="${'x'.repeat(250)}">Utagawa Kuniyoshi</b> (mentioned on object)`],
  ])('removes markup from the credit text: %s', async (_case, content) => {
    const responses = recorded('kuniyoshi');
    creditedPart(responses, '200135019').referred_to_by = [creditText(content)];
    const { artwork } = await artworkOf(responses, '200135019');
    expect(artwork.artist.name).toBe(KUNIYOSHI);
    expect(artwork.artist.attributionType).toBe('named');
  });

  it('removes markup from a name given on the maker, and still knows the person by it', async () => {
    const responses = recorded('kuniyoshi');
    parts(responses, '200135019').push({
      type: 'Production',
      referred_to_by: [creditText('Utagawa Kuniyoshi')],
      carried_out_by: [person('1', `<i title="${'x'.repeat(250)}">Utagawa Kuniyoshi</i>`)],
    });
    const { artwork } = await artworkOf(responses, '200135019');
    expect(artwork.artist.name).toBe('Utagawa Kuniyoshi');
  });

  // 200108291, a painting Ambrosius Bosschaert signed. A signature does make the
  // person its maker, so the credit is the plain name. It is read only where the signed
  // part is all the record says about makers; any other record keeps the credit it has.
  describe('beside "signed by artist"', () => {
    const ID = '200108291';
    const BOSSCHAERT = 'Ambrosius Bosschaert';
    const signed = (): Responses =>
      JSON.parse(readFileSync(join(here, 'fixtures', 'rijksmuseum-signed-bosschaert.json'), 'utf-8')).responses;

    it('credits the maker who signed in the record, the clearance manifest and every citation', async () => {
      const { artwork, calls } = await artworkOf(signed(), ID);
      expect(artwork.artist).toEqual({ name: BOSSCHAERT, nationality: undefined, lifespan: undefined, attributionType: 'named' });
      const payload = buildClearancePayload({ status: 'accepted', artwork }, { engineVersion: '0.0.0' } as any);
      expect(payload.work.artist).toEqual(artwork.artist);
      expect(cite(artwork, 'full').startsWith(`${BOSSCHAERT}, `)).toBe(true);
      expect(cite(artwork, 'caption').startsWith(`${BOSSCHAERT}, `)).toBe(true);
      expect(cite(artwork, 'short')).toContain(`(${BOSSCHAERT}, `);
      expect(calls).not.toContain('https://id.rijksmuseum.nl/2101720');
    });

    it('reads the Dutch wording when no English credit text exists', async () => {
      const responses = signed();
      const part = creditedPart(responses, ID);
      part.referred_to_by = part.referred_to_by.filter((r: any) => !r.content.includes('signed by artist'));
      expect((await artworkOf(responses, ID)).artwork.artist.name).toBe(BOSSCHAERT);
    });

    it.each([
      ['possibly', AAT_POSSIBLY, 'Unknown', 'anonymous'],
      ['attributed to', AAT_ATTRIBUTED_TO, BOSSCHAERT, 'attributed'],
      ['workshop of', 'http://vocab.getty.edu/aat/300404274', 'Unknown', 'anonymous'],
    ])('lets a qualifier on the assignment win over the text (%s)', async (_words, aat, name, type) => {
      const responses = signed();
      const { assigned_by: assignedBy } = creditedPart(responses, ID);
      assignedBy[0].classified_as = [{ id: aat, type: 'Type' }];
      assignedBy[0].assigned[0].notation = [{ '@language': 'en', '@value': BOSSCHAERT }];
      const { artwork } = await artworkOf(responses, ID);
      expect(artwork.artist.name).toBe(name);
      expect(artwork.artist.attributionType).toBe(type);
    });

    it.each([' (signed by artist)', `${BOSSCHAERT} (signed by artist) (?)`, `(signed by artist) ${BOSSCHAERT}`])(
      'credits nobody from a text that does not end in the marker after a name: "%s"',
      async (content) => {
        const responses = signed();
        creditedPart(responses, ID).referred_to_by = [creditText(content)];
        expect((await artworkOf(responses, ID)).artwork.artist.name).toBe('Unknown');
      },
    );

    // Not one name: the text lists a second one, or says the signer is unknown or in doubt.
    it.each([
      `Gerard Valck (mentioned on object), ${BOSSCHAERT} (signed by artist)`,
      `Gerard Valck (mentioned on object) ${BOSSCHAERT} (signed by artist)`,
      `Gerard Valck, ${BOSSCHAERT} (signed by artist)`,
      `Gerard Valck and ${BOSSCHAERT} (signed by artist)`,
      `${BOSSCHAERT} (possibly) (signed by artist)`,
      `${BOSSCHAERT} (?) (signed by artist)`,
      `after ${BOSSCHAERT} (signed by artist)`,
      `After ${BOSSCHAERT} (signed by artist)`,
      'unknown (signed by artist)',
      'onbekend (eigenhandig gesigneerd)',
      `naar ${BOSSCHAERT} (eigenhandig gesigneerd)`,
      `studio of ${BOSSCHAERT} (signed by artist)`,
      `Studio of ${BOSSCHAERT} (signed by artist)`,
      `school of ${BOSSCHAERT} (signed by artist)`,
      `pupil of ${BOSSCHAERT} (signed by artist)`,
      `retouched by ${BOSSCHAERT} (signed by artist)`,
      `leerling van ${BOSSCHAERT} (eigenhandig gesigneerd)`,
      `Atelier van ${BOSSCHAERT} (eigenhandig gesigneerd)`,
      `${BOSSCHAERT} & Gerard Valck (signed by artist)`,
      `${BOSSCHAERT} workshop (signed by artist)`,
      `${BOSSCHAERT} van (signed by artist)`,
      'Master of the Soest Altarpiece (signed by artist)',
    ])('credits nobody from a signed text that is more or less than one name: "%s"', async (content) => {
      const responses = signed();
      creditedPart(responses, ID).referred_to_by = [creditText(content)];
      const { artwork } = await artworkOf(responses, ID);
      expect(artwork.artist.name).toBe('Unknown');
      expect(artwork.artist.attributionType).toBe('anonymous');
    });

    it.each([
      'Johann Sadeler (I)',
      'Herri met de Bles',
      'Willem Hekking jr.',
      'Caesar Boëtius van Everdingen',
      'Claes Jacobsz. van der Heck',
      "Melchior d'Hondecoeter",
      "Carel Nicolaas Storm van 's-Gravesande",
      'Carel Nicolaas Storm van ’s-Gravesande',
      "Willem Jacob 's Gravesande",
      'Willem Jacob ’s Gravesande',
      'François-Joseph Bosio',
      'J.C. Greive',
      'Jan Steen (van Alkmaar)',
      'Jean Petitot (le vieux)',
      'Ambrosius Bosschaert the Elder',
      'Rembrandt',
    ])(
      'credits a signed name with an addition of its own: "%s"',
      async (name) => {
        const responses = signed();
        creditedPart(responses, ID).referred_to_by = [creditText(`${name} (signed by artist)`)];
        expect((await artworkOf(responses, ID)).artwork.artist.name).toBe(name);
      },
    );

    it('removes markup from the credit text of a signed work', async () => {
      const responses = signed();
      creditedPart(responses, ID).referred_to_by = [creditText(`<p title="${'x'.repeat(250)}">${BOSSCHAERT} (signed by artist)</p>`)];
      expect((await artworkOf(responses, ID)).artwork.artist.name).toBe(BOSSCHAERT);
    });

    const ELDER = 'Ambrosius Bosschaert the Elder';
    const creditedRole = (id: string, name: string) => ({
      type: 'Production',
      referred_to_by: [creditText(name)],
      carried_out_by: [person(id, name)],
    });
    const role = (id: string, name: string) => ({ type: 'Production', carried_out_by: [person(id, name)] });
    const assignedPart = (id: string, text: string, qualifier?: string, name?: string) => ({
      type: 'Production',
      referred_to_by: [creditText(text)],
      assigned_by: [assignment(id, qualifier, name)],
    });
    const assignment = (id: string, qualifier?: string, name?: string) => ({
      type: 'AttributeAssignment',
      assigned: [name ? person(id, name) : { id: `https://id.rijksmuseum.nl/${id}`, type: 'Person' }],
      assigned_property: 'carried_out_by',
      ...(qualifier ? { classified_as: [{ id: qualifier, type: 'Type' }] } : {}),
    });

    // Each of these gives the credit it would give if the signed text were not there.
    it.each<[string, (all: any[], part: any) => void, string, string]>([
      ['the signer is mentioned in another part', (all) => all.push(assignedPart('2101720', `${ELDER} (mentioned on object)`)), `${ELDER} (mentioned on object)`, 'named'],
      ['another name is mentioned in the same part', (_all, part) => part.referred_to_by.push(creditText('Gerard Valck (mentioned on object)')), 'Gerard Valck (mentioned on object)', 'named'],
      ['a publisher has a role outside the credit line', (all) => all.push(role('1', 'Claes Jansz. Visscher')), 'Claes Jansz. Visscher', 'named'],
      ['an anonymous maker comes first in the credit line', (all) => all.unshift(creditedRole('210640', 'anonymous')), 'anonymous', 'anonymous'],
      ['a role in the credit line spells the signer differently', (all) => all.push(creditedRole('2101720', ELDER)), ELDER, 'named'],
      [
        'two parts are signed by one person in two spellings, and a role has the second',
        (all) => all.push(assignedPart('2101720', `${ELDER} (signed by artist)`), creditedRole('999', ELDER)),
        ELDER,
        'named',
      ],
      [
        'another person of the same name is "attributed to" in another part',
        (all) => all.push(assignedPart('999', `attributed to ${BOSSCHAERT}`, AAT_ATTRIBUTED_TO, BOSSCHAERT)),
        BOSSCHAERT,
        'attributed',
      ],
      [
        'the part also has a "possibly" and a mentioned name, whose person has a role under another spelling',
        (all, part) => {
          part.referred_to_by.push(creditText('Gerard Valck (mentioned on object)'));
          part.assigned_by.push(assignment('1', AAT_POSSIBLY, 'Claes Jansz. Visscher'));
          all.push(role('2101720', 'Gerard Leendertsz. Valck'));
        },
        'Gerard Valck (mentioned on object)',
        'named',
      ],
      ['the part also carries a maker "attributed to"', (_all, part) => part.assigned_by.push(assignment('1', AAT_ATTRIBUTED_TO, BOSSCHAERT)), BOSSCHAERT, 'attributed'],
      ['the part also carries a maker "workshop of"', (_all, part) => part.assigned_by.push(assignment('1', 'http://vocab.getty.edu/aat/300404274')), 'Unknown', 'anonymous'],
      ['the part assigns two persons', (_all, part) => part.assigned_by[0].assigned.push(person('1', 'Claes Jansz. Visscher')), 'Unknown', 'anonymous'],
      ['the part also has a direct maker', (_all, part) => (part.carried_out_by = [person('1', 'Claes Jansz. Visscher')]), 'Claes Jansz. Visscher', 'named'],
      ['two names are signed', (_all, part) => part.referred_to_by.push(creditText('Gerard Valck (signed by artist)')), 'Unknown', 'anonymous'],
      ['the assigned list holds nothing', (_all, part) => (part.assigned_by[0].assigned = [null]), 'Unknown', 'anonymous'],
      ['the assigned maker is a group', (_all, part) => (part.assigned_by[0].assigned[0].type = 'Group'), 'Unknown', 'anonymous'],
      [
        'the assigned maker is the placeholder for an unknown one',
        (_all, part) => (part.assigned_by[0].assigned[0].type = ['Group', 'Person']),
        'Unknown',
        'anonymous',
      ],
      ['the assigned person has no reference', (_all, part) => delete part.assigned_by[0].assigned[0].id, 'Unknown', 'anonymous'],
      ['a part cannot be read', (all) => all.push(null), 'Unknown', 'anonymous'],
      ['the part has parts of its own', (_all, part) => (part.part = [role('1', 'Claes Jansz. Visscher')]), 'Unknown', 'anonymous'],
      [
        'the part names an artist it was made after',
        (_all, part) => (part.influenced_by = [person('1', 'Claes Jansz. Visscher')]),
        'Unknown',
        'anonymous',
      ],
      [
        'another part has a credit text without a maker',
        (all) => all.push({ type: 'Production', referred_to_by: [creditText('Gerard Valck')] }),
        'Unknown',
        'anonymous',
      ],
      ['another part assigns a maker without a credit text', (all) => all.push({ type: 'Production', assigned_by: [assignment('1')] }), 'Unknown', 'anonymous'],
      [
        'another part names an artist it was made after',
        (all) => all.push({ type: 'Production', influenced_by: [person('1', 'Claes Jansz. Visscher')] }),
        'Unknown',
        'anonymous',
      ],
      [
        'another part is credited to a workshop',
        (all) =>
          all.push({
            type: 'Production',
            referred_to_by: [creditText('workshop of Gerard Valck')],
            assigned_by: [
              {
                ...assignment('1', 'http://vocab.getty.edu/aat/300404274'),
                assigned: [{ type: 'Group', formed_by: { type: 'Formation', influenced_by: [person('1', 'Gerard Valck')] } }],
              },
            ],
          }),
        'workshop of Gerard Valck',
        'workshop',
      ],
      [
        'the Dutch text says something else than the English one',
        (_all, part) => {
          creditTexts(part).find((r) => r.content.includes('eigenhandig')).content = `toegeschreven aan ${BOSSCHAERT}`;
        },
        'Unknown',
        'anonymous',
      ],
      ['the assignment is not about who made it', (_all, part) => (part.assigned_by[0].assigned_property = 'influenced_by'), 'Unknown', 'anonymous'],
      [
        'a single qualifier is given without a list',
        (_all, part) => (part.assigned_by[0].classified_as = { id: AAT_POSSIBLY, type: 'Type' }),
        'Unknown',
        'anonymous',
      ],
    ])('adds nothing when %s', async (_shape, change, name, type) => {
      const responses = signed();
      change(parts(responses, ID), creditedPart(responses, ID));
      const { artwork } = await artworkOf(responses, ID);
      expect(artwork.artist.name).toBe(name);
      expect(artwork.artist.attributionType).toBe(type);
    });

    it('adds nothing when the record names a maker for the work as a whole', async () => {
      const responses = signed();
      objectOf(responses, ID).produced_by.carried_out_by = [person('1', 'Claes Jansz. Visscher')];
      const { artwork } = await artworkOf(responses, ID);
      expect(artwork.artist.name).toBe('Claes Jansz. Visscher');
      expect(artwork.artist.attributionType).toBe('named');
    });

    it('credits nobody when the record says nothing about how the work was made', async () => {
      const responses = signed();
      delete objectOf(responses, ID).produced_by;
      const { artwork } = await artworkOf(responses, ID);
      expect(artwork.artist.name).toBe('Unknown');
      expect(artwork.artist.attributionType).toBe('anonymous');
    });

    it('reads the signed part when the record gives it without a list', async () => {
      const responses = signed();
      objectOf(responses, ID).produced_by.part = creditedPart(responses, ID);
      const { artwork } = await artworkOf(responses, ID);
      expect(artwork.artist.name).toBe(BOSSCHAERT);
      expect(artwork.artist.attributionType).toBe('named');
    });
  });

  // The museum credits these works to someone near, or after, an artist it names. The
  // artist did not make them, so the museum's words always stay on the name.
  describe('beside "circle of", "workshop of" and "copy after"', () => {
    const ID = '200107774';
    const GEERTGEN = 'Geertgen tot Sint Jans';
    const AAT = 'http://vocab.getty.edu/aat/';
    const circle = (): Responses =>
      JSON.parse(readFileSync(join(here, 'fixtures', 'rijksmuseum-circle-geertgen.json'), 'utf-8')).responses;
    const rubensCopy = (): Responses =>
      JSON.parse(readFileSync(join(here, 'fixtures', 'rijksmuseum-copy-after-rubens.json'), 'utf-8')).responses;
    const aats = (...ids: string[]) => ids.map((id) => ({ id: AAT + id, type: 'Type' }));
    /** The museum's two shapes: a group formed around the artist, or the artist as an influence. */
    const nearArtist = (uri: string, ...ids: string[]) => ({
      type: 'AttributeAssignment',
      assigned: [{ type: 'Group', formed_by: { type: 'Formation', influenced_by: [{ id: uri, type: 'Person' }] } }],
      assigned_property: 'carried_out_by',
      classified_as: aats(...ids),
    });
    const influence = (uri: string, ...ids: string[]) => ({
      type: 'AttributeAssignment',
      assigned: [{ id: uri, type: 'Person' }],
      assigned_property: 'influenced_by',
      classified_as: aats(...ids),
    });
    const ARTIST = 'https://id.rijksmuseum.nl/2101938';
    const withCredit = (texts: any[], ...assignments: any[]): Responses => {
      const responses = circle();
      const part = creditedPart(responses, ID);
      part.referred_to_by = texts;
      part.assigned_by = assignments;
      return responses;
    };
    const artistOf = async (responses: Responses, id = ID) => {
      const { name, attributionType } = (await artworkOf(responses, id)).artwork.artist;
      return [name, attributionType];
    };

    it("keeps the museum's wording in the record, the clearance manifest and every citation", async () => {
      const credit = `circle of ${GEERTGEN}`;
      const { artwork, calls } = await artworkOf(circle(), ID);
      expect(artwork.artist).toEqual({ name: credit, nationality: undefined, lifespan: undefined, attributionType: 'circle' });
      const payload = buildClearancePayload({ status: 'accepted', artwork }, { engineVersion: '0.0.0' } as any);
      expect(payload.work.artist).toEqual(artwork.artist);
      expect(cite(artwork, 'full').startsWith(`${credit}, `)).toBe(true);
      expect(cite(artwork, 'caption').startsWith(`${credit}, `)).toBe(true);
      expect(cite(artwork, 'short')).toContain(`(${credit}, `);
      expect(calls).not.toContain(ARTIST);
    });

    it('names the source of a copy beside a maker the museum lists outside its credit line', async () => {
      expect(await artistOf(rubensCopy(), '200108475')).toEqual(['copy after Peter Paul Rubens, Woutherus Mol', 'named']);
    });

    // Credit texts as the museum writes them, with the record each is from.
    it.each([
      ['workshop of Johannes Vingboons', 'workshop', nearArtist(ARTIST, '300404274')], // 200107798
      ['attributed to workshop of Rombout Verhulst', 'workshop', nearArtist(ARTIST, '300404269', '300404274')], // 200116037
      ['follower of Master of Koudewater', 'follower', influence(ARTIST, '300404282')], // 200115844
      ['manner of Jheronimus Bosch', 'follower', influence(ARTIST, '300404288')], // 200108288
      ['copy after anonymous', 'after', influence(ARTIST, '300404287')], // 200107809
      ['after Anthony van Dyck', 'after', influence(ARTIST, '300404286')], // 200108428
      ['after sculpture by Matthijs Kessels', 'after', influence(ARTIST, '300404286')], // 200116117
      ['atelier van Gerrit Dou', 'workshop', nearArtist(ARTIST, '300404274')], // 200108951, Dutch text
      ['toegeschreven aan atelier van Rombout Verhulst', 'workshop', nearArtist(ARTIST, '300404269', '300404274')],
      // The same form for a circle and a follower; none in the records read so far.
      ['attributed to circle of Hans Klocker', 'circle', nearArtist(ARTIST, '300404269', '300404283')],
      ['toegeschreven aan omgeving van Hans Klocker', 'circle', nearArtist(ARTIST, '300404269', '300404283')],
      ['attributed to follower of Jan Steen', 'follower', influence(ARTIST, '300404269', '300404282')],
      ['toegeschreven aan navolger van Jan Steen', 'follower', influence(ARTIST, '300404269', '300404282')],
      ['omgeving van Hans Klocker', 'circle', nearArtist(ARTIST, '300404283')],
      ['navolger van Meester van Koudewater', 'follower', influence(ARTIST, '300404282')],
      ['manier van Jheronimus Bosch', 'follower', influence(ARTIST, '300404288')],
      ['kopie naar Jan de Baen', 'after', influence(ARTIST, '300404287')],
      ['naar Antonio Canova', 'after', influence(ARTIST, '300404286')],
    ])('credits "%s" word for word, as %s', async (content, type, assignment) => {
      expect(await artistOf(withCredit([creditText(content)], assignment))).toEqual([content, type]);
    });

    it.each([
      ['workshop of', 'workshop', nearArtist(ARTIST, '300404274')],
      ['attributed to workshop of', 'workshop', nearArtist(ARTIST, '300404269', '300404274')],
      ['circle of', 'circle', nearArtist(ARTIST, '300404283')],
      ['follower of', 'follower', influence(ARTIST, '300404282')],
      ['manner of', 'follower', influence(ARTIST, '300404288')],
      ['copy after', 'after', influence(ARTIST, '300404287')],
      ['after', 'after', influence(ARTIST, '300404286')],
    ])('removes markup from a credit text with "%s", and still reads the wording', async (wording, type, assignment) => {
      const content = `<p title="${'x'.repeat(250)}"><i>${wording}</i> Gerrit <b>Dou</b></p>`;
      expect(await artistOf(withCredit([creditText(content)], assignment))).toEqual([`${wording} Gerrit Dou`, type]);
    });

    it('gives the English wording when the museum has both, in either order', async () => {
      const dutch = { ...creditText('atelier van Gerrit Dou'), language: [{ id: `${AAT}300388256`, type: 'Language' }] };
      const english = creditText('workshop of Gerrit Dou');
      for (const texts of [[dutch, english], [english, dutch]]) {
        expect(await artistOf(withCredit(texts, nearArtist(ARTIST, '300404274')))).toEqual(['workshop of Gerrit Dou', 'workshop']);
      }
    });

    it.each([
      ['a text without the wording', [creditText(GEERTGEN)], nearArtist(ARTIST, '300404283')],
      ['a text with the wording and no name', [creditText('circle of ')], nearArtist(ARTIST, '300404283')],
      ['the wording inside a name', [creditText(`Master of the circle of ${GEERTGEN}`)], nearArtist(ARTIST, '300404283')],
      ['the wording of another qualifier', [creditText(`circle of ${GEERTGEN}`)], nearArtist(ARTIST, '300404274')],
      ['"possibly" on the same assignment', [creditText(`circle of ${GEERTGEN}`)], nearArtist(ARTIST, '300404283', '300435722')],
      ['a part outside the credit line', [], nearArtist(ARTIST, '300404283')],
      ['a group that names no artist', [creditText(`circle of ${GEERTGEN}`)], { ...nearArtist(ARTIST, '300404283'), assigned: [{ type: 'Group' }] }],
      ['an assignment of a place', [creditText(`circle of ${GEERTGEN}`)], { ...nearArtist(ARTIST, '300404283'), assigned_property: 'took_place_at' }],
    ])('credits nobody from %s', async (_case, texts, assignment) => {
      expect(await artistOf(withCredit(texts, assignment))).toEqual(['Unknown', 'anonymous']);
    });

    it.each([
      ['a group around them', 'workshop of Gerrit Dou', nearArtist(ARTIST, '300404274')],
      ['their influence', 'copy after Gerrit Dou', influence(ARTIST, '300404287')],
    ])('does not let an uncredited role turn %s into the plain maker', async (_case, content, assignment) => {
      const responses = withCredit([creditText(content)], assignment);
      parts(responses, ID).push({ type: 'Production', carried_out_by: [person('2101938', 'Gerrit Dou')] });
      expect((await artistOf(responses))[0]).toBe(content);
    });

    it('keeps both when the credit line names the artist and the workshop', async () => {
      const responses = withCredit([creditText('workshop of Gerrit Dou')], nearArtist(ARTIST, '300404274'));
      parts(responses, ID).unshift({
        type: 'Production',
        referred_to_by: [creditText('Gerrit Dou')],
        carried_out_by: [person('2101938', 'Gerrit Dou')],
      });
      expect(await artistOf(responses)).toEqual(['Gerrit Dou, workshop of Gerrit Dou', 'named']);
    });

    const OTHER = 'https://id.rijksmuseum.nl/999';
    it.each([
      ['two copied artists, two texts', ['copy after Gerrit Dou', 'copy after Jan Steen'], [influence(ARTIST, '300404287'), influence(OTHER, '300404287')], 'copy after Gerrit Dou, copy after Jan Steen'],
      ['two copied artists, one text', ['copy after Gerrit Dou'], [influence(OTHER, '300404287'), influence(ARTIST, '300404287')], 'copy after Gerrit Dou'],
      ['a "possibly" workshop', ['workshop of Gerrit Dou (possibly)'], [nearArtist(ARTIST, '300404274', '300435722')], 'Unknown'],
      ['a "possibly" copied artist', ['copy after Gerrit Dou (possibly)'], [influence(ARTIST, '300404287', '300435722')], 'Unknown'],
      ['a text that does not fit the qualifier', ['Gerrit Dou'], [influence(ARTIST, '300404287')], 'Unknown'],
    ])('does not credit the artist from a role outside the credit line: %s', async (_case, texts, assignments, credit) => {
      const responses = withCredit(texts.map(creditText), ...assignments);
      parts(responses, ID).push({ type: 'Production', carried_out_by: [person('2101938', 'Gerard Dou')] });
      expect((await artistOf(responses))[0]).toBe(credit);
    });

    it('knows the artist by name when the two references differ', async () => {
      const assignment = { ...influence(OTHER, '300404287'), assigned: [person('999', 'Gerard Dou')] };
      const responses = withCredit([creditText('copy after Gerrit Dou')], assignment);
      parts(responses, ID).push({ type: 'Production', carried_out_by: [person('2101938', 'Gerard Dou')] });
      expect(await artistOf(responses)).toEqual(['copy after Gerrit Dou', 'after']);
    });

    it('keeps a maker outside the credit line who is not the artist named', async () => {
      const responses = withCredit([creditText('copy after Gerrit Dou')], influence(OTHER, '300404287'));
      parts(responses, ID).push({ type: 'Production', carried_out_by: [person('2101938', 'Jan Steen')] });
      expect(await artistOf(responses)).toEqual(['copy after Gerrit Dou, Jan Steen', 'named']);
    });

    it('keeps a maker outside the credit line whom another kind of influence names', async () => {
      // 300404285 is not one of the qualifiers read here.
      const responses = withCredit([creditText('Gerrit Dou')], influence(ARTIST, '300404285'));
      parts(responses, ID).push({ type: 'Production', carried_out_by: [person('2101938', 'Gerard Dou')] });
      expect((await artistOf(responses))[0]).toBe('Gerard Dou');
    });

    it('takes the type of the first of two such credits', async () => {
      const responses = circle();
      parts(responses, ID).push({ type: 'Production', referred_to_by: [creditText('copy after Jan Steen')], assigned_by: [influence(OTHER, '300404287')] });
      expect(await artistOf(responses)).toEqual([`circle of ${GEERTGEN}, copy after Jan Steen`, 'circle']);
    });

    it.each([
      [['after Jan Steen', 'workshop of Gerrit Dou'], 'after'],
      [['workshop of Gerrit Dou', 'after Jan Steen'], 'workshop'],
    ])("keeps the museum's order when one part has two such credits: %s", async (texts, type) => {
      const responses = withCredit(texts.map(creditText), influence(OTHER, '300404286'), nearArtist(ARTIST, '300404274'));
      expect(await artistOf(responses)).toEqual([texts.join(', '), type]);
    });

    // The texts do not say which of the two assignments is the doubtful one.
    it('credits no copy when the part has a certain and a "possibly" one, in either order', async () => {
      const certain = influence(OTHER, '300404287');
      const doubtful = influence(ARTIST, '300404287', '300435722');
      const texts = [creditText('copy after Jan Steen'), creditText('copy after Gerrit Dou (possibly)')];
      for (const assignments of [[certain, doubtful], [doubtful, certain]]) {
        expect(await artistOf(withCredit(texts, ...assignments))).toEqual(['Unknown', 'anonymous']);
      }
    });

    it('keeps a certain credit beside a "possibly" one with another wording', async () => {
      const texts = [creditText('workshop of Jan Steen'), creditText('copy after Gerrit Dou (possibly)')];
      const responses = withCredit(texts, nearArtist(OTHER, '300404274'), influence(ARTIST, '300404287', '300435722'));
      expect(await artistOf(responses)).toEqual(['workshop of Jan Steen', 'workshop']);
    });

    it('does not take a doubtful wording for a name on the object, and keeps another name mentioned there', async () => {
      const mention = { type: 'AttributeAssignment', assigned: [{ id: OTHER, type: 'Person' }], assigned_property: 'carried_out_by' };
      const copies = [influence(OTHER, '300404287'), influence(ARTIST, '300404287', '300435722'), mention];
      const copied = creditText('copy after Jan Steen (mentioned on object)');
      expect(await artistOf(withCredit([copied], ...copies))).toEqual(['Unknown', 'anonymous']);
      // The same when the doubtful copy is the part's only one.
      expect(await artistOf(withCredit([copied], ...copies.slice(1)))).toEqual(['Unknown', 'anonymous']);
      const mentioned = 'Gerard Valck (mentioned on object)';
      expect(await artistOf(withCredit([copied, creditText(mentioned)], ...copies))).toEqual([mentioned, 'named']);
    });

    it.each([[['anonymous', 'Jan Steen']], [['Jan Steen', 'anonymous']]])(
      'types a work by its named direct maker, in any order, beside such a credit: %s',
      async (names) => {
        const responses = withCredit([creditText('workshop of Gerrit Dou')], nearArtist(ARTIST, '300404274'));
        const direct = names.map((name, i) => ({
          type: 'Production',
          referred_to_by: [creditText(name)],
          carried_out_by: [person(String(i + 1), name)],
        }));
        parts(responses, ID).unshift(...direct);
        expect(await artistOf(responses)).toEqual([`${names.join(', ')}, workshop of Gerrit Dou`, 'named']);
        // An attributed maker beside them does not change that.
        parts(responses, ID).push({
          type: 'Production',
          referred_to_by: [creditText('attributed to Pieter de Hooch')],
          assigned_by: [{
            type: 'AttributeAssignment',
            assigned: [person('9', 'Pieter de Hooch')],
            assigned_property: 'carried_out_by',
            classified_as: aats('300404269'),
          }],
        });
        expect(await artistOf(responses)).toEqual([
          `${names.join(', ')}, workshop of Gerrit Dou, attributed to Pieter de Hooch`,
          'named',
        ]);
      },
    );

    it('takes the type of such a credit before that of a name only mentioned', async () => {
      const responses = circle();
      parts(responses, ID).unshift({
        type: 'Production',
        referred_to_by: [creditText('Jan Steen (mentioned on object)')],
        assigned_by: [{ type: 'AttributeAssignment', assigned: [{ id: OTHER, type: 'Person' }], assigned_property: 'carried_out_by' }],
      });
      expect(await artistOf(responses)).toEqual([`Jan Steen (mentioned on object), circle of ${GEERTGEN}`, 'circle']);
    });

    it('leaves out an anonymous maker outside the credit line, and keeps one inside it', async () => {
      const outside = circle();
      parts(outside, ID).push({ type: 'Production', carried_out_by: [person('210640', 'anonymous')] });
      expect(await artistOf(outside)).toEqual([`circle of ${GEERTGEN}`, 'circle']);
      const inside = circle();
      parts(inside, ID).push({ type: 'Production', referred_to_by: [creditText('anonymous')], carried_out_by: [person('210640', 'anonymous')] });
      expect(await artistOf(inside)).toEqual([`circle of ${GEERTGEN}, anonymous`, 'circle']);
    });

    it('types a work by its attribution when another maker is attributed', async () => {
      const responses = circle();
      parts(responses, ID).push({
        type: 'Production',
        referred_to_by: [creditText('attributed to Jan Mostaert')],
        assigned_by: [{ type: 'AttributeAssignment', assigned: [person('2101107', 'Jan Mostaert')], assigned_property: 'carried_out_by', classified_as: aats('300404269') }],
      });
      expect(await artistOf(responses)).toEqual([`circle of ${GEERTGEN}, attributed to Jan Mostaert`, 'attributed']);
    });

    // The first is the form of 20010095, there on a part outside the credit line.
    it.each([
      'after drawing by Joannes Bemme (mentioned on object)',
      'after drawing by Joannes Bemme (signed by artist)',
      'naar tekening van Joannes Bemme (vermeld op object)',
    ])('does not take the source of a copy for a name on the object: "%s"', async (content) => {
      const mention = { type: 'AttributeAssignment', assigned: [{ id: ARTIST, type: 'Person' }], assigned_property: 'carried_out_by' };
      expect(await artistOf(withCredit([creditText(content)], mention, influence(ARTIST, '300404286')))).toEqual([content, 'after']);
    });
  });

  // 200116117, a bronze after Matthijs Kessels: the museum gives the founder's name as
  // one object, where most records have a list with an English and a Dutch name.
  describe('beside a maker whose name is a single object', () => {
    const ID = '200116117';
    const FOUNDER = 'Compagnie des Bronzes';
    const bronze = (): Responses =>
      JSON.parse(readFileSync(join(here, 'fixtures', 'rijksmuseum-single-name-bronzes.json'), 'utf-8')).responses;
    const founder = (responses: Responses): any => parts(responses, ID).find((p) => p.carried_out_by).carried_out_by[0];

    it('credits that maker, in the credit line and in the citation', async () => {
      const { artwork } = await artworkOf(bronze(), ID);
      expect(artwork.artist.name).toBe(`after sculpture by Matthijs Kessels, ${FOUNDER}`);
      expect(artwork.artist.attributionType).toBe('named');
      expect(cite(artwork, 'full')).toContain(FOUNDER);
    });

    it('takes markup out of such a name', async () => {
      const responses = bronze();
      founder(responses).notation = { '@language': 'nl', '@value': '<i>Compagnie</i> des Bronzes' };
      expect((await artworkOf(responses, ID)).artwork.artist.name).toBe(`after sculpture by Matthijs Kessels, ${FOUNDER}`);
    });

    it('still prefers the English name of a list, and takes the first without one', async () => {
      const dutch = { '@language': 'nl', '@value': 'Bronsgieterij' };
      for (const [notation, name] of [
        [[dutch, { '@language': 'en', '@value': 'Bronze foundry' }], 'Bronze foundry'],
        [[dutch, { '@language': 'fr', '@value': FOUNDER }], 'Bronsgieterij'],
      ] as const) {
        const responses = bronze();
        founder(responses).notation = notation;
        expect((await artworkOf(responses, ID)).artwork.artist.name).toBe(`after sculpture by Matthijs Kessels, ${name}`);
      }
    });

    it.each([
      ['none', undefined],
      ['null', null],
      ['plain text', FOUNDER],
      ['a list with an empty entry', [null]],
      ['an object without a value', { '@language': 'nl' }],
      ['a value that is not text', { '@language': 'nl', '@value': 7 }],
    ])('leaves that maker out when the name is %s', async (_case, notation) => {
      const responses = bronze();
      founder(responses).notation = notation;
      expect((await artworkOf(responses, ID)).artwork.artist.name).toBe('after sculpture by Matthijs Kessels');
    });
  });
});
