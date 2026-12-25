import { parseDisplayDate } from '../dateParser.js';
import { validateAicLicense } from '../licenseGate.js';
import { cleanArtistName, detectAttributionType, normalizeRegion } from '../mappings.js';
import { normalizeMedium } from '../medium.js';
import type { Artwork, ValidationResult } from '../types.js';
import {
  asFiniteNumber,
  asOptionalString,
  asString,
  httpGet,
  isValidPositiveInt,
  rejectFor,
} from './helpers.js';
import {
  ARTIST_NAME_MAX,
  sanitizeArtistName,
  sanitizeTitle,
  stripHtml,
  stripHtmlKeepingLines,
} from './sanitize.js';
import type { Fetcher, SearchOptions } from './types.js';

const AIC_API = 'https://api.artic.edu/api/v1';
const AIC_IIIF = 'https://www.artic.edu/iiif/2';
const AIC_PAGE = 'https://www.artic.edu/artworks';

// Fields requested from /artworks/{id}. Limiting via ?fields= shrinks the
// payload roughly 10x compared with the default response (which carries
// every relationship and provenance entry AIC has).
// Exported so a test can assert which fields this adapter does NOT request.
//
// `description` and `short_description` are deliberately ABSENT. AIC publishes
// both under CC-BY while the rest of the record is CC0 -- its own API response
// says so in `info.license_text`: "The `description` field in this response is
// licensed under a Creative Commons Attribution 4.0 Generic License (CC-By)...
// All other data in this response is licensed under a Creative Commons Zero
// (CC0) 1.0 designation." Requesting either would put attribution-bearing text
// into a record whose licence block reads CC0, which a consumer would
// reasonably publish unattributed. `short_description` is not named in that
// statement either way, and an unnamed field beside an explicitly CC-BY one is
// not promoted to CC0 under this project's strict-default-deny posture.
export const AIC_FIELDS = [
  'id',
  'title',
  'is_public_domain',
  'artist_display',
  'artist_title',
  'date_display',
  'date_start',
  'date_end',
  'place_of_origin',
  'medium_display',
  'classification_title',
  // The museum's own object-type term ("Painting", "Architectural fragment") and
  // its verbatim dimensions string. Both fall under the CC0 "all other data"
  // clause above.
  'artwork_type_title',
  'dimensions',
  'image_id',
  'thumbnail',
  // One string per record; the payload survives the 10x fields trim comfortably.
  'provenance_text',
].join(',');

const reject = (id: string, reason: string, rawSnapshot: unknown): ValidationResult =>
  rejectFor('aic', id, reason, rawSnapshot);

// AIC's `artist_display` holds every maker of the work, usually one per line:
// "Nicolas Beatrizet (French, 1515-after 1565)\nafter Michelangelo Buonarroti
// (Italian, 1475-1564)". `artist_title` names one of them, not always the first.
// The name comes from `artist_title`, so nationality and lifespan must come from
// that maker's own bracket and no other.
function looksLikeNationality(token: string): boolean {
  // Nationality words are short, alphabetic, no digits, and don't start with
  // "born" (which AIC sometimes uses for living artists, e.g.
  // "X (born 1950)"). The strict shape check here keeps year tokens and
  // birth-line tokens out of the nationality field.
  return token.length > 0 && !/\d/.test(token) && !/^born\b/i.test(token);
}

// "c. 1565–1637", "about 1720–1786", "by 1520–1570". Only a range is a life: one
// approximate year ("active Rome, c. 1580/90") says when the artist worked.
const APPROXIMATELY = String.raw`(?:c(?:a|irca)?\b\.?|about|after|before|by)\s*`;
const YEAR_RANGE = String.raw`\d[^-–—]*[-–—]`;
const APPROXIMATE_LIFE = new RegExp(`^${APPROXIMATELY}${YEAR_RANGE}`, 'i');

