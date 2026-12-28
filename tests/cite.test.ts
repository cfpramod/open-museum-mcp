import { describe, expect, it } from 'vitest';
import { cite } from '../src/cite.js';
import type { Artwork } from '../src/types.js';

const sample: Artwork = {
  id: 'met:436535',
  museum: {
    code: 'met',
    name: 'The Metropolitan Museum of Art',
    url: 'https://www.metmuseum.org',
  },
  title: 'Wheat Field with Cypresses',
  artist: {
    name: 'Vincent van Gogh',
    nationality: 'Dutch',
    lifespan: '1853–1890',
    attributionType: 'named',
  },
  displayDate: '1889',
  yearStart: 1889,
  yearEnd: 1889,
  medium: 'Oil on canvas',
  region: 'netherlands',
  period: null,
  imageUrls: { full: 'https://example.org/img.jpg' },
  imageOpenAccess: true,
  metadataOpenAccess: true,
  license: {
    type: 'CC0',
    rawValue: 'true',
    verificationSource: 'met.isPublicDomain',
    verifiedAt: '2026-04-25T00:00:00Z',
    confidence: 'high',
  },
  source: {
    apiUrl: 'https://collectionapi.metmuseum.org/public/collection/v1/objects/436535',
    pageUrl: 'https://www.metmuseum.org/art/collection/search/436535',
  },
};

