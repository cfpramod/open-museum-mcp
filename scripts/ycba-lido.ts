/**
 * Parse one saved OAI-PMH `ListRecords` page of YCBA LIDO records into the
 * compact rows of the bundled search index. Pure: no I/O, no network.
 *
 * Only records the index can serve are returned: the copyright term is
 * "Public Domain" with the CC0 URL, and the record links an image manifest.
 * That is a prefilter, not the rights decision. The adapter reads the object's
 * live IIIF manifest and gates on it before anything is returned to a caller.
 */
import { XMLParser } from 'fast-xml-parser';
import type { YcbaRecord } from '../src/fetchers/ycba.js';
import type { Artwork } from '../src/types.js';

type AttributionType = Artwork['artist']['attributionType'];
type Node = Record<string, unknown>;

// Elements that may repeat; they are always read as arrays.
const REPEATABLE = new Set([
  'record', 'titleSet', 'appellationValue', 'eventSet', 'eventActor', 'classification', 'workID', 'rightsWorkSet',
  'rightsType', 'term', 'resourceSet', 'resourceRepresentation', 'subjectConcept', 'subjectPlace', 'culture',
]);

const parser = new XMLParser({
  removeNSPrefix: true,
  ignoreAttributes: false,
  attributeNamePrefix: '@',
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  htmlEntities: true,
  // A harvested page is a trusted-size document from one museum, but it holds
  // far more than the parser's default allowance of entity references.
  processEntities: { enabled: true, maxTotalExpansions: 10_000_000, maxExpandedLength: 100_000_000 },
  isArray: (name) => REPEATABLE.has(name),
});

const CC0_URL_RE = /^https?:\/\/creativecommons\.org\/publicdomain\/zero\/1\.0\/?$/;
const MANIFEST_RE = /^https:\/\/manifests\.collections\.yale\.edu\/v2\/ycba\/obj\/(\d+)$/;
const OAI_ID_RE = /^oai:tms\.ycba\.yale\.edu:(\d+)$/;

/**
 * Qualifiers that say the named person made the work, or part of it. Lower
 * case. A qualifier that is neither here nor matched by a rule in `classify` is
 * reported by the parser, and the index build fails on it: an unread qualifier
 * must never turn into a plain named credit.
 */
const MAKER_QUALIFIERS = new Set([
  '', 'print made by', 'prints made by', 'print by', 'print engraved by', 'upper print made by', 'lower print made by',
  'verso print made by', 'engraved by', 'etched by', 'etching by', 'designed and etched by', 'drawn and etched by',
  'and engraved by', 'and etched by', 'and aquatint by', 'and one etching by', 'aquatint by', 'aquatinted by',
  'wood block engraved by', 'wood blocks engraved by', 'lettered engraver', 'line work by', 'original plate by',
  'original plate etched by', 'drawing on plate by', 'plate retouched by', 'reworked by', 'corrected by',
  'commenced by', 'completed by', 'finished by', 'print finished by', 'finished and published by',
  'with later additions by', 'hand colored by', 'colored by', 'hand colored in gouache', 'drawn by', 'drawing by',
  'single drawing by', 'sketched by', 'painted by', 'photograph by', 'modeled by', 'design by', 'designed by',
  'figures by', 'figure by', 'figures etched by', 'figures engraved by', 'figures and landscape engraved by',
  'landscape by', 'landscape engraved by', 'and landscape by', 'and background by', 'portrait by',
  'portraits engraved by', 'center engraved by', 'center portrait engraved by', 'frontispiece by', 'verso by',
  'verso etched by', 'flower basket and some of the draperies by', 'sir',
]);

/** What a qualifier says about the name it sits on. */
type Reading =
  | AttributionType
  | 'superseded' // no longer the museum's attribution: neither credited nor searchable
  | 'not-maker' // publisher, printer, patron, writer
  | 'alias' // another name for a maker: searchable only
  | 'alternative' // "or": leaves the name before it uncertain too
  | 'continuation'; // "and": reads as the qualifier before it

