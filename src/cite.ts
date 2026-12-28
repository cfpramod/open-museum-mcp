import { creditStatesType } from './mappings.js';
import type { Artwork } from './types.js';
import { ownValue } from './ownValue.js';

export type CiteStyle = 'short' | 'full' | 'caption';

function joinNonEmpty(parts: Array<string | undefined | null>, sep: string): string {
  return parts.filter((p): p is string => Boolean(p && p.trim())).join(sep);
}

// Adapters store the bare name and carry the qualifier beside it, so the
// citation puts the qualifier back: a bare name would claim the work outright.
const QUALIFIERS: Partial<Record<Artwork['artist']['attributionType'], string>> = {
  attributed: 'attributed to',
  workshop: 'workshop of',
  circle: 'circle of',
  follower: 'follower of',
  after: 'after',
};

/** A name that opens with a hedge already says how the work relates to the maker. */
const OPENS_WITH_HEDGE =
  /^(?:(?:formerly|traditionally|possibly|probably|attributed (?:here )?to|copy after|after)\b|(?:workshop|studio|school|circle|follower|style|manner|imitator|assistant|pupil) of\b)/i;

/** Some titles put the hedge last: "Allom, Thomas, Style of". */
const ENDS_WITH_HEDGE = /, (?:workshop|studio|school|circle|follower|style|manner|imitator) of$/i;

/** Published wording that joins two makers and says nothing about the attribution. */
const JOINING = /^(?:and|or)$/i;

