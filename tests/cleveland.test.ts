import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { clevelandFetcher } from '../src/fetchers/cleveland.js';

const here = dirname(fileURLToPath(import.meta.url));

function fixture(name: string): unknown {
  const path = join(here, 'fixtures', name);
  return JSON.parse(readFileSync(path, 'utf-8'));
}

describe('Cleveland adapter normalization', () => {
  it('normalizes a CC0 record (named artist, with image) into the Artwork shape', () => {
    const result = clevelandFetcher.normalize(fixture('cleveland-accepted.json'));
    expect(result.status).toBe('accepted');
    if (result.status !== 'accepted') return;

    const a = result.artwork;
    expect(a.id).toBe('cleveland:135299');
    expect(a.museum.code).toBe('cleveland');
    expect(a.museum.name).toBe('Cleveland Museum of Art');
    expect(a.title).toBe('Adeline Ravoux');
    expect(a.artist.name).toBe('Vincent van Gogh');
    expect(a.artist.nationality).toBe('Dutch');
    expect(a.artist.lifespan).toBe('1853–1890');
    expect(a.artist.attributionType).toBe('named');
    expect(a.yearStart).toBe(1890);
    expect(a.yearEnd).toBe(1890);
    expect(a.region).toBe('netherlands');
    expect(a.medium).toBe('oil on fabric');
    expect(a.license.type).toBe('CC0');
    expect(a.license.verificationSource).toBe('cleveland.share_license_status');
    expect(a.license.confidence).toBe('high');
    expect(a.license.rawValue).toBe('CC0');
    expect(a.imageOpenAccess).toBe(true);
    expect(a.metadataOpenAccess).toBe(true);
    expect(a.imageUrls.full).toContain('clevelandart.org');
    expect(a.imageUrls.full).toContain('print');
    expect(a.imageUrls.thumbnail).toContain('web');
    expect(a.source.pageUrl).toContain('clevelandart.org');
    expect(a.source.apiUrl).toContain('openaccess-api.clevelandart.org');
    expect(a.description).toBe('1958.31');
  });

  it('rejects a record with non-CC0 share_license_status', () => {
    const result = clevelandFetcher.normalize(fixture('cleveland-rejected-restricted.json'));
    expect(result.status).toBe('rejected');
    if (result.status !== 'rejected') return;
    expect(result.rejection.reason).toContain('strict default reject');
    expect(result.rejection.reason.toLowerCase()).toContain('copyrighted');
    expect(result.rejection.museumCode).toBe('cleveland');
  });

  it('rejects a record with no share_license_status (strict default)', () => {
    const result = clevelandFetcher.normalize(fixture('cleveland-rejected-missing-field.json'));
    expect(result.status).toBe('rejected');
    if (result.status !== 'rejected') return;
    expect(result.rejection.reason).toContain('strict default reject');
    expect(result.rejection.reason).toContain('missing');
  });

  it('rejects garbage input gracefully', () => {
    expect(clevelandFetcher.normalize(null).status).toBe('rejected');
    expect(clevelandFetcher.normalize('not an object').status).toBe('rejected');
    expect(clevelandFetcher.normalize(42).status).toBe('rejected');
  });

  it('surfaces "cleveland:unknown" id on CC0-but-missing-id rejections', () => {
    // Record passes the rights gate but has no integer `id` — the fetcher
    // still rejects (downstream ID_REGEX would reject anyway), and the
    // rejection carries a placeholder id for log diagnostics.
    const result = clevelandFetcher.normalize({ data: { share_license_status: 'CC0' } });
    expect(result.status).toBe('rejected');
    if (result.status !== 'rejected') return;
    expect(result.rejection.id).toBe('cleveland:unknown');
    expect(result.rejection.reason).toContain('missing or non-integer id');
  });

  it('accepts a record passed without the {data:...} envelope', () => {
    // A direct-record caller (e.g. a future test author) might pass the inner
    // object straight through. The fetcher tolerates either shape.
    const wrapped = fixture('cleveland-accepted.json') as { data: unknown };
    const result = clevelandFetcher.normalize(wrapped.data);
    expect(result.status).toBe('accepted');
    if (result.status !== 'accepted') return;
    expect(result.artwork.id).toBe('cleveland:135299');
  });

  it('falls back to parseDisplayDate when earliest/latest are missing', () => {
    // Fixture without earliest/latest year fields, so parseDisplayDate runs.
    const baseline = fixture('cleveland-accepted.json') as { data: Record<string, unknown> };
    const sparser = {
      data: {
        ...baseline.data,
        creation_date: 'Tang dynasty (618–907)',
        creation_date_earliest: undefined,
        creation_date_latest: undefined,
      },
    };
    // JSON.stringify drops undefined keys for us, mirroring a real sparse response.
    const sparsed = JSON.parse(JSON.stringify(sparser));
    const result = clevelandFetcher.normalize(sparsed);
    expect(result.status).toBe('accepted');
    if (result.status !== 'accepted') return;
    expect(result.artwork.yearStart).toBe(618);
    expect(result.artwork.yearEnd).toBe(907);
  });
});