// The birthplace in "born England 1874–1954", where no comma ends it.
const BIRTHPLACE = new RegExp(String.raw`^born \p{Lu}\D*?\s(?=(?:${APPROXIMATELY})?${YEAR_RANGE})`, 'u');

// The capitalised words a date may hold: "c. 1530-after March 1572".
const DATE_WORDS =
  /\b(?:Century|B\.?C\.?(?:E\.?)?|C\.?E\.?|A\.?D\.?|January|February|March|April|May|June|July|August|September|October|November|December)(?!\p{L})/gu;

function isLife(token: string): boolean {
  // "born 1616" and "born c. 1788" are lives; "born England" is a birthplace.
  return /^\d/.test(token) || /^born\b.*\d/i.test(token) || APPROXIMATE_LIFE.test(token);
}

function parseBracket(bracket: string): { nationality?: string; lifespan?: string } {
  // Already decoded with the whole credit; decoding twice would bring markup back.
  const tokens = bracket.replace(/\s+/g, ' ').trim().slice(0, ARTIST_NAME_MAX).split(',').map((t) => t.trim()).filter(Boolean);
  const nationality = tokens[0] && looksLikeNationality(tokens[0]) ? tokens[0] : undefined;
  const life = tokens.find(isLife)?.replace(BIRTHPLACE, '');
  // A capitalised word after the year is a second person in the same bracket
  // ("1814–1876 and Auguste-Rosalie Bisson"), so the years are not one life.
  const shared =
    life !== undefined &&
    !/^born\b/i.test(life) &&
    /\p{Lu}/u.test(life.replace(DATE_WORDS, ''));
  return { nationality, lifespan: shared ? undefined : life };
}

type Credit = { text: string; bracket?: string };

