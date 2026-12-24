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

/** Credits that name someone other than a maker of the work. */
const NOT_A_MAKER_RE = /^(published|printed|commissioned|text|cast|rubbed|manufactured|produced) by\b|^related to\b/i;

const QUALIFIERS: Array<[RegExp, AttributionType]> = [
  [/^studio of\b|\bworkshop of\b/i, 'workshop'],
  [/^circle of\b/i, 'circle'],
  [/^(follower|imitator) of\b/i, 'follower'],
  [/^(attributed to|perhaps|possibly)\b/i, 'attributed'],
  [/^(and )?after\b|^copy (of|after)\b/i, 'after'],
];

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
  qualifier: string;
}

/** The artist line and attribution type, plus every name worth searching by. */
function attribution(production: Node): { artist: string; type: AttributionType; names: string[] } {
  const makers: Maker[] = [];
  for (const actor of list(production.eventActor)) {
    const inRole = node(actor.actorInRole);
    const qualifier = text(inRole.attributionQualifierActor);
    // A superseded attribution is not a credit, and must not be searchable as one.
    if (/^formerly\b/i.test(qualifier) || NOT_A_MAKER_RE.test(qualifier)) continue;
    const name = preferred(node(node(inRole.actor).nameActorSet).appellationValue);
    if (name && !/^(unknown|anonymous|unidentified)\b/i.test(name)) makers.push({ name, qualifier });
  }
  const typeOf = (m: Maker): AttributionType => QUALIFIERS.find(([re]) => re.test(m.qualifier))?.[1] ?? 'named';
  // "Print made by X, after Y": X made this object, Y designed the original. A
  // named maker is credited alone: a "circle of" or "attributed to" name beside
  // one is not a co-maker. With no named maker, the first kind of qualified
  // credit is used. Every other name stays searchable.
  const direct = makers.filter((m) => typeOf(m) !== 'after');
  const pool = direct.length > 0 ? direct : makers;
  const kind = pool.some((m) => typeOf(m) === 'named') ? 'named' : pool[0] && typeOf(pool[0]);
  const credited = pool.filter((m) => typeOf(m) === kind);
  return {
    artist: unique(credited.map((m) => m.name)).join(', '),
    type: credited.length > 0 ? typeOf(credited[0]) : 'anonymous',
    names: unique(makers.map((m) => m.name)),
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
    !terms.some((t) => /rightsstatements\.org/i.test(t))
  );
}

function parseRecord(record: Node): YcbaRecord | null {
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
  const maker = attribution(production);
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

export function parseYcbaLidoPage(xml: string): YcbaRecord[] {
  const page = parser.parse(xml) as Node;
  const records = list(node(node(page['OAI-PMH']).ListRecords).record);
  return records.map(parseRecord).filter((r): r is YcbaRecord => r !== null);
}