describe('Cleveland adapter mediumCategory', () => {
  it('normalizes the raw `technique` field to the controlled vocab', () => {
    const result = clevelandFetcher.normalize(fixture('cleveland-accepted.json'));
    expect(result.status).toBe('accepted');
    if (result.status !== 'accepted') return;
    // "oil on fabric" -> painting
    expect(result.artwork.mediumCategory).toBe('painting');
  });

  it('falls back to "other" when `technique` carries no known signal', () => {
    const raw = structuredClone(fixture('cleveland-accepted.json')) as { data: Record<string, unknown> };
    raw.data.technique = '';
    const result = clevelandFetcher.normalize(raw);
    expect(result.status).toBe('accepted');
    if (result.status !== 'accepted') return;
    expect(result.artwork.mediumCategory).toBe('other');
  });
});

describe('Cleveland adapter image resolution (master/displayable split + maxResolution)', () => {
  // Regression guard for the image-resolution miss: Cleveland's `_full.tif`
  // master (11512×11476) was previously discarded; `full` served the 3400px
  // `_print.jpg` and no true-max signal was exposed.
  it('serves the print JPEG as the displayable `full`, with its dims', () => {
    const result = clevelandFetcher.normalize(fixture('cleveland-accepted.json'));
    if (result.status !== 'accepted') throw new Error('expected accepted');
    const iu = result.artwork.imageUrls;
    expect(iu.full).toContain('_print.jpg');
    expect(iu.full).not.toContain('.tif'); // never a non-displayable TIFF in `full`
    expect(iu.width).toBe(3400);
    expect(iu.height).toBe(3389);
  });

  it('surfaces the `_full.tif` archival master with dims and an image/tiff format flag', () => {
    const result = clevelandFetcher.normalize(fixture('cleveland-accepted.json'));
    if (result.status !== 'accepted') throw new Error('expected accepted');
    const m = result.artwork.imageUrls.master;
    expect(m?.url).toContain('_full.tif');
    expect(m?.width).toBe(11512);
    expect(m?.height).toBe(11476);
    expect(m?.format).toBe('image/tiff');
  });

  it('reports the TRUE maximum dimensions (the TIFF master, not the print derivative)', () => {
    const result = clevelandFetcher.normalize(fixture('cleveland-accepted.json'));
    if (result.status !== 'accepted') throw new Error('expected accepted');
    expect(result.artwork.imageUrls.maxResolution).toEqual({ width: 11512, height: 11476 });
  });

  it('omits the master (and maxResolution falls back to print) when no `_full.tif` is published', () => {
    const raw = structuredClone(fixture('cleveland-accepted.json')) as {
      data: { images: Record<string, unknown> };
    };
    delete raw.data.images.full;
    const result = clevelandFetcher.normalize(raw);
    if (result.status !== 'accepted') throw new Error('expected accepted');
    const iu = result.artwork.imageUrls;
    expect(iu.master).toBeUndefined();
    expect(iu.maxResolution).toEqual({ width: 3400, height: 3389 });
  });
});