// What may follow a maker's bracket on the same line when the next words are not
// the rest of that maker's name.
const NEXT_CREDIT = /^\s*([,;:.&[]|(and|or|after|with|by|for|from|in|at|published|printed|painted|written|designed|engraved|made)\b)/i;

const NATIONALITIES = new Set(
  (
    'american americans argentine armenian australian austrian bavarian belgian bohemian bolognese brazilian british ' +
    'bulgarian byzantine canadian catalan chilean chinese colombian croatian cuban czech danish dutch egyptian english ' +
    'estonian ethiopian european finnish flemish florentine franco french genoese genovese german greek guatemalan ' +
    'hungarian icelandic indian indonesian iranian irish israeli italian jamaican japanese korean latvian lithuanian ' +
    'lombard mexican milanese moravian neapolitan netherlandish nigerian norwegian ottoman persian peruvian polish ' +
    'portuguese roman romanian russian scandinavian scottish serbian sicilian sienese slovak slovenian spanish swedish ' +
    'swiss syrian thai turkish tuscan ukrainian uruguayan venetian venezuelan vietnamese welsh'
  ).split(' '),
);
const NATIONALITY_QUALIFIERS = new Set('and eastern formerly likely northern or possibly probably southern western'.split(' '));

// "Dutch, 1565–1629" on the line below a name. A line that opens with a place
// ("Clichy, France, 1837-1885", "Brussels, 1525/32") may date the work instead.
function isNationalityAndDates(line: string): boolean {
  const comma = line.indexOf(',');
  if (comma < 0 || !/\d/.test(line.slice(comma))) return false;
  // "Italian (Florence)"
  const words = line.slice(0, comma).replace(/\([^()]*\)$/, '').toLowerCase().match(/[^\s/-]+/g) ?? [];
  return (
    words.some((w) => NATIONALITIES.has(w)) &&
    words.every((w) => NATIONALITIES.has(w) || NATIONALITY_QUALIFIERS.has(w))
  );
}

// Splits a credit into its makers, each with the bracket that follows their name.
// A bracket may hold another one, and may open the line after the name. The line
// below a name may give the same facts without a bracket.
function splitCredits(display: string): Credit[] {
  const credits: Credit[] = [];
  let text = '';
  let depth = 0;
  let bracketStart = 0;
  let sameLine = false;
  // The last line with words, and the credits there were before it.
  let name = '';
  let creditsBeforeName = 0;

  const close = (bracket?: string): void => {
    const last = credits.at(-1);
    const words = text.trim();
    // "August (Ágost) Canzi (Austrian, ...)" and "Scaldis (?) (French, ...)": the
    // first bracket belongs to the name.
    const continuesName =
      bracket !== undefined &&
      sameLine &&
      last?.bracket !== undefined &&
      !/[\d,]/.test(last.bracket) &&
      !NEXT_CREDIT.test(text);
    // The bracket opens the line after the name, or follows a lone nationality
    // there: "Pietro da Cortona\nItalian (1596-1669)". Any other word is the next
    // maker's name: "Unknown engraver\nRembrandt (1606–1669)".
    const completesLast =
      bracket !== undefined &&
      last !== undefined &&
      last.bracket === undefined &&
      (!words || (NATIONALITIES.has(words.toLowerCase()) && /^\d/.test(bracket)));
    if (last && continuesName) {
      last.text += ` ${last.bracket} ${words}`;
      last.bracket = bracket;
    } else if (last && completesLast) {
      last.bracket = bracket;
    } else if (words) {
      credits.push({ text: words, bracket });
    }
    text = '';
    sameLine = bracket !== undefined;
  };

  let lineStart = 0;
  let creditsBeforeLine = 0;
  for (let i = 0; i < display.length; i++) {
    if (i === lineStart) {
      const newline = display.indexOf('\n', i);
      const end = newline < 0 ? display.length : newline;
      const line = display.slice(i, end).trim();
      const named = isNationalityAndDates(line) ? credits.slice(creditsBeforeName) : [];
      // "Utagawa Kunisada I (Toyokuni III)": a bracket without dates is part of the name.
      if (named.length > 0 && named.every((n) => !/[\d,]/.test(n.bracket ?? ''))) {
        credits.splice(creditsBeforeName, named.length, {
          text: name,
          // "Dutch, 1571–1628)"
          bracket: line.includes('(') ? line : line.replace(/\)$/, ''),
        });
        i = end;
        if (i === display.length) break;
      }
    }
    const c = display[i];
    if (c === '(') {
      if (depth++ === 0) bracketStart = i + 1;
    } else if (depth > 0) {
      if (c === ')' && --depth === 0) close(display.slice(bracketStart, i));
    } else if (c === '\n') {
      close();
      const line = display.slice(lineStart, i).trim();
      if (line) {
        name = line;
        creditsBeforeName = creditsBeforeLine;
      }
      lineStart = i + 1;
      creditsBeforeLine = credits.length;
    } else {
      text += c;
    }
  }
  close();
  return credits;
}

// Words that say nothing about who a credit names.
const NAME_PARTICLES = new Set(
  (
    'a after and by da de der des di du in la le of the van von attributed circle designed follower imitator made ' +
    'manner possibly printed probably published pupil style'
  ).split(' '),
);

function nameWords(s: string): Set<string> {
  const plain = s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  // A credit says "the elder" where the title says "I".
  const words = (plain.match(/[\p{L}\d]+/gu) ?? []).map((w) =>
    w === 'elder' ? 'i' : w === 'younger' ? 'ii' : w,
  );
  return new Set(words.filter((w) => !NAME_PARTICLES.has(w)));
}

// Title words that stand for an unnamed maker, a school, or a people or community
// that the credit spells differently ("Nasca", credited as "Nazca") or leaves out.
const UNNAMED = new Set(
  'anonymous artist maker school unidentified unknown huastec nasca shaker talavera'.split(' '),
);