describe('cite', () => {
  it('renders a full citation including license and source URL', () => {
    const out = cite(sample, 'full');
    expect(out).toContain('Vincent van Gogh');
    expect(out).toContain('Wheat Field with Cypresses');
    expect(out).toContain('1889');
    expect(out).toContain('The Metropolitan Museum of Art');
    expect(out).toContain('CC0');
    expect(out).toContain('https://www.metmuseum.org/art/collection/search/436535');
  });

  it('renders a museum-style caption with artist, title, date, medium, museum, license, URL', () => {
    const out = cite(sample, 'caption');
    expect(out).toBe(
      'Vincent van Gogh, Wheat Field with Cypresses, 1889. Oil on canvas. The Metropolitan Museum of Art, CC0. https://www.metmuseum.org/art/collection/search/436535',
    );
  });

  it('omits the medium element from captions when not present', () => {
    const noMedium: Artwork = { ...sample, medium: '' };
    const out = cite(noMedium, 'caption');
    expect(out).not.toContain('Oil on canvas');
    expect(out).toContain('Vincent van Gogh, Wheat Field with Cypresses, 1889. The Metropolitan Museum of Art, CC0.');
  });

  it('renders a short citation', () => {
    const out = cite(sample, 'short');
    expect(out).toBe('Wheat Field with Cypresses (Vincent van Gogh, 1889)');
  });

  it('uses "Unknown artist" for anonymous works in captions', () => {
    const anon: Artwork = {
      ...sample,
      artist: { ...sample.artist, name: 'Unknown', attributionType: 'anonymous' },
    };
    const out = cite(anon, 'caption');
    expect(out).toContain('Unknown artist');
  });

  it('uses bare "Unknown" for anonymous works in short style', () => {
    const anon: Artwork = {
      ...sample,
      artist: { ...sample.artist, name: 'Unknown', attributionType: 'anonymous' },
    };
    expect(cite(anon, 'short')).toBe('Wheat Field with Cypresses (Unknown, 1889)');
  });

  it('omits the artist segment for anonymous works in full style', () => {
    const anon: Artwork = {
      ...sample,
      artist: { ...sample.artist, name: 'Unknown', attributionType: 'anonymous' },
    };
    const out = cite(anon, 'full');
    expect(out.startsWith('Wheat Field with Cypresses')).toBe(true);
    expect(out).not.toMatch(/^Unknown[, ]/);
  });

  describe('a qualified attribution keeps its qualifier', () => {
    // Adapters store the bare name and carry the qualifier in attributionType, so
    // a citation that prints the name alone claims the work outright.
    const qualified = (attributionType: Artwork['artist']['attributionType'], name = 'Adriaen Matham'): Artwork => ({
      ...sample,
      title: 'Local animals with a dodo',
      displayDate: '1632 - 1634',
      artist: { ...sample.artist, name, attributionType },
    });

    it('in every style, for every qualified type', () => {
      for (const [type, phrase] of [
        ['attributed', 'attributed to'],
        ['workshop', 'workshop of'],
        ['circle', 'circle of'],
        ['follower', 'follower of'],
        ['after', 'after'],
      ] as const) {
        const a = qualified(type);
        const lead = `${phrase[0].toUpperCase()}${phrase.slice(1)} Adriaen Matham`;
        expect(cite(a, 'full').startsWith(`${lead}, Local animals with a dodo. 1632 - 1634.`), type).toBe(true);
        expect(cite(a, 'caption').startsWith(`${lead}, Local animals with a dodo, 1632 - 1634.`), type).toBe(true);
        expect(cite(a, 'short'), type).toBe(`Local animals with a dodo (${phrase} Adriaen Matham, 1632 - 1634)`);
      }
    });

    it('does not repeat a qualifier the name already carries', () => {
      // A Rijksmuseum work with several makers keeps each qualifier with its name.
      const a = qualified('attributed', 'attributed to Jan Lanting, Albert Egges van Giffen');
      expect(cite(a, 'short')).toBe('Local animals with a dodo (attributed to Jan Lanting, Albert Egges van Giffen, 1632 - 1634)');
      expect(cite(a, 'caption').startsWith('Attributed to Jan Lanting, Albert Egges van Giffen, Local')).toBe(true);
      const workshop = qualified('workshop', 'Workshop of Rogier van der Weyden');
      expect(cite(workshop, 'short')).toBe('Local animals with a dodo (workshop of Rogier van der Weyden, 1632 - 1634)');
      expect(cite(workshop, 'caption').startsWith('Workshop of Rogier van der Weyden, Local')).toBe(true);
    });

    it('leaves a named name exactly as the museum gives it, even opening a citation', () => {
      const a = qualified('named', 'de Hooghe, Romeyn');
      expect(cite(a, 'full').startsWith('de Hooghe, Romeyn, Local animals with a dodo.')).toBe(true);
      expect(cite(a, 'caption').startsWith('de Hooghe, Romeyn, Local animals with a dodo,')).toBe(true);
      // Some cached names are lower case or an identifier URI; recasing either breaks it.
      for (const name of ['davidgsteadman', 'http://www.wikidata.org/entity/Q2939637']) {
        const n = qualified('named', name);
        expect(cite(n, 'full').startsWith(`${name}, Local animals with a dodo.`), name).toBe(true);
        expect(cite(n, 'caption').startsWith(`${name}, Local animals with a dodo,`), name).toBe(true);
      }
    });

    it('adds its own qualifier when the name carries a different one', () => {
      // NGA credits a print "attributed" to its engraver, after another artist's design.
      const a = qualified('attributed', 'Zacharias Dolendo after Jacques de Gheyn II');
      expect(cite(a, 'short')).toBe(
        'Local animals with a dodo (attributed to Zacharias Dolendo after Jacques de Gheyn II, 1632 - 1634)',
      );
      expect(cite(a, 'full').startsWith('Attributed to Zacharias Dolendo after Jacques de Gheyn II, Local')).toBe(true);
    });

    it('leaves a named artist and an anonymous work as they were', () => {
      expect(cite(qualified('named'), 'short')).toBe('Local animals with a dodo (Adriaen Matham, 1632 - 1634)');
      expect(cite(qualified('anonymous', 'Unknown'), 'short')).toBe('Local animals with a dodo (Unknown, 1632 - 1634)');
    });

    it("prints the museum's own wording in place of the type's phrase", () => {
      // Cleveland publishes the qualifier as its own field; the type is only the nearest bucket.
      for (const [type, wording, lead] of [
        ['attributed', 'possibly by', 'Possibly by'],
        ['attributed', 'Probably by', 'Probably by'],
        ['workshop', 'studio of', 'Studio of'],
        ['follower', 'style of', 'Style of'],
        ['after', 'cast after a model by', 'Cast after a model by'],
      ] as const) {
        const a = qualified(type);
        a.artist.attributionQualifier = wording;
        const inline = `${lead[0].toLowerCase()}${lead.slice(1)}`;
        expect(cite(a, 'full').startsWith(`${lead} Adriaen Matham, Local animals with a dodo. `), wording).toBe(true);
        expect(cite(a, 'caption').startsWith(`${lead} Adriaen Matham, Local animals with a dodo, `), wording).toBe(true);
        expect(cite(a, 'short'), wording).toBe(`Local animals with a dodo (${inline} Adriaen Matham, 1632 - 1634)`);
      }
    });

    it("keeps the museum's wording before a workshop's own name, and never prints it twice", () => {
      const convent = qualified('attributed', 'Workshop of the Convent of St. Agnes');
      convent.artist.attributionQualifier = 'possibly by';
      expect(cite(convent, 'short')).toBe(
        'Local animals with a dodo (possibly by Workshop of the Convent of St. Agnes, 1632 - 1634)',
      );
      const repeated = qualified('attributed', 'Possibly by Adriaen Matham');
      repeated.artist.attributionQualifier = 'possibly by';
      expect(cite(repeated, 'short')).toBe('Local animals with a dodo (possibly by Adriaen Matham, 1632 - 1634)');
    });

    it("prints the museum's qualifier on a named maker too", () => {
      // Cleveland: "Firm of Peter Carl Fabergé" is the firm, not the man; "assisted by" names the assistant only.
      for (const [wording, name, lead] of [
        ['firm of', 'Peter Carl Fabergé', 'Firm of'],
        ['assisted by', 'Xia Sheng', 'Assisted by'],
        ['in the presence of', 'de Hooghe, Romeyn', 'In the presence of'],
      ] as const) {
        const a = qualified('named', name);
        a.artist.attributionQualifier = wording;
        expect(cite(a, 'full').startsWith(`${lead} ${name}, Local animals with a dodo. `), wording).toBe(true);
        expect(cite(a, 'caption').startsWith(`${lead} ${name}, Local animals with a dodo, `), wording).toBe(true);
        expect(cite(a, 'short'), wording).toBe(`Local animals with a dodo (${wording} ${name}, 1632 - 1634)`);
      }
    });

    it('puts no qualifier before a name that names nobody', () => {
      for (const name of ['Unknown artist', 'Artist unknown', 'Maker unknown', 'Anonymous', 'Unidentified artist']) {
        for (const wording of [undefined, 'possibly by']) {
          const a = qualified('after', name);
          if (wording) a.artist.attributionQualifier = wording;
          expect(cite(a, 'short'), name).toBe(`Local animals with a dodo (${name}, 1632 - 1634)`);
          expect(cite(a, 'full').startsWith(`${name}, Local animals with a dodo. `), name).toBe(true);
          expect(cite(a, 'caption').startsWith(`${name}, Local animals with a dodo, `), name).toBe(true);
        }
      }
    });

    it('keeps the qualifier of a maker known as "Anonymous"', () => {
      const a = qualified('attributed', 'Anonymous Fabriczy');
      expect(cite(a, 'short')).toBe('Local animals with a dodo (attributed to Anonymous Fabriczy, 1632 - 1634)');
    });

    it('prints a wording that only starts with "or"', () => {
      const a = qualified('named');
      a.artist.attributionQualifier = 'or workshop of';
      expect(cite(a, 'short')).toBe('Local animals with a dodo (or workshop of Adriaen Matham, 1632 - 1634)');
    });

    it('leaves out a word that only joins a named maker to another', () => {
      for (const wording of ['and', 'or', 'And']) {
        const a = qualified('named');
        a.artist.attributionQualifier = wording;
        expect(cite(a, 'short'), wording).toBe('Local animals with a dodo (Adriaen Matham, 1632 - 1634)');
        expect(cite(a, 'full').startsWith('Adriaen Matham, Local animals with a dodo. '), wording).toBe(true);
      }
    });

    it('prints the type when the published wording only joins two makers', () => {
      for (const wording of ['and', 'or', 'And']) {
        const a = qualified('attributed');
        a.artist.attributionQualifier = wording;
        expect(cite(a, 'short'), wording).toBe('Local animals with a dodo (attributed to Adriaen Matham, 1632 - 1634)');
      }
    });

    it('adds no second qualifier to a name that opens with one', () => {
      for (const [type, name] of [
        ['follower', 'Imitator of Johannes Vermeer'],
        ['follower', 'manner of Jheronimus Bosch'],
        ['follower', "Style of Kano Tan'yu"],
        ['follower', 'School of Guido Reni'],
        ['attributed', 'Possibly Triptolemos Painter'],
        ['attributed', 'Formerly attributed to Gong Kai'],
        ['attributed', 'workshop of Gerrit Dou, attributed to Jan Lanting'],
        ['workshop', 'attributed to workshop of Rombout Verhulst'],
        ['workshop', 'Studio of Johannes Vermeer'],
        ['after', 'copy after Jan de Baen'],
        ['after', 'after sculpture by Matthijs Kessels'],
        ['workshop', 'Probably workshop of Guido Durantino'],
        ['follower', 'Traditionally attributed to Dong Yuan'],
        ['follower', 'Pupil of Jacob Jordaens'],
        ['follower', 'Circle of Titian'],
        ['circle', 'Follower of Titian'],
        ['attributed', 'Assistant of Titian'],
      ] as const) {
        const a = qualified(type, name);
        const rest = name.slice(1);
        expect(cite(a, 'short'), name).toBe(`Local animals with a dodo (${name[0].toLowerCase()}${rest}, 1632 - 1634)`);
        expect(cite(a, 'full').startsWith(`${name[0].toUpperCase()}${rest}, Local`), name).toBe(true);
        expect(cite(a, 'caption').startsWith(`${name[0].toUpperCase()}${rest}, Local`), name).toBe(true);
      }
    });

    it('keeps a credit whose qualifier belongs to a later maker as the museum words it', () => {
      // The type is read from this text, so it is the second maker's: a prefix would hedge the first one too.
      const a = qualified('attributed', 'Jan Lanting, attributed to Albert Egges van Giffen');
      expect(cite(a, 'short')).toBe(
        'Local animals with a dodo (Jan Lanting, attributed to Albert Egges van Giffen, 1632 - 1634)',
      );
      expect(cite(a, 'full').startsWith('Jan Lanting, attributed to Albert Egges van Giffen, Local')).toBe(true);
    });

    it('does not read "after" in the dates of a name as the qualifier', () => {
      const a = qualified('after', 'Wang Yuan (ca. 1280-after 1349)');
      expect(cite(a, 'short')).toBe('Local animals with a dodo (after Wang Yuan (ca. 1280-after 1349), 1632 - 1634)');
    });

    it('keeps the markers a Rijksmuseum credit carries inside the name', () => {
      for (const name of [
        'Johann Sadeler (mentioned on object)',
        'after design by Hendrick Lotsy, J. Tilleman',
        'copy after Peter Paul Rubens, Woutherus Mol',
      ]) {
        const a = qualified('named', name);
        expect(cite(a, 'full').startsWith(`${name}, Local animals with a dodo. `), name).toBe(true);
        expect(cite(a, 'caption').startsWith(`${name}, Local animals with a dodo, `), name).toBe(true);
        expect(cite(a, 'short'), name).toBe(`Local animals with a dodo (${name}, 1632 - 1634)`);
      }
      const related = qualified('workshop', 'workshop of Gerrit Dou, Johann Sadeler (mentioned on object)');
      expect(cite(related, 'short')).toBe(
        'Local animals with a dodo (workshop of Gerrit Dou, Johann Sadeler (mentioned on object), 1632 - 1634)',
      );
    });

    it('does not call the maker unknown when an anonymous credit names someone with a qualifier', () => {
      for (const name of [
        'anonymous, Johann Sadeler (mentioned on object)',
        'Unknown, style of Kano Motonobu',
        'Unidentified, possibly by Jan Lanting',
        'Unknown, attributed to Jan Lanting',
        'Unknown, probably by Jan Lanting',
        ...['workshop', 'studio', 'circle', 'follower', 'manner', 'imitator'].map((w) => `Unknown, ${w} of Jan Lanting`),
      ]) {
        const a = qualified('anonymous', name);
        expect(cite(a, 'full').startsWith(`${name}, Local animals with a dodo. `), name).toBe(true);
        expect(cite(a, 'caption').startsWith(`${name}, Local animals with a dodo, `), name).toBe(true);
        expect(cite(a, 'short'), name).toBe(`Local animals with a dodo (${name}, 1632 - 1634)`);
      }
      const published = qualified('anonymous');
      published.artist.attributionQualifier = 'possibly by';
      expect(cite(published, 'short')).toBe('Local animals with a dodo (possibly by Adriaen Matham, 1632 - 1634)');
    });

    it('still calls the maker unknown when the qualifier names nobody', () => {
      for (const name of [
        'anonymous (mentioned on object)',
        'anonymous, unknown (mentioned on object)',
        'Unknown, possibly Bruges',
        'Anonymous, Dutch, 17th century',
      ]) {
        const a = qualified('anonymous', name);
        expect(cite(a, 'full').startsWith('Local animals with a dodo. '), name).toBe(true);
        expect(cite(a, 'caption').startsWith('Unknown artist, '), name).toBe(true);
        expect(cite(a, 'short'), name).toBe('Local animals with a dodo (Unknown, 1632 - 1634)');
      }
      const nobody = qualified('anonymous', 'Unknown');
      nobody.artist.attributionQualifier = 'possibly by';
      expect(cite(nobody, 'short')).toBe('Local animals with a dodo (Unknown, 1632 - 1634)');
    });

    it('does not read "after" inside a name as the qualifier', () => {
      const a = qualified('after', 'Jan Aftermann');
      expect(cite(a, 'short')).toBe('Local animals with a dodo (after Jan Aftermann, 1632 - 1634)');
    });
  });

  it('falls back to Met formatters for unregistered museum codes', () => {
    const cleveland: Artwork = {
      ...sample,
      id: 'cleveland:1',
      museum: { code: 'cleveland', name: 'Cleveland Museum of Art', url: 'https://www.clevelandart.org' },
    };
    const full = cite(cleveland, 'full');
    expect(full).toContain('Cleveland Museum of Art');
    expect(full).toContain('CC0');
    const caption = cite(cleveland, 'caption');
    expect(caption).toContain('Cleveland Museum of Art, CC0');
  });
});