const RULES: Array<[RegExp, Reading]> = [
  [/\b(formerly|erroneously|previously)\b/, 'superseded'],
  [/^(as|alias)$/, 'alias'],
  [/\bafter\b|\bcopy of\b|^drawn from\b|^intermediary\b/, 'after'],
  [
    /\b(published|sold|issued|commissioned|printed|printing|text|written|compiled|edited|directed|direction|cast|rubbed|manufactured|produced|related to|identifying|mounted on)\b/,
    'not-maker',
  ],
  [/\b(studio|workshop|office) of\b/, 'workshop'],
  [/\bcircle of\b/, 'circle'],
  [/\b(follower|pupil|imitator|style|manner)\b/, 'follower'],
  [/^(and \/ )?or\b/, 'alternative'],
  [/\b(attributed|possibly|perhaps)\b|\?/, 'attributed'],
  [/^and( by| the house of)?$/, 'continuation'],
];

function classify(qualifier: string): Reading | undefined {
  const q = qualifier.toLowerCase().replace(/\s+/g, ' ').trim();
  if (MAKER_QUALIFIERS.has(q)) return 'named';
  return RULES.find(([re]) => re.test(q))?.[1];
}

const list = (v: unknown): Node[] => (Array.isArray(v) ? (v as Node[]) : v && typeof v === 'object' ? [v as Node] : []);
const node = (v: unknown): Node => list(v)[0] ?? {};

/** The text of an element, whether or not it also carries attributes. */
function text(v: unknown): string {
  const one = Array.isArray(v) ? v[0] : v;
  if (typeof one === 'string') return one.trim();
  if (one && typeof one === 'object') return text((one as Node)['#text']);
  return '';
}

/** The preferred appellation among siblings, else the first. */
function preferred(values: unknown): string {
  const all = list(values).length ? (values as unknown[]) : [];
  const pick = all.find((a) => (a as Node)?.['@pref'] === 'preferred') ?? all[0];
  return text(pick);
}

const unique = (values: string[]): string[] => [...new Set(values.filter(Boolean))];

interface Maker {
  name: string;
  type: AttributionType;
}

/** The artist line and attribution type, plus every name worth searching by. */
function attribution(
  production: Node,
  unread: Set<string>,
): { artist: string; type: AttributionType; names: string[] } {
  const makers: Maker[] = [];
  const aliases: string[] = [];
  // What the previous actor's qualifier said, for "and" and "or".
  let previous: AttributionType | 'superseded' | 'not-maker' = 'named';
  for (const actor of list(production.eventActor)) {
    const inRole = node(actor.actorInRole);
    const qualifier = text(inRole.attributionQualifierActor);
    const name = preferred(node(node(inRole.actor).nameActorSet).appellationValue);
    let reading = classify(qualifier);
    if (reading === undefined) {
      // Not credited: the build refuses to ship until the qualifier is listed.
      unread.add(qualifier);
      reading = 'not-maker';
    }
    if (reading === 'alias') {
      aliases.push(name);
      continue;
    }
    if (reading === 'continuation') reading = previous;
    if (reading === 'alternative') {
      // "X or Y": neither is certain. "after X or Y" stays "after".
      if (previous === 'named') {
        for (const m of makers) if (m.type === 'named') m.type = 'attributed';
        reading = 'attributed';
      } else {
        reading = previous;
      }
    }
    previous = reading;
    if (reading === 'superseded' || reading === 'not-maker') continue;
    if (name && !/^(unknown|anonymous|unidentified)\b/i.test(name)) makers.push({ name, type: reading });
  }
  // "Print made by X, after Y": X made this object, Y designed the original. A
  // named maker is credited alone: a "circle of" or "attributed to" name beside
  // one is not a co-maker. With no named maker, the first kind of qualified
  // credit is used. Every other name stays searchable.
  const direct = makers.filter((m) => m.type !== 'after');
  const pool = direct.length > 0 ? direct : makers;
  const kind = pool.some((m) => m.type === 'named') ? 'named' : pool[0]?.type;
  const credited = pool.filter((m) => m.type === kind);
  return {
    artist: unique(credited.map((m) => m.name)).join(', '),
    type: kind ?? 'anonymous',
    names: unique([...makers.map((m) => m.name), ...aliases]),
  };
}

