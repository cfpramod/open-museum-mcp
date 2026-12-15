/**
 * Rijksmuseum DIRECT — the new keyless Data Services (Linked-Art JSON-LD) +
 * Micrio IIIF 3.0. Replaces the Europeana-mediated Rijks path (direct = far
 * richer metadata + authoritative per-object rights + true print pixels).
 *
 * The legacy key-based api.rijksmuseum.nl shut down 5 Jan 2026; this fetcher is
 * keyless. Per-object rights are judged by the shared commercial-POD gate
 * (CC0/PDM/CC-BY/CC-BY-SA only) and the image is gated to >=3000px long edge via
 * the IIIF info.json — exactly the foundation this drive builds.
 *
 * Reaching the image is a deref chain (recorded live):
 *   object (HumanMadeObject) -> shows[0] VisualItem -> digitally_shown_by[0]
 *   DigitalObject -> access_point[0] = a ready IIIF /full/max URL on iiif.micr.io.
 * The VisualItem carries the IMAGE rights (the asset we actually sell), so that
 * is what the rights gate judges.
 */
import { cleanArtistName, detectAttributionType, normalizeRegion } from '../mappings.js';
import { normalizeMedium } from '../medium.js';
import { isRightsUri, validateCommercialRights } from '../rights/commercialRights.js';
import { fetchInfoJson, meetsPrintResolution } from '../iiif/client.js';
import type { Artwork, ValidationResult } from '../types.js';
import {
  accepted,
  derivePeriodFromYears,
  httpGet,
  pickMaxResolution,
  rejectFor,
} from './helpers.js';
import { DIMENSIONS_MAX, SHORT_TEXT_MAX, buildCreditLine, optionalText, sanitizeArtistName, sanitizeText, sanitizeTitle } from './sanitize.js';
import type { Fetcher, SearchOptions } from './types.js';

const ID_RESOLVER = 'https://id.rijksmuseum.nl';
const SEARCH_API = 'https://data.rijksmuseum.nl/search/collection';
const RIGHTS_SOURCE = 'rijksmuseum.linkedart.visualitem.subject_to';
const PRINT_FLOOR_PX = 3000;

// Getty AAT classifiers used by the Rijks Linked-Art records.
const AAT_PRIMARY_TITLE = '300404670';
const AAT_LANG_EN = '300388277';
const AAT_DIMENSION_STATEMENT = '300435430';
// "Acknowledgments": where the Rijksmuseum publishes its credit line
// ("Purchased with the support of the Vereniging Rembrandt").
const AAT_ACKNOWLEDGMENTS = '300026687';

const reject = (id: string, reason: string, rawSnapshot: unknown): ValidationResult =>
  rejectFor('rijksmuseum', id, reason, rawSnapshot);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** `https://id.rijksmuseum.nl/200108369` -> `rijksmuseum:200108369`. */
function idFromUri(uri: string): string | null {
  const m = uri.match(/\/(\d+)(?:\/)?$/);
  return m ? `rijksmuseum:${m[1]}` : null;
}

function classifierIds(node: Record<string, unknown>): string[] {
  return arr(node.classified_as)
    .filter(isObj)
    .map((c) => str(c.id))
    .filter(Boolean);
}

function hasAat(node: Record<string, unknown>, aat: string): boolean {
  return classifierIds(node).some((id) => id.endsWith(`/aat/${aat}`));
}

/**
 * Pick the primary name (AAT 300404670), preferring the English-language Name:
 * an object's title, or a person record's display name.
 */
function pickPrimaryName(entity: Record<string, unknown>): string {
  const names = arr(entity.identified_by).filter(isObj);
  const primaries = names.filter((n) => classifierIds(n).some((id) => id.includes(AAT_PRIMARY_TITLE)));
  const pool = primaries.length ? primaries : names;
  const english = pool.find((n) =>
    arr(n.language)
      .filter(isObj)
      .some((l) => str(l.id).includes(AAT_LANG_EN)),
  );
  return str((english ?? pool[0])?.content);
}

/**
 * Content of the `referred_to_by` statement classified as `aat`, preferring the
 * English-language one, as {@link pickPrimaryName} does. Undefined when none exists.
 */
