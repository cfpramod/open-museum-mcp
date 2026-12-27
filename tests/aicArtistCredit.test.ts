import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { aicFetcher } from '../src/fetchers/aic.js';

// AIC writes every maker of a work into one `artist_display` string, usually one
// per line, and names one of them in `artist_title`. The credits below are AIC's
// own strings; the record around them is the accepted fixture.
const here = dirname(fileURLToPath(import.meta.url));
const accepted = JSON.parse(
  readFileSync(join(here, 'fixtures', 'aic-accepted.json'), 'utf-8'),
) as { data: Record<string, unknown> };

function artistOf(artist_display: string, artist_title: string | null) {
  const result = aicFetcher.normalize({
    data: { ...accepted.data, artist_display, artist_title },
  });
  if (result.status !== 'accepted') throw new Error(`rejected: ${result.reason}`);
  const { name, nationality, lifespan } = result.artwork.artist;
  return { name, nationality, lifespan };
}

describe('AIC credits that name more than one maker', () => {
  it.each([
    [
      'ends the lifespan at the maker\'s own bracket (aic:281601)',
      'Anne Claude de Caylus (French, 1692-1765) \nafter Perugino (Italian, 1445/46-1523)',
      'Anne Claude de Caylus',
      'French',
      '1692-1765',
    ],
    [
      'reads the named maker when they come second on their own line (aic:285210)',
      'Theobald Senefelder (German, 1777-1846)\nand Clemens Senefelder (German, 1783-1883)',
      'Clemens Senefelder',
      'German',
      '1783-1883',
    ],
    [
      'reads the named maker when they come second on the same line (aic:7957)',
      'With a scene after an engraving by Adriaen Collaert (c. 1560–1618) after Hans Bol (1534–1593), Ox Hunt \nBrussels',
      'Hans Bol',
      undefined,
      '1534–1593',
    ],
    [
      'matches a name across accents and numerals (aic:133293)',
      'Carl Albert von Lespilliez (German, 1723-1796)\nafter François de Cuvilliés the elder (French, 1695-1768)',
      'François de Cuvilliés, I',
      'French',
      '1695-1768',
    ],
    [
      'does not lend a factory its modeller\'s life (aic:281667)',
      'Meissen Porcelain Manufactory (German, founded 1710)\nModeled by Johann Joachim Kändler (German, 1706–1775)\nMeissen, Germany',
      'Meissen Porcelain Manufactory',
      'German',
      undefined,
    ],
    [
      'does not lend an unknown engraver the life of the painter copied (aic:267665)',
      'Unknown engraver\nafter Hendrick Goltzius (Dutch, 1558–1617)',
      'Unknown artist',
      undefined,
      undefined,
    ],
    [
      'gives no life when the record names nobody in the credit (aic:274403)',
      'Samuel Sartain (American, 1830-1906)\nafter George Peter Alexander Healy (American, 1813-1894)',
      'Unknown artist',
      undefined,
      undefined,
    ],
    [
      'gives no life when one bracket holds two people (aic:123631)',
      'Bisson Frères (Louis-Auguste Bisson, French, 1814–1876 and\nAuguste-Rosalie Bisson, French, 1826–1900)',
      'Bisson Frères',
      'Louis-Auguste Bisson',
      undefined,
    ],
  ])('%s', (_what, display, title, nationality, lifespan) => {
    expect(artistOf(display, title)).toEqual({ name: title, nationality, lifespan });
  });

  it('reads the first bracket when AIC gives no artist_title', () => {
    expect(
      artistOf(
        'Monogrammist X (French, 17th century)\nafter Francesco Salviati (Italian, 1510–1563)',
        null,
      ),
    ).toEqual({ name: 'Monogrammist X', nationality: 'French', lifespan: '17th century' });
  });
});