// Words a people's or a school's title adds to its name: "Hopi Tribe", "Chinese
// export porcelain", "Ancestral Pueblo" (credited as "Ancestral Puebloan").
const COLLECTIVE = new Set('ceramics export nation poblana porcelain pueblo tribe'.split(' '));

// Where an unknown maker was born or worked says nothing about who they were.
const BORN_OR_ACTIVE = /\b(?:born|active)\b[^,]*/gi;

const GENERATIONS = ['i', 'ii', 'iii', 'iv', 'v'];

// "Torii Kiyonobu I" is not "Torii Kiyonobu II". Often only one side gives a number.
function otherGeneration(a: Set<string>, b: Set<string>): boolean {
  const [ofA, ofB] = [a, b].map((words) => GENERATIONS.filter((g) => words.has(g)));
  return ofA.length > 0 && ofB.length > 0 && !ofA.some((g) => ofB.includes(g));
}

const KIN = /^(brothers?|sisters?|freres?)$/;
// After "and", these make a firm or a workshop, not a second named person.
const FIRM = /^(sons?|fils|co|company|cie|compe|firm|factory|manufactory|workshop)$/;

// "Southworth & Hawes" credited as "Albert Sands Southworth (...)" and, apart from
// him, "Josiah Johnson Hawes (...)": neither life is the pair's.
function namesOneOfSeveral(credit: string, artistTitle: string): boolean {
  const credited = nameWords(credit);
  if ([...nameWords(artistTitle)].some((w) => KIN.test(w) && !credited.has(w))) return true;
  const joined = /(\S)\s+(?:&|and|et)\s+(\S.*)/i;
  const pair = joined.exec(artistTitle);
  const first = [...nameWords(pair ? artistTitle.slice(0, pair.index + 1) : '')];
  const second = [...nameWords(pair?.[2] ?? '')];
  if (second.length === 0 || second.some((w) => FIRM.test(w)) || joined.test(credit)) return false;
  return ![first, second].every((partner) => partner.some((w) => credited.has(w)));
}

function parseArtistDisplay(
  display: string,
  artistTitle: string,
): { nationality?: string; lifespan?: string } {
  const credits = splitCredits(display);
  const wanted = nameWords(artistTitle);
  if (wanted.size === 0) {
    // The name is then the start of the credit, so only the first maker's facts fit.
    return parseBracket(credits[0]?.bracket ?? '');
  }

  // The credit sharing most words with the title; the first one if several do.
  let best: Credit | undefined;
  let bestShared = 0;
  let relativeShared = 0;
  for (const credit of credits) {
    let words = nameWords(credit.text);
    // "Ceramist unknown (Zia Pueblo, ...)" is titled "Zia Pueblo". The whole title
    // must be the people's or the school's: "George Washington" is not the unknown
    // maker "born Washington", nor "John French" a French one.
    if (words.has('unknown') && credit.bracket) {
      const described = new Set([...words, ...nameWords(credit.bracket.replace(BORN_OR_ACTIVE, ''))]);
      if ([...wanted].every((w) => described.has(w) || UNNAMED.has(w) || COLLECTIVE.has(w))) words = described;
    }
    let shared = 0;
    for (const w of wanted) if (words.has(w)) shared++;
    if (otherGeneration(words, wanted)) {
      relativeShared = Math.max(relativeShared, shared);
    } else if (shared > bestShared) {
      best = credit;
      bestShared = shared;
    }
  }
  // The credit nearest to the title names the artist's father or son.
  if (relativeShared > bestShared) best = undefined;
  // The title is in no credit: an unnamed maker filed under a school or a people
  // still describes this work. A named maker's life belongs to someone else, and
  // an unnamed maker's facts do not belong to a named artist.
  // A nationality may be a surname ("John French"), so the whole title must fit.
  const namesNoPerson =
    wanted.has('school') || [...wanted].every((w) => NATIONALITIES.has(w) || UNNAMED.has(w) || COLLECTIVE.has(w));
  if (namesNoPerson) best ??= credits.find((c) => c.bracket !== undefined && nameWords(c.text).has('unknown'));
  const { nationality, lifespan } = parseBracket(best?.bracket ?? '');
  const onePerson = best !== undefined && !namesOneOfSeveral(best.text, artistTitle);
  return { nationality, lifespan: onePerson ? lifespan : undefined };
}