/** "Anonymous Fabriczy" is a maker art history knows by that name. */
const NAMES_NOBODY =
  /^(?:(?:unknown|anonymous|unidentified)(?:\s+(?:artist|maker))?|(?:artist|maker) unknown)(?=$|\s*[,;(])/i;

/** Within an "anonymous" credit: a qualifier followed by a name, or a name marked as mentioned on the object. */
const QUALIFIED_NAME_WITHIN =
  /\b(?:attributed to|(?:possibly|probably) by|(?:workshop|studio|circle|follower|style|manner|imitator) of) \S|, (?!unknown|anonymous|unidentified)[^,]+ \(mentioned on object\)/i;

/**
 * The museum's own qualifier, when it publishes one that says something about the
 * attribution. That the field is there decides, whatever the type: "firm of" and
 * "assisted by" come with a `named` maker, and the bare name would be wrong there too.
 */
function publishedQualifier(a: Artwork): string | undefined {
  const qualifier = a.artist.attributionQualifier?.trim();
  return qualifier && !JOINING.test(qualifier) ? qualifier : undefined;
}

/** Whether the credit names nobody, so a citation has no artist to print. */
function isUncredited(a: Artwork): boolean {
  if (a.artist.attributionType !== 'anonymous') return false;
  if (publishedQualifier(a) && !NAMES_NOBODY.test(a.artist.name)) return false;
  return !QUALIFIED_NAME_WITHIN.test(a.artist.name);
}

/**
 * The qualifier to print before the name, if any. The museum's own wording is
 * exact and comes first; the type's phrase stands in when there is none, unless
 * the name already states the type or opens with a hedge of its own.
 */
function qualifierFor(a: Artwork): string | undefined {
  const { name, attributionType: type } = a.artist;
  // "After Unknown artist" says nothing.
  if (NAMES_NOBODY.test(name)) return undefined;
  const published = publishedQualifier(a);
  if (published) return name.toLowerCase().startsWith(`${published.toLowerCase()} `) ? undefined : published;
  if (OPENS_WITH_HEDGE.test(name) || ENDS_WITH_HEDGE.test(name) || creditStatesType(name, type)) return undefined;
  return ownValue(QUALIFIERS, type);
}

/**
 * The credited artist with a leading qualifier set in the given case: capital
 * where it opens a sentence (full, caption), lower case inline (short). Only a
 * qualifier is recased; a name is printed as the museum gives it.
 */
function casedArtist(a: Artwork, opensSentence: boolean): string {
  const { name, attributionType } = a.artist;
  const qualifier = qualifierFor(a);
  const artist = qualifier ? `${qualifier} ${name}` : name;
  if (!qualifier && (attributionType === 'named' || !OPENS_WITH_HEDGE.test(name))) return artist;
  const first = artist.charAt(0);
  return (opensSentence ? first.toUpperCase() : first.toLowerCase()) + artist.slice(1);
}

const leadingArtist = (a: Artwork): string => casedArtist(a, true);

function metFull(a: Artwork): string {
  const artist = isUncredited(a) ? '' : leadingArtist(a);
  const head = joinNonEmpty([artist, a.title], ', ');
  const date = a.displayDate;
  const tail = `${a.museum.name}. ${a.license.type}. ${a.source.pageUrl}`;
  const joined = joinNonEmpty([head, date, tail], '. ');
  return joined.endsWith('.') ? joined : `${joined}.`;
}

function metCaption(a: Artwork): string {
  const artist = isUncredited(a) ? 'Unknown artist' : leadingArtist(a);
  const parts: string[] = [`${artist}, ${a.title}, ${a.displayDate}`];
  if (a.medium && a.medium.trim()) parts.push(a.medium.trim());
  parts.push(`${a.museum.name}, ${a.license.type}`);
  const body = parts.join('. ');
  const terminated = body.endsWith('.') ? body : `${body}.`;
  return `${terminated} ${a.source.pageUrl}`;
}

// Short uses bare "Unknown" rather than caption's "Unknown artist" because
// the parenthetical inline form reads better with a single word: prefer
// "Title (Unknown, 1500)" over "Title (Unknown artist, 1500)". Captions are
// standalone sentences where the longer form is conventional.
function shortStyle(a: Artwork): string {
  const artist = isUncredited(a) ? 'Unknown' : casedArtist(a, false);
  const date = a.displayDate || (a.yearStart != null ? String(a.yearStart) : '');
  return `${a.title} (${artist}, ${date})`;
}

// Paris Musées' terms of use (CGU article 1.3.1.c) require anyone reusing the
// collections' documents, images or texts to give the source as "Paris Musées"
// and to provide the link. A record names the City museum that holds the work
// (or "Paris Musées" when the API names none), so the credit is added here, in
// the "Paris Musées / <museum>" form the museums use in their own image
// credits. The link is the record's page URL, which the adapter pins to the
// Paris Musées collections site.
const PARIS_MUSEES = 'Paris Musées';

function startsWithParisMusees(name: string): boolean {
  const folded = name.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  return /^paris\s+musees(?![\p{L}\p{N}])/u.test(folded);
}

function withParisMuseesCredit(a: Artwork): Artwork {
  const name = a.museum.name.trim();
  if (startsWithParisMusees(name)) return a;
  const credited = name ? `${PARIS_MUSEES} / ${name}` : PARIS_MUSEES;
  return { ...a, museum: { ...a.museum, name: credited } };
}

const PER_MUSEUM_FULL: Record<string, (a: Artwork) => string> = {
  met: metFull,
  parismusees: (a) => metFull(withParisMuseesCredit(a)),
};

const PER_MUSEUM_CAPTION: Record<string, (a: Artwork) => string> = {
  met: metCaption,
  parismusees: (a) => metCaption(withParisMuseesCredit(a)),
};

/**
 * Render an attribution string for an artwork.
 *
 * Style semantics:
 *   - `full`: footnote/bibliography form. Period-separated.
 *   - `caption`: museum-publication caption convention. Comma-separated head
 *     (artist, title, date), medium called out, terse end with museum + license.
 *   - `short`: inline reference like "Title (Artist, Date)".
 *
 * Per-museum overrides live in the PER_MUSEUM_FULL / PER_MUSEUM_CAPTION
 * tables. Museums without an entry fall back to the Met formatters — keep
 * them general-purpose enough to read sensibly across collections until a
 * museum-specific style is contributed.
 */
export function cite(artwork: Artwork, style: CiteStyle = 'full'): string {
  if (style === 'short') return shortStyle(artwork);
  if (style === 'caption') {
    const fn = ownValue(PER_MUSEUM_CAPTION, artwork.museum.code) ?? metCaption;
    return fn(artwork);
  }
  const fn = ownValue(PER_MUSEUM_FULL, artwork.museum.code) ?? metFull;
  return fn(artwork);
}
