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
  if (result.status !== 'accepted') throw new Error(`rejected: ${result.rejection.reason}`);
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
      'French',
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

describe('AIC nationalities that are something else', () => {
  it.each([
    ['a factory\'s French name (aic:241013)', 'Clichy Glassworks (Cristalleries de Clichy)\nClichy, France, 1837-1885', 'Clichy Glasshouse'],
    ['a period of the factory (aic:222688)', 'Worcester Porcelain Factory (Warmstry House Period, 1751–1783)\nWorcester, England, founded 1751', 'Worcester Porcelain Factory'],
    ['a present-day place name (aic:142766)', 'Roman; minted in Smyrna, Ionia (now Izmir, Turkey)', 'Ancient Roman'],
    ['a country (aic:157557)', 'Johann Heinrich Hess (Germany, born 1746)\nafter Jean-Baptiste Pillement (French, 1728-1808)', 'Johann Heinrich Hess'],
    ['a place of activity (aic:151562)', 'Marked by Matthäus Baur II (active Augsburg [now Germany], 1681–1728)\nAugsburg (now Germany)', 'Matthäus Baur, II'],
    ['a place whose old name holds a nationality (aic:36628)', 'Poland (formerly German Silesia)', null],
    ['a colony (aic:264796)', 'West Indies or Asia (possibly Dutch-colonized Indonesia)', null],
    ['a question mark (aic:220750)', 'India, Coromandel Coast (?)\nFound in the Toraja area of Sulawesi, Indonesia', null],
    ['years joined to a nationality', 'Marcantonio Raimondi (after 1510, Italian 1480-1534)', 'Marcantonio Raimondi'],
    ['a remark', 'China (for the American market)', null],
    ['a second name', 'Shunko (Harumitsu)\nJapanese, dates unknown', 'Shunko'],
    ['the city of an unknown artist (aic:129300)', 'Unknown Artist (Augsburg, 15th century)', 'Unknown'],
  ])('does not show %s', (_what, display, title) => {
    expect(artistOf(display, title).nationality).toBeUndefined();
  });

  it.each([
    ['El Greco (aic:87479)', 'El Greco (Doménikos Theotokópoulos; Greek, active in Spain, 1541–1614)', 'Domenico Theotokópoulos, called El Greco', 'Greek', '1541–1614'],
    ['Clodion (aic:108580)', 'Clodion (Claude Michel; French, 1738–1814)', 'Clodion, (Claude Michel)', 'French', '1738–1814'],
    ['Pisanello (aic:143945)', 'Pisanello (Antonio Pisano; Italian, c. 1395-c. 1455)', 'Pisanello', 'Italian', 'c. 1395-c. 1455'],
    ['the Bisson brothers (aic:123631)', 'Bisson Frères (Louis-Auguste Bisson, French, 1814–1876 and\nAuguste-Rosalie Bisson, French, 1826–1900)', 'Bisson Frères', 'French', undefined],
  ])('reads the nationality after the real name: %s', (_what, display, title, nationality, lifespan) => {
    expect(artistOf(display, title)).toEqual({ name: title, nationality, lifespan });
  });

  it('reads the line below a name with two more names in brackets (aic:23821)', () => {
    const { nationality, lifespan } = artistOf(
      'Utagawa Kunisada III (Kunimasa IV, Toyokuni V)\nJapanese, 1848–1920',
      'Utagawa Kunisada III (Kunimasa IV, Toyokuni V)',
    );
    expect({ nationality, lifespan }).toEqual({ nationality: 'Japanese', lifespan: '1848–1920' });
  });

  it.each([
    ['Ceramist unknown (Moche)\nNorth coast, Peru', 'Moche', 'Moche'],
    ['Navajo (Diné)\nArizona, New Mexico, and Utah, United States', 'Navajo (Diné)', 'Diné'],
    ['Ceramist unknown (possibly Ancestral Puebloan)\nNew Mexico', 'Ancestral Pueblo', 'possibly Ancestral Puebloan'],
    ['Ceramist unknown (Zia Pueblo, active 19th century)\nPueblo of Zia, New Mexico', 'Zia Pueblo', 'Zia Pueblo'],
    ['Nampeyo (Hopi-Tewa Corn Clan, 1859–1942)\nHopi, First Mesa, Arizona', 'Nampeyo', 'Hopi-Tewa Corn Clan'],
    ['Made by Olówè of Ìsè (Yoruba, born 1873–77; died 1938)\nNigeria', 'Olowe of Ise', 'Yoruba'],
    ['Artist unknown (Southern Cheyenne, Tsistsistas)', 'Cheyenne', 'Southern Cheyenne'],
    ['Artist unknown (Upper Missouri River Tribe)\nMissouri', 'Missouri', 'Upper Missouri River Tribe'],
    ['Unknown artist (Genoese ?, 18th century)', 'Unknown artist', 'Genoese ?'],
    ['John Doe (Franco-Flemish, 1500-1550)', 'John Doe', 'Franco-Flemish'],
    ['John Doe (Northern Netherlandish, 1500-1550)', 'John Doe', 'Northern Netherlandish'],
    ['Nicholas of Verdun (French [Lorraine] or Mosan, active 1181–1205)', 'Nicholas of Verdun', 'French [Lorraine] or Mosan'],
    ['Pierre Fromery (Prussian, born France, 1644-1738)', 'Pierre Fromery', 'Prussian'],
  ])('keeps a people, a culture or a qualified nationality: %s', (display, title, nationality) => {
    expect(artistOf(display, title).nationality).toBe(nationality);
  });
});