function pickStatement(object: Record<string, unknown>, aat: string): string | undefined {
  const pool = arr(object.referred_to_by)
    .filter(isObj)
    .filter((n) => classifierIds(n).some((id) => id.includes(aat)) && str(n.content).length > 0);
  const english = pool.find((n) =>
    arr(n.language)
      .filter(isObj)
      .some((l) => str(l.id).includes(AAT_LANG_EN)),
  );
  const chosen = english ?? pool[0];
  return chosen ? str(chosen.content) : undefined;
}

/** An actor's inline display name, preferring the English notation. */
function notationName(actor: Record<string, unknown>): string {
  const notations = arr(actor.notation).filter(isObj);
  const en = notations.find((n) => str(n['@language']) === 'en');
  return str((en ?? notations[0])?.['@value']);
}

// Attribution qualifiers on an AttributeAssignment of `carried_out_by`, mapped to
// the wording the museum puts before the name. Rijks also uses 300435722
// ("possibly", a weaker attribution than "attributed to") and no qualifier at
// all (shown as "mentioned on object": the name is inscribed on the object, which
// does not make that person its maker). No attribution type says either without
// claiming more than the museum does, so both stay out of the credit.
const ATTRIBUTION_QUALIFIERS = new Map<string, string>([['300404269', 'attributed to']]);

// The short credit text a production part carries when the museum credits it
// (AAT 300435417, "abstract note": "attributed to Adriaen Matham"). Role parts
// such as "after own design by" carry none and are not in the museum's credit line.
const AAT_CREDIT_TEXT = '300435417';

// Person records fetched per object. No record in a live sample of 376 needed
// more than one; the cap bounds what an upstream record can make us fetch.
const PERSON_FETCH_CAP = 6;
const PERSON_TIMEOUT_MS = 10_000;

/** A person reference we may dereference: only the museum's own numeric ids. */
const PERSON_URI = /^https:\/\/id\.rijksmuseum\.nl\/\d+$/;

type Maker = { direct: true; uri: string; name: string } | { direct: false; qualifier: string; uri: string; name: string };

/**
 * The makers of produced_by(.part[]), in the museum's order: actors who
 * carried_out_by directly, and actors attributed by a mapped qualifier
 * (produced_by.part[].assigned_by[], which names them by a bare reference) on a
 * part the museum credits.
 */
function pickMakers(object: Record<string, unknown>): Maker[] {
  const produced = isObj(object.produced_by) ? object.produced_by : undefined;
  if (!produced) return [];
  const makers: Maker[] = [];
  for (const carrier of [produced, ...arr(produced.part).filter(isObj)]) {
    for (const actor of arr(carrier.carried_out_by).filter(isObj)) {
      makers.push({ direct: true, uri: str(actor.id), name: notationName(actor) });
    }
    const credited = arr(carrier.referred_to_by).filter(isObj).some((r) => hasAat(r, AAT_CREDIT_TEXT));
    if (!credited) continue;
    for (const assignment of arr(carrier.assigned_by).filter(isObj)) {
      if (str(assignment.assigned_property) !== 'carried_out_by') continue;
      const qualifier = [...ATTRIBUTION_QUALIFIERS].find(([aat]) => hasAat(assignment, aat))?.[1];
      if (!qualifier) continue;
      for (const actor of arr(assignment.assigned).filter(isObj)) {
        makers.push({ direct: false, qualifier, uri: str(actor.id), name: notationName(actor) });
      }
    }
  }
  return makers;
}

/** Attributed makers named only by reference, whose person record getRaw fetches. */
function unnamedAttributedUris(object: Record<string, unknown>): string[] {
  const makers = pickMakers(object);
  const directUris = new Set(makers.filter((m) => m.direct).map((m) => m.uri));
  const uris = makers.flatMap((m) => (!m.direct && !m.name && !directUris.has(m.uri) && PERSON_URI.test(m.uri) ? [m.uri] : []));
  return [...new Set(uris)];
}

