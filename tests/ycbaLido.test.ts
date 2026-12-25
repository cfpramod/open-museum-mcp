import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseYcbaLidoPage } from '../scripts/ycba-lido.js';

const here = dirname(fileURLToPath(import.meta.url));
// Real records from YCBA's OAI-PMH harvester (harvested 2026-12-23), with the
// exhibition, publication and acquisition events removed. Object numbers:
//   5007 painting (Stubbs), 7 painting with a "Formerly attributed to" name,
//   1965 print ("Print made by" / "after" / "Published by"),
//   3434 print with a "Circle of" name beside its printmaker,
//   1686 "Copyright Undetermined", 1960 public domain with no IIIF manifest.
const XML = readFileSync(join(here, 'fixtures', 'ycba-lido-listrecords.xml'), 'utf-8');
const records = new Map(parseYcbaLidoPage(XML).map((r) => [r.i, r]));

describe('parseYcbaLidoPage', () => {
  it('keeps only public-domain records that link an image manifest', () => {
    expect([...records.keys()].sort()).toEqual(['1965', '3434', '5007', '7']);
  });

  it('reads the catalogue fields of a painting', () => {
    expect(records.get('5007')).toMatchObject({
      i: '5007',
      n: 'B1977.14.73',
      t: 'Horse Frightened by a Lion',
      r: 'George Stubbs',
      y: 'named',
      d: 'between 1762 and 1768',
      a: 1762,
      b: 1768,
      m: 'Oil on canvas',
      o: 'Painting',
      x: '27 3/4 × 41 inches (70.5 × 104.1 cm)',
      c: 'British',
    });
    expect(records.get('5007')!.k.toLowerCase()).toContain('horse');
  });

  it('never credits a superseded ("Formerly attributed to") name', () => {
    const r = records.get('7')!;
    expect(r.r).toBe('');
    expect(r.y).toBe('anonymous');
    expect(r.k).not.toContain('Leader');
  });

  it('credits the printmaker, not the publisher, and keeps the original designer searchable', () => {
    const r = records.get('1965')!;
    expect(r.r).toBe('Matthew Dubourg');
    expect(r.y).toBe('named');
    expect(r.k).toContain('John Augustus Atkinson');
    expect(r.r).not.toContain('Orme');
  });

  it('never credits a "Circle of" name as a co-maker beside the named maker', () => {
    const r = records.get('3434')!;
    expect(r.r).toBe('George Richmond');
    expect(r.y).toBe('named');
    expect(r.k).toContain('William Blake');
  });

  it('drops a record whose copyright term is anything but Public Domain with the CC0 URL', () => {
    const inCopyright = XML.replaceAll('https://creativecommons.org/publicdomain/zero/1.0/', 'https://rightsstatements.org/vocab/InC/1.0/');
    expect(parseYcbaLidoPage(inCopyright)).toEqual([]);
  });

  it('decodes XML entities in text', () => {
    const xml = XML.replace('>Horse Frightened by a Lion<', '>Horse &amp; Lion &#233;tude<');
    expect(parseYcbaLidoPage(xml).find((r) => r.i === '5007')!.t).toBe('Horse & Lion étude');
  });

  it('maps attribution qualifiers onto the engine attribution types', () => {
    const cases: Array<[string, string]> = [
      ['Attributed to', 'attributed'],
      ['Studio of', 'workshop'],
      ['Circle of', 'circle'],
      ['Follower of', 'follower'],
      ['Imitator of', 'follower'],
      ['after', 'after'],
    ];
    for (const [qualifier, type] of cases) {
      const xml = XML.replace('>Formerly attributed to</lido:attributionQualifierActor>', `>${qualifier}</lido:attributionQualifierActor>`)
        // Leave the qualified name as the record's only named maker.
        .replace(/<lido:eventActor>(?:(?!<\/lido:eventActor>)[\s\S])*?>unknown artist<[\s\S]*?<\/lido:eventActor>/, '');
      const r = parseYcbaLidoPage(xml).find((x) => x.i === '7')!;
      expect([qualifier, r.r, r.y]).toEqual([qualifier, 'Benjamin Williams Leader', type]);
    }
  });

  // Record 7 with its one named production actor carrying each qualifier.
  const only = (qualifier: string) => {
    const xml = XML.replace('>Formerly attributed to</lido:attributionQualifierActor>', `>${qualifier}</lido:attributionQualifierActor>`)
      .replace(/<lido:eventActor>(?:(?!<\/lido:eventActor>)[\s\S])*?>unknown artist<[\s\S]*?<\/lido:eventActor>/, '');
    const unread = new Set<string>();
    const r = parseYcbaLidoPage(xml, unread).find((x) => x.i === '7')!;
    return { credit: [r.r, r.y], keywords: r.k, unread: [...unread] };
  };
  const LEADER = 'Benjamin Williams Leader';

  it('reads each qualifier for what it says, never as a plain name', () => {
    const cases: Array<[string, string, string]> = [
      ['Erroneously attributed to', '', 'anonymous'],
      ['Print formerly attributed to', '', 'anonymous'],
      ['Previously attributed after', '', 'anonymous'],
      ['Pupil of', LEADER, 'follower'],
      ['Style of', LEADER, 'follower'],
      ['in the manner of', LEADER, 'follower'],
      ['OR after', LEADER, 'after'],
      ['Print made after', LEADER, 'after'],
      ['Copy of print by', LEADER, 'after'],
      ['Print attributed to', LEADER, 'attributed'],
      ['?', LEADER, 'attributed'],
      ['and studio of', LEADER, 'workshop'],
      ['and circle of', LEADER, 'circle'],
      ['Re-published by', '', 'anonymous'],
      ['Sold by', '', 'anonymous'],
      ['Print made by', LEADER, 'named'],
    ];
    for (const [qualifier, artist, type] of cases) {
      expect([qualifier, ...only(qualifier).credit]).toEqual([qualifier, artist, type]);
    }
  });

  it('does not credit a qualifier it cannot read, and reports it', () => {
    const r = only('Dreamt up by');
    expect(r.credit).toEqual(['', 'anonymous']);
    expect(r.unread).toEqual(['Dreamt up by']);
  });

  it('keeps an alias searchable without crediting it', () => {
    const r = only('alias');
    expect(r.credit).toEqual(['', 'anonymous']);
    expect(r.keywords).toContain(LEADER);
  });

  // Record 1965: "Print made by" Dubourg, "after" Atkinson, "Published by" Orme.
  const after1965 = (find: string, qualifier: string) => {
    const xml = XML.replace(find, `>${qualifier}</lido:attributionQualifierActor>`);
    expect(xml).not.toBe(XML);
    return parseYcbaLidoPage(xml).find((x) => x.i === '1965')!;
  };

  it('reads "and" as continuing the qualifier before it', () => {
    const r = after1965('>Published by</lido:attributionQualifierActor>', 'and');
    expect([r.r, r.y]).toEqual(['Matthew Dubourg', 'named']);
    expect(r.k).toContain('Orme');
  });

  it('marks both names uncertain for "or"', () => {
    const r = after1965('>after</lido:attributionQualifierActor>', 'or');
    expect(r.y).toBe('attributed');
    expect(r.r).toContain('Matthew Dubourg');
    expect(r.r).toContain('John Augustus Atkinson');
  });
});
