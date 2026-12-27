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

describe('AIC credits with the nationality and dates on the line below the name', () => {
  it.each([
    ['a plain credit (aic:281731)', 'Jacques de Gheyn II\nDutch, 1565–1629', 'Jacques de Gheyn, II', 'Dutch', '1565–1629'],
    ['an approximate first year (aic:269850)', 'Jan van de Velde II\nDutch, c. 1593-1641', 'Jan van de Velde, II', 'Dutch', 'c. 1593-1641'],
    ['a year marked as doubtful (aic:149118)', 'Suzuki Harunobu 鈴木 春信\nJapanese, 1725 (?)-1770', 'Suzuki Harunobu', 'Japanese', '1725 (?)-1770'],
    ['a birthplace (aic:250000)', 'Alexander Hesler\nAmerican, born Canada, 1823-1895', 'Alexander Hesler', 'American', '1823-1895'],
    ['years of activity only (aic:223520)', 'Adachi Ginko\nJapanese, active c. 1874-97', 'Adachi Ginko', 'Japanese', undefined],
    ['a founding year only (aic:220562)', 'Sèvres Porcelain Manufactory\nFrench, founded 1740', 'Manufacture nationale de Sèvres', 'French', undefined],
    ['a second name in brackets at the end', 'Utagawa Kunisada I (Toyokuni III)\nJapanese, 1786-1864', 'Utagawa Kunisada I (Toyokuni III)', 'Japanese', '1786-1864'],
    ['a second name in brackets inside the name', 'August (Ágost) Canzi\nAustrian, 1808-1866', 'August Canzi', 'Austrian', '1808-1866'],
    ['a place after the dates', 'Isaac Liger\nEnglish, 1690-1730\nLondon, England', 'Isaac Liger', 'English', '1690-1730'],
    ['a hedged nationality', 'W. B.\nprobably English, 19th century', 'W. B.', 'probably English', '19th century'],
    ['two possible nationalities', 'John Doe\nBritish or German, 1700-1750', 'John Doe', 'British or German', '1700-1750'],
    ['a school in brackets', 'John Doe\nItalian (Florence), 1400-1450', 'John Doe', 'Italian (Florence)', '1400-1450'],
    ['a blank line between', 'John Doe\n\nFrench, 1700-1750', 'John Doe', 'French', '1700-1750'],
    ['the second of two makers (aic:241998)', 'Martin-Guillaume Biennais\nFrench, 1764-1843\nPierre-Benoît Lorillon\nFrench, 1757-1816\nParis, France', 'Pierre-Benoît Lorillon', 'French', '1757-1816'],
    ['the firm, not its partner (aic:239956)', 'Burnham & Root\nAmerican, 1873–1891\nJohn W. Root\nAmerican, 1850–1891', 'Burnham and Root', 'American', '1873–1891'],
  ])('reads %s', (_what, display, title, nationality, lifespan) => {
    expect(artistOf(display, title)).toEqual({ name: title, nationality, lifespan });
  });

  it.each([
    ['a place and dates (aic:241013)', 'Clichy Glassworks\nClichy, France, 1837-1885', 'Clichy Glasshouse'],
    ['where and when the work was made', 'Jane Doe\nBrussels, 1525/32', 'Jane Doe'],
    ['the maker of another line', 'Jane Doe\nafter John Smith\nEnglish, 1700-1750', 'Jane Doe'],
    ['a second maker on one line (aic:196322)', 'Jane Doe\nEdward Herbert Bennett, American, born England, 1874-1954', 'Jane Doe'],
  ])('does not read %s', (_what, display, title) => {
    const { nationality, lifespan } = artistOf(display, title);
    expect({ nationality, lifespan }).toEqual({ nationality: undefined, lifespan: undefined });
  });

  it.each([
    ['below the name (aic:84233)', 'Unknown Artist\nPossibly Swiss, 17th century', 'Peter Paul Rubens'],
    ['in a bracket', 'Unknown artist (Italian, 17th century)', 'Peter Paul Rubens'],
  ])('does not give an unknown maker\'s facts, %s, to a named artist', (_what, display, title) => {
    const { nationality, lifespan } = artistOf(display, title);
    expect({ nationality, lifespan }).toEqual({ nationality: undefined, lifespan: undefined });
  });

  it.each([
    ['a school named by nationality', 'French School'],
    ['a named school', 'Utagawa School'],
    ['nobody', 'Anonymous'],
  ])('gives an unknown maker\'s facts to %s', (_what, title) => {
    expect(artistOf('Artist unknown\nFrench, 19th century', title).lifespan).toBe('19th century');
  });

  it.each([
    ['a people the credit spells differently (aic:109288)', 'Artist unknown (Nazca)\nPalpa Valley, South coast, Peru', 'Nasca', 'Nazca', undefined],
    ['a community (aic:180498)', 'Woodworker unknown (American, 19th century)\nCanterbury or Enfield, New Hampshire', 'Shaker', 'American', '19th century'],
  ])('keeps an unknown maker\'s facts for %s', (_what, display, title, nationality, lifespan) => {
    expect(artistOf(display, title)).toEqual({ name: title, nationality, lifespan });
  });

  it.each([
    ['the father in the credit (aic:19075)', 'Torii Kiyonobu I\nJapanese, 1664-1729', 'Torii Kiyonobu II'],
    ['the son in the credit (aic:264804)', 'After Jacques de Gheyn II \nDutch, 1565–1629', 'Jacques de Gheyn, III'],
    ['the elder, beside a relative (aic:84002)', 'After Jan van de Velde, I (Dutch, c. 1568-1623)\nor Adriaen van de Velde (Dutch, 1636-1672)', 'Jan van de Velde, II'],
  ])('does not mix up generations: %s', (_what, display, title) => {
    expect(artistOf(display, title).lifespan).toBeUndefined();
  });

  it.each([
    ['only the credit gives one (aic:11706)', 'John Flaxman, II\nEnglish, 1755-1826', 'John Flaxman', '1755-1826'],
    ['only the title gives one (aic:115704)', 'Philippe Jacques de Loutherbourg\nFrench, 1740–1812', 'Philippe Jacques de Loutherbourg, II', '1740–1812'],
    ['the two names share one', 'Utagawa Kunisada I (Toyokuni III)\nJapanese, 1786-1864', 'Utagawa Toyokuni III', '1786-1864'],
  ])('accepts a generation number when %s', (_what, display, title, lifespan) => {
    expect(artistOf(display, title).lifespan).toBe(lifespan);
  });

  it.each(['Circle', 'Follower', 'Imitator', 'Manner', 'Pupil', 'Style'])(
    'does not match "%s of" one artist with the same words before another (as in aic:112615)',
    (word) => {
      const { nationality, lifespan } = artistOf(
        `${word} of Stefano della Bella\nItalian, 1610-1664`,
        `${word} of Jacques Callot`,
      );
      expect({ nationality, lifespan }).toEqual({ nationality: undefined, lifespan: undefined });
    },
  );

  it('finds the artist a follower is named after (aic:82678)', () => {
    const display = 'Attributed to William Blake (English, 1757-1827)\nor a follower of William Blake';
    expect(artistOf(display, 'Follower of William Blake').lifespan).toBe('1757-1827');
  });

  it('drops a closing bracket that was never opened (aic:267842)', () => {
    expect(artistOf('Jan Harmensz Muller \nDutch, 1571–1628)', 'Jan Harmensz. Muller').lifespan).toBe('1571–1628');
  });

  it('adds no maker after a dated line that ends the credit', () => {
    expect(artistOf('Jane Doe\nFrench, 1700-1750', 'Undefined').nationality).toBeUndefined();
  });

  it('leaves a maker who has their own bracket alone', () => {
    const { lifespan } = artistOf('Jane Doe (French, 1700-1750)\nEnglish, 1800-1850', 'Jane Doe');
    expect(lifespan).toBe('1700-1750');
  });

  it('stays quick on many lines', () => {
    const started = performance.now();
    artistOf('a\nFrench, 1\n'.repeat(30_000), 'a');
    artistOf('\n'.repeat(200_000), 'a');
    artistOf(`a\nFrench${' ('.repeat(100_000)}, 1700-1750`, 'a');
    // Lines that name nobody, after many makers.
    artistOf('a (1) b (2) '.repeat(40_000) + '\n'.repeat(40_000), 'a');
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe('AIC credits: whose facts they are', () => {
  const none = { nationality: undefined, lifespan: undefined };
  const factsOf = (display: string, title: string | null) => {
    const { nationality, lifespan } = artistOf(display, title);
    return { nationality, lifespan };
  };

  it.each(['480–400 BCE', '480–400 B.C.E.', '480–400 BC', '20 BC–50 CE', '20 B.C.–50 C.E.'])(
    'reads the era in "%s" as part of the date',
    (life) => {
      expect(factsOf(`Jane Doe (Greek, ${life})`, 'Jane Doe')).toEqual({ nationality: 'Greek', lifespan: life });
    },
  );

  it('still sees a second person after an era', () => {
    expect(factsOf('Jane Doe (Greek, 480–400 BCE and Cecilia Roe)', 'Jane Doe').lifespan).toBeUndefined();
  });

  it('reads two nationalities joined by "and" on the line below', () => {
    expect(factsOf('John Doe\nFrench and American, 1700–1750', 'John Doe')).toEqual({
      nationality: 'French and American',
      lifespan: '1700–1750',
    });
  });

  it.each(['Clichy and Paris, 1837-1885', 'Gillinder and Sons, 1861–1930'])(
    'does not read "%s" as a nationality and dates',
    (line) => {
      expect(factsOf(`John Doe\n${line}`, 'John Doe')).toEqual(none);
    },
  );

  it('keeps a one-word name on the next line apart from the maker above it', () => {
    const display = 'Unknown engraver\nRembrandt (1606–1669)';
    expect(factsOf(display, 'Rembrandt').lifespan).toBe('1606–1669');
    expect(factsOf(display, 'Unknown engraver')).toEqual(none);
  });

  it.each([
    'Josiah Johnson Hawes\nAmerican, 1808-1901\nAlbert Sands Southworth\nAmerican, 1811-1894',
    'Albert Sands Southworth\nAmerican, 1811-1894\nJosiah Johnson Hawes\nAmerican, 1808-1901',
  ])('gives a pair neither partner\'s life, in either order', (display) => {
    expect(factsOf(display, 'Southworth & Hawes').lifespan).toBeUndefined();
  });

  it('keeps the dates of a credit that names the pair', () => {
    expect(factsOf('Southworth & Hawes\nAmerican, 1843–1863', 'Southworth & Hawes').lifespan).toBe('1843–1863');
  });

  it.each([
    ['a birthplace', 'Artist unknown\nAmerican, born Washington, 1800–1850', 'George Washington'],
    ['a lone birthplace', 'Artist unknown\nAmerican, born Washington, 1800–1850', 'Washington'],
    ['a nationality that is a surname', 'Artist unknown\nItalian, 19th century', 'John French'],
    ['the unknown maker\'s own nationality', 'Artist unknown (French, 1700–1750)', 'John French'],
  ])('does not match an unknown maker to a named artist on %s', (_what, display, title) => {
    expect(factsOf(display, title)).toEqual(none);
  });

  it.each([
    ['Artist unknown (Hopi)', 'Hopi Tribe', 'Hopi'],
    ['Artist unknown (Ancestral Puebloan)', 'Ancestral Pueblo', 'Ancestral Puebloan'],
    ['Artist unknown (Chinese, made for the American market)', 'Chinese export porcelain', 'Chinese'],
    ['Artist unknown (Japanese, active 19th century)', 'Utagawa School', 'Japanese'],
    ['Artist unknown\nAustrian, 19th century', 'Anonymous', 'Austrian'],
  ])('still describes an unnamed maker: %s, titled %s', (display, title, nationality) => {
    expect(factsOf(display, title).nationality).toBe(nationality);
  });

  it('matches names written with character references or markup', () => {
    const facts = { nationality: 'French', lifespan: '1846–1904' };
    expect(factsOf('&#201;mile Gall&#233; (French, 1846–1904)', 'Émile Gallé')).toEqual(facts);
    expect(factsOf('Émile Gallé (French, 1846–1904)', '&#201;mile Gall&#233;')).toEqual(facts);
    expect(factsOf('<i>Émile</i> Gallé\n<b>French</b>, 1846&#8211;1904', 'Émile Gallé')).toEqual(facts);
  });

  it('decodes a credit once only', () => {
    expect(factsOf('Jane Doe (&amp;lt;b&amp;gt;, 1700–1750)', 'Jane Doe').nationality ?? '').not.toContain('<');
  });

  it('takes facts from the first maker only when there is no title', () => {
    expect(factsOf('Jane Doe\nJohn Smith (Dutch, 1606-1669)', null)).toEqual(none);
    // aic:200463
    expect(factsOf('Unknown Artist \nwritten by Paul Hervieu (French, 1857-1915)', '')).toEqual(none);
    expect(factsOf('Jane Doe (Dutch, 1606-1669)', null)).toEqual({ nationality: 'Dutch', lifespan: '1606-1669' });
    // aic:250005
    expect(factsOf('Montgomery Simons\nAmerican, 1817-1877', null)).toEqual({
      nationality: 'American',
      lifespan: '1817-1877',
    });
  });
});