/**
 * The name of a person record, or '' where the museum has no name to give: a 404
 * or 410 (the museum no longer has the person), or a record that carries no name.
 * A timeout, network error, other status, unreadable body or a body that is not a
 * JSON object throws, since a temporary failure must not be cached as a credit
 * without that maker.
 */
async function fetchPersonName(uri: string): Promise<string> {
  try {
    const res = await httpGet(uri, {
      headers: { Accept: 'application/ld+json' },
      signal: AbortSignal.timeout(PERSON_TIMEOUT_MS),
      redirect: 'error',
    });
    if (res.status === 404 || res.status === 410) return '';
    if (!res.ok) throw new Error(`status ${res.status}`);
    const person: unknown = await res.json();
    if (!isObj(person) || Array.isArray(person)) throw new Error('body is not a JSON object');
    return pickPrimaryName(person);
  } catch (err) {
    throw new Error(`Rijksmuseum person fetch failed for ${uri}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

type Credit = { name: string; attributed: boolean };

/**
 * Credit names in the museum's order, an attributed one carrying its qualifier.
 * A person the museum also credits directly, in another role, is credited once
 * by the bare name, as the museum's own page does.
 */
function pickCreators(object: Record<string, unknown>, personNames: ReadonlyMap<string, string>): Credit[] {
  const makers = pickMakers(object);
  const direct = makers.filter((m) => m.direct);
  const directUris = new Set(direct.map((m) => m.uri).filter(Boolean));
  const directNames = new Set(direct.map((m) => m.name).filter(Boolean));
  const credits: Credit[] = [];
  for (const maker of makers) {
    let name = maker.name;
    if (!maker.direct) {
      const resolved = name || personNames.get(maker.uri) || '';
      if (directUris.has(maker.uri) || directNames.has(resolved)) continue;
      name = resolved ? `${maker.qualifier} ${resolved}` : '';
    }
    if (name && !credits.some((c) => c.name === name)) credits.push({ name, attributed: !maker.direct });
  }
  return credits;
}

/**
 * The work's attribution type. Attributed only when every maker credited by
 * name is attributed; beside a maker credited directly, the work is typed by
 * that maker and each attributed name keeps its qualifier in the credit text.
 */
function creditType(credits: Credit[]): Artwork['artist']['attributionType'] {
  const direct = credits.filter((c) => !c.attributed).map((c) => c.name);
  const directType = detectAttributionType(direct.join(', '));
  if (credits.some((c) => c.attributed) && directType === 'anonymous') return 'attributed';
  return directType;
}

/** Person names getRaw resolved, as `[{ id, name }]` in the bundle. */
function personNamesOf(raw: Record<string, unknown>): Map<string, string> {
  const names = new Map<string, string>();
  for (const p of arr(raw.persons).filter(isObj)) {
    const id = str(p.id);
    const name = str(p.name);
    if (PERSON_URI.test(id) && name) names.set(id, name);
  }
  return names;
}

/**
 * Year bounds from produced_by.timespan ISO begin/end. A record may carry several
 * timespans (a later state or edition); the museum displays the first.
 */
function pickYears(object: Record<string, unknown>): { yearStart: number | null; yearEnd: number | null; display: string } {
  const produced = isObj(object.produced_by) ? object.produced_by : undefined;
  const timespan = produced?.timespan;
  const ts = Array.isArray(timespan) ? timespan.find(isObj) : isObj(timespan) ? timespan : undefined;
  const year = (iso: unknown): number | null => {
    const m = str(iso).match(/^(-?\d{1,4})-/);
    return m ? parseInt(m[1], 10) : null;
  };
  const yearStart = ts ? year(ts.begin_of_the_begin) : null;
  const yearEnd = ts ? year(ts.end_of_the_end) : null;
  // display string: prefer the English-language label, else any.
  let display = '';
  if (ts) {
    const labels = arr(ts.identified_by).filter(isObj);
    const en = labels.find((l) =>
      arr(l.language)
        .filter(isObj)
        .some((x) => str(x.id).includes(AAT_LANG_EN)),
    );
    display = str((en ?? labels[0])?.content);
  }
  return { yearStart, yearEnd, display };
}

/** The image (VisualItem) rights URI: subject_to[] -> Right -> classified_as[] -> CC/RS URI. */
function pickImageRights(visualItem: Record<string, unknown> | undefined): string | null {
  if (!visualItem) return null;
  for (const right of arr(visualItem.subject_to).filter(isObj)) {
    for (const id of classifierIds(right)) {
      // Exact-hostname match (not substring) — the gate then judges the URI.
      if (isRightsUri(id)) return id;
    }
  }
  return null;
}

/** First production-place reference URI from produced_by (or its parts). */
function pickPlaceRef(object: Record<string, unknown>): string {
  const produced = isObj(object.produced_by) ? object.produced_by : undefined;
  if (!produced) return '';
  for (const node of [produced, ...arr(produced.part).filter(isObj)]) {
    for (const p of arr((node as Record<string, unknown>).took_place_at).filter(isObj)) {
      const uri = str(p.id);
      if (uri) return uri;
    }
  }
  return '';
}

/** Primary name of a dereferenced Linked-Art Place. */
function placeName(placeLd: unknown): string {
  if (!isObj(placeLd)) return '';
  const named = arr(placeLd.identified_by).filter(isObj).map((n) => str(n.content)).filter(Boolean);
  return named[0] ?? str(placeLd._label);
}

// Rijks records production place as a CITY (Jingdezhen, Amsterdam, Java), not a
// country/culture, so `normalizeRegion` — built for countries/demonyms — misses
// most of them. This compact gazetteer maps the common Rijks places to a canonical
// region; `normalizeRegion` is tried first (catches "China"/"Japan"/… directly),
// this fills the city gap. (SE-Asia/Java also resolve once the region-map PR lands;
// mapped here too so it works on `main` today.)
const RIJKS_PLACE_REGION: Record<string, string> = {
  amsterdam: 'netherlands', haarlem: 'netherlands', delft: 'netherlands', utrecht: 'netherlands',
  leiden: 'netherlands', rotterdam: 'netherlands', 'the hague': 'netherlands', 'den haag': 'netherlands',
  dordrecht: 'netherlands', deventer: 'netherlands', middelburg: 'netherlands',
  jingdezhen: 'china', canton: 'china', guangzhou: 'china', dehua: 'china', nanjing: 'china',
  arita: 'japan', kyoto: 'japan', edo: 'japan', nagasaki: 'japan', tokyo: 'japan',
  java: 'southeast asia', batavia: 'southeast asia', bali: 'southeast asia', sumatra: 'southeast asia',
  isfahan: 'iran', tabriz: 'iran', kashan: 'iran', iznik: 'islamic', istanbul: 'islamic',
};

/** Resolve a region from a Rijks production-place name (normalizeRegion, then the city map). */
function regionFromPlace(name: string): string | null {
  if (!name) return null;
  return normalizeRegion(name) ?? RIJKS_PLACE_REGION[name.trim().toLowerCase()] ?? null;
}

/** Object-type label -> medium category (e.g. "painting"). */
function pickMedium(object: Record<string, unknown>): string {
  return arr(object.classified_as)
    .filter(isObj)
    .map((c) => str(c._label))
    .filter(Boolean)
    .join(' ');
}

async function fetchLd(url: string): Promise<unknown> {
  const res = await httpGet(url, { headers: { Accept: 'application/ld+json' } });
  if (!res.ok) throw new Error(`Rijksmuseum fetch failed (${res.status}) for ${url}`);
  return res.json();
}

export const rijksmuseumFetcher: Fetcher = {
  code: 'rijksmuseum',
  name: 'Rijksmuseum',

  async search(query: string, limit: number, options: SearchOptions = {}): Promise<string[]> {
    // The Data Services search is FACETED (no full-text `q`), and facets are
    // ANDed within one request — so a single `title` query misses originals
    // whose title doesn't contain the artist name (searching "Vermeer" on title
    // returns reproductions OF Vermeer, not his paintings). Query `creator` and
    // `title` independently and merge (creator first — artist-name queries are
    // the common case and the more precise match), de-duped, sliced to `limit`.
    const facetQuery = async (facet: 'creator' | 'title'): Promise<string[]> => {
      const url = new URL(SEARCH_API);
      url.searchParams.set(facet, query);
      if (options.hasImage !== false) url.searchParams.set('imageAvailable', 'true');
      const res = await httpGet(url, { headers: { Accept: 'application/ld+json' }, signal: options.signal });
      if (!res.ok) throw new Error(`Rijksmuseum search failed (${facet}): ${res.status}`);
      const json = (await res.json()) as { orderedItems?: Array<{ id?: unknown }> };
      return arr(json.orderedItems)
        .filter(isObj)
        .map((it) => idFromUri(str(it.id)))
        .filter((s): s is string => s !== null);
    };

    const [byCreator, byTitle] = await Promise.all([facetQuery('creator'), facetQuery('title')]);
    const seen = new Set<string>();
    const merged: string[] = [];
    for (const id of [...byCreator, ...byTitle]) {
      if (seen.has(id)) continue;
      seen.add(id);
      merged.push(id);
      if (merged.length >= limit) break;
    }
    return merged;
  },

  async getRaw(id: string): Promise<unknown> {
    const numeric = id.replace(/^rijksmuseum:/, '');
    const object = await fetchLd(`${ID_RESOLVER}/${numeric}`);
    let visualItem: Record<string, unknown> | undefined;
    let image: { serviceBase: string; fullUrl: string; width?: number; height?: number } | undefined;

    const visualRef = isObj(object) ? str((arr(object.shows).filter(isObj)[0])?.id) : '';
    if (visualRef) {
      const vi = await fetchLd(visualRef);
      if (isObj(vi)) {
        visualItem = vi;
        const digitalRef = str((arr(vi.digitally_shown_by).filter(isObj)[0])?.id);
        if (digitalRef) {
          const digital = await fetchLd(digitalRef);
          const accessPoint = isObj(digital) ? str((arr(digital.access_point).filter(isObj)[0])?.id) : '';
          if (accessPoint) {
            const serviceBase = accessPoint.replace(/\/full\/(?:max|full)\/0\/default\.\w+$/, '');
            let width: number | undefined;
            let height: number | undefined;
            try {
              const info = await fetchInfoJson(serviceBase);
              width = info.width;
              height = info.height;
            } catch {
              /* dims unavailable — normalize will reject on the resolution gate */
            }
            image = { serviceBase, fullUrl: accessPoint, width, height };
          }
        }
      }
    }
    // Dereference the production-place reference (a bare {id,type} pointer) to its
    // name, so normalize can facet the region. One extra LD fetch, only when a
    // place is recorded (most Dutch works carry none); failures degrade to no place.
    let place = '';
    const placeRef = isObj(object) ? pickPlaceRef(object) : '';
    if (placeRef) {
      try {
        place = placeName(await fetchLd(placeRef));
      } catch {
        /* place unavailable — region simply stays null */
      }
    }
    // Dereference the attributed makers named only by reference, at most
    // PERSON_FETCH_CAP of them, all at once, so normalize can credit them by name.
    // A temporary failure (timeout, network error, other status, a body that is
    // not a JSON object) fails this fetch, so it is never cached. Three cases
    // leave a maker out of a credit that is cached: a person the museum no longer
    // has (404 or 410), a person record that carries no name, and makers past the cap.
    const uris = isObj(object) ? unnamedAttributedUris(object).slice(0, PERSON_FETCH_CAP) : [];
    const names = await Promise.all(uris.map(fetchPersonName));
    const persons = uris.flatMap((uri, i) => (names[i] ? [{ id: uri, name: names[i] }] : []));
    return { id, object, visualItem, image, place, persons };
  },

  normalize(raw: unknown): ValidationResult {
    if (!isObj(raw) || !isObj(raw.object)) {
      return reject('rijksmuseum:unknown', 'rijksmuseum: bundle missing the Linked-Art object', raw);
    }
    const id = str(raw.id) || 'rijksmuseum:unknown';
    const object = raw.object as Record<string, unknown>;
    const visualItem = isObj(raw.visualItem) ? (raw.visualItem as Record<string, unknown>) : undefined;
    const image = isObj(raw.image) ? (raw.image as Record<string, unknown>) : undefined;

    // Rights gate first (strict default deny) — judges the IMAGE rights.
    const rightsUri = pickImageRights(visualItem);
    const decision = validateCommercialRights(rightsUri, RIGHTS_SOURCE);
    if (!decision.accepted || !decision.license) {
      return reject(id, decision.reason, raw);
    }

    // Print-resolution gate: must resolve an image >= 3000px on the long edge.
    if (!image || !image.fullUrl) {
      return reject(id, 'rijksmuseum: no print-resolution image resolved', raw);
    }
    const width = typeof image.width === 'number' ? image.width : 0;
    const height = typeof image.height === 'number' ? image.height : 0;
    if (!meetsPrintResolution(width, height, PRINT_FLOOR_PX)) {
      return reject(
        id,
        `rijksmuseum: image ${width}x${height} below the print floor (${PRINT_FLOOR_PX}px long edge)`,
        raw,
      );
    }

    const title = sanitizeTitle(pickPrimaryName(object)) || '(Untitled)';
    const credits = pickCreators(object, personNamesOf(raw));
    const creators = credits.map((c) => c.name);
    const artistRaw = sanitizeArtistName(creators.join(', '));
    // A lone attributed maker reads as the bare name with attributionType
    // 'attributed'; beside other makers, each qualifier stays with its own name.
    const artistName = creators.length > 1 ? artistRaw : cleanArtistName(artistRaw);
    const { yearStart, yearEnd, display } = pickYears(object);
    const displayDate = sanitizeText(display, SHORT_TEXT_MAX) || parseAndFormat(yearStart, yearEnd);

    const artwork: Artwork = {
      id,
      museum: { code: 'rijksmuseum', name: 'Rijksmuseum', url: 'https://www.rijksmuseum.nl' },
      title,
      artist: {
        name: artistName || 'Unknown',
        nationality: undefined,
        lifespan: undefined,
        attributionType: creditType(credits),
      },
      displayDate,
      yearStart,
      yearEnd,
      medium: '',
      mediumCategory: normalizeMedium(pickMedium(object)),
      region: regionFromPlace(str(raw.place)),
      period: derivePeriodFromYears(yearStart, yearEnd),
      imageUrls: {
        full: str(image.fullUrl),
        thumbnail: undefined,
        width: width || undefined,
        height: height || undefined,
        // The IIIF `/full/max/` request already serves the source maximum, and
        // `width`/`height` come straight from info.json — so they ARE the true max.
        maxResolution: pickMaxResolution({ width: width || undefined, height: height || undefined }),
      },
      imageOpenAccess: decision.imageOpenAccess,
      metadataOpenAccess: decision.metadataOpenAccess,
      license: decision.license,
      source: {
        apiUrl: `${ID_RESOLVER}/${id.replace(/^rijksmuseum:/, '')}`,
        pageUrl: `https://www.rijksmuseum.nl/en/collection/${objectNumber(object)}`,
      },
      dimensions: optionalText(pickStatement(object, AAT_DIMENSION_STATEMENT), (s) => sanitizeText(s, DIMENSIONS_MAX)),
      creditLine: buildCreditLine('Rijksmuseum', pickStatement(object, AAT_ACKNOWLEDGMENTS), objectNumber(object)),
    };
    return accepted(artwork);
  },
};

/** Fallback display date when the timespan carries no label. */
function parseAndFormat(start: number | null, end: number | null): string {
  if (start === null && end === null) return '';
  if (start === end) return String(start);
  return `${start ?? ''}–${end ?? ''}`;
}

/** objectNumber (e.g. SK-A-2344) for the public page URL, when present. */
function objectNumber(object: Record<string, unknown>): string {
  for (const idn of arr(object.identified_by).filter(isObj)) {
    if (str(idn.type) === 'Identifier' || classifierIds(idn).some((c) => c.includes('300404626'))) {
      const c = str(idn.content);
      if (/^[A-Z]/.test(c)) return c;
    }
  }
  return '';
}