describe('AIC credits with one maker keep what they had', () => {
  it.each([
    [
      'an unknown maker filed under a school',
      'Artist unknown (French, 19th century)',
      'French School',
      'French',
      '19th century',
    ],
    [
      'an unknown maker filed under a community named again on the next line (aic:280867)',
      'Ceramist unknown (Zia Pueblo, active 19th century)\nPueblo of Zia, New Mexico',
      'Zia Pueblo',
      'Zia Pueblo',
      undefined,
    ],
    [
      'a second form of a forename in brackets (aic:263516)',
      'August (Ágost) Canzi (Austrian, 1808-1866)',
      'August (Ágost)  Canzi',
      'Austrian',
      '1808-1866',
    ],
    [
      'a second form of a forename on a later line (aic:78972)',
      'After a design by David II Teniers (1610–1690)\nWoven at the workshop of Gaspard (Jasper) van der Borcht (1675–1742)\nBrussels',
      'Workshop of Gaspard (Jasper) van der Borcht',
      undefined,
      '1675–1742',
    ],
    [
      'a bracket that opens the next line (aic:106465)',
      'Barrel Smith: Domenico Bonomino\n(Italian, about 1635-c. 1700)\nGunsmith: Johann Casimir Tanner\n(German, 1691- 1764)',
      'Johann Casimir Tanner',
      'German',
      '1691- 1764',
    ],
    [
      'years that follow the nationality on the next line',
      'Pietro da Cortona\nItalian (1596-1669)',
      'Pietro da Cortona',
      undefined,
      '1596-1669',
    ],
    [
      'two brackets in a row',
      'Scaldis (?) (French, 17th century)',
      'Scaldis',
      'French',
      '17th century',
    ],
    [
      'a bracket inside the maker\'s bracket',
      'Jane Doe (American (born Prussia), 1808-1866)',
      'Jane Doe',
      'American (born Prussia)',
      '1808-1866',
    ],
  ])('%s', (_what, display, title, nationality, lifespan) => {
    const got = artistOf(display, title);
    expect({ nationality: got.nationality, lifespan: got.lifespan }).toEqual({
      nationality,
      lifespan,
    });
  });

  it.each([
    [
      'the elder, titled "I", beside the younger (aic:133299)',
      'François de Cuvilliés the younger (German, 1731-1777)\nafter François de Cuvilliés the elder (French, 1695-1768)',
      'François de Cuvilliés, I',
      '1695-1768',
    ],
    [
      'a century with a capital C',
      'Unknown artist (Italian, 19th Century)',
      'Unknown Italian',
      '19th Century',
    ],
    ['years B.C.', 'Terence (Roman, 195/185–c. 159 B.C.)', 'Terence', '195/185–c. 159 B.C.'],
    ['years A.D.', 'Origen (Greek, 185-254 A.D.)', 'Origen', '185-254 A.D.'],
    [
      'a firm credited under its own name',
      'Adler and Sullivan (American, 1883-1896)\nLouis Sullivan  (American, 1856–1924)',
      'Adler & Sullivan, Architects',
      '1883-1896',
    ],
    [
      'a family firm credited under its own name',
      'Herter Brothers (American, 1864–1906)\nNew York',
      'Herter Brothers',
      '1864–1906',
    ],
    [
      'a factory whose title holds an "and" (aic:158981)',
      'Sceaux Faience Manufactory (1748–1810)\nSceaux, France',
      'Sceaux Pottery and Porcelain Factory',
      '1748–1810',
    ],
  ])('gives the lifespan of %s', (_what, display, title, lifespan) => {
    expect(artistOf(display, title).lifespan).toBe(lifespan);
  });

  it.each([
    [
      'two partners (aic:250200)',
      'Albert Sands Southworth (American, 1811-1894)\nand Josiah Johnson Hawes (American, 1808-1901)',
      'Southworth & Hawes',
    ],
    [
      'a maker and a brother (aic:249964)',
      'Edward Z. Webster (American, 1821-?) and\nIsrael B. Webster (American, 1826-?)',
      'Webster & Brother',
    ],
    [
      'brothers (aic:108919)',
      'Joseph Gilmour (American, born Scottish, born 1805) or William Gilmour (American, born Scottish, born 1807)',
      'Gilmour Brothers',
    ],
    [
      'sisters (aic:49685)',
      'Attributed to Elizabeth Patterson Saltmarsh (American, 1740–1816), Abigail Patterson (American, 1743/44–1808)',
      'Sisters of the Honorable Amos Patterson',
    ],
  ])('does not give one person\'s life to %s', (_what, display, title) => {
    const { nationality, lifespan } = artistOf(display, title);
    expect({ nationality, lifespan }).toEqual({ nationality: 'American', lifespan: undefined });
  });

  it('still strips markup that is split across lines', () => {
    const { nationality } = artistOf('Jane Doe (<b\nonclick="x">American</b\n>, 1808-1866)', 'Jane Doe');
    expect(nationality).toBe('American');
  });

  it('stays quick on a credit made of open brackets', () => {
    const started = performance.now();
    artistOf('('.repeat(200_000), 'Jane Doe');
    artistOf('a('.repeat(100_000) + ')'.repeat(100_000), 'a');
    artistOf('a () '.repeat(40_000), 'a');
    artistOf(`a (born E${' c. '.repeat(50_000)})`, 'a');
    artistOf(`a (c.${' '.repeat(200_000)}1${'9'.repeat(200_000)})`, 'a');
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe('AIC lives whose first year is approximate', () => {
  it.each([
    ['c.', 'Crispijn van de Passe I (Dutch, c. 1565–1637)\nafter Maarten de Vos (Flemish, 1532–1603)', 'Crispin van de Passe', 'c. 1565–1637'],
    ['c. without a space', 'Jan van de Velde II (Dutch, c.1593-1641)\nafter Willem Buytewech (Dutch, 1591/92-1624)', 'Jan van de Velde, II', 'c.1593-1641'],
    ['c. on both years', 'Attributed to Léonard Limosin (French, c. 1505–c. 1577)', 'Léonard Limosin', 'c. 1505–c. 1577'],
    ['two possible first years', 'Hans Bol (Netherlandish, c. 1470/75–by 1533)', 'Hans Bol', 'c. 1470/75–by 1533'],
    ['an open last year', 'Joshua Johnson (American, c. 1763–after 1825)', 'Joshua Johnson', 'c. 1763–after 1825'],
    ['circa', 'Jane Doe (Irish, circa 1721–1775)', 'Jane Doe', 'circa 1721–1775'],
    ['ca.', 'Jane Doe (ca. 1605-ca. 1671)', 'Jane Doe', 'ca. 1605-ca. 1671'],
    ['about', 'Marco Dente da Ravenna (Italian, about 1486–1527)', 'Marco Dente da Ravenna', 'about 1486–1527'],
    ['before', 'Jane Doe (French, before 1568-1617)', 'Jane Doe', 'before 1568-1617'],
    ['by', 'Jane Doe (Netherlandish, by 1520–1570)', 'Jane Doe', 'by 1520–1570'],
    ['years B.C.', 'Jane Doe (Greek, c. 620–560 B.C.)', 'Jane Doe', 'c. 620–560 B.C.'],
    ['a month in the last year (aic:132082)', 'Pieter van der Heyden (Flemish, c. 1530-after March 1572)\nafter Pieter Bruegel, the elder (Flemish, 1525/30-1569)', 'Pieter van der Heyden', 'c. 1530-after March 1572'],
  ])('reads %s', (_what, display, title, lifespan) => {
    expect(artistOf(display, title).lifespan).toBe(lifespan);
  });

  it.each([
    ['one approximate year, which dates the work and not the life', 'Jane Doe (active Rome, c. 1580/90)'],
    ['years of activity', 'Jane Doe (American, active c. 1835-1857)'],
    ['two places in one bracket', 'Jane Doe (Florence, Italy, c. 1370-1395 and Venice, Italy, 1395-c. 1420)'],
  ])('gives no life for %s', (_what, display) => {
    expect(artistOf(display, 'Jane Doe').lifespan).toBeUndefined();
  });
});

describe('AIC credits that name a birthplace', () => {
  it.each([
    ['born Paris ca. 1788-1850', 'ca. 1788-1850'],
    ['born Paris circa 1788-1850', 'circa 1788-1850'],
    ['born Paris c. 1788-1850', 'c. 1788-1850'],
    ['born Paris about 1788-1850', 'about 1788-1850'],
    ['born Paris before 1788-1850', 'before 1788-1850'],
    ['born Paris after 1788-1850', 'after 1788-1850'],
    ['born Paris by 1788-1850', 'by 1788-1850'],
    ['born Derby 1788-1850', '1788-1850'],
    ['born Paris 1800', 'born Paris 1800'],
    ['born France c. 1788', 'born France c. 1788'],
  ])('keeps the wording of the years in "%s"', (bracket, lifespan) => {
    expect(artistOf(`Jane Doe (French, ${bracket})`, 'Jane Doe').lifespan).toBe(lifespan);
  });

  it.each([
    ['the years after it (aic:259616)', 'Augustus Saint-Gaudens (American, born Ireland, 1848–1907)', 'Augustus Saint-Gaudens', 'American', '1848–1907'],
    ['the years after a birthplace of several parts (aic:143951)', 'Victor David Brenner (American, born Šiauliai, Russian Empire, now Lithuania, 1871–1924)', 'Victor David Brenner', 'American', '1871–1924'],
    ['the years after it when no nationality is given (aic:238983)', 'Designed by Eugène Emmanuel Viollet-le-Duc (born France, 1814–1879)', 'Eugène-Emmanuel Viollet-le-Duc', undefined, '1814–1879'],
    ['approximate years after it (aic:266209)', 'Engraving attributed to Jacob Sang (born Netherlands, about 1720–1786)\nAmsterdam', 'Jacob Sang', undefined, 'about 1720–1786'],
    ['years that no comma separates from it (aic:196349)', 'Jane Doe (American, born England 1874–1954)', 'Jane Doe', 'American', '1874–1954'],
    ['no life when only activity follows (aic:96609)', 'Robert, Thomas, John or William Muir (American, born Scottish, active c. 1835-1857)', 'William Muir', 'American', undefined],
    ['no life when nothing follows', 'Jane Doe (American, born England)', 'Jane Doe', 'American', undefined],
    ['a birth year', 'Israël Crispin (French, born 1616)', 'Israël Crispin', 'French', 'born 1616'],
    ['an approximate birth year', 'Louis-Pierre-Marie Courtin (French, born c. 1788)', 'Louis-Pierre-Marie Courtin', 'French', 'born c. 1788'],
  ])('gives %s', (_what, display, title, nationality, lifespan) => {
    expect(artistOf(display, title)).toEqual({ name: title, nationality, lifespan });
  });
});