describe('Cleveland adapter 3D models (Sketchfab, Open Access in 3-D)', () => {
  // Real record (cleveland:108312, Portrait Bust of the Empress Claudia Octavia),
  // Cleveland's own Sketchfab upload, verified live 2026-07-02 against both
  // Cleveland's API and Sketchfab's own public API (license.slug: 'cc0').
  it('surfaces a gate-verified 3D scan when sketchfab_id is present and CC0', () => {
    const result = clevelandFetcher.normalize(fixture('cleveland-accepted-3d.json'));
    expect(result.status).toBe('accepted');
    if (result.status !== 'accepted') return;

    expect(result.artwork.models3d).toHaveLength(1);
    const model = result.artwork.models3d?.[0];
    expect(model?.url).toBe('https://sketchfab.com/models/9b2fbfe552ac4107a3623e19c1ddb4e4');
    expect(model?.source).toBe('sketchfab');
    expect(model?.licence.type).toBe('CC0');
    expect(model?.licence.confidence).toBe('high');
    expect(model?.licence.verificationSource).toBe('cleveland.share_license_status+sketchfab_id');
    // 2D and 3D rights are checked independently, never inherited from one another.
    expect(result.artwork.imageOpenAccess).toBe(true);
  });

  it('omits models3d entirely when no sketchfab_id is published (the common case)', () => {
    const result = clevelandFetcher.normalize(fixture('cleveland-accepted.json'));
    expect(result.status).toBe('accepted');
    if (result.status !== 'accepted') return;
    expect(result.artwork.models3d).toBeUndefined();
  });

  it('omits models3d when sketchfab_id is present but sketchfab_url is missing', () => {
    const raw = structuredClone(fixture('cleveland-accepted-3d.json')) as {
      data: Record<string, unknown>;
    };
    delete raw.data.sketchfab_url;
    const result = clevelandFetcher.normalize(raw);
    expect(result.status).toBe('accepted');
    if (result.status !== 'accepted') return;
    expect(result.artwork.models3d).toBeUndefined();
  });
});

// Compile-time regression guard (CR-2 F1, the Model3D-class gap): the FULL
// provenance surface must be importable from /core — the parent type, not just
// the entry type. This line fails tsc if either export is dropped.
import type { ObjectProvenance as CoreObjectProvenance, ProvenanceEntry as CoreProvenanceEntry } from '../src/core/index.js';
const provenanceSurfaceCheck: (p: CoreObjectProvenance) => CoreProvenanceEntry[] | undefined = (p) => p.entries;
void provenanceSurfaceCheck;

describe('Cleveland provenance mapping (v0.20.0, openclearance P-7 posture)', () => {
  it('carries raw VERBATIM (structured-json) plus a per-step interpretation, museum order', () => {
    const result = clevelandFetcher.normalize(fixture('cleveland-accepted.json'));
    if (result.status !== 'accepted') throw new Error('expected accepted');
    const prov = result.artwork.provenance;
    expect(prov).toBeDefined();
    // raw is the source array exactly as received: every step, and the
    // citations/footnotes the interpretation deliberately leaves behind.
    expect(prov!.rawFormat).toBe('structured-json');
    const rawParsed = JSON.parse(prov!.raw) as Array<Record<string, unknown>>;
    expect(rawParsed.length).toBe(7);
    expect(Object.keys(rawParsed[0])).toContain('citations');
    // entries: one per published step, museum order, wording verbatim.
    expect(prov!.entries!.length).toBe(7);
    expect(prov!.entries![0].description).toContain('Johanna Van Gogh-Bonger');
    expect(prov!.entries![0].date).toBeUndefined(); // API null -> absent, never fabricated
    expect(prov!.entries![1].date).toBe('1912');
    // interpretation carries description+date ONLY; raw stays authoritative.
    expect(Object.keys(prov!.entries![1]).sort()).toEqual(['date', 'description']);
    // no grading, no score, no completeness — anywhere.
    expect(Object.keys(prov!).sort()).toEqual(['entries', 'raw', 'rawFormat']);
  });

  it('omits provenance entirely when the source publishes none (absence is not a finding)', () => {
    const raw = fixture('cleveland-accepted.json') as Record<string, unknown>;
    const inner = (raw.data ?? raw) as Record<string, unknown>;
    delete inner.provenance;
    const result = clevelandFetcher.normalize(raw);
    if (result.status !== 'accepted') throw new Error('expected accepted');
    expect('provenance' in result.artwork).toBe(false);
  });
});

