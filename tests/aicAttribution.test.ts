import { describe, expect, it } from 'vitest';
import { cite } from '../src/cite.js';
import { aicFetcher } from '../src/fetchers/aic.js';

// The museum's own `artist_display` and `artist_title`, read through the adapter and then cited.
function credited(display: string, title: string | null): { type: string; short: string; full: string } {
  const result = aicFetcher.normalize({
    data: { id: 1, title: 'T', is_public_domain: true, image_id: 'x', artist_display: display, artist_title: title },
  });
  if (result.status !== 'accepted') throw new Error(result.status);
  const a = result.artwork;
  a.displayDate = 'D';
  return { type: a.artist.attributionType, short: cite(a, 'short'), full: cite(a, 'full') };
}

type Row = readonly [id: number, display: string, title: string, type: string, credit: string];

function check(rows: readonly Row[]): void {
  for (const [id, display, title, type, credit] of rows) {
    const c = credited(display, title);
    expect(c.type, `aic:${id}`).toBe(type);
    expect(c.short, `aic:${id}`).toBe(`T (${credit}, D)`);
    expect(c.full.startsWith(`${credit[0].toUpperCase()}${credit.slice(1)}, T. D.`), `aic:${id}`).toBe(true);
  }
}

describe('an Art Institute of Chicago qualifier belongs to the maker it stands with', () => {
  it("never gives the credited maker another maker's qualifier", () => {
    check([
      [267711, 'Jacob Matham (Dutch, 1571–1631)\nafter Hendrick Goltzius (Dutch, 1558–1617)', 'Jacob Matham', 'named', 'Jacob Matham'],
      [115547, 'Henry Cave (English, 1779-1836)\nor the circle of Cornelius Varley (English, 1781-1873)', 'Henry Cave', 'named', 'Henry Cave'],
      [114178, 'William James Muller (English, 1812-1845)\nor a follower of John Linnell (English, 1792-1882)', 'William James Muller', 'named', 'William James Muller'],
      [26148, 'Sèvres Porcelain Manufactory\nFrench, founded 1740\nPainting attributed to Buteux (French, 18th century)', 'Manufacture nationale de Sèvres', 'named', 'Manufacture nationale de Sèvres'],
      // Two makers who share a first name.
      [223280, 'Paulus Pontius (Flemish, 1603–1658) \nafter Peter Paul Rubens (Flemish, 1577–1640)', 'Paul Pontius', 'named', 'Paul Pontius'],
      [1, 'Published by John Smith (English, 1700-1750), after Jan Steen (Dutch, 1626-1679)', 'John Smith', 'named', 'John Smith'],
      [2, 'After Jan Steen (Dutch, 1626-1679) published by John Smith (English, 1700-1750)', 'John Smith', 'named', 'John Smith'],
    ]);
  });

  it('keeps a qualifier that stands with the credited maker', () => {
    check([
      [268809, 'Attributed to Andries Stock (Netherlandish, 1572/82-after 1648)\nafter Jacques de Gheyn II (Dutch, 1565–1629)', 'Jacques de Gheyn, II', 'after', 'after Jacques de Gheyn, II'],
      [274505, 'Possibly William Satchwell Leney (English, active in America and Canada, 1769-1831)\npublished by J. Webster (America, 19th century)\nafter Thomas Sully (American, 1783-1872)', 'William Satchwell Leney', 'attributed', 'attributed to William Satchwell Leney'],
      [85032, 'After Giovanni Francesco Penni  (Italian, c.1496-c.1528)\nor Workshop of Raffaello Sanzio, called Raphael (Italian, 1483-1520)', 'Giovanni Francesco Penni', 'after', 'after Giovanni Francesco Penni'],
      [96698, 'After a design by Charles Le Brun (1619–1690)\nProduced at the workshop of Etienne Le Blond (1652–1727)', 'Charles Le Brun', 'after', 'after Charles Le Brun'],
      [189604, 'Probably designed by Anthony Berrus (French, 1815–1883)\nProbably Paris, France', 'Antony Berrus', 'attributed', 'attributed to Antony Berrus'],
      [71710, 'After a pattern designed by Ebenezer Ross (American, active c. 1890–1900)\nUnited States, Ohio, Toledo', 'Ebenezer Ross', 'after', 'after Ebenezer Ross'],
      [86474, 'Engraved by Alexis Nicolas Nöel (French, 1792–1871) after a design by Jean Baptiste Mallett (French, 1759–1835)', 'Jean Baptiste Mallet', 'after', 'after Jean Baptiste Mallet'],
      [121679, 'Probably Manufactured by Bromley Hall Print Works (English, 1694-1823)\nEngland, Middlesex', 'Bromley Print Works', 'attributed', 'attributed to Bromley Print Works'],
      [148039, 'Attributed to Carlo Maratta\nItalian, 1625-1713', 'Carlo Maratti', 'attributed', 'attributed to Carlo Maratti'],
      [81454, 'Attributed to François Lemoyne\nFrench, 1688-1737', 'François Le Moyne', 'attributed', 'attributed to François Le Moyne'],
      [114476, 'after Giotto\nItalian, 1266/67-1337', 'Giotto di Bondone', 'after', 'after Giotto di Bondone'],
      [23810, 'Attributed to Utagawa Kunisada I (Toyokuni III)\nJapanese, 1786-1864', 'Utagawa Kunisada I (Toyokuni III)', 'attributed', 'attributed to Utagawa Kunisada I (Toyokuni III)'],
      // William Samuel Parrott is another maker.
      [83345, 'Attributed to William Parrott (English, 1813-1869)\nor William Samuel Parrott (American, 1844-1915)', 'William Parrott', 'attributed', 'attributed to William Parrott'],
      [71519, 'Workshop of the Master of the Ghent Privileges\nFlanders (Ghent or Tournai, active 1430s-1460s)', 'Master of the Privileges of Ghent and Flanders', 'workshop', 'workshop of Master of the Privileges of Ghent and Flanders'],
      [55017, 'after Girolamo da Treviso the Younger\nItalian, 1497-1544', 'Girolamo Pennacchi, the Younger', 'after', 'after Girolamo Pennacchi, the Younger'],
      [14696, 'After a cartoon by Lodewijk van Schoor (died 1702) and Pieter Spierinckx (1635–1711)\nWoven at the workshop of Albert Auwercx (1629–1709)', 'Pieter Spierinckx', 'after', 'after Pieter Spierinckx'],
      // A stray bracket.
      [4, 'Attributed to Jan Smit (Dutch, 1571–1631))\nafter Jan Steen (Dutch, 1626-1679)', 'Jan Steen', 'after', 'after Jan Steen'],
      [181445, 'Possibly designed by Anna Maria Garthwaite (English, 1720–1756)\nEngland, Spitalfields', 'Anna Maria Garthwaite', 'attributed', 'attributed to Anna Maria Garthwaite'],
      [84990, 'Attributed to or the style of Tommaso Conca\nItalian, 1734-1822', 'Tommaso Conca', 'attributed', 'attributed to Tommaso Conca'],
      [88677, 'In the style of Bernard Palissy (French, 1510–1590)\nProbably the workshop of the Griffin Master (French, late 1500s)', 'Bernard Palissy', 'follower', 'follower of Bernard Palissy'],
    ]);
  });

  it('reads a qualifier written behind the name', () => {
    check([
      [119967, 'Salomon Weininger, workshop of\nAustrian, 1822-1879', 'Salomon Weininger', 'workshop', 'workshop of Salomon Weininger'],
      [149023, 'Federico Zuccaro, circle of\nItalian, c.1542-1609', 'Federico Zuccaro', 'circle', 'circle of Federico Zuccaro'],
    ]);
  });

  it('takes the first of two qualifiers offered for the same maker', () => {
    check([
      [82844, 'Attributed to or after John Doyle\nIrish, 1797-1868', 'John Doyle', 'attributed', 'attributed to John Doyle'],
      [115320, 'Attributed to Kate Greenaway (English, 1846-1901)\nor an imitator of Kate Greenaway', 'Kate Greenaway', 'attributed', 'attributed to Kate Greenaway'],
      [114434, 'Follower of or after John Varley\nEnglish, 1778-1842', 'John Varley', 'follower', 'follower of John Varley'],
    ]);
  });

  it('gives the plain name when the museum also credits the maker outright', () => {
    check([
      [48532, 'Joos van Cleve (Netherlandish, Active by 1507–1540/41)\nWorkshop of Joos van Cleve (Netherlandish, Active by 1507–1540/41)', 'Joos van Cleve', 'named', 'Joos van Cleve'],
      [106678, 'Printed by Antonio Salamanca (Italian, 1478-1562)\nby or after Marcantonio (Italian c. 1480-1534)', 'Marcantonio Raimondi', 'named', 'Marcantonio Raimondi'],
      [82623, 'After Federico Zuccaro (Italian, 1540/41-1609)\nor Baldassare Peruzzi (Italian, 1481-1536)\nor Federico Zuccaro (Italian, c. 15442-1609)', 'Federico Zuccaro', 'named', 'Federico Zuccaro'],
      [41337, 'Probably Daniel Orme (English, 1766-1802 or 1832)\nafter Richard Cosway (English, 1742-1821)\nprinted by Daniel Orme (English, 1766-1802 or 1832)', 'Daniel Orme', 'named', 'Daniel Orme'],
      [60712, 'Designed by Carle Vernet (French, 1758–1836) and Delmès (French, founded 1815)\nafter Carle Vernet (French 1758-1836)', 'Carle Vernet', 'named', 'Carle Vernet'],
      [84385, 'Caspar Netscher, or after\nDutch, 1639-1684', 'Caspar Netscher', 'named', 'Caspar Netscher'],
      [84918, 'Giovanni Battista Cipriani or circle of\nItalian, 1727-1785', 'Giovanni Battista Cipriani', 'named', 'Giovanni Battista Cipriani'],
    ]);
  });

  it('gives the plain name when the credit does not say which maker the title is', () => {
    check([
      [267798, 'Gustav Leybold (German, born 1794)\nafter Hendrick Goltzius (Dutch, 1558–1617)', 'Jan Saenredam', 'named', 'Jan Saenredam'],
      // "John" is all they share.
      [31467, 'After an engraving by John Hall (English, 1739–1797), after a painting by Benjamin West (American, 1738–1826) \nEngland', 'John Boydell', 'named', 'John Boydell'],
      [264804, 'After Jacques de Gheyn II \nDutch, 1565–1629', 'Jacques de Gheyn, III', 'named', 'Jacques de Gheyn, III'],
      [25401, 'Workshop of Guido di Merlino\n(Italian, active about 1523-64)', 'Urbino Potteries', 'named', 'Urbino Potteries'],
    ]);
  });

  it("takes the title's own qualifier first", () => {
    check([
      [94840, 'Rembrandt van Rijn (Dutch, 1606–1669)\nWorkshop of Rembrandt van Rijn (Dutch, 1606–1669)', 'Workshop of Rembrandt van Rijn', 'workshop', 'workshop of Rembrandt van Rijn'],
      [59971, 'Paolo Veneziano (Italian, active 1333–1358)', 'Workshop of Paolo Veneziano', 'workshop', 'workshop of Paolo Veneziano'],
      [115876, 'Circle of Henry Barlow Carter (British, 1803-1867)\nor attributed to Joseph Newington Carter (British, 1835-1871)', 'Circle of Henry Barlow Carter', 'circle', 'circle of Henry Barlow Carter'],
    ]);
  });

  it('adds no second qualifier to a title that ends with one', () => {
    for (const [id, display, title] of [
      [85283, 'Style of Thomas Allom\nEnglish, 1804-1872', 'Allom, Thomas, Style of'],
      [83914, 'Style of Francesco Allegrini\nItalian, c. 1615 - after 1679', 'Allegrini, Francesco, Style of'],
    ] as const) {
      const c = credited(display, title);
      expect(c.short, `aic:${id}`).toBe(`T (${title}, D)`);
      expect(c.full.startsWith(`${title}, T. D.`), `aic:${id}`).toBe(true);
    }
  });

  it('puts no qualifier before an unknown artist', () => {
    for (const [id, display, title] of [
      [277764, 'Unknown artist (Dutch, active 16th century)\nafter Hendrick Goltzius (Dutch, 1558–1617)', 'Unknown'],
      [114784, 'Follower of John Glover\nEnglish, 1767-1849', 'Unknown artist'],
      [3, 'Attributed to John West\nEnglish, active 1800-1830', 'Artist unknown'],
    ] as const) {
      const c = credited(display, title);
      expect(c.type, `aic:${id}`).toBe('anonymous');
      expect(c.short, `aic:${id}`).toBe('T (Unknown, D)');
      expect(c.full.startsWith('T. D.'), `aic:${id}`).toBe(true);
    }
  });

  it('reads the start of the credit when the museum gives no title for the maker', () => {
    expect(credited('Abraham Lutma (Dutch, active c. 1650)\nprobably after Jan Lievens (Dutch, 1607-1674)', null).short).toBe('T (Abraham Lutma, D)');
    expect(credited('After Ogata Korin (Japanese, 1658-1716)', null).short).toBe('T (after Ogata Korin, D)');
  });

  it('stays quick on a very long credit', () => {
    for (const part of ['after ', 'possibly by ', '(', 'made by Jan ', 'or circle of\n']) {
      const start = performance.now();
      credited(part.repeat(5_000), 'Jan Steen');
      expect(performance.now() - start, part).toBeLessThan(3000);
    }
  });
});
