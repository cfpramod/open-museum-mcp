import { parseDisplayDate } from '../dateParser.js';
import { validateAicLicense } from '../licenseGate.js';
import { cleanArtistName, detectAttributionType, normalizeRegion } from '../mappings.js';
import { normalizeMedium } from '../medium.js';
import type { Artist, Artwork, ValidationResult } from '../types.js';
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

// "c. 1565–1637", "about 1720–1786", "by 1520–1570". Only a range is a life: one
// approximate year ("active Rome, c. 1580/90") says when the artist worked.
const APPROXIMATELY = String.raw`(?:c(?:a|irca)?\b\.?|about|after|before|by)\s*`;
const YEAR_RANGE = String.raw`\d[^-–—]*[-–—]`;
const APPROXIMATE_LIFE = new RegExp(`^${APPROXIMATELY}${YEAR_RANGE}`, 'i');

// The birthplace in "born England 1874–1954", where no comma ends it.
const BIRTHPLACE = new RegExp(String.raw`^born \p{Lu}\D*?\s(?=(?:${APPROXIMATELY})?${YEAR_RANGE})`, 'u');

// The capitalised words a date may hold. A month counts only inside a date
// ("c. 1530-after March 1572"): in "1800–1850 and May 1801–1860" it is a name.
const MONTH = '(?:January|February|March|April|May|June|July|August|September|October|November|December)';
const DATE_WORDS = new RegExp(
  String.raw`\b(?:Century|B\.?C\.?(?:E\.?)?|C\.?E\.?|A\.?D\.?)(?!\p{L})` +
    String.raw`|(?<=(?:^|[-–—]|\b(?:born|in|c|ca|circa|about|after|before|by)\b\.?|(?<!\d)\d{1,2})\s*)${MONTH}(?=\s+\d)`,
  'gu',
);
// "Circa 1721–1775"
const APPROXIMATION = new RegExp(String.raw`\b${APPROXIMATELY}(?=\d)`, 'gi');

// "19th-century" and "1580-style" are one word, not a range. A range may stay open:
// "1710–present", "1900-living", "1843- ?".
const HYPHENATED = /^\D*\d[\d/]*(?:st|nd|rd|th|s)?[-–—](?!(?:living|present|today|now|after|before|about|unknown)\b)\p{Ll}{2,}\D*$/u;

function isLife(token: string): boolean {
  if (HYPHENATED.test(token)) return false;
  // "born 1616" and "born c. 1788" are lives; "born England" is a birthplace.
  return /^\d/.test(token) || /^born\b.*\d/i.test(token) || APPROXIMATE_LIFE.test(token);
}

const NATIONALITIES = new Set(
  (
    'afghan african algerian american americans anglo annamese argentine armenian australian austrian bavarian belgian bohemian bolognese brazilian british ' +
    'bulgarian burgundian burmese byzantine canadian catalan chilean chinese colombian criollo croatian cuban czech danish dutch egyptian english ' +
    'estonian ethiopian european filipino finnish flemish florentine franco french genoese genovese german greek guatemalan ' +
    'hungarian icelandic indian indonesian iranian irish israeli italian italo jamaican japanese korean latvian lithuanian ' +
    'lombard mexican milanese moravian moroccan neapolitan netherlandish nigerian norwegian ottoman persian peruvian polish ' +
    'portuguese prussian rhenish roman romanian russian saxon scandinavian scottish serbian sicilian sienese slovak slovenian spanish swedish ' +
    'swiss syrian thai tibetan turkish tuscan ukrainian uruguayan venetian venezuelan vietnamese welsh'
  ).split(' '),
);
const NATIONALITY_QUALIFIERS = new Set(
  (
    'and attributed central classic east eastern formerly late likely native naturalized north northern or possibly ' +
    'probably south southern to upper west western'
  ).split(' '),
);
// The museum's own misspellings (aic:85048, 84422, 37208, 37195, 116899).
const MISSPELT = new Map([
  ['talian', 'Italian'],
  ['geman', 'German'],
  ['mexian', 'Mexican'],
  ['mexianc', 'Mexican'],
  ['morrocan', 'Moroccan'],
]);