// Cleveland publishes the attribution qualifier in its own field, creators[].qualifier ("attributed to",
// "possibly by", ...), not inside creators[].description. Reading only the description made every qualified
// attribution read as the artist's own work.
describe('Cleveland attribution qualifier (creators[].qualifier)', () => {
  function withQualifier(qualifier: string | null): unknown {
    const raw = structuredClone(fixture('cleveland-accepted-attributed-to.json')) as {
      data: { creators: Array<Record<string, unknown>> };
    };
    raw.data.creators[0].qualifier = qualifier;
    return raw;
  }

  it('maps "attributed to" to attributionType attributed, keeping the bare name (live record 149768)', () => {
    const result = clevelandFetcher.normalize(fixture('cleveland-accepted-attributed-to.json'));
    expect(result.status).toBe('accepted');
    if (result.status !== 'accepted') return;
    expect(result.artwork.artist.name).toBe('Petrus Christus');
    expect(result.artwork.artist.attributionType).toBe('attributed');
  });

  it('maps each qualifier with an exact attribution type to that type', () => {
    const cases: Array<[string, string]> = [
      ['attributed to', 'attributed'],
      ['circle of', 'circle'],
      ['workshop of', 'workshop'],
      ['studio of', 'workshop'],
      ['follower of', 'follower'],
      ['after', 'after'],
      ['Attributed to', 'attributed'],
    ];
    for (const [qualifier, type] of cases) {
      const result = clevelandFetcher.normalize(withQualifier(qualifier));
      expect(result.status, qualifier).toBe('accepted');
      if (result.status !== 'accepted') continue;
      expect(result.artwork.artist.attributionType, qualifier).toBe(type);
      expect(result.artwork.artist.name, qualifier).toBe('Petrus Christus');
    }
  });

  it('never reads an uncertain qualifier as the artist\'s own work: "possibly by" (live record 130169)', () => {
    const result = clevelandFetcher.normalize(fixture('cleveland-accepted-possibly-by.json'));
    expect(result.status).toBe('accepted');
    if (result.status !== 'accepted') return;
    expect(result.artwork.artist.name).toBe('Gobelins Manufactory');
    expect(result.artwork.artist.attributionType).toBe('attributed');
  });

  it('treats any qualifier it does not recognise as a qualified attribution, not as named', () => {
    for (const qualifier of ['probably by', 'signed by', 'or', 'near the', 'circle or workshop of', 'a new wording', 'constructor']) {
      const result = clevelandFetcher.normalize(withQualifier(qualifier));
      expect(result.status, qualifier).toBe('accepted');
      if (result.status !== 'accepted') continue;
      expect(result.artwork.artist.attributionType, qualifier).toBe('attributed');
    }
  });

  it('reads any qualifier that copies another maker\'s design ("after a design by", "cast after a model by") as after', () => {
    for (const qualifier of ['after a design by', 'cast after a model by', 'possibly after', 'after a work attributed to']) {
      const result = clevelandFetcher.normalize(withQualifier(qualifier));
      expect(result.status, qualifier).toBe('accepted');
      if (result.status !== 'accepted') continue;
      expect(result.artwork.artist.attributionType, qualifier).toBe('after');
    }
  });

  it('keeps a qualifier that names the maker outright ("firm of") as named', () => {
    const result = clevelandFetcher.normalize(withQualifier('firm of'));
    expect(result.status).toBe('accepted');
    if (result.status !== 'accepted') return;
    expect(result.artwork.artist.attributionType).toBe('named');
  });

  it('reads work in a maker\'s manner, not by the maker, as follower', () => {
    for (const qualifier of ['style of', 'manner of', 'imitator of', 'school of']) {
      const result = clevelandFetcher.normalize(withQualifier(qualifier));
      if (result.status !== 'accepted') throw new Error('expected accepted');
      expect(result.artwork.artist.attributionType, qualifier).toBe('follower');
      expect(result.artwork.artist.attributionQualifier, qualifier).toBe(qualifier);
    }
  });

  it('reads "assistant of" as work from the maker\'s shop (live record 167748, an assistant of Callot)', () => {
    const result = clevelandFetcher.normalize(withQualifier('assistant of'));
    if (result.status !== 'accepted') throw new Error('expected accepted');
    expect(result.artwork.artist.attributionType).toBe('workshop');
    expect(result.artwork.artist.attributionQualifier).toBe('assistant of');
  });

  it('reads "style of" on live record 170892 and "attributed to" on live record 170784', () => {
    const styleOf = clevelandFetcher.normalize(fixture('cleveland-accepted-style-of.json'));
    const attributed = clevelandFetcher.normalize(fixture('cleveland-accepted-attributed-abd-al-samad.json'));
    if (styleOf.status !== 'accepted' || attributed.status !== 'accepted') throw new Error('expected accepted');
    expect(styleOf.artwork.id).toBe('cleveland:170892');
    expect(styleOf.artwork.artist).toMatchObject({
      name: 'Hunhar II',
      attributionType: 'follower',
      attributionQualifier: 'style of',
    });
    expect(attributed.artwork.id).toBe('cleveland:170784');
    expect(attributed.artwork.artist).toMatchObject({
      name: 'Abd al-Samad',
      attributionType: 'attributed',
      attributionQualifier: 'attributed to',
    });
  });

  it('reads "assisted by" as naming a maker', () => {
    const result = clevelandFetcher.normalize(withQualifier('assisted by'));
    if (result.status !== 'accepted') throw new Error('expected accepted');
    expect(result.artwork.artist.attributionType).toBe('named');
    expect(result.artwork.artist.attributionQualifier).toBe('assisted by');
  });

  it('reads "and" beside an unqualified lead maker as named (live record 124702, Ives and Currier)', () => {
    const result = clevelandFetcher.normalize(fixture('cleveland-accepted-and-partner.json'));
    if (result.status !== 'accepted') throw new Error('expected accepted');
    expect(result.artwork.artist).toMatchObject({
      name: 'James Merritt Ives',
      attributionType: 'named',
      attributionQualifier: 'and',
    });
  });

  it('carries the lead maker\'s qualifier over to a maker joined by "and"', () => {
    const cases: Array<[string, string]> = [
      ['attributed to', 'attributed'],
      ['possibly by', 'attributed'],
      ['workshop of', 'workshop'],
      ['style of', 'follower'],
      ['after', 'after'],
      ['firm of', 'named'],
    ];
    for (const [lead, type] of cases) {
      const raw = structuredClone(fixture('cleveland-accepted-and-partner.json')) as {
        data: { creators: Array<Record<string, unknown>> };
      };
      // A second joined maker between the two must not hide the lead.
      raw.data.creators.splice(1, 0, { ...raw.data.creators[0], qualifier: 'And' });
      raw.data.creators[2].qualifier = lead;
      const result = clevelandFetcher.normalize(raw);
      if (result.status !== 'accepted') throw new Error('expected accepted');
      expect(result.artwork.artist.attributionType, lead).toBe(type);
      expect(result.artwork.artist.attributionQualifier, lead).toBe('and');
    }
  });

  it('reads "and" with no other maker, or beside a malformed entry, as named without throwing', () => {
    for (const rest of [[], [null], ['text']]) {
      const raw = structuredClone(fixture('cleveland-accepted-and-partner.json')) as {
        data: { creators: unknown[] };
      };
      raw.data.creators = [raw.data.creators[0], ...rest];
      const result = clevelandFetcher.normalize(raw);
      if (result.status !== 'accepted') throw new Error('expected accepted');
      expect(result.artwork.artist.attributionType).toBe('named');
    }
  });

  it('does not read "after" in a maker\'s dates as a copy after that maker (live record 135595)', () => {
    const cases: Array<[string | null, string, string]> = [
      [null, 'Zhang Wo (Chinese, active c.1336–after 1364)', 'named'],
      ['and', 'Charles Louis Lesaint (French, 1795–after 1843)', 'named'],
      [null, 'After Zhang Wo (Chinese, active c.1336–1364)', 'after'],
      [null, 'Workshop of Jian Guzhai', 'workshop'],
      [null, 'Unknown (American)', 'anonymous'],
    ];
    for (const [qualifier, description, type] of cases) {
      const raw = withQualifier(qualifier) as { data: { creators: Array<Record<string, unknown>> } };
      raw.data.creators[0].description = description;
      const result = clevelandFetcher.normalize(raw);
      if (result.status !== 'accepted') throw new Error('expected accepted');
      expect(result.artwork.artist.attributionType, description).toBe(type);
    }
  });

  it('falls back to the description when no qualifier is published', () => {
    for (const q of [null, '']) {
      const result = clevelandFetcher.normalize(withQualifier(q as string | null));
      expect(result.status).toBe('accepted');
      if (result.status !== 'accepted') continue;
      expect(result.artwork.artist.attributionType).toBe('named');
    }
  });
});

