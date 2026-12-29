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
import { fetchInfoJson, IiifHttpError, meetsPrintResolution } from '../iiif/client.js';
import type { Artwork, ValidationResult } from '../types.js';
import { derivePeriodFromYears, httpGet, pickMaxResolution, rejectFor } from './helpers.js';
import { ARTIST_NAME_MAX, TITLE_MAX, stripHtml } from './sanitize.js';
import type { Fetcher, SearchOptions } from './types.js';
import { ownValue } from '../ownValue.js';

const ID_RESOLVER = 'https://id.rijksmuseum.nl';
const SEARCH_API = 'https://data.rijksmuseum.nl/search/collection';
const RIGHTS_SOURCE = 'rijksmuseum.linkedart.visualitem.subject_to';
const PRINT_FLOOR_PX = 3000;

// Getty AAT classifiers used by the Rijks Linked-Art records.
const AAT_PRIMARY_TITLE = '300404670';
const AAT_LANG_EN = '300388277';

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
 * An actor's inline display name without markup, preferring the English notation. The
 * museum gives a list, or for some makers a single object.
 */
function notationName(actor: Record<string, unknown>): string {
  const notations = listOf(actor.notation).filter(isObj);
  const en = notations.find((n) => str(n['@language']) === 'en');
  return stripHtml(str((en ?? notations[0])?.['@value']));
}

// Attribution qualifiers on an AttributeAssignment of `carried_out_by`, mapped to
// the wording the museum puts before the name. Rijks also uses 300435722
// ("possibly", a weaker attribution than "attributed to"). No attribution type
// says that without claiming more than the museum does, so it stays out of the
// credit, and a role outside the credit line does not bring the plain name back.
const ATTRIBUTION_QUALIFIERS = new Map<string, string>([['300404269', 'attributed to']]);
const AAT_POSSIBLY = '300435722';

// The short credit text a production part carries when the museum credits it
// (AAT 300435417, "abstract note": "attributed to Adriaen Matham"). Role parts
// such as "after own design by" carry none and are not in the museum's credit line.
const AAT_CREDIT_TEXT = '300435417';

// How the credit text marks a name the museum knows only from the object itself.
// The name is written on the object, which does not make that person its maker,
// so the marker always stays on the name, in the museum's English wording. An
// assignment without a qualifier is not enough to go by: the museum also uses one
// for "(signed by artist)".
const MENTIONED = ' (mentioned on object)';
const MENTIONED_NL = ' (vermeld op object)';

// How it marks a name the artist signed. That person is the maker, so the credit is the plain name.
const SIGNED = ' (signed by artist)';
const SIGNED_NL = ' (eigenhandig gesigneerd)';

type AttributionType = Artwork['artist']['attributionType'];

// Qualifiers that credit someone near, or after, the artist they name. That artist did
// not make the work, so the credit is the museum's whole text, qualifier included. The
// text must open with the qualifier's own wording, or nobody is credited. The museum
// also writes "attributed to workshop of" and "after design by".
const RELATED_QUALIFIERS: { aat: string; type: AttributionType; wording: RegExp }[] = [
  { aat: '300404274', type: 'workshop', wording: /^(?:attributed to |toegeschreven aan )?(?:workshop of|atelier van) \S/ },
  { aat: '300404283', type: 'circle', wording: /^(?:attributed to |toegeschreven aan )?(?:circle of|omgeving van) \S/ },
  { aat: '300404282', type: 'follower', wording: /^(?:attributed to |toegeschreven aan )?(?:follower of|navolger van) \S/ },
  { aat: '300404288', type: 'follower', wording: /^(?:manner of|manier van) \S/ },
  { aat: '300404287', type: 'after', wording: /^(?:copy after|kopie naar) \S/ },
  { aat: '300404286', type: 'after', wording: /^(?:after|naar) \S/ },
];

// Person records fetched per object. No record in a live sample of 376 needed
// more than one; the cap bounds what an upstream record can make us fetch.
const PERSON_FETCH_CAP = 6;
const PERSON_TIMEOUT_MS = 10_000;

/** A person reference we may dereference: only the museum's own numeric ids. */
const PERSON_URI = /^https:\/\/id\.rijksmuseum\.nl\/\d+$/;

type Maker =
  | { kind: 'direct'; credited: boolean; uri: string; name: string }
  | { kind: 'attributed'; qualifier: string; uri: string; name: string }
  | { kind: 'mentioned'; uri: string; name: string }
  | { kind: 'related'; type: AttributionType; uri: string; name: string }
  | { kind: 'possibly'; uri: string; name: string };