// The peoples, communities and cultures the museum gives in place of a nationality.
const PEOPLE = new RegExp(
  '^(?:ancestral puebloan|arapaho|archaic|blackfoot|casas grandes|cheyenne|chimú|chupícuaro|colima|comanche|crow|diné|' +
    'hopi|huaxtec|ica|inca|jalisco|kiowa|klikitat|lakota|maya|mexica|mezcala|mimbres|mississippian|mixtec|moche|modoc|' +
    'nariño|navajo|nayarit|nazca|nimíipuu|olmec|pomo|potawatomi|punuk|santo domingo|tairona|teotihuacan|teton lakota|' +
    'tiwanaku|upper missouri river tribe|yokuts|yoruba|zia pueblo|zuni)(?!\\p{L})',
  'iu',
);

// The nationality, people or culture a part of a bracket opens with. The first words
// may also be another name ("Toyokuni III"), a factory's name or period ("Warmstry
// House Period") or a place ("now Izmir").
function nationalityIn(token: string): string | undefined {
  if (/\d/.test(token)) return undefined;
  const words = token.split(/\s+/).map((w) => {
    const correct = MISSPELT.get(w.toLowerCase().replace(/\?$/, ''));
    return correct ? correct + (w.endsWith('?') ? '?' : '') : w;
  });
  const start = words.findIndex((w) => !NATIONALITY_QUALIFIERS.has(w.toLowerCase()));
  if (start < 0) return undefined;
  // "Upper Missouri River Tribe" opens with a qualifier of its own.
  if ([0, start].some((from) => PEOPLE.test(words.slice(from).join(' ')))) return token;
  // "Franco-Flemish", "German?"
  const known = (w: string): boolean => w.toLowerCase().replace(/\?$/, '').split(/[-/]/).every((part) => NATIONALITIES.has(part));
  const next = words[start + 1] ?? '';
  // "formerly German Silesia" is a place.
  if (!known(words[start]) || (/^\p{Lu}/u.test(next) && !known(next))) return undefined;

  // "Dutch draftsman and printmaker", "Chinese for the European market": the rest is
  // a remark. "American (born Germany)" and "French [Lorraine] or Mosan" stay whole, and
  // so do "German born American" and "Dutch and later American".
  let end = start + 1;
  for (let depth = 0; end < words.length; end++) {
    const w = words[end];
    if (depth === 0 && /^\p{Ll}/u.test(w) && !NATIONALITY_QUALIFIERS.has(w) && !known(w)) {
      if (!/^(?:born|later)$/.test(w) || !known(words[end + 1] ?? '')) break;
    }
    depth += (w.match(/[([]/g)?.length ?? 0) - (w.match(/[)\]]/g)?.length ?? 0);
  }
  if (end < words.length) while (NATIONALITY_QUALIFIERS.has(words[end - 1])) end--;
  return words.slice(0, end).join(' ');
}

function parseBracket(bracket: string): { nationality?: string; lifespan?: string } {
  // Already decoded with the whole credit; decoding twice would bring markup back.
  const tokens = bracket.replace(/\s+/g, ' ').trim().slice(0, ARTIST_NAME_MAX).split(',').map((t) => t.trim()).filter(Boolean);
  // "El Greco (Doménikos Theotokópoulos; Greek, ...)"
  const nationality = tokens
    .flatMap((t) => t.split(/\s*;\s*/))
    .map(nationalityIn)
    .find((n) => n !== undefined);
  const life = tokens.find(isLife)?.replace(BIRTHPLACE, '');
  // A capitalised word after the year is a second person in the same bracket
  // ("1814–1876 and Auguste-Rosalie Bisson"), so the years are not one life.
  const shared =
    life !== undefined &&
    !/^born\b/i.test(life) &&
    /\p{Lu}/u.test(life.replace(DATE_WORDS, '').replace(APPROXIMATION, ''));
  return { nationality, lifespan: shared ? undefined : life };
}

type Credit = { text: string; bracket?: string };