describe('AIC credits where a firm and a person share a name', () => {
  it.each([
    ['a firm its founder\'s life (aic:71282)', 'Designed by Alexander Morton (Scottish, 1844–1921)', 'Alexander Morton & Co.'],
    ['an incorporated firm its founder\'s life (aic:90908)', 'Theodore B. Starr\nAmerican, 1837–1907', 'Theodore B. Starr Inc.'],
    ['a firm one partner\'s life (aic:228209)', 'Furne Fils and H. Tournier, French, Charles Paul Furne (1824-1880), Charles Furne (1794-1859)', 'Furne Fils & H. Tournier'],
    ['a person the years of the family firm (aic:71766)', 'Enoch Wood & Sons\nEnglish, 1818–1846', 'Enoch Wood'],
    ['a person the years of a manufactory (aic:55129)', 'Joseph Hannong Manufactory\nFrench, 1760-1781', 'Joseph Adam Hannong'],
    ['a person the years of a company (aic:192781)', 'Tiffany Glass and Decorating Company (American, 1894–1902)', 'Louis Comfort Tiffany'],
    ['one of two partners their firm\'s years (aic:135398)', 'J.T. and E.M. Edwards\nAmerican, 1852–1864\nChicago', 'E. M. Edwards'],
    ['one of two brothers their years (aic:97682)', 'Johannes and Lucas van Doetecum (Flemish, active in Antwerp, 1554-1575)', 'Johannes van Doetecum'],
  ])('does not give %s', (_what, display, title) => {
    expect(artistOf(display, title).lifespan).toBeUndefined();
  });

  it.each([
    ['the firm\'s own', 'Architect: D. H. Burnham & Co. (American, 1896-1912)', 'D.H. Burnham & Co.', '1896-1912'],
    ['the firm\'s own, after its founder (aic:147464)', 'Manufactured by Christophe-Philippe Oberkampf (naturalized French, 1738-1815), Oberkampf Manufactory (French, 1760-1843)', 'Oberkampf Manufactory', '1760-1843'],
    ['the firm\'s own, where only the title says it is one', 'A. & D. H. Chambers (American, 1841–1889)', 'A. & D. H. Chambers (firm)', '1841–1889'],
    ['the studio\'s own (aic:260451)', 'Tiffany Studios (American, 1902–32)', 'Tiffany Studios (Firm)', '1902–32'],
    ['a partnership\'s, named in another order', 'Newell Harding & Co.\nAmerican, 1859–1862', 'Harding, Newell and Company', '1859–1862'],
    ['a firm\'s own, with a title in another language (aic:105798)', 'Sèvres Porcelain Manufactory (1756–present)\nSèvres, France', 'Manufacture nationale de Sèvres', '1756–present'],
    ['a firm\'s own, titled as glass works (aic:187826)', 'Mount Washington Glass Co.\nAmerican, 1837-1900', 'Mount Washington Glass Works', '1837-1900'],
    ['a person\'s, after a list of parts (aic:106263)', 'Crossguard and Pommel: attributed to Gottfried Christian Leygebe\nGerman, Nuremberg, 1630-1683', 'Gottfried Christian Leygebe', '1630-1683'],
    ['a person\'s, for two tasks (aic:65167)', 'After a design by, and woven at the workshop of, Karel van Mander the Younger (1579–1623)', 'Karel van Mander, II', '1579–1623'],
    ['the master of a workshop\'s', 'Workshop of Hendrick Goltzius \nDutch, 1558–1617', 'Hendrick Goltzius', '1558–1617'],
    ['the master\'s, credited with his workshop', 'Michael Wolgemut and Workshop (German, 1434/37–1519)', 'Michel Wolgemut', '1434/37–1519'],
    ['the master\'s, for his workshop', 'Rembrandt van Rijn (Dutch, 1606–1669)', 'Workshop of Rembrandt van Rijn', '1606–1669'],
    ['a person\'s, reproduced by a firm', 'Printed by Smith & Co. after Peter Paul Rubens (Flemish, 1577-1640)', 'Peter Paul Rubens', '1577-1640'],
    ['a person\'s, credited after others', 'Engraved by John Slack and others after Robert Smirke (English, 1752–1845)', 'Robert Smirke', '1752–1845'],
    ['a person\'s, after works by them', 'After works by Guido Reni (Italian, 1575–1642) and other artists', 'Guido Reni', '1575–1642'],
  ])('keeps %s', (_what, display, title, lifespan) => {
    expect(artistOf(display, title).lifespan).toBe(lifespan);
  });

  it('stays quick on long names and brackets', () => {
    const started = performance.now();
    for (const part of ['a and ', 'a by ', 'a, French, ', 'a    ', 'possibly ', '; ', 'French-', ': ']) {
      artistOf(`a ${part.repeat(40_000)} (French, 1700-1750)`, 'a');
      artistOf(`a (${part.repeat(40_000)}, 1700-1750)`, 'a');
      artistOf(`a (b, ${part.repeat(40_000)})\nFrench, 1700-1750`, 'a');
    }
    expect(performance.now() - started).toBeLessThan(4_000);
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

describe('AIC credits: dates that are not a life', () => {
  const lifeOf = (life: string) => artistOf(`Jane Doe (Irish, ${life})`, 'Jane Doe').lifespan;

  it.each(['c. 19th-century', 'c. 1580-style', '19th-century', '1580-style'])('reads no life in "%s"', (life) => {
    expect(lifeOf(life)).toBeUndefined();
  });

  it.each([
    '1710–present',
    '1756–present',
    '1759–present',
    '1843- ?',
    '1798/99-?',
    '1779-?',
    'born 1616',
    'c. 1813–d. after 1881',
    'c. 1530-after March 1572',
    '1533-before1578',
    '18th–early 19th century',
  ])('keeps "%s"', (life) => {
    expect(lifeOf(life)).toBe(life);
  });

  it.each(['Circa 1721–1775', 'C. 1721–1775', 'Ca. 1721–1775', 'About 1721–1775', 'After 1721–1775'])(
    'reads the capitalised approximation in "%s"',
    (life) => {
      expect(lifeOf(life)).toBe(life);
    },
  );

  it.each(['1800–1850 and May', '1800–1850 and May 1801–1860', 'c. 1800–1850 and April 1801–1860'])(
    'sees a second person named like a month in "%s"',
    (life) => {
      expect(lifeOf(life)).toBeUndefined();
    },
  );

  it.each(['1 May 1800–3 June 1850', '1800–c. May 1850'])(
    'reads the month in "%s" as part of the date',
    (dates) => {
      expect(lifeOf(`born ${dates}`)).toBe(`born ${dates}`);
    },
  );
  it('reads a month right after the dash', () => {
    expect(lifeOf('1800–May 1850')).toBe('1800–May 1850');
  });
});

describe('AIC nationalities: the words around them', () => {
  const nationalityOf = (words: string) => artistOf(`Jane Doe (${words}, 1700-1750)`, 'Jane Doe').nationality;

  it.each([
    'naturalized French',
    'South German',
    'West German',
    'East German',
    'Central European',
    'Upper Rhenish',
    'Moroccan',
    'Algerian',
    'Afghan',
    'Filipino',
    'Burmese',
    'Tibetan',
    'Burgundian',
    'Native American',
    'Anglo-Irish',
    'Italian (Florence)',
    'American (born Germany)',
    'French [Lorraine] or Mosan',
    'Genoese ?',
    'British or German',
    'French and American',
  ])('keeps "%s"', (words) => {
    expect(nationalityOf(words)).toBe(words);
  });

  it.each([
    ['French porcelain factory', 'French'],
    ['Dutch school', 'Dutch'],
    ['Dutch draftsman and printmaker', 'Dutch'],
    ['Chinese for the European market', 'Chinese'],
    ['probably Dutch school', 'probably Dutch'],
    ['American born Germany', 'American'],
  ])('reads only the nationality in "%s"', (words, nationality) => {
    expect(nationalityOf(words)).toBe(nationality);
  });

  it.each([
    ['talian (aic:85048)', 'Lazzaro Tavarone (talian, 1556-1641)', 'Lazzaro Tavarone', 'Italian'],
    ['Geman (aic:84422)', 'Christoph Schwarz (Geman, 1545-1592)', 'Christoph Schwarz', 'German'],
    ['Mexianc (aic:37195)', 'Ignasia Tena (Mexianc, active mid-19th century)\nMexico', null, 'Mexican'],
    ['Mexian (aic:37208)', 'Tomasa Casabal y Veraz (Mexian, active mid-19th century)\nMexico', null, 'Mexican'],
    ['Morrocan? (aic:116899)', 'Bierg African (Morrocan?)', null, 'Moroccan?'],
  ])('corrects the museum\'s misspelt %s', (_what, display, title, nationality) => {
    expect(artistOf(display, title).nationality).toBe(nationality);
  });
});

describe('AIC credits: whose name it is', () => {
  const none = { nationality: undefined, lifespan: undefined };
  const factsOf = (display: string, title: string) => {
    const { nationality, lifespan } = artistOf(display, title);
    return { nationality, lifespan };
  };

  it.each([
    ['French, after John Smith (English, 1600-1650)', undefined],
    ['French, 1700-1750; after John Smith (English, 1600-1650)', '1700-1750'],
    ['French, 1700-1750, printed by John Smith (English, 1600-1650)', '1700-1750'],
  ])('gives each maker their own facts in "%s" below a name', (line, lifespan) => {
    const display = `Jane Doe\n${line}`;
    expect(factsOf(display, 'Jane Doe')).toEqual({ nationality: 'French', lifespan });
    expect(factsOf(display, 'John Smith')).toEqual({ nationality: 'English', lifespan: '1600-1650' });
  });

  it('gives a third maker, below such a line, their own facts', () => {
    const display = 'Jane Doe\nFrench, after John Smith (English, 1600-1650)\nMary Roe\nDutch, 1660-1700';
    expect(factsOf(display, 'Mary Roe')).toEqual({ nationality: 'Dutch', lifespan: '1660-1700' });
    expect(factsOf(display, 'John Smith').lifespan).toBe('1600-1650');
  });

  it.each([
    ['English, 1835-1976 (following the firm of James Dixon, 1806-1829)', 'English'],
    ['French or German, 1700-1750 (?)', 'French or German'],
    ['Flemish, 1530-after March 1572 (?)', 'Flemish'],
  ])('does not split "%s"', (line, nationality) => {
    expect(factsOf(`Jane Doe\n${line}`, 'Jane Doe').nationality).toBe(nationality);
  });

  it.each(['Attributed to', 'Workshop of', 'School of', 'Studio of', 'Assistant of'])(
    'does not match "%s" one artist with the same words before another',
    (words) => {
      expect(factsOf(`${words} Jane Doe\nFrench, 1700-1750`, `${words} John Smith`)).toEqual(none);
      expect(factsOf(`${words} Jane Doe (French, 1700-1750)`, `${words} John Smith`)).toEqual(none);
    },
  );

  it.each([
    ['Master M.Z.\nGerman, active 1500-1550', 'Master MZ'],
    ['Conrad Baur, known as Master CB\nGerman, active 1517–32', 'Master C B'],
  ])('still matches a master known by initials: %s', (display, title) => {
    expect(factsOf(display, title).nationality).toBe('German');
  });

  it.each([
    ['Artist unknown (American, born New York, Washington, 1800-1850)', 'Washington'],
    ['Artist unknown (American, active in Boston, Washington)', 'Washington'],
  ])('does not match the places in "%s"', (display, title) => {
    expect(factsOf(display, title)).toEqual(none);
  });

  it.each([
    ['Artist unknown (Navajo, Diné)\nSouthwest', 'Navajo (Diné)', 'Navajo'],
    [
      'Artist unknown (Blackfoot, Niitsitapi, possibly Blackfeet Nation, Aamskapi Piikáni)\nNorthern Plains',
      'Blackfeet',
      'Blackfoot',
    ],
    ['Maker unknown (Mexica, Aztec)\nProbably Tenochtitlan (now Mexico City), Mexico', 'Mexica (Aztec)', 'Mexica'],
    ['Artist unknown (active Amsterdam, Dutch, 1600–1650)', 'Dutch School', 'Dutch'],
  ])('still matches the people or school in "%s"', (display, title, nationality) => {
    expect(factsOf(display, title).nationality).toBe(nationality);
  });

  it.each(['\nJapanese, 1901-1980', ' (Japanese, 1901-1980)'])('tells generations beyond V apart, with "%s"', (facts) => {
    expect(factsOf(`Kiyomizu Rokubei VI${facts}`, 'Kiyomizu Rokubei VII')).toEqual(none);
    expect(factsOf(`Raku XIV${facts}`, 'Raku XV')).toEqual(none);
    expect(factsOf(`Kiyomizu Rokubei VI${facts}`, 'Kiyomizu Rokubei VI').lifespan).toBe('1901-1980');
    expect(factsOf(`Kiyomizu Rokubei VI${facts}`, 'Kiyomizu Rokubei').lifespan).toBe('1901-1980');
    expect(factsOf(`Kiyomizu Rokubei${facts}`, 'Kiyomizu Rokubei VI').lifespan).toBe('1901-1980');
  });

  it.each([
    ['Jane Smith (American, 1800-1850)\nJohn Smith (American, 1790-1860)', 'John Smith & Jane Smith'],
    ['John Smith (American, 1790-1860)\nJane Smith (American, 1800-1850)', 'John Smith & Jane Smith'],
    ['Johannes van Doetecum (Flemish, active in Antwerp, 1554-1575)', 'Johannes and Lucas van Doetecum'],
    ['Lucas van Doetecum (Flemish, active in Antwerp, 1554-1575)', 'Johannes and Lucas van Doetecum'],
  ])('does not give a pair one partner\'s life: %s', (display, title) => {
    expect(factsOf(display, title).lifespan).toBeUndefined();
  });

  it.each([
    ['John Smith and Jane Smith (American, 1800-1850)', 'John Smith & Jane Smith', '1800-1850'],
    ['Johannes and Lucas van Doetecum (Flemish, active in Antwerp, 1554-1575)', 'Johannes and Lucas van Doetecum', '1554-1575'],
    ['Johannes, Lucas van Doetecum (Flemish, 1554-1575)', 'Johannes and Lucas van Doetecum', '1554-1575'],
  ])('keeps the years of a credit that names both: %s', (display, title, lifespan) => {
    expect(factsOf(display, title).lifespan).toBe(lifespan);
  });

  it('stays quick on many makers and long lines', () => {
    const started = performance.now();
    artistOf('Jane Doe (French, 1700-1750)\n'.repeat(5_000), 'John Smith & Jane Smith');
    artistOf('Artist unknown (born New York, Washington)\n'.repeat(5_000), 'Washington');
    for (const part of ['after A ', ', after ', 'born A, ', 'French or ', 'A and ', '1-', 'May ']) {
      artistOf(`Jane Doe\nFrench, ${part.repeat(20_000)}(1`, 'Jane Doe');
      artistOf(`Artist unknown (${part.repeat(20_000)})`, `Jane ${part.repeat(20_000)}`);
    }
    expect(performance.now() - started).toBeLessThan(4_000);
  });
});

describe('AIC credits: a later maker on the line below a name', () => {
  const factsOf = (display: string, title: string) => {
    const { nationality, lifespan } = artistOf(display, title);
    return { nationality, lifespan };
  };

  it.each(
    ['after a design by', 'after designs by', 'after a painting by', 'from a drawing by', 'and later by'].flatMap((words) =>
      ['; ', ' ', ', '].map((separator) => [separator + words]),
    ),
  )('gives both makers their own facts around "%s"', (words) => {
    const display = `Jane Doe\nFrench, 1700-1750${words} John Smith (English, 1600-1650)`;
    expect(factsOf(display, 'Jane Doe')).toEqual({ nationality: 'French', lifespan: '1700-1750' });
    expect(factsOf(display, 'John Smith')).toEqual({ nationality: 'English', lifespan: '1600-1650' });
  });

  it('ends the first maker\'s facts at a later maker who has a nationality only', () => {
    const display = 'Jane Doe\nFrench, 1700-1750; after John Smith (English)';
    expect(factsOf(display, 'Jane Doe')).toEqual({ nationality: 'French', lifespan: '1700-1750' });
    expect(factsOf(display, 'John Smith')).toEqual({ nationality: 'English', lifespan: undefined });
  });

  it('ends the first maker\'s facts at a later maker who has years only', () => {
    const display = 'Jane Doe\nFrench, 1700-1750; after John Smith (1600-1650)';
    expect(factsOf(display, 'Jane Doe')).toEqual({ nationality: 'French', lifespan: '1700-1750' });
    expect(factsOf(display, 'John Smith')).toEqual({ nationality: undefined, lifespan: '1600-1650' });
  });

  it.each([
    ['Dutch, active in Rome and Paris (France), 1700-1750', 'Dutch', '1700-1750'],
    ['Dutch, worked with Rubens (Flemish), 1600-1650', 'Dutch', '1600-1650'],
    ['French or Italian (Florence), 1700-1750', 'French or Italian (Florence)', '1700-1750'],
    ['French or Northern Italian (Florence), 1700-1750', 'French or Northern Italian (Florence)', '1700-1750'],
    ['Dutch, 1600-1650 (worked with Piet Bol (Haarlem))', 'Dutch', undefined],
  ])('takes no place, remark or nationality for a later maker: %s', (line, nationality, lifespan) => {
    const facts = factsOf(`Jane Doe\n${line}`, 'Jane Doe');
    expect(facts.nationality?.startsWith(nationality)).toBe(true);
    expect(facts.lifespan).toBe(lifespan);
  });

  it.each(['French or Italian', 'French or Northern Italian'])('reads the century of an unknown maker after "%s" (aic:81823)', (words) => {
    expect(factsOf(`Unknown artist\n${words} (17th century)`, 'French School').lifespan).toBe('17th century');
  });

  it('reads a life that is still open', () => {
    expect(factsOf('Jane Doe (Irish, 1900-living)', 'Jane Doe').lifespan).toBe('1900-living');
    expect(factsOf('Jane Doe (Irish, 1900-present)', 'Jane Doe').lifespan).toBe('1900-present');
  });

  it('takes a month without a day or year for a second person', () => {
    expect(factsOf('Jane Doe (French, 1800–May)', 'Jane Doe').lifespan).toBeUndefined();
  });

  it.each([
    ['German born American', 'German born American'],
    ['Dutch and later American', 'Dutch and later American'],
    ['American born Germany', 'American'],
    ['Dutch draftsman and printmaker', 'Dutch'],
    ['Chinese for the European market', 'Chinese'],
  ])('keeps a second nationality, and only that: %s', (words, nationality) => {
    expect(factsOf(`Jane Doe (${words}, 1700-1750)`, 'Jane Doe')).toEqual({ nationality, lifespan: '1700-1750' });
  });
});

describe('AIC credits: another maker who shares a name', () => {
  const factsOf = (display: string, title: string) => {
    const { nationality, lifespan } = artistOf(display, title);
    return { nationality, lifespan };
  };
  const none = { nationality: undefined, lifespan: undefined };

  it('does not give a pair the life of a first partner with two given names', () => {
    const title = 'Anna Maria and Jan van der Berg';
    expect(factsOf('Anna Maria van der Berg (Dutch, 1600-1650)', title).lifespan).toBeUndefined();
    expect(factsOf('Jan van der Berg (Dutch, 1600-1650)', title).lifespan).toBeUndefined();
    expect(factsOf(`${title} (Dutch, 1600-1650)`, title).lifespan).toBe('1600-1650');
  });

  it('keeps the years of a pair with one surname when the credit names both', () => {
    expect(factsOf('John Smith, Jane Smith (American, 1800-1850)', 'Smith & Smith').lifespan).toBe('1800-1850');
    expect(factsOf('John Smith (American, 1800-1850)', 'Smith & Smith').lifespan).toBeUndefined();
  });

  it.each([
    'Formerly attributed to', 'Factory of', 'Firm of', 'Office of', 'Shop of', 'Atelier of', 'Family of',
    'Associate of', 'Foundry of', 'Copy after',
  ])('does not match "%s" one artist with the same words before another', (words) => {
    expect(factsOf(`${words} Jane Doe\nFrench, 1700-1750`, `${words} John Smith`)).toEqual(none);
    expect(factsOf(`${words} Jane Doe (French, 1700-1750)`, `${words} John Smith`)).toEqual(none);
    expect(factsOf(`${words} Jane Doe (French, 1700-1750)`, `${words} Jane Doe`).nationality).toBe('French');
  });

  it.each([
    ['aic:89859', 'Charles Williams (English, active 1797-1830)\npublished by John Walker (active, 1789 - 1813)', 'Charles Knight'],
    ['aic:31467', 'After an engraving by John Hall (English, 1739–1797), after a painting by Benjamin West (American, 1738–1826) \nEngland', 'John Boydell'],
    ['aic:152452', 'Jan Wierix\nFlemish, 1549-c. 1620', 'Hieronymous Wierix'],
    ['aic:197085', 'Katsukawa Shuntei\nJapanese, 1770-1824', 'Katsukawa Shunsho'],
    ['aic:13261', 'Katsukawa Shunsho 勝川 春章\nJapanese, 1726-1792', 'Katsukawa Shunchô'],
    ['aic:81338', 'Yanagawa Shigenobu\nJapanese, 1787–1832', 'Utagawa Hiroshige II (Shigenobu)'],
    ['aic:71498', 'Jesse Hart (American, 1814-1894)\nWilmington, Clinton County, Ohio, United States', 'James McDougal Hart'],
    ['aic:41406', 'Gabriel Jacques de Saint-Aubin (French, 1724-1780)\nprobably after Charles Nicolas Cochin I (French, 1688-1754)', 'Augustin de Saint-Aubin'],
    ['aic:43684', 'Pierre Drevet (French, 1663-1738)\nafter Hyacinthe Rigaud (French, 1659-1743)', 'Pierre-Imbert Drevet'],
    ['aic:221704', 'Johann Heinrich Wilhelm Tischbein\nGerman, 1751-1829', 'Johann Heinrich Tischbein, II'],
    ['aic:74843', 'Workshop of Jan Emens Mennicken\n(Flemish, active 1568-94)', 'Workshop of Jan Baldems Menniken'],
    ['aic:90068', 'Isaac Robert Cruikshank (English, 1789-1856)\npublished by J. Sidebotham (English, active 1802-1820)', 'Isaac Cruikshank'],
    ['aic:112182', 'Recto by Thomas Barter (English, 1769-1847)\nVerso by Thomas Jones Barker (English, 1815-1882)', 'Thomas Barker'],
    ['aic:36827', 'Germany, Dresden\nGottlob Samuel Mohn (German, 1789-1825)', 'Samuel Mohn'],
    ['aic:75700', 'Samuel Field McIntire (American, 1780–1819)', 'Samuel McIntire'],
    ['aic:4740', 'Elisha Ryan (Irish, born 1837/38)\nIreland', 'Eliza Ryan'],
    ['aic:92238', 'Possibly made by Adam Schuster\nGerman, active 18th century', 'Adam Schuyler'],
    ['a name of two letters is not short for a longer one', 'Wang Lixin (Chinese, 1700-1750)', 'Wang Li'],
  ])('gives no facts of a namesake or relative (%s)', (_id, display, title) => {
    expect(factsOf(display, title)).toEqual(none);
  });

  it.each([
    ['aic:188965', 'Anne-Louis Girodet de Roucy-Trioson\nFrench, 1767-1824', 'Anne-Louis Girodet de Roussy-Trioson', 'French', '1767-1824'],
    ['aic:11649', 'Benjamin Arlaud (Swiss, died 1719)', 'Benoît Arlaud', 'Swiss', undefined],
    ['aic:61044', 'Godfried Schalcken\nDutch, 1643-1706', 'Cottfried Schalcken', 'Dutch', '1643-1706'],
    ['aic:149566', 'Fitz Hugh Lane (American, 1804-1865)\npublished by Thayer\'s Lithography', 'Fitz Henry Lane', 'American', '1804-1865'],
    ['aic:265940', 'Attributed to Girolamo Faccioli (Italian, active by 1527/30–died 1574)\nafter Domenico Giunti (Italian, 1505-1560)', 'Girolamo Fagiuoli', 'Italian', undefined],
    ['aic:55017', 'after Girolamo da Treviso the Younger\nItalian, 1497-1544', 'Girolamo Pennacchi, the Younger', 'Italian', '1497-1544'],
    ['aic:26804', 'Jan Thomas\nFlemish, 1617-1673', 'Han Thomas', 'Flemish', '1617-1673'],
    ['aic:95705', 'Henry Price Bone (English, 1779-1855)\nor Charles Leslie (English, active, 1835-1863)', 'Henry Pierce Bone', 'English', '1779-1855'],
    ['aic:114218', 'Hans Conrad Gyger\nSwiss, 1599-1674', 'John Conrad Geiger', 'Swiss', '1599-1674'],
    ['aic:55052', 'Jean-Antoine Julien\nFrench, 1736-1799', 'Julien de Parme', 'French', '1736-1799'],
    ['aic:36440', 'Keisen Eisen\nJapanese, 1790-1848', 'Keisai Eisen', 'Japanese', '1790-1848'],
    ['aic:85061', 'Lazzo Tavarone (Italian, 1556-1641)\nor Andrea Lilio (Italian, 1555-1642)', 'Lazzaro Tavarone', 'Italian', '1556-1641'],
    ['aic:81661', 'Livio Mehus\nFlemish, c. 1630-1691', 'Lieven Mehus', 'Flemish', 'c. 1630-1691'],
    ['aic:140638', 'Giovanni Marco Pitteri (Italian, 1702-1786)\nGiovanni Battista Piazzetta (Italian, 1682-1754)', 'Marco Alvise Pitteri', 'Italian', '1702-1786'],
    ['aic:157057', 'Auguste Mestral\nFrench, 1812–1884', 'O. Mestral', 'French', '1812–1884'],
    ['aic:42830', 'Suzuki Kiichi \nJapanese, 1796-1858', 'Suzuki Kiitsu', 'Japanese', '1796-1858'],
    ['aic:154082', 'Ochiai Yoshiiku\nJapanese, 1833-1904', 'Utagawa Yoshiiku', 'Japanese', '1833-1904'],
  ])('knows a maker under two names or a misspelt one (%s)', (_id, display, title, nationality, lifespan) => {
    expect(factsOf(display, title)).toEqual({ nationality, lifespan });
  });

  it.each([
    ['Utagawa Kunisada', 'Utagawa Kunimasa'],
    ['Utagawa Yoshikazu', 'Utagawa Yoshikata'],
    ['Torii Kiyonaga', 'Torii Kiyomasa'],
    ['Torii Kiyomasu', 'Torii Kiyomasa'],
    ['Katsukawa Shunkô', 'Katsukawa Shunjô'],
    ['Katsukawa Shunsen', 'Katsukawa Shunzan'],
    ["Katsukawa Shun'ei", 'Katsukawa Shuntei'],
    ['Katsukawa Shun’ei', 'Katsukawa Shunsho'],
    ["Katsukawa Shun'ei", 'Katsukawa Shunsho'],
    ['Kanô Naonobu', 'Kano Naganobu'],
  ])('keeps two Japanese artists with nearly the same name apart: %s and %s', (a, b) => {
    expect(factsOf(`${a}\nJapanese, 1750-1800`, b)).toEqual(none);
    expect(factsOf(`${b}\nJapanese, 1750-1800`, a)).toEqual(none);
    expect(factsOf(`${a}\nJapanese, 1750-1800`, a).lifespan).toBe('1750-1800');
  });

  it.each([
    ['James Gillray (English, 1757-1815)\npublished by Hannah Humphrey (English, c. 1745-1818)', 'Gillian James', '1757-1815'],
    ['Agostino Veneziano (Italian, active 1514–1536)\nafter Raffaello Sanzio, called Raphael (Italian, 1483-1520)', 'Agostino dei Musi', undefined],
    ['Possibly Johann von Aachen\nGerman, 1552-1616', 'Hans von Aachen', '1552-1616'],
    ['A. Braun (French, 1811-1877)', 'Adolphe Braun', '1811-1877'],
    ['Louis Henri Sullivan (American, 1856-1924)\nGeorge Grant Elmslie (American, born Scotland, 1869-1952)', 'Louis H. Sullivan', '1856-1924'],
    ['Andrew J. Russell\nAmerican, 1830-1902', 'Andrew Joseph Russell', '1830-1902'],
    ['New London Glassworks\nAmerican, c. 1860–c. 1866\nNew London, Connecticut', 'New London Glass Works', 'c. 1860–c. 1866'],
    ['Adolf Menzel (German, 1815-1905)', 'Adolph Friedrich Erdmann von Menzel', '1815-1905'],
    ['Philip Galle (Flemish, 1537-1612)', 'Philips Galle', '1537-1612'],
    ['Edgar Degas (French, 1834-1917)', 'Hilaire Germain Edgar Degas', '1834-1917'],
    ['Louis Le Coeur (French, active 1780-1806)', 'Louis Lecoeur', undefined],
    ['Carle Vanloo\nFrench, 1705-1765', 'Carle van Loo', '1705-1765'],
    ['Jan Kip (Dutch, c. 1653-1722)', 'Johannes Kip', 'c. 1653-1722'],
    ['Daniël Mijtens, the Younger\nDutch, 1644-1688', 'Daniel Mytens, II', '1644-1688'],
    ['Iwasa Matabei \nJapanese, 1578-1650', 'Isawa Matabei', '1578-1650'],
    ['Sébastien Cœuré\nFrench, 1778-c.1831', 'Sébastien Coeuré', '1778-c.1831'],
    ['Giambattista Tinti \nItalian, 1558–1604', 'Giovanni Battista Tinti', '1558–1604'],
    ['After Francesco Raibolini, called Il Francia\nItalian, c. 1450-1517/18', 'Francesco Francia', 'c. 1450-1517/18'],
    ['Mariano José María Bernardo Fortuny y Carbó\nSpanish, 1838-1874', 'Mariano Fortuny y Marsal', '1838-1874'],
    ['Battista Franco called Il Semolei\nItalian, c. 1510-1561', 'Giovanni Battista Franco', 'c. 1510-1561'],
    [
      'Workshop of the Master of the Very Small Hours of Anne of Brittany (French, active Paris, 1480-1510)',
      'Master of the Unicorn Hunt',
      '1480-1510',
    ],
    ['Underhill and Vernon\nAmerican, active 1786–87\nNew York, NY', 'Thomas Underhill', undefined],
    ['Tiffany and Company (American, founded 1837)\nNew York', 'Louis Comfort Tiffany', undefined],
  ])('still matches another spelling or name of the same maker: %s', (display, title, lifespan) => {
    const facts = factsOf(display, title);
    expect(facts.nationality).toBeDefined();
    expect(facts.lifespan).toBe(lifespan);
  });

  it.each([
    ['Jan Smith (Dutch, 1600-1650)', 'pieter Smith'],
    ['Pieter Smith (Dutch, 1600-1650)', 'jan Smith'],
    ['Jan Smith (Dutch, 1600-1650)', 'Pieter Smith'],
    ['Pieter Jones (Dutch, 1600-1650)', 'Pieter smith'],
    ['Jan Smith (Dutch, 1600-1650)', 'pieter smith'],
    ['Jan Smith (Dutch, 1600-1650)', 'per Smith'],
  ])('gives no facts of another maker, however the title is capitalised: %s, titled %s', (display, title) => {
    expect(factsOf(display, title)).toEqual(none);
  });

  it.each([
    ['Jan Smith (Dutch, 1600-1650)', 'jan Smith'],
    ['Jan Smith (Dutch, 1600-1650)', 'jan smith'],
    ['F. P. S. Gérard (Dutch, 1600-1650)', 'baron François Pascal Simon Gérard'],
    ['Palma Vecchio, Jacopo (Dutch, 1600-1650)', 'Jacopo Palma, called il Vecchio'],
    ['Francisco Goya Maria (Dutch, 1600-1650)', 'Francisco Goya y'],
    ["Kim Eungwon Lee (Dutch, 1600-1650)", 'Kim Eung-won'],
    // "van der" written apart and as part of the name, both ways round.
    ['Jan van der Meer (Dutch, 1600-1650)', 'Jan Vandermeer'],
    ['Jan Vandermeer (Dutch, 1600-1650)', 'Jan van der Meer'],
    ['Jan van den Berg (Dutch, 1600-1650)', 'Jan Vandenberg'],
    ['Jan van de Velde (Dutch, 1600-1650)', 'Jan Vandevelde'],
    ['Jan de la Croix (Dutch, 1600-1650)', 'Jan Delacroix'],
  ])('still matches the same maker: %s, titled %s', (display, title) => {
    expect(factsOf(display, title)).toEqual({ nationality: 'Dutch', lifespan: '1600-1650' });
  });

  it('reads a title with a lowercase word that is no name (aic:67306)', () => {
    const display = 'Master I.B. with the Bird (Giovanni Battista Palumba)\nItalian, active c. 1500-1525';
    expect(factsOf(display, 'Master I.B. with the Bird').nationality).toBe('Italian');
  });

  // Neither has a word of their own but the surname, and a surname alone may be another person's.
  it.each([
    'John Smith, John Jones',
    'John Smith, Jane Jones',
    'Anna Smith, John Jones',
    'John Smith-Jones',
    'John Smith',
    'John Jones',
  ])('gives no years to partners who share a given name: %s', (credit) => {
    expect(factsOf(`${credit} (American, 1800-1850)`, 'John Smith & John Jones').lifespan).toBeUndefined();
  });

  it.each([
    // The years in Amy Jones's bracket are hers, so John Smith is a later maker as well.
    ['French, 1700-1750; after John Smith (English); after Amy Jones (German, 1600-1650)', '1700-1750', 'English', undefined],
    ['French, 1700-1750; after John Smith (English); after Bob Roe (Irish); after Amy Jones (German, 1600-1650)', '1700-1750', 'English', undefined],
    ['French, 1700-1750; after John Smith (English)', '1700-1750', 'English', undefined],
  ])('ends the first maker\'s facts before later makers: %s', (line, life, nationality, lifespan) => {
    const display = `Jane Doe\n${line}`;
    expect(factsOf(display, 'Jane Doe')).toEqual({ nationality: 'French', lifespan: life });
    expect(factsOf(display, 'John Smith')).toEqual({ nationality, lifespan });
    if (line.includes('Amy')) expect(factsOf(display, 'Amy Jones')).toEqual({ nationality: 'German', lifespan: '1600-1650' });
    if (line.includes('Bob')) expect(factsOf(display, 'Bob Roe')).toEqual({ nationality: 'Irish', lifespan: undefined });
  });

  it.each([
    'Dutch, worked with Rubens (Flemish) and with Bol (Dutch), 1600-1650',
    'Dutch, worked with Rubens (Flemish), 1600-1650, after Amy Jones (German, 1500-1550)',
  ])('goes back to the first maker for years outside every bracket: %s', (line) => {
    expect(factsOf(`Jane Doe\n${line}`, 'Jane Doe')).toEqual({ nationality: 'Dutch', lifespan: '1600-1650' });
  });

  it('stays quick on a line that names many makers without dates', () => {
    const line = `French, 1700-1750${'; after John Smith (English)'.repeat(40_000)}; 1900`;
    const started = performance.now();
    artistOf(`Jane Doe\n${line}`, 'Jane Doe');
    expect(performance.now() - started).toBeLessThan(3_000);
  });

  it('stays quick on many credits and many names', () => {
    const started = performance.now();
    artistOf('Jane Doe (French, 1700-1750)\n'.repeat(5_000), 'Jane Smith');
    artistOf(`${'Jane Doe, '.repeat(20_000)}(French, 1700-1750)`, 'Jane Smith');
    expect(performance.now() - started).toBeLessThan(4_000);
  });

  it('gives the named maker\'s facts when a namesake is credited beside them', () => {
    const display = 'Charles Williams (English, 1797-1830)\npublished by Charles Knight (English, 1743-1827)';
    expect(factsOf(display, 'Charles Knight').lifespan).toBe('1743-1827');
    expect(factsOf(display, 'Charles Williams').lifespan).toBe('1797-1830');
  });
});