/** A part's credit texts without markup, each once, in English where the museum has it. */
function creditLines(creditTexts: Record<string, unknown>[]): string[] {
  const inEnglish = (t: Record<string, unknown>) => arr(t.language).filter(isObj).some((l) => str(l.id).includes(AAT_LANG_EN));
  const english = creditTexts.filter(inEnglish);
  return [...new Set((english.length ? english : creditTexts).map((t) => stripHtml(str(t.content))))];
}

/** The names these credit lines give with one of the markers, without the marker. */
function markedNames(lines: string[], markers: string[]): string[] {
  const names = lines.map((line) => {
    const marker = markers.find((m) => line.endsWith(m));
    return marker ? line.slice(0, -marker.length).trim() : '';
  });
  return [...new Set(names.filter(Boolean))];
}

/**
 * The artists an assignment names as the source of a related credit: the influence
 * on the work itself, or on the group (a workshop, a circle) that made it.
 */
function relatedArtists(assignment: Record<string, unknown>): Record<string, unknown>[] {
  const assigned = arr(assignment.assigned).filter(isObj);
  if (str(assignment.assigned_property) === 'influenced_by') return assigned;
  return assigned.flatMap((group) => (isObj(group.formed_by) ? arr(group.formed_by.influenced_by).filter(isObj) : []));
}

/** The assignments of a part that carry a related qualifier, "possibly" or not. */
function relatedAssignments(carrier: Record<string, unknown>): Record<string, unknown>[] {
  return arr(carrier.assigned_by)
    .filter(isObj)
    .filter((a) => ['carried_out_by', 'influenced_by'].includes(str(a.assigned_property)))
    .filter((a) => RELATED_QUALIFIERS.some(({ aat }) => hasAat(a, aat)));
}

/**
 * The credits a part gives by a related qualifier, each the museum's whole text, in the
 * museum's order. A qualifier the part also gives as "possibly" credits nobody, since the
 * texts do not say which assignment is in doubt. The artists those qualifiers name
 * follow. None of them made the work, whichever text is theirs, so they are listed as
 * "possibly": a role outside the credit line credits none.
 */
function relatedMakers(carrier: Record<string, unknown>, lines: string[]): Maker[] {
  const assignments = relatedAssignments(carrier);
  const stated = RELATED_QUALIFIERS.filter(({ aat }) => {
    const own = assignments.filter((a) => hasAat(a, aat));
    return own.some((a) => relatedArtists(a).length > 0) && !own.some((a) => hasAat(a, AAT_POSSIBLY));
  });
  const credits = lines.flatMap((name) => {
    const qualifier = stated.find(({ wording }) => wording.test(name));
    return qualifier ? [{ kind: 'related' as const, type: qualifier.type, uri: '', name }] : [];
  });
  const artists = assignments.flatMap(relatedArtists);
  return [...credits, ...artists.map((a) => ({ kind: 'possibly' as const, uri: str(a.id), name: notationName(a) }))];
}

/**
 * The makers of produced_by(.part[]), in the museum's order: actors who
 * carried_out_by directly, and, on a part the museum credits, actors attributed
 * by a mapped qualifier (produced_by.part[].assigned_by[], which names them by a
 * bare reference) or assigned without one and credited as "mentioned on object",
 * and credits to someone near or after an artist ("workshop of", "copy after").
 * Those assigned as "possibly", and the artists of such a workshop or copy, are
 * listed too, but never credited.
 */
