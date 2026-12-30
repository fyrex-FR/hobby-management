import { describe, expect, it } from 'vitest';
import { addVintedHashtags, buildVintedHashtags, normalizeVintedHashtag } from './vintedHashtags';

describe('Vinted hashtags', () => {
  it('normalise les accents, espaces et signes de ponctuation', () => {
    expect(normalizeVintedHashtag("Jérémy Sochan Jr." )).toBe('jeremysochanjr');
  });

  it('utilise les noms courts des équipes NBA', () => {
    expect(buildVintedHashtags({
      player: 'Stephen Curry',
      team: 'Golden State Warriors',
      series: 'Donruss Optic',
    })).toEqual(['#fyrex_stephencurry', '#fyrex_warriors', '#fyrex_donrussoptic']);
  });

  it('fonctionne aussi avec une équipe hors NBA et ignore les valeurs absentes', () => {
    expect(buildVintedHashtags({ team: 'Paris Saint-Germain' }))
      .toEqual(['#fyrex_parissaintgermain']);
  });

  it('supprime les doublons', () => {
    expect(buildVintedHashtags({ player: 'Magic', team: 'Orlando Magic' }))
      .toEqual(['#fyrex_magic']);
  });

  it('place les hashtags après la description', () => {
    expect(addVintedHashtags('Carte protégée.', {
      player: 'Derrick Rose', team: 'Chicago Bulls', series: 'Donruss Optic',
    })).toBe(
      'Carte protégée.\n\nMes autres cartes :\n#fyrex_derrickrose #fyrex_bulls #fyrex_donrussoptic',
    );
  });
});
