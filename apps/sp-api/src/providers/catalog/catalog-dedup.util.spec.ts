import {
  buildCrossRefGroupMap,
  deduplicatePerformers,
  deduplicateScenes,
} from './catalog-dedup.util';
import {
  decodeCatalogEntityId,
  encodeCatalogEntityId,
} from './catalog-provider.util';

describe('catalog-dedup.util', () => {
  it('encodes and decodes qualified IDs without breaking network prefixes', () => {
    expect(encodeCatalogEntityId('STASHDB', 'scene-1', 'STASHDB')).toBe('scene-1');
    expect(encodeCatalogEntityId('FANSDB', 'scene-2', 'STASHDB')).toBe('fansdb:scene-2');
    expect(encodeCatalogEntityId('TPDB', '88', 'STASHDB')).toBe('tpdb:88');
    expect(encodeCatalogEntityId('TPDB', 'tpdb:88', 'STASHDB')).toBe('tpdb:88');

    expect(decodeCatalogEntityId('scene-1', 'STASHDB')).toEqual({
      provider: 'STASHDB',
      externalId: 'scene-1',
      qualified: false,
    });
    expect(decodeCatalogEntityId('fansdb:scene-2', 'STASHDB')).toEqual({
      provider: 'FANSDB',
      externalId: 'scene-2',
      qualified: true,
    });
    expect(decodeCatalogEntityId('network:studio-9', 'STASHDB')).toEqual({
      provider: 'STASHDB',
      externalId: 'network:studio-9',
      qualified: false,
    });
  });

  it('deduplicates scenes across Stash cross-refs, source URLs, and conservative metadata matching with STASHDB > FANSDB > TPDB priority', () => {
    const crossRefs = buildCrossRefGroupMap([
      { linkedCatalogRefs: ['STASHDB|s-1', 'TPDB|t-1'] },
    ]);

    const result = deduplicateScenes(
      [
        {
          rawId: 't-2',
          title: 'Scene Two!',
          details: 'TPDB details',
          imageUrl: 'https://tpdb.img/2.jpg',
          studioId: '10',
          studioName: 'Example Studio',
          studioImageUrl: null,
          date: '2026-03-01',
          releaseDate: '2026-03-01',
          productionDate: null,
          duration: 1210,
          source: 'TPDB',
          sourceUrls: ['https://example.studio/scenes/two?ref=1'],
        },
        {
          rawId: 'f-2',
          title: 'Scene Two',
          details: null,
          imageUrl: 'https://fansdb.img/2.jpg',
          studioId: 'fan-studio',
          studioName: 'Example Studio',
          studioImageUrl: null,
          date: '2026-03-01',
          releaseDate: '2026-03-01',
          productionDate: null,
          duration: 1200,
          source: 'FANSDB',
          sourceUrls: ['https://example.studio/scenes/two?ref=1'],
        },
        {
          rawId: 't-1',
          title: 'Cross Ref TPDB Title',
          details: 'Desc',
          imageUrl: null,
          studioId: '10',
          studioName: 'Other Studio',
          studioImageUrl: null,
          date: '2026-03-02',
          releaseDate: '2026-03-02',
          productionDate: null,
          duration: 600,
          source: 'TPDB',
        },
        {
          rawId: 's-1',
          title: 'Cross Ref StashDB Title',
          details: 'StashDB Desc',
          imageUrl: 'https://stashdb.img/1.jpg',
          studioId: 'st-1',
          studioName: 'Stash Studio',
          studioImageUrl: null,
          date: '2026-03-02',
          releaseDate: '2026-03-02',
          productionDate: null,
          duration: 600,
          source: 'STASHDB',
        },
        {
          rawId: 's-3',
          title: 'Different Scene',
          details: null,
          imageUrl: 'https://stashdb.img/3.jpg',
          studioId: 'st-1',
          studioName: 'Stash Studio',
          studioImageUrl: null,
          date: '2026-03-05',
          releaseDate: '2026-03-05',
          productionDate: null,
          duration: 600,
          source: 'STASHDB',
        },
        {
          rawId: 't-3',
          title: 'Different Scene',
          details: null,
          imageUrl: 'https://tpdb.img/3.jpg',
          studioId: '10',
          studioName: 'Different Date Studio',
          studioImageUrl: null,
          date: '2026-04-05',
          releaseDate: '2026-04-05',
          productionDate: null,
          duration: 600,
          source: 'TPDB',
        },
      ],
      crossRefs,
    );

    expect(result).toHaveLength(4);
    expect(result[0]!.scene.rawId).toBe('s-1');
    expect(result[0]!.sources).toEqual(['STASHDB', 'TPDB']);
    expect(result[2]!.scene.rawId).toBe('f-2');
    expect(result[2]!.scene.details).toBe('TPDB details');
    expect(result[2]!.sources).toEqual(['FANSDB', 'TPDB']);
    // Same title but different release dates remain distinct
    expect(result[1]!.scene.rawId).toBe('s-3');
    expect(result[3]!.scene.rawId).toBe('t-3');
  });

  it('deduplicates performers conservatively without merging gender or birthdate conflicts', () => {
    const result = deduplicatePerformers([
      {
        rawId: 't-p1',
        name: 'Jane Doe',
        gender: 'FEMALE',
        birthDate: '1994-01-01',
        sceneCount: 8,
        isFavorite: false,
        imageUrl: 'https://tpdb/jane.jpg',
        source: 'TPDB',
      },
      {
        rawId: 's-p1',
        name: 'Jane Doe',
        gender: 'FEMALE',
        birthDate: '1994-01-01',
        sceneCount: 15,
        isFavorite: true,
        imageUrl: null,
        source: 'STASHDB',
      },
      {
        rawId: 't-p2',
        name: 'Alex Smith',
        gender: 'MALE',
        birthDate: '1990-02-02',
        sceneCount: 5,
        isFavorite: false,
        imageUrl: null,
        source: 'TPDB',
      },
      {
        rawId: 's-p2',
        name: 'Alex Smith',
        gender: 'FEMALE',
        birthDate: '1990-02-02',
        sceneCount: 9,
        isFavorite: false,
        imageUrl: null,
        source: 'STASHDB',
      },
    ]);

    expect(result).toHaveLength(3);
    expect(result[0]!.performer.rawId).toBe('s-p1');
    expect(result[0]!.sources).toEqual(['STASHDB', 'TPDB']);
    expect(result[0]!.performer.imageUrl).toBe('https://tpdb/jane.jpg');
    expect(result[1]!.performer.rawId).toBe('s-p2');
    expect(result[2]!.performer.rawId).toBe('t-p2');
  });
});