function pickMakers(object: Record<string, unknown>): Maker[] {
  const produced = isObj(object.produced_by) ? object.produced_by : undefined;
  if (!produced) return [];
  const makers: Maker[] = [];
  for (const carrier of [produced, ...arr(produced.part).filter(isObj)]) {
    const creditTexts = arr(carrier.referred_to_by).filter(isObj).filter((r) => hasAat(r, AAT_CREDIT_TEXT));
    const credited = creditTexts.length > 0;
    for (const actor of arr(carrier.carried_out_by).filter(isObj)) {
      makers.push({ kind: 'direct', credited, uri: str(actor.id), name: notationName(actor) });
    }
    if (!credited) continue;
    const lines = creditLines(creditTexts);
    const related = relatedMakers(carrier, lines);
    makers.push(...related);
    const unqualified: Record<string, unknown>[] = [];
    for (const assignment of arr(carrier.assigned_by).filter(isObj)) {
      if (str(assignment.assigned_property) !== 'carried_out_by') continue;
      const qualifier = [...ATTRIBUTION_QUALIFIERS].find(([aat]) => hasAat(assignment, aat))?.[1];
      const actors = arr(assignment.assigned).filter(isObj);
      if (!qualifier) {
        if (classifierIds(assignment).length === 0) unqualified.push(...actors);
        if (hasAat(assignment, AAT_POSSIBLY)) {
          for (const actor of actors) makers.push({ kind: 'possibly', uri: str(actor.id), name: notationName(actor) });
        }
        continue;
      }
      for (const actor of actors) {
        makers.push({ kind: 'attributed', qualifier, uri: str(actor.id), name: notationName(actor) });
      }
    }
    if (unqualified.length === 0) continue;
    // A wording that belongs to a qualifier of this part is never a name on the object, credited or in doubt.
    const wordings = RELATED_QUALIFIERS.filter(({ aat }) => relatedAssignments(carrier).some((a) => hasAat(a, aat)));
    const ownLines = lines.filter((line) => !wordings.some(({ wording }) => wording.test(line)));
    const names = markedNames(ownLines, [MENTIONED, MENTIONED_NL]);
    // The text names the person; the reference is only known to be theirs when both are single.
    const uri = names.length === 1 && unqualified.length === 1 ? str(unqualified[0].id) : '';
    for (const name of names) makers.push({ kind: 'mentioned', uri, name });
  }
  return makers;
}

/** Attributed makers named only by reference, whose person record getRaw fetches. */
function unnamedAttributedUris(object: Record<string, unknown>): string[] {
  const makers = pickMakers(object);
  const directUris = new Set(makers.filter((m) => m.kind === 'direct').map((m) => m.uri));
  const uris = makers.flatMap((m) => (m.kind === 'attributed' && !m.name && !directUris.has(m.uri) && PERSON_URI.test(m.uri) ? [m.uri] : []));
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

/** A Linked Art field as a list: it may be absent, one value or several. */
const listOf = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]);

// What one person's name looks like in the museum's credit texts: capitalised words, with
// particles only before one of them, then additions such as "(I)" or "jr.". The museum writes
// qualifiers in lower case ("studio of", "manner of"), so a wording not listed anywhere
// fails here by itself, as do a list of names, a second marker and a doubt.
const NAME_WORD = "(?:[dl]['’]|['’]s-)?\\p{Lu}[\\p{L}\\p{M}.'’-]*";
const NAME_PARTICLE =
  "(?:van|de|den|der|des|het|'t|’t|'s|’s|te|ten|ter|tot|op|in|met|von|vom|zu|zur|zum|af|av|da|dal|dalla|del|della|di|do|dos|du|la|le|el)";
const NAME_ADDITION = `(?:jr\\.?|sr\\.?|the (?:Elder|Younger)|\\([IVX]+\\)|\\(le (?:vieux|jeune)\\)|\\((?:${NAME_PARTICLE} )+${NAME_WORD}\\))`;
const ONE_NAME = new RegExp(`^${NAME_WORD}(?: (?:${NAME_PARTICLE} )*${NAME_WORD})*(?: ${NAME_ADDITION})*$`, 'u');
// Dutch wordings that would look like a name if written with a capital ("Atelier van Gerrit
// Dou"); detectAttributionType knows the English ones.
const DUTCH_QUALIFIER =
  /^(?:atelier van|werkplaats van|kring van|omgeving van|navolger van|manier van|trant van|naar|mogelijk|waarschijnlijk|onbekend|anoniem)\b/i;

/** The one name in a credit text that is a name and the signature marker and nothing else, or ''. */
function signedName(text: string): string {
  const name = markedNames([text], [SIGNED, SIGNED_NL])[0] ?? '';
  return ONE_NAME.test(name) && detectAttributionType(name) === 'named' && !DUTCH_QUALIFIER.test(name) ? name : '';
}

/**
 * The maker who signed the work, or '' when the record has any other shape than the
 * plain one: a single part says anything about makers, by one assignment of one person
 * without a qualifier, and each of its credit texts is one name with the marker. With a
 * second maker, role or marked name the record does not say how they relate to the
 * signature, so it adds nothing there. The museum's "unknown (signed by artist)" and a
 * signature assigned to a group name no person either.
 */