describe('Cleveland verbatim qualifier and one-sided lifespans', () => {
  it('carries the museum\'s own qualifier verbatim in artist.attributionQualifier', () => {
    const possibly = clevelandFetcher.normalize(fixture('cleveland-accepted-possibly-by.json'));
    const attributed = clevelandFetcher.normalize(fixture('cleveland-accepted-attributed-to.json'));
    if (possibly.status !== 'accepted' || attributed.status !== 'accepted') throw new Error('expected accepted');
    expect(possibly.artwork.artist.attributionQualifier).toBe('possibly by');
    expect(attributed.artwork.artist.attributionQualifier).toBe('attributed to');
  });

  it('omits attributionQualifier when the museum publishes none', () => {
    const result = clevelandFetcher.normalize(fixture('cleveland-accepted.json'));
    if (result.status !== 'accepted') throw new Error('expected accepted');
    expect('attributionQualifier' in result.artwork.artist).toBe(false);
  });

  it('dates an institution by its founding, not by a death year (live record 130169)', () => {
    // The museum describes Gobelins Manufactory as "est. 1662" and also gives it a death_year of 1799.
    // The manufactory still operates, so "d. 1799" would tell a reader it closed.
    const result = clevelandFetcher.normalize(fixture('cleveland-accepted-possibly-by.json'));
    if (result.status !== 'accepted') throw new Error('expected accepted');
    expect(result.artwork.artist.lifespan).toBe('est. 1662');
    expect(result.artwork.artist.nationality).toBe('France');
  });

  it('reads the founding year only from the museum\'s own "est." marker, ignoring any birth or death year', () => {
    const raw = structuredClone(fixture('cleveland-accepted-possibly-by.json')) as {
      data: { creators: Array<Record<string, unknown>> };
    };
    raw.data.creators[0].birth_year = '1662';
    raw.data.creators[0].death_year = '1799';
    const both = clevelandFetcher.normalize(raw);
    if (both.status !== 'accepted') throw new Error('expected accepted');
    expect(both.artwork.artist.lifespan).toBe('est. 1662');
  });

  it('marks a lifespan with only a death year as "d." rather than printing a bare year', () => {
    // The same record, described as a person (no "est." marker), keeps the death-year rendering.
    const raw = structuredClone(fixture('cleveland-accepted-possibly-by.json')) as {
      data: { creators: Array<Record<string, unknown>> };
    };
    raw.data.creators[0].description = 'Jean Dupont (French, died 1799)';
    const result = clevelandFetcher.normalize(raw);
    if (result.status !== 'accepted') throw new Error('expected accepted');
    expect(result.artwork.artist.lifespan).toBe('d. 1799');
  });

  it('does not read "est." inside a name, or a non-year after "est.", as a founding date', () => {
    const raw = structuredClone(fixture('cleveland-accepted-possibly-by.json')) as {
      data: { creators: Array<Record<string, unknown>> };
    };
    raw.data.creators[0].description = 'Forest Workshop (English, est. unknown)';
    const result = clevelandFetcher.normalize(raw);
    if (result.status !== 'accepted') throw new Error('expected accepted');
    expect(result.artwork.artist.lifespan).toBe('d. 1799');
  });

  it('marks a lifespan with only a birth year as "b.", and keeps a full range as it was', () => {
    const raw = structuredClone(fixture('cleveland-accepted-attributed-to.json')) as {
      data: { creators: Array<Record<string, unknown>> };
    };
    const full = clevelandFetcher.normalize(raw);
    if (full.status !== 'accepted') throw new Error('expected accepted');
    expect(full.artwork.artist.lifespan).toBe('1410–1476');
    raw.data.creators[0].death_year = null;
    const birthOnly = clevelandFetcher.normalize(raw);
    if (birthOnly.status !== 'accepted') throw new Error('expected accepted');
    expect(birthOnly.artwork.artist.lifespan).toBe('b. 1410');
    raw.data.creators[0].birth_year = null;
    const neither = clevelandFetcher.normalize(raw);
    if (neither.status !== 'accepted') throw new Error('expected accepted');
    expect(neither.artwork.artist.lifespan).toBeUndefined();
  });

  function lifespanFor(description: string, birth: string | null, death: string | null): string | undefined {
    const raw = structuredClone(fixture('cleveland-accepted-attributed-to.json')) as {
      data: { creators: Array<Record<string, unknown>> };
    };
    Object.assign(raw.data.creators[0], { description, birth_year: birth, death_year: death });
    const result = clevelandFetcher.normalize(raw);
    if (result.status !== 'accepted') throw new Error('expected accepted');
    return result.artwork.artist.lifespan;
  }

  // Every caption and pair of years in the tables below is published by the museum, except where marked.
  it('never prints a founding year as a birth, however the museum words it', () => {
    const cases: Array<[string, string | null, string | null, string]> = [
      ['Meissen Porcelain Factory (German, est. c. 1710)', '1710', null, 'est. c. 1710'],
      ['Rookwood Pottery Company (American, established 1880)', '1880', null, 'est. 1880'],
      ['Kornilov Brothers (Russian, established 1835)', '1835', '1917', 'est. 1835'],
      ['Nymphenburg Porcelain Factory (German, founded 1747)', null, null, 'est. 1747'],
      ['KPM (Königliche Porzellan-Manufaktur) (German, Berlin, est. 1763)', null, null, 'est. 1763'],
    ];
    for (const [description, birth, death, expected] of cases) {
      expect(lifespanFor(description, birth, death), description).toBe(expected);
    }
  });

  it('does not print the start or end of a working period as a birth or death', () => {
    const cases: Array<[string, string | null, string | null]> = [
      ['Guillaume Le Rouge (French, Paris, active 1493–1517)', null, '1517'],
      ['Basavana (Indian, active c. 1560–1600)', null, '1600'],
      ['Master of the Geneva Latini (French, active Rouen, 1460–80)', null, '1480'],
      ['Boucicaut Master (French, Paris, active about 1410–25)', null, '1425'],
      ['Sceaux Factory (French, active 1748–66)', '1748', '1766'],
      ['Mir Sayyid Ali (Persian, active in Iran 1540s–50, active in India 1555–1580)', '1555', '1580'],
      // Not published: a start-only case, and a BCE one.
      ['A Painter (French, active 1493–1517)', '1493', null],
      ['A Painter (Greek, Attic, active c. 505–460 BC)', null, '-460'],
    ];
    for (const [description, birth, death] of cases) {
      expect(lifespanFor(description, birth, death), description).toBeUndefined();
    }
  });

  it('does not print a year estimated from a vague working period as a birth or death', () => {
    const cases: Array<[string, string | null, string | null]> = [
      ['Master of the E-Series Tarocchi (Italian, active 1460s)', null, '1499'],
      ['Muhammad Rizavi Hindi (Indian, active mid-1700s)', null, '1799'],
      ['Luo Zhichuan (Chinese, active 1280s–1320s)', null, '1330'],
      ['Judō (Japanese, active 16th century)', null, '1599'],
      ['Shikibu Terutada (Japanese, active mid-1500s)', null, '1575'],
      ['Yao Tingmei (Chinese, active mid-1300s)', '1300', '1375'],
      ['Puming (Xuechuang) (Chinese, active before 1274–after 1329)', null, '1329'],
      ['Li You (Chinese, active c. 1145)', '1100', '1199'],
      ['Premier Engraver (Italian, active about 1500)', '1490', '1510'],
      ['Yuan Yao (Chinese, active mid-1700s)', '1700', '1800'],
      // Specific years, but 120 years apart: not a life.
      ['Basawan (Indian, active mid-1500s)', '1516', '1636'],
    ];
    for (const [description, birth, death] of cases) {
      expect(lifespanFor(description, birth, death), description).toBeUndefined();
    }
  });

  it('keeps a birth or death year the museum gives beside a working period', () => {
    const cases: Array<[string, string | null, string | null, string]> = [
      ['Katsukawa Shunzan (Japanese, active c. 1782–98)', null, '1841', 'd. 1841'],
      ['Gil de Siloé (Spanish, active c. 1475–1505)', null, '1501', 'd. 1501'],
      ['Master of the Die (Italian, active about 1530–60)', '1512', null, 'b. 1512'],
      ['Pu Zhongqian (Chinese, active 1600s)', '1582', null, 'b. 1582'],
      // A specific year beside a vague period can be a real one, so it stays, with its pair.
      ['Zhang Wo (Chinese, active c.1336–after 1364)', null, '1369', 'd. 1369'],
      // Not published: a specific year keeps a round one beside it, but not one the caption prints as activity.
      ['A Painter (Italian, active 1460s)', '1433', '1480', '1433–1480'],
      ['A Painter (Italian, active 1460s)', '1433', '1533', '1433–1533'],
      ['A Painter (Italian, active 1460s–1493)', '1441', '1493', 'b. 1441'],
      // Not published: a round year in another century than the work is not an estimate from it.
      ['A Painter (Italian, active 1760s)', null, '1820', 'd. 1820'],
      ['Arthur A. Taylor (French, active 1850–d. 1873)', null, '1873', 'd. 1873'],
      ['Cornelis Jansz van der Burch (Dutch, active in Delft, d. 1615)', null, '1615', 'd. 1615'],
      ['Chokha (Indian, active c. 1799–1824)', '1770', '1830', '1770–1830'],
      // Not published: only the end of the range is the end of activity.
      ['A Painter (French, active 1493–1517)', '1470', '1517', 'b. 1470'],
    ];
    for (const [description, birth, death, expected] of cases) {
      expect(lifespanFor(description, birth, death), description).toBe(expected);
    }
  });

  it('keeps life dates that stand beside a place of activity', () => {
    const cases: Array<[string, string, string, string]> = [
      ['Hans Holbein the Younger (German, active England and Switzerland, 1497/98–1543)', '1497', '1543', '1497–1543'],
      ['Giambologna (Flemish, active Italy, 1529–1608)', '1529', '1608', '1529–1608'],
      ['Johann Christian Neuber (German, 1736–1808; active Dresden 1762-c.1800)', '1736', '1808', '1736–1808'],
      ['Jean Geiser (Swiss, 1848–1923, active in Algeria)', '1848', '1923', '1848–1923'],
    ];
    for (const [description, birth, death, expected] of cases) {
      expect(lifespanFor(description, birth, death), description).toBe(expected);
    }
  });
});