function year(v: unknown): number | null {
  const m = /^(-?\d{1,4})(?:-\d{2}){0,2}$/.exec(text(v));
  if (!m) return null;
  const n = Number(m[1]);
  return n === 0 ? null : n;
}

function isPublicDomain(admin: Node): boolean {
  const terms = list(node(admin.rightsWorkWrap).rightsWorkSet)
    .flatMap((set) => list(set.rightsType))
    .flatMap((type) => (Array.isArray(type.term) ? type.term : []))
    .map((t) => text(t));
  return (
    terms.some((t) => t.toLowerCase() === 'public domain') &&
    terms.some((t) => CC0_URL_RE.test(t)) &&
    !terms.some((t) => /\brightsstatements\b/i.test(t))
  );
}

function parseRecord(record: Node, unread: Set<string>): YcbaRecord | null {
  const id = OAI_ID_RE.exec(text(node(record.header).identifier))?.[1];
  const lido = node(node(record.metadata).lido);
  const admin = node(lido.administrativeMetadata);
  if (!id || !isPublicDomain(admin)) return null;

  const linksManifest = list(node(admin.resourceWrap).resourceSet)
    .flatMap((set) => list(set.resourceRepresentation))
    .some((r) => MANIFEST_RE.exec(text(r.linkResource))?.[1] === id);
  if (!linksManifest) return null;

  const descriptive = node(lido.descriptiveMetadata);
  const identification = node(descriptive.objectIdentificationWrap);
  const titles = list(node(identification.titleWrap).titleSet);
  const title = preferred((titles.find((t) => t['@type'] === 'Repository title') ?? titles[0])?.appellationValue);

  const events = list(node(descriptive.eventWrap).eventSet).map((set) => node(set.event));
  const production = events.find((e) => text(node(e.eventType).term) === 'production') ?? {};
  const maker = attribution(production, unread);
  const date = node(production.eventDate);

  const classification = node(node(node(descriptive.objectClassificationWrap).classificationWrap).classification);
  const inventory = list(node(node(identification.repositoryWrap).repositorySet).workID).find(
    (w) => w['@type'] === 'inventory number',
  );

  const subject = node(node(node(node(descriptive.objectRelationWrap).subjectWrap).subjectSet).subject);
  const keywords = unique([
    ...list(subject.subjectConcept).map((s) => text(s.term)),
    ...list(subject.subjectPlace).map((p) => text(p.displayPlace)),
    ...maker.names.filter((n) => !maker.artist.includes(n)),
  ]).join('; ');

  return {
    i: id,
    n: text(inventory),
    t: title,
    r: maker.artist,
    y: maker.type,
    o: text(classification.term),
    m: text(node(production.eventMaterialsTech).displayMaterialsTech),
    x: text(node(node(identification.objectMeasurementsWrap).objectMeasurementsSet).displayObjectMeasurements),
    d: text(date.displayDate),
    a: year(node(date.date).earliestDate),
    b: year(node(date.date).latestDate),
    c: text(node(production.culture).term),
    k: keywords,
  };
}

/** Rows for one page. Qualifiers no rule reads are added to `unread`. */
export function parseYcbaLidoPage(xml: string, unread: Set<string> = new Set()): YcbaRecord[] {
  const page = parser.parse(xml) as Node;
  const records = list(node(node(page['OAI-PMH']).ListRecords).record);
  return records.map((r) => parseRecord(r, unread)).filter((r): r is YcbaRecord => r !== null);
}