function soleSigner(object: Record<string, unknown>): string {
  const produced = isObj(object.produced_by) ? object.produced_by : undefined;
  if (!produced) return '';
  const parts = listOf(produced.part);
  const readable = parts.filter(isObj);
  if (readable.length !== parts.length || readable.some((part) => listOf(part.part).length > 0)) return '';
  const textsOf = (carrier: Record<string, unknown>) =>
    listOf(carrier.referred_to_by).filter(isObj).filter((r) => hasAat(r, AAT_CREDIT_TEXT));
  const naming = [produced, ...readable].filter((carrier) =>
    [carrier.carried_out_by, carrier.assigned_by, carrier.influenced_by, textsOf(carrier)].some((v) => listOf(v).length > 0),
  );
  if (naming.length !== 1) return '';
  const [part] = naming;
  const assignments = listOf(part.assigned_by);
  const [assignment] = assignments;
  if (listOf(part.carried_out_by).length > 0 || listOf(part.influenced_by).length > 0) return '';
  if (assignments.length !== 1 || !isObj(assignment)) return '';
  if (str(assignment.assigned_property) !== 'carried_out_by' || listOf(assignment.classified_as).length > 0) return '';
  const assigned = listOf(assignment.assigned);
  const [signer] = assigned;
  if (assigned.length !== 1 || !isObj(signer) || signer.type !== 'Person' || !PERSON_URI.test(str(signer.id))) return '';
  const texts = textsOf(part);
  if (!texts.every((t) => signedName(stripHtml(str(t.content))))) return '';
  const lines = creditLines(texts);
  return lines.length === 1 ? signedName(lines[0]) : '';
}

type Credit = { name: string; kind: Maker['kind']; type?: AttributionType };

/**
 * Credit names in the museum's order, a qualified one carrying its qualifier. A
 * person credited both directly and with a qualifier is credited once: by the
 * bare name when the museum's credit line has it, as its own page does, and with
 * the qualifier when the direct credit is a role outside that line (Johann
 * Sadeler, mentioned on 200248127 as printmaker and listed as its writer). An
 * "anonymous" outside the credit line adds nothing beside a qualified name.
 * A workshop or a copyist is not the artist named, so a credit line with both keeps both.
 * A signature is read only where it stands alone (soleSigner).
 */
function pickCreators(object: Record<string, unknown>, personNames: ReadonlyMap<string, string>): Credit[] {
  const signer = soleSigner(object);
  if (signer) return [{ name: signer, kind: 'direct' }];
  const makers = pickMakers(object);
  const nameByUri = new Map(personNames);
  for (const m of makers) if (m.kind === 'direct' && m.uri && m.name) nameByUri.set(m.uri, m.name);
  const resolved = makers.map((m) => ({ ...m, name: m.name || nameByUri.get(m.uri) || '' })).filter((m) => m.name);
  const samePerson = (a: Maker, b: Maker) => a.name === b.name || (a.uri !== '' && a.uri === b.uri);
  const plain = resolved.filter((m) => m.kind === 'direct' && m.credited);
  const qualified = resolved.filter((m) => m.kind !== 'direct');
  const namesSomeone = qualified.some((m) => m.kind !== 'possibly');

  const credits: Credit[] = [];
  for (const maker of resolved) {
    if (maker.kind === 'possibly') continue;
    if (maker.kind === 'direct') {
      if (!maker.credited && namesSomeone && detectAttributionType(maker.name) === 'anonymous') continue;
      const outranked = !plain.some((m) => samePerson(m, maker)) && qualified.some((m) => samePerson(m, maker));
      if (outranked) continue;
    } else if (plain.some((m) => samePerson(m, maker))) {
      continue;
    }
    const name = creditName(maker);
    if (!credits.some((c) => c.name === name)) credits.push({ name, kind: maker.kind, type: maker.kind === 'related' ? maker.type : undefined });
  }
  return wholeCreditsWithin(credits, ARTIST_NAME_MAX);
}

/** The credit text of one maker. A long name is cut before its marker, never the marker itself. */
function creditName(maker: Maker): string {
  if (maker.kind === 'attributed') return `${maker.qualifier} ${maker.name}`;
  if (maker.kind === 'mentioned') return maker.name.slice(0, ARTIST_NAME_MAX - MENTIONED.length) + MENTIONED;
  return maker.name;
}

/**
 * The leading credits whose joined text fits, so no name loses its qualifier to
 * the length cap. The first maker always stays, cut if need be: leaving it out
 * would credit the whole work to a maker the museum lists after it.
 */