// What may follow a maker's bracket on the same line when the next words are not
// the rest of that maker's name.
const NEXT_CREDIT = /^\s*([,;:.&[]|(and|or|after|with|by|for|from|in|at|published|printed|painted|written|designed|engraved|made)\b)/i;

function isNationality(text: string): boolean {
  // "Italian (Florence)"
  const words = text.replace(/\([^()]*\)$/, '').toLowerCase().match(/[^\s/-]+/g) ?? [];
  return (
    words.some((w) => NATIONALITIES.has(w)) &&
    words.every((w) => NATIONALITIES.has(w) || NATIONALITY_QUALIFIERS.has(w))
  );
}

// A later maker on the same line, who has their own bracket: "French, 1700-1750;
// after a design by John Smith (English, 1600-1650)".
const LATER_MAKER =
  /(?:[,;]\s*|\s)(?:\p{Ll}+\s+){0,8}(?:after|and|by|for|from|or|with)\s+(?=(\p{Lu}[^()\d]{0,200})\(([^()]{0,200}))/gu;

function laterMaker(line: string): number {
  let depth = 0;
  let read = 0;
  // The first maker with only a nationality in their bracket, as long as no years follow
  // that could go back to the maker of this line, and how far the line is read for those.
  let undated = -1;
  let datesFrom = 0;
  for (const match of line.matchAll(LATER_MAKER)) {
    for (; read < match.index; read++) depth += line[read] === '(' ? 1 : line[read] === ')' ? -1 : 0;
    if (depth !== 0) continue;
    const [, name, bracket] = match;
    // "French or Northern Italian (17th century)" goes on about the first maker.
    const first = name.toLowerCase().split(/[\s,;]+/).find((w) => !NATIONALITY_QUALIFIERS.has(w)) ?? '';
    if (NATIONALITIES.has(first)) continue;
    // "worked with Rubens (Flemish), 1600-1650" goes back to the first maker's years.
    if (undated >= 0) {
      if (/\d/.test(line.slice(datesFrom, match.index))) undated = -1;
      datesFrom = match.index;
    }
    if (/\d/.test(bracket)) return undated >= 0 ? undated : match.index;
    // "active in Rome and Paris (France), 1700-1750" names a place.
    if (undated < 0 && nationalityIn(bracket.split(',')[0].trim()) !== undefined) {
      undated = match.index;
      datesFrom = match.index;
    }
  }
  return undated >= 0 && !/\d/.test(line.slice(datesFrom)) ? undated : -1;
}

// How much of the line below a name gives that maker's facts: "Dutch, 1565–1629". A
// line that opens with a place ("Clichy, France, 1837-1885", "Brussels, 1525/32") may
// date the work instead.
function factsLength(line: string): number {
  if (!isNationality(line.split(/[,;]|\s(?=after\b|by\b)/, 1)[0])) return 0;
  const later = laterMaker(line);
  if (later >= 0) return later;
  const comma = line.indexOf(',');
  return comma >= 0 && /\d/.test(line.slice(comma)) && isNationality(line.slice(0, comma)) ? line.length : 0;
}

function statesFacts(bracket: string): boolean {
  return /\d/.test(bracket) || (bracket.includes(',') && parseBracket(bracket).nationality !== undefined);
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
      const length = credits.length > creditsBeforeName ? factsLength(line) : 0;
      const named = length > 0 ? credits.slice(creditsBeforeName) : [];
      // "Utagawa Kunisada II (Kunimasa III, Toyokuni IV)": a bracket without dates is part of the name.
      if (named.length > 0 && named.every((n) => !statesFacts(n.bracket ?? ''))) {
        const facts = line.slice(0, length);
        credits.splice(creditsBeforeName, named.length, {
          text: name,
          // "Dutch, 1571–1628)"
          bracket: facts.includes('(') ? facts : facts.replace(/\)$/, ''),
        });
        i = length === line.length ? end : display.indexOf(line, i) + length;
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
  const plain = s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replaceAll('œ', 'oe');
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

// Words that say how a work relates to the artist a credit names, and are no part of a name.
// "Master" is one: "Master M.Z." is "Master MZ".
const ROLES = new Set(
  'assistant associate atelier copy factory family firm formerly foundry office school shop studio to workshop'.split(' '),
);

// Words a people's or a school's title adds to its name: "Hopi Tribe", "Chinese
// export porcelain", "Ancestral Pueblo" (credited as "Ancestral Puebloan").
const COLLECTIVE = new Set('ceramics export nation poblana porcelain pueblo tribe'.split(' '));

// Where an unknown maker was born or worked says nothing about who they were.
const BORN_OR_ACTIVE = /\b(?:born|active)\b.*/i;

// The words of an unknown maker's bracket without those places, which may take several
// parts: "American, born New York, Washington, 1800-1850".
function describedBy(bracket: string): Set<string> {
  let inPlace = false;
  const parts = bracket.split(',').map((part) => {
    if (BORN_OR_ACTIVE.test(part)) {
      inPlace = true;
      return part.replace(BORN_OR_ACTIVE, '');
    }
    if (inPlace && !/\d/.test(part) && nationalityIn(part.trim()) === undefined) return '';
    inPlace = false;
    return part;
  });
  return nameWords(parts.join(' '));
}

const GENERATIONS = 'i ii iii iv v vi vii viii ix x xi xii xiii xiv xv xvi xvii xviii xix xx'.split(' ');

// "Torii Kiyonobu I" is not "Torii Kiyonobu II". Often only one side gives a number.
function otherGeneration(a: Set<string>, b: Set<string>): boolean {
  const [ofA, ofB] = [a, b].map((words) => GENERATIONS.filter((g) => words.has(g)));
  return ofA.length > 0 && ofB.length > 0 && !ofA.some((g) => ofB.includes(g));
}

// Capitalised words of a title or a credit that are no given name or surname. The
// museum writes "Workshhop" once (aic:87458).
const NOT_A_NAME = new Set(
  (
    'abbe ancient architect architects brothers co company count cristalleries decorating designed discard drawn ' +
    'engraved engraving executed generic glass honorable il known lady limited lord madame manufacture manufactory ' +
    'manufacturer master member mr mrs painted painting porcelain porzellan pottery produced publisher recto rev ' +
    'reverend saint sir sons sr st jr verso workshhop woven'
  ).split(' '),
);

// One given name in several languages or spellings.
const GIVEN_NAMES = [
  'hans jan jean johan johann johannes joannes john',
  'giacomo jacob jacobus jacopo jacques',
  'guillaume wilhelm willem william',
  'girolamo hieronymous hieronymus jerome',
  'claes nicolaes nicolas',
  'bartel bartholomaus',
  'frederick friedrich',
  'anthonie anton antoine',
  'hubert hubrecht',
  'carl carle charles karl',
].map((names) => new Set(names.split(' ')));

// Pairs of a title and a name in a credit that the words alone would get wrong.
const SAME_MAKER = [
  ['Agostino dei Musi', 'Agostino Veneziano'],
  ['Anne-Louis Girodet de Roussy-Trioson', 'Anne-Louis Girodet de Roucy-Trioson'],
  ['Benoît Arlaud', 'Benjamin Arlaud'],
  ['Cottfried Schalcken', 'Godfried Schalcken'],
  ['Fitz Henry Lane', 'Fitz Hugh Lane'],
  ['Gillian James', 'James Gillray'],
  ['Girolamo Fagiuoli', 'Girolamo Faccioli'],
  ['Girolamo Pennacchi', 'Girolamo da Treviso'],
  ['Han Thomas', 'Jan Thomas'],
  ['Henry Pierce Bone', 'Henry Price Bone'],
  ['John Conrad Geiger', 'Hans Conrad Gyger'],
  ['Julien de Parme', 'Jean-Antoine Julien'],
  ['Keisai Eisen', 'Keisen Eisen'],
  ['Lazzaro Tavarone', 'Lazzo Tavarone'],
  ['Lieven Mehus', 'Livio Mehus'],
  ['Marco Alvise Pitteri', 'Giovanni Marco Pitteri'],
  ['Mariano Fortuny y Marsal', 'Mariano José María Bernardo Fortuny y Carbó'],
  ['O. Mestral', 'Auguste Mestral'],
  ['Suzuki Kiitsu', 'Suzuki Kiichi'],
  ['Utagawa Yoshiiku', 'Ochiai Yoshiiku'],
];
// Father and son, uncle and nephew, master and pupil, and two of whom nothing shows
// that they are one.
const OTHER_MAKER = [
  ['Pierre Drevet', 'Pierre-Imbert Drevet'],
  ['Johann Heinrich Tischbein', 'Johann Heinrich Wilhelm Tischbein'],
  ['Katsukawa Shuncho', 'Katsukawa Shunsho'],
  ['Adam Schuyler', 'Adam Schuster'],
  ['Isaac Cruikshank', 'Isaac Robert Cruikshank'],
  ['Samuel McIntire', 'Samuel Field McIntire'],
  ['Samuel Mohn', 'Gottlob Samuel Mohn'],
  ['Thomas Barker', 'Thomas Jones Barker'],
  ['Kano Naonobu', 'Kano Naganobu'],
  ['Katsukawa Shun\'ei', 'Katsukawa Shuntei'],
  ['Katsukawa Shunko', 'Katsukawa Shunjo'],
  ['Katsukawa Shunsen', 'Katsukawa Shunzan'],
  ['Torii Kiyomasu', 'Torii Kiyomasa'],
  ['Torii Kiyonaga', 'Torii Kiyomasa'],
  ['Utagawa Kunisada', 'Utagawa Kunimasa'],
  ['Utagawa Yoshikazu', 'Utagawa Yoshikata'],
];

// Two given names written as one.
const CONTRACTED = new Map([
  ['giambattista', ['giovanni', 'battista']],
  ['marcantonio', ['marco', 'antonio']],
]);

// Lowercase words that are no name in the museum's titles: "Francisco José de Goya y
// Lucientes", "Master I.B. with the Bird". Each word added here is one more that can
// hide another maker's name, so only words that a record needs are listed.
const TITLE_CONNECTIVES = new Set(['dei', 'with', 'y']);

// The words of a text that may be names, and no role or generation. A credit also holds
// other words, so there a name is capitalised; a title may be written "pieter Smith".
function properNames(s: string, isTitle = false): Set<string> {
  // "Shun'ei" is one name, and not short for "Shunsho".
  const whole = s.replace(/(?<=\p{Ll}\p{Ll})['’](?=\p{Ll}{2})/gu, '');
  // "Eung-won" and "Prud'hon" are cut in two; only their first half stands for the name.
  const lowercase = isTitle ? (whole.match(/(?<![\p{L}\p{M}\d'’-])\p{Ll}[\p{L}\p{M}\d]*/gu) ?? []) : [];
  const capitalised = (whole.match(/[\p{L}\p{M}\d]+/gu) ?? []).filter((w) => /^\p{Lu}/u.test(w));
  const words = [
    ...nameWords(capitalised.join(' ')),
    ...[...nameWords(lowercase.join(' '))].filter((w) => !TITLE_CONNECTIVES.has(w)),
  ].flatMap((w) => CONTRACTED.get(w) ?? [w]);
  return new Set(words.filter((w) => !ROLES.has(w) && !NOT_A_NAME.has(w) && !GENERATIONS.includes(w)));
}

const sameWords = (a: Set<string>, b: Set<string>): boolean => a.size === b.size && [...a].every((w) => b.has(w));

const [SAME_PAIRS, OTHER_PAIRS] = [SAME_MAKER, OTHER_MAKER].map((pairs) => pairs.map((pair) => pair.map((name) => properNames(name))));

// The names of a title, with those its maker also has and those of a known other maker.
type Titled = { names: Set<string>; same: Set<string>[]; other: Set<string>[] };

function titledNames(artistTitle: string): Titled {
  const names = properNames(artistTitle, true);
  const partners = (pairs: Set<string>[][]): Set<string>[] =>
    pairs.flatMap(([a, b]) => (sameWords(a, names) ? [b] : sameWords(b, names) ? [a] : []));
  return { names, same: partners(SAME_PAIRS), other: partners(OTHER_PAIRS) };
}

function editDistance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next.push(Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
    }
    row = next;
  }
  return row[b.length];
}

// "Philips" and "Philip", "A." and "Adolphe", "Jan" and "Johannes", "Adolph" and "Adolf",
// "Mytens" and "Mijtens", "Vanloo" and "Loo" (of "van Loo"), "Vandermeer" and "Meer", "Iwasa" and "Isawa".
function sameName(a: string, b: string): boolean {
  if (GIVEN_NAMES.some((names) => names.has(a) && names.has(b))) return true;
  const [short, long] = [a, b]
    .map((w) => w.replaceAll('ph', 'f').replaceAll('ij', 'y'))
    .sort((x, y) => x.length - y.length);
  if (long.length > 30) return false;
  if (long.startsWith(short) && short.length !== 2) return true;
  if (long.endsWith(short) && /^(?:van(?:de[nr]?)?|de(?:la)?|du|la|le|ter)$/.test(long.slice(0, -short.length))) return true;
  if ([...short].sort().join('') === [...long].sort().join('')) return true;
  return short.length > 3 && editDistance(short, long) <= (short.length < 7 ? 1 : 2);
}

// More names than this are a text, not a person.
const NAMES_MAX = 12;

// Whether a credit shares a name with the title but each has another one that the other
// side does not have: "Charles Williams", titled "Charles Knight". A name on one side
// only ("Edgar Degas", titled "Hilaire Germain Edgar Degas") says nothing.
function otherPerson(credit: string, { names: titled, same, other: others }: Titled): boolean {
  let other = false;
  // "Underhill and Vernon", "Battista Franco, called Il Semolei"
  for (const part of credit.split(/,|\s(?:[&+]|and|et|or|called)\s/i)) {
    const credited = properNames(part);
    const shared = [...credited].filter((w) => titled.has(w));
    if (shared.length === 0) continue;
    if (same.some((names) => sameWords(names, credited))) return false;
    if (!others.some((names) => sameWords(names, credited))) {
      const ofCredit = [...credited].filter((w) => !titled.has(w));
      const ofTitle = [...titled].filter((w) => !credited.has(w));
      const unmatched = (own: string[], theirs: string[]): boolean => own.some((w) => !theirs.some((t) => sameName(w, t)));
      if (ofCredit.length > NAMES_MAX || ofTitle.length > NAMES_MAX) return false;
      if (!unmatched(ofCredit, ofTitle) || !unmatched(ofTitle, ofCredit)) return false;
    }
    other = true;
  }
  return other;
}

const KIN = /^(brothers?|sisters?|freres?)$/;
// After "and", these make a firm or a workshop, not a second named person.
const FIRM = /^(sons?|fils|co|company|cie|compe|firm|factory|manufactory|workshop)$/;

const COMPANY = /^(co|company|cie|compe|firm|.*factory|manufacturing|pottery|studios|inc|ltd)$/;
// Only in a title: a credit also says "Works by Aaron Willard".
const COMPANY_TITLE = /^(works|glassworks|manufacture|fabbrica|magasin)$/;
const JOINED = /\S\s+(?:[&+]|and|et)\s+(\S.*)/i;
// "Michael Wolgemut and Workshop", "John Slack and others": still one named person.
const HELPERS = /^(his|her|workshop|studio|assistants?|others?|artists?)$/;

// The name a bracket or line of facts follows: "Peter Paul Rubens" in "Printed by
// Smith & Co. after Peter Paul Rubens", "Charles Paul Furne" in "Furne Fils and
// H. Tournier, French, Charles Paul Furne".
function nearestName(credit: string): string {
  const parts = credit.split(/\b(?:after|by|workshop of),?\s|:\s/i);
  const fields = (parts.at(-1) ?? '').split(',');
  let start = 0;
  for (let i = 1; i < fields.length - 1; i++) if (nationalityIn(fields[i].trim()) !== undefined) start = i + 1;
  return fields.slice(start).join(',');
}

// Whether the life in a credit is that of the maker the title names, and not of a
// firm, a partner, a founder or a relative who shares the name.
function namesSameMaker(credit: string, artistTitle: string): boolean {
  const name = nearestName(credit);
  const credited = nameWords(name);
  const titled = nameWords(artistTitle);
  if ([...titled].some((w) => KIN.test(w) && !credited.has(w))) return false;

  const others = (s: string): string[] => [...nameWords(JOINED.exec(s)?.[1] ?? '')].filter((w) => !HELPERS.test(w));
  const isCompany = (words: Set<string>): boolean => [...words].some((w) => COMPANY.test(w));
  const [second, creditedSecond] = [others(artistTitle), others(name)];
  const creditIsFirm = creditedSecond.length > 0 || isCompany(credited) || [...credited].some((w) => KIN.test(w));
  const titleIsFirm = second.length > 0 || isCompany(titled) || [...titled].some((w) => KIN.test(w) || COMPANY_TITLE.test(w));
  // "Enoch Wood" credited as "Enoch Wood & Sons".
  if (creditIsFirm && !titleIsFirm) return false;
  // "Alexander Morton & Co." credited as "Alexander Morton".
  if (isCompany(titled) && !creditIsFirm) return false;
  // "Southworth & Hawes" credited as "Albert Sands Southworth (...)" and, apart from
  // him, "Josiah Johnson Hawes (...)": neither life is the pair's.
  if (second.length === 0 || second.some((w) => FIRM.test(w)) || creditedSecond.length > 0) return true;
  const first = [...nameWords(artistTitle.slice(0, artistTitle.search(JOINED) + 1))];
  // "Smith & Smith" credited as "John Smith, Jane Smith": the surname itself comes twice.
  if (first.length === 1 && second.length === 1 && first[0] === second[0]) {
    return name.split(/[,;]/).filter((part) => nameWords(part).has(first[0])).length > 1;
  }
  // Each partner by a word of their own. "Johannes and Lucas van Doetecum", "Anna Maria
  // and Jan van der Berg" and "John Smith & Jane Smith" share a surname, which names neither.
  const surname = second.length > 1 ? [...second].reverse().find((w) => !GENERATIONS.includes(w)) : undefined;
  const names = (partner: string[], other: Set<string>): boolean =>
    partner.some((w) => credited.has(w) && !other.has(w) && w !== surname);
  return names(first, new Set(second)) && names(second, new Set(first));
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
  // A title that names a firm, a pair, a school or a people has no given name to differ in.
  const isPerson =
    !JOINED.test(artistTitle) &&
    ![...wanted].some((w) => COMPANY.test(w) || COMPANY_TITLE.test(w) || UNNAMED.has(w) || COLLECTIVE.has(w) || KIN.test(w));
  const titled = isPerson ? titledNames(artistTitle) : undefined;
  let best: Credit | undefined;
  let bestShared = 0;
  let relativeShared = 0;
  for (const credit of credits) {
    let words = nameWords(credit.text);
    // "Ceramist unknown (Zia Pueblo, ...)" is titled "Zia Pueblo". The whole title
    // must be the people's or the school's: "George Washington" is not the unknown
    // maker "born Washington", nor "John French" a French one.
    if (words.has('unknown') && credit.bracket) {
      const described = new Set([...words, ...describedBy(credit.bracket)]);
      if ([...wanted].every((w) => described.has(w) || UNNAMED.has(w) || COLLECTIVE.has(w))) words = described;
    }
    let shared = 0;
    for (const w of wanted) if (words.has(w) && !ROLES.has(w)) shared++;
    if (otherGeneration(words, wanted) || (titled && shared > 0 && otherPerson(nearestName(credit.text), titled))) {
      relativeShared = Math.max(relativeShared, shared);
    } else if (shared > bestShared) {
      best = credit;
      bestShared = shared;
    }
  }
  // The credit nearest to the title names a relative or a namesake.
  if (relativeShared > bestShared) best = undefined;
  // The title is in no credit: an unnamed maker filed under a school or a people
  // still describes this work. A named maker's life belongs to someone else, and
  // an unnamed maker's facts do not belong to a named artist.
  // A nationality may be a surname ("John French"), so the whole title must fit.
  const namesNoPerson =
    wanted.has('school') || [...wanted].every((w) => NATIONALITIES.has(w) || UNNAMED.has(w) || COLLECTIVE.has(w));
  if (namesNoPerson) best ??= credits.find((c) => c.bracket !== undefined && nameWords(c.text).has('unknown'));
  const { nationality, lifespan } = parseBracket(best?.bracket ?? '');
  const onePerson = best !== undefined && namesSameMaker(best.text, artistTitle);
  return { nationality, lifespan: onePerson ? lifespan : undefined };
}

// Where a new statement about a maker begins inside a line: a qualifier ("after", not
// "after 1564"), or "by" ("published by").
const STATEMENT =
  /\b(?:(?:workshop|circle|follower|style|manner|imitator) of|attributed to|possibly|probably|by|after(?!\s+(?:c\.?\s*|ca\.?\s*|circa\s+|about\s+)?\d{3,4}\b))\b/gi;

// Words the museum may capitalise that are no part of a name: "Probably Manufactured by X".
const WORK_WORDS =
  /\b(?:design|drawing|engraving|painting|designed|engraved|made|manufactured|modeled|printed|produced|published|woven)\b/gi;

type Statement = { text: string; type: Artist['attributionType'] };

const isQualified = (type: Artist['attributionType']): boolean => type !== 'named' && type !== 'anonymous';

// The credit without its brackets, which hold dates and places.
function withoutBrackets(display: string): string {
  let out = '';
  let depth = 0;
  for (const c of display) {
    if (c === '(') {
      if (depth++ === 0) out += ' ';
    } else if (c === ')' && depth > 0) depth--;
    else if (depth === 0) out += c;
  }
  return out;
}

// Each maker in the credit with the qualifier that stands with them.
function splitStatements(display: string): Statement[] {
  const statements: Statement[] = [];
  for (const line of withoutBrackets(display).split('\n')) {
    const starts = [0, ...[...line.matchAll(STATEMENT)].map((m) => m.index).filter((i) => i > 0)];
    // A qualifier met before the name it belongs to: "after a design by X", and the first
    // of the two in "attributed to or after X".
    let pending: Artist['attributionType'] | undefined;
    starts.forEach((start, i) => {
      const text = line.slice(start, starts[i + 1] ?? line.length).trim();
      const type = detectAttributionType(text);
      if (/[\p{Lu}\p{Lo}]/u.test(text.replace(STATEMENT, '').replace(WORK_WORDS, ''))) {
        // "After a cartoon by X and Y" says it of both.
        for (const name of text.split(/\s*\b(?:and|or)\b\s*/i)) if (name) statements.push({ text: name, type: pending ?? type });
        pending = undefined;
        return;
      }
      const last = statements.at(-1);
      const next = line.slice(starts[i + 1] ?? line.length);
      // "Salomon Weininger, workshop of", but not "Caspar Netscher, or after"
      if (!next && i > 0 && isQualified(type) && last?.type === 'named' && line.slice(0, start).trimEnd().endsWith(',')) last.type = type;
      else if (/\S\s+or(?: an?| the)?$/i.test(text) || (isQualified(type) && /^by\b/i.test(next))) pending = type;
    });
  }
  return statements;
}

const NOBODY = /^(?:(?:artist|maker) unknown|unknown|anonymous|unidentified)\b/i;

// Whether a statement names the titled maker and not only someone with the same first
// name: "John Hall" is not "John Boydell". The museum spells a last name in two ways
// ("Maratti", "Maratta"; "Le Moyne", "Lemoyne").
function namesTitled(words: Set<string>, wanted: Set<string>, surname: string): boolean {
  const shared = [...words].filter((w) => wanted.has(w));
  if (shared.length === 0) return false;
  if (words.has(surname) || shared.length > 1 || shared.length === words.size) return true;
  return [...words].some((w) => !wanted.has(w) && (w.startsWith(surname.slice(0, 2)) || w.endsWith(surname.slice(-4))));
}

// The attribution of the maker the record names. The credit holds every maker, so a
// qualifier in it may belong to another one: "Jacob Matham / after Hendrick Goltzius"
// is Matham's own work.
function attributionOf(display: string, artistTitle: string): Artist['attributionType'] {
  const titled = detectAttributionType(artistTitle);
  if (artistTitle && isQualified(titled)) return titled;
  const credit = stripHtml(display);
  const whole = detectAttributionType(credit);
  if (!isQualified(whole)) return whole;
  // The name is then the start of the credit.
  if (!artistTitle) return detectAttributionType(credit.split('(')[0]);
  if (NOBODY.test(artistTitle)) return 'anonymous';

  const wanted = nameWords(artistTitle);
  const surname = [...wanted].filter((w) => !GENERATIONS.includes(w)).at(-1) ?? '';
  // The statement that shares most with the title; then the one with the fewest other words:
  // "William Parrott" before "William Samuel Parrott".
  let best: Statement[] = [];
  let bestScore = 0;
  for (const statement of splitStatements(display)) {
    const words = new Set([...nameWords(statement.text)].filter((w) => !ROLES.has(w)));
    const shared = [...wanted].filter((w) => words.has(w)).length;
    if (!namesTitled(words, wanted, surname) || otherGeneration(words, wanted)) continue;
    const score = shared - words.size / 1000;
    if (score > bestScore) best = [];
    if (score >= bestScore) best.push(statement);
    bestScore = Math.max(bestScore, score);
  }
  // Named outright as well, or in no statement: the credit does not qualify this maker.
  if (best.length === 0 || best.some((s) => !isQualified(s.type))) return 'named';
  return best[0].type;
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
      ? attributionOf(stripHtmlKeepingLines(asString(r.artist_display)), stripHtml(artistTitle))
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