export const aicFetcher: Fetcher = {
  code: 'aic',
  name: 'Art Institute of Chicago',
  hotlinkRestricted: true,

  async search(query: string, limit: number, options: SearchOptions = {}): Promise<string[]> {
    const url = new URL(`${AIC_API}/artworks/search`);
    url.searchParams.set('q', query);
    // AIC proxies the `query[...]` params straight into Elasticsearch. Multiple
    // filter clauses must be combined under a single bool/must array; two
    // sibling clauses in one query object (e.g. `query[term]` + `query[exists]`)
    // is invalid ES and AIC rejects the whole request with HTTP 400 (#28).
    //
    // Push the rights filter to AIC server-side via the term clause, so the gate
    // has fewer rejections to handle. Defense in depth: validateAicLicense still
    // re-checks each fetched record.
    url.searchParams.set('query[bool][must][0][term][is_public_domain]', 'true');
    if (options.hasImage !== false) {
      // exists clause against image_id keeps records without IIIF imagery
      // out of the candidate list.
      url.searchParams.set('query[bool][must][1][exists][field]', 'image_id');
    }
    url.searchParams.set('limit', String(limit));
    url.searchParams.set('fields', 'id');

    const res = await httpGet(url, { signal: options.signal });
    if (!res.ok) throw new Error(`AIC search failed: ${res.status}`);
    const json = (await res.json()) as { data?: Array<{ id?: unknown }> };
    const data = json.data ?? [];
    return data
      .map((d) => (typeof d.id === 'number' ? `aic:${d.id}` : null))
      .filter((s): s is string => s !== null)
      .slice(0, limit);
  },

  async getRaw(id: string): Promise<unknown> {
    const numeric = id.replace(/^aic:/, '');
    const url = new URL(`${AIC_API}/artworks/${numeric}`);
    url.searchParams.set('fields', AIC_FIELDS);
    const res = await httpGet(url);
    if (!res.ok) throw new Error(`AIC get failed for ${id}: ${res.status}`);
    return res.json();
  },

  normalize(raw: unknown): ValidationResult {
    if (!raw || typeof raw !== 'object') {
      return reject('aic:unknown', 'aic: response not an object', raw);
    }
    // AIC wraps single-record responses in `{"data": {...}}`. Tolerate
    // either shape (mirrors the Cleveland adapter pattern).
    const wrapped = (raw as { data?: unknown }).data;
    const inner = wrapped && typeof wrapped === 'object' ? wrapped : raw;
    const r = inner as Record<string, unknown>;

    const objectId = r.id;
    const validId = isValidPositiveInt(objectId);
    const id = validId ? `aic:${objectId}` : 'aic:unknown';

    const decision = validateAicLicense(inner);
    if (!decision.accepted || !decision.license) {
      return reject(id, decision.reason, raw);
    }

    if (!validId) {
      return reject(id, 'aic: missing or non-integer id', raw);
    }

    const displayDate = asString(r.date_display);
    const dateStart = asFiniteNumber(r.date_start);
    const dateEnd = asFiniteNumber(r.date_end);
    // AIC ships date_start/date_end as integers. Trust them when both are
    // present; fall back to parseDisplayDate otherwise so dynasty-aware
    // parsing still helps for sparser records.
    const dateRange =
      dateStart !== null && dateEnd !== null
        ? { yearStart: dateStart, yearEnd: dateEnd }
        : parseDisplayDate(displayDate);

    const artistDisplay = sanitizeArtistName(asString(r.artist_display));
    const artistTitle = asString(r.artist_title);
    const attributionType = artistDisplay
      ? detectAttributionType(artistDisplay)
      : 'anonymous';
    // Prefer `artist_title` (canonical name without the parenthetical).
    // Fall back to mining `artist_display` if artist_title is missing.
    const cleanName = cleanArtistName(sanitizeArtistName(artistTitle) || artistDisplay.split('(')[0].trim());
    const { nationality, lifespan } = parseArtistDisplay(
      stripHtmlKeepingLines(asString(r.artist_display)),
      stripHtml(artistTitle),
    );

    const region = normalizeRegion(asString(r.place_of_origin));

    const imageId = asString(r.image_id);
    // AIC publishes through IIIF Image API 2.x. `/full/843,/` is AIC's standard
    // public-DISPLAY size — but the source holds the full scan at 3.5–4× that.
    // `/full/max/` returns the largest the IIIF server will produce. hotlinkRestricted
    // is applied centrally by the federation (aicFetcher.hotlinkRestricted = true).
    const fullImage = imageId ? `${AIC_IIIF}/${imageId}/full/max/0/default.jpg` : '';
    const thumbnailUrl = imageId ? `${AIC_IIIF}/${imageId}/full/200,/0/default.jpg` : undefined;

    // AIC's `thumbnail` API field carries the full scan pixel dimensions.
    const thumbObj = r.thumbnail && typeof r.thumbnail === 'object' ? (r.thumbnail as Record<string, unknown>) : null;
    const thumbW = thumbObj ? asFiniteNumber(thumbObj.width) : null;
    const thumbH = thumbObj ? asFiniteNumber(thumbObj.height) : null;
    const maxResolution =
      thumbW !== null && thumbH !== null ? { width: thumbW, height: thumbH } : undefined;

    // Provenance: published as ONE free-text block. P-7 posture: `raw` is the
    // text VERBATIM (authoritative); `entries` is the minimal interpretation —
    // exactly one entry, same text. Absent = not published here, never a finding.
    const provText = asOptionalString(r.provenance_text);
    const provenance = provText
      ? { raw: provText, rawFormat: 'text' as const, entries: [{ description: provText }] }
      : undefined;

    const artwork: Artwork = {
      id,
      museum: {
        code: 'aic',
        name: 'Art Institute of Chicago',
        url: 'https://www.artic.edu',
      },
      title: sanitizeTitle(asString(r.title)) || '(Untitled)',
      artist: {
        name: cleanName || 'Unknown',
        nationality,
        lifespan,
        attributionType,
      },
      displayDate,
      yearStart: dateRange.yearStart,
      yearEnd: dateRange.yearEnd,
      medium: asString(r.medium_display),
      mediumCategory: normalizeMedium(asString(r.medium_display)),
      region,
      period: null,
      imageUrls: {
        full: fullImage,
        thumbnail: thumbnailUrl,
        ...(maxResolution ? { width: maxResolution.width, height: maxResolution.height, maxResolution } : {}),
      },
      imageOpenAccess: decision.imageOpenAccess,
      metadataOpenAccess: decision.metadataOpenAccess,
      license: decision.license,
      source: {
        apiUrl: `${AIC_API}/artworks/${objectId}`,
        pageUrl: `${AIC_PAGE}/${objectId}`,
      },
      // No `description`: AIC's own description field is CC-BY and is not
      // requested (see AIC_FIELDS). This previously carried
      // `classification_title`, an object classification such as "earthenware",
      // which made a one-word classification read as a description and made the
      // real text's absence invisible. The classification now has no home on the
      // record rather than a misleading one; `objectType` below carries the
      // museum's object-type term, which is what consumers of that field wanted.
      objectType: asOptionalString(r.artwork_type_title),
      dimensions: asOptionalString(r.dimensions),
      ...(provenance ? { provenance } : {}),
    };

    return { status: 'accepted', artwork };
  },
};