function wholeCreditsWithin(credits: Credit[], max: number): Credit[] {
  const kept: Credit[] = [];
  let length = 0;
  for (const credit of credits) {
    length += credit.name.length + (kept.length ? ', '.length : 0);
    if (kept.length && length > max) break;
    kept.push(credit);
  }
  return kept;
}

/**
 * The work's attribution type. A maker credited directly types the work, and each
 * qualified name beside it keeps its qualifier in the credit text. Without one,
 * the work is attributed when any maker is, then takes the type of the first credit
 * such as "workshop of", and is 'named' when the museum only
 * mentions a name: a name is given, and its marker says what it means. Typing it
 * 'anonymous' would make citations deny a name the museum prints.
 */
function creditType(credits: Credit[]): AttributionType {
  const direct = credits.filter((c) => c.kind === 'direct').map((c) => c.name);
  const directType = detectAttributionType(direct.join(', '));
  if (directType !== 'anonymous') return directType;
  const related = credits.find((c) => c.type)?.type;
  if (related) {
    // An anonymous maker listed first must not hide a named one.
    const named = direct.filter((name) => detectAttributionType(name) !== 'anonymous');
    if (named.length) return detectAttributionType(named.join(', '));
  }
  if (credits.some((c) => c.kind === 'attributed')) return 'attributed';
  if (related) return related;
  if (credits.some((c) => c.kind === 'mentioned')) return 'named';
  return directType;
}

/** Person names getRaw resolved, as `[{ id, name }]` in the bundle, without markup. */
function personNamesOf(raw: Record<string, unknown>): Map<string, string> {
  const names = new Map<string, string>();
  for (const p of arr(raw.persons).filter(isObj)) {
    const id = str(p.id);
    const name = stripHtml(str(p.name));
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

/**
 * The name of a production place, or '' where the museum has none to give: a 404
 * or 410, or a place record that carries no name. Any other failure, a body that
 * is not a Place record included, throws, since a temporary failure must not be
 * cached as a work with no region.
 */
async function fetchPlaceName(id: string, uri: string): Promise<string> {
  try {
    const res = await httpGet(uri, { headers: { Accept: 'application/ld+json' } });
    if (res.status === 404 || res.status === 410) return '';
    if (!res.ok) throw new Error(`status ${res.status}`);
    const place: unknown = await res.json();
    if (!isObj(place) || place.type !== 'Place') throw new Error('body is not a Place record');
    return placeName(place);
  } catch (err) {
    throw new Error(`Rijksmuseum place request failed for ${id}: ${err instanceof Error ? err.message : String(err)}`);
  }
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
  return normalizeRegion(name) ?? ownValue(RIJKS_PLACE_REGION, name.trim().toLowerCase()) ?? null;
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
            } catch (err) {
              // "The image is not there" is an answer: with no dimensions,
              // normalize rejects on the print floor. Any other failure is
              // temporary and fails this fetch, so no rejection is remembered.
              const gone = err instanceof IiifHttpError && (err.status === 404 || err.status === 410);
              if (!gone) throw err;
            }
            image = { serviceBase, fullUrl: accessPoint, width, height };
          }
        }
      }
    }
    // Dereference the production-place reference (a bare {id,type} pointer) to its
    // name, so normalize can facet the region. One extra LD fetch, only when a
    // place is recorded (most Dutch works carry none).
    const placeRef = isObj(object) ? pickPlaceRef(object) : '';
    const place = placeRef ? await fetchPlaceName(id, placeRef) : '';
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

    const title = (pickPrimaryName(object) || '(Untitled)').slice(0, TITLE_MAX);
    const credits = pickCreators(object, personNamesOf(raw));
    const creators = credits.map((c) => c.name);
    const artistRaw = creators.join(', ').slice(0, ARTIST_NAME_MAX);
    // A lone attributed maker reads as the bare name with attributionType
    // 'attributed'; beside other makers, each qualifier stays with its own name.
    // A mentioned name and a credit such as "workshop of" are the museum's own text
    // and stay as they are.
    const verbatim = creators.length > 1 || credits[0]?.kind === 'mentioned' || credits[0]?.kind === 'related';
    const artistName = verbatim ? artistRaw : cleanArtistName(artistRaw);
    const { yearStart, yearEnd, display } = pickYears(object);
    const displayDate = display || parseAndFormat(yearStart, yearEnd);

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
    };
    return { status: 'accepted', artwork };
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