// Paris Musées' terms of use (CGU 1.3.1.c) require anyone reusing the
// collections' documents, images or texts to give the source as
// "Paris Musées" and provide the link. The record names the City museum that
// holds the work, so the credit is added by the formatter, in the museums' own
// "Paris Musées / <museum>" form.
describe('cite: Paris Musées source credit', () => {
  const pageUrl = 'https://www.parismuseescollections.paris.fr/fr/petit-palais/oeuvres/soleil-couchant-sur-la-seine-lavacourt-effet-d-hiver';
  const paris: Artwork = {
    ...sample,
    id: 'parismusees:73891',
    museum: {
      code: 'parismusees',
      name: 'Petit Palais, musée des Beaux-arts de la Ville de Paris',
      url: 'https://www.parismuseescollections.paris.fr',
    },
    title: "Soleil couchant sur la Seine à Lavacourt, effet d'hiver",
    artist: { name: 'Claude Monet', attributionType: 'named' },
    displayDate: '1880',
    yearStart: 1880,
    yearEnd: 1880,
    medium: "Peinture à l'huile sur toile",
    metadataOpenAccess: false,
    license: {
      type: 'CC0',
      rawValue: 'CC0 Paris Musées / Petit Palais, musée des Beaux-Arts de la Ville de Paris',
      verificationSource: 'parismusees.fieldImageDroits',
      verifiedAt: '2026-11-25T00:00:00Z',
      confidence: 'high',
    },
    source: { apiUrl: 'https://apicollections.parismusees.paris.fr/graphql', pageUrl },
  };

  it('credits "Paris Musées / <museum>" and links the collections page in full style', () => {
    expect(cite(paris, 'full')).toBe(
      `Claude Monet, Soleil couchant sur la Seine à Lavacourt, effet d'hiver. 1880. Paris Musées / Petit Palais, musée des Beaux-arts de la Ville de Paris. CC0. ${pageUrl}.`,
    );
  });

  it('credits "Paris Musées / <museum>" and links the collections page in caption style', () => {
    expect(cite(paris, 'caption')).toBe(
      `Claude Monet, Soleil couchant sur la Seine à Lavacourt, effet d'hiver, 1880. Peinture à l'huile sur toile. Paris Musées / Petit Palais, musée des Beaux-arts de la Ville de Paris, CC0. ${pageUrl}`,
    );
  });

  it('does not repeat the credit when the record carries only the federation label', () => {
    const unnamed: Artwork = { ...paris, museum: { ...paris.museum, name: 'Paris Musées' } };
    expect(cite(unnamed, 'full')).toContain('. 1880. Paris Musées. CC0. ');
    expect(cite(unnamed, 'caption')).toContain(" Paris Musées, CC0. ");
    expect(cite(unnamed, 'full')).not.toContain('Paris Musées / Paris Musées');
  });

  it.each(['Paris Musées / Musée Zadkine', 'PARIS MUSEES / Musée Zadkine', 'paris  musées'])(
    'does not prefix a name that already starts with the credit (%s)',
    (name) => {
      const credited: Artwork = { ...paris, museum: { ...paris.museum, name } };
      const full = cite(credited, 'full');
      expect(full).toContain(`. 1880. ${name}. CC0. `);
      expect(full.match(/paris\s+mus[eé]es/gi)).toHaveLength(1);
    },
  );

  it('credits a museum whose name merely mentions Paris', () => {
    const mam: Artwork = { ...paris, museum: { ...paris.museum, name: "Musée d'Art Moderne de Paris" } };
    expect(cite(mam, 'full')).toContain(". Paris Musées / Musée d'Art Moderne de Paris. CC0. ");
  });

  it('leaves other museums and the short style unchanged', () => {
    expect(cite(paris, 'short')).toBe("Soleil couchant sur la Seine à Lavacourt, effet d'hiver (Claude Monet, 1880)");
    expect(cite(sample, 'full')).not.toContain('Paris Musées');
  });

  it('does not change the artwork it is given', () => {
    const before = structuredClone(paris);
    cite(paris, 'full');
    cite(paris, 'caption');
    expect(paris).toEqual(before);
  });
});
