import {
  buildCrossRefGroupMap,
  deduplicatePerformers,
  deduplicateScenes,
  isPlausibleCalendarDate,
  isPlausibleSceneReleaseDate,
  sceneEvidenceUrl,
  type DeduplicatablePerformer,
  type DeduplicatableScene,
} from './catalog-dedup.util';
import {
  decodeCatalogEntityId,
  encodeCatalogEntityId,
} from './catalog-provider.util';

function sceneFixture(
  overrides: Partial<DeduplicatableScene> &
    Pick<DeduplicatableScene, 'rawId' | 'source'>,
): DeduplicatableScene {
  return {
    title: 'Scene Title',
    details: null,
    imageUrl: null,
    studioId: null,
    studioName: null,
    studioImageUrl: null,
    date: '2026-05-01',
    releaseDate: '2026-05-01',
    productionDate: null,
    duration: null,
    ...overrides,
  };
}

function performerFixture(
  overrides: Partial<DeduplicatablePerformer> &
    Pick<DeduplicatablePerformer, 'rawId' | 'source'>,
): DeduplicatablePerformer {
  return {
    name: 'Performer Name',
    gender: null,
    sceneCount: 1,
    isFavorite: false,
    imageUrl: null,
    ...overrides,
  };
}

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

  it('keeps explicit cross-ref provenance when the metadata contradicts the link', () => {
    const crossRefs = buildCrossRefGroupMap([
      { linkedCatalogRefs: ['STASHDB|s-linked', 'TPDB|t-linked'] },
    ]);

    const result = deduplicateScenes(
      [
        sceneFixture({
          rawId: 't-linked',
          source: 'TPDB',
          title: 'TPDB Exclusive Title',
          studioName: 'Other Studio',
          date: '2026-06-02',
          releaseDate: '2026-06-02',
          duration: 1200,
        }),
        sceneFixture({
          rawId: 's-linked',
          source: 'STASHDB',
          title: 'StashDB Exclusive Title',
          studioName: 'Stash Studio',
          date: '2026-06-03',
          releaseDate: '2026-06-03',
          duration: 600,
        }),
      ],
      crossRefs,
    );

    expect(result).toHaveLength(1);
    expect(result[0]?.sources).toEqual(['STASHDB', 'TPDB']);
    expect(result[0]?.matchReasons).toEqual(['CROSS_REFERENCE']);
  });

  it('merges only through a valid scene-specific source URL and reports SOURCE_URL', () => {
    const sharedUrl = 'https://source.example/scenes/98765?ref=fixture';
    const result = deduplicateScenes([
      sceneFixture({
        rawId: 's-url',
        source: 'STASHDB',
        title: 'StashDB Url Title',
        studioName: 'Stash Studio',
        sourceUrls: [sharedUrl],
      }),
      sceneFixture({
        rawId: 'f-url',
        source: 'FANSDB',
        title: 'FansDB Url Title',
        studioName: 'Fans Studio',
        date: '2026-06-04',
        releaseDate: '2026-06-04',
        sourceUrls: [sharedUrl],
      }),
    ]);

    expect(result).toHaveLength(1);
    expect(result[0]?.sources).toEqual(['STASHDB', 'FANSDB']);
    expect(result[0]?.matchReasons).toEqual(['SOURCE_URL']);
  });

  it('reports SCENE_METADATA only for an exact studio plus the shared title and date', () => {
    const result = deduplicateScenes([
      sceneFixture({
        rawId: 's-meta',
        source: 'STASHDB',
        title: 'Corroborated Scene',
        studioName: 'Example Studio',
        duration: 1200,
        performerNames: ['StashDB Performer'],
      }),
      sceneFixture({
        rawId: 'f-meta',
        source: 'FANSDB',
        title: 'Corroborated Scene!',
        studioName: 'Example Studio',
        duration: 1210,
        performerNames: ['FansDB Performer'],
      }),
    ]);

    expect(result).toHaveLength(1);
    expect(result[0]?.sources).toEqual(['STASHDB', 'FANSDB']);
    expect(result[0]?.matchReasons).toEqual(['SCENE_METADATA']);
  });

  it('accepts a meaningful shared performer as scene metadata corroboration', () => {
    const result = deduplicateScenes([
      sceneFixture({
        rawId: 's-performer',
        source: 'STASHDB',
        title: 'Performer Corroborated Scene',
        performerNames: ['Jane Doe'],
        duration: 600,
      }),
      sceneFixture({
        rawId: 't-performer',
        source: 'TPDB',
        title: 'Performer Corroborated Scene',
        performerNames: ['Jane Doe'],
        duration: 900,
      }),
    ]);

    expect(result).toHaveLength(1);
    expect(result[0]?.sources).toEqual(['STASHDB', 'TPDB']);
    expect(result[0]?.matchReasons).toEqual(['SCENE_METADATA']);
  });

  it('rejects a substring studio conflict even when title, date, duration and performer agree', () => {
    const result = deduplicateScenes([
      sceneFixture({
        rawId: 's-studio',
        source: 'STASHDB',
        title: 'Studio Conflict Scene',
        studioName: 'Evil Angel',
        duration: 600,
        performerNames: ['Jane Doe'],
      }),
      sceneFixture({
        rawId: 'f-studio',
        source: 'FANSDB',
        title: 'Studio Conflict Scene',
        studioName: 'Evil Angel Films',
        duration: 600,
        performerNames: ['Jane Doe'],
      }),
    ]);

    expect(result).toHaveLength(2);
    expect(result.every((entry) => entry.matchReasons === undefined)).toBe(
      true,
    );
  });

  it('rejects a generic title and date corroborated only by a similar duration', () => {
    const result = deduplicateScenes([
      sceneFixture({
        rawId: 's-duration',
        source: 'STASHDB',
        title: 'Generic Shared Title',
        duration: 600,
        performerNames: ['StashDB Only Performer'],
      }),
      sceneFixture({
        rawId: 'f-duration',
        source: 'FANSDB',
        title: 'Generic Shared Title',
        duration: 605,
        performerNames: ['FansDB Only Performer'],
      }),
    ]);

    expect(result).toHaveLength(2);
    expect(result.every((entry) => entry.matchReasons === undefined)).toBe(
      true,
    );
  });

  it('rejects a placeholder title even when studio, date and duration agree', () => {
    const result = deduplicateScenes([
      sceneFixture({
        rawId: 's-placeholder',
        source: 'STASHDB',
        title: 'Unknown',
        studioName: 'Example Studio',
        duration: 600,
      }),
      sceneFixture({
        rawId: 'f-placeholder',
        source: 'FANSDB',
        title: 'Unknown',
        studioName: 'Example Studio',
        duration: 600,
      }),
    ]);

    expect(result).toHaveLength(2);
    expect(result.every((entry) => entry.matchReasons === undefined)).toBe(
      true,
    );
  });

  it('keeps distinct same-source ids even when one canonical URL is shared', () => {
    const sharedUrl = 'https://source.example/scenes/55555';
    const result = deduplicateScenes([
      sceneFixture({
        rawId: 'same-source-a',
        source: 'TPDB',
        title: 'First Provider Scene',
        sourceUrls: [sharedUrl],
      }),
      sceneFixture({
        rawId: 'same-source-b',
        source: 'TPDB',
        title: 'Second Provider Scene',
        sourceUrls: [sharedUrl],
      }),
    ]);

    expect(result).toHaveLength(2);
    expect(result.map((entry) => entry.scene.rawId)).toEqual([
      'same-source-a',
      'same-source-b',
    ]);
    expect(result.every((entry) => entry.matchReasons === undefined)).toBe(
      true,
    );
  });

  it('never merges a local Stash row through metadata alone', () => {
    const result = deduplicateScenes([
      sceneFixture({
        rawId: 's-local-twin',
        source: 'STASHDB',
        title: 'Local Metadata Twin',
        studioName: 'Example Studio',
        duration: 600,
        performerNames: ['Jane Doe'],
      }),
      sceneFixture({
        rawId: 'local-twin',
        source: 'STASH',
        title: 'Local Metadata Twin',
        studioName: 'Example Studio',
        duration: 600,
        performerNames: ['Jane Doe'],
      }),
    ]);

    expect(result).toHaveLength(2);
    expect(result.map((entry) => entry.sources)).toEqual([
      ['STASHDB'],
      ['STASH'],
    ]);
  });

  it('rejects an ambiguous performer name without independent demographic evidence', () => {
    const result = deduplicatePerformers([
      performerFixture({
        rawId: 'p-name-only-stashdb',
        source: 'STASHDB',
        name: 'Jane Doe',
      }),
      performerFixture({
        rawId: 'p-name-only-tpdb',
        source: 'TPDB',
        name: 'Jane Doe',
      }),
    ]);

    expect(result).toHaveLength(2);
    expect(result.every((entry) => entry.matchReasons === undefined)).toBe(
      true,
    );
  });

  it('merges performers with demographic corroboration and reports PERFORMER_METADATA', () => {
    const result = deduplicatePerformers([
      performerFixture({
        rawId: 'p-gender-stashdb',
        source: 'STASHDB',
        name: 'Jane Doe',
        gender: 'FEMALE',
      }),
      performerFixture({
        rawId: 'p-gender-tpdb',
        source: 'TPDB',
        name: 'Jane Doe',
        gender: 'FEMALE',
        birthDate: '1990-01-01',
      }),
    ]);

    expect(result).toHaveLength(1);
    expect(result[0]?.sources).toEqual(['STASHDB', 'TPDB']);
    expect(result[0]?.matchReasons).toEqual(['PERFORMER_METADATA']);
  });

  it('never merges a local Stash performer through metadata alone', () => {
    const result = deduplicatePerformers([
      performerFixture({
        rawId: 'p-local-twin',
        source: 'STASHDB',
        name: 'Jane Doe',
        gender: 'FEMALE',
        birthDate: '1990-01-01',
      }),
      performerFixture({
        rawId: 'local-performer-twin',
        source: 'STASH',
        name: 'Jane Doe',
        gender: 'FEMALE',
        birthDate: '1990-01-01',
      }),
    ]);

    expect(result).toHaveLength(2);
    expect(result.map((entry) => entry.sources)).toEqual([
      ['STASHDB'],
      ['STASH'],
    ]);
  });

  describe('same-provider ids survive a cross-source anchor', () => {
    const swallowAnchor = () =>
      sceneFixture({
        rawId: 'swallow-anchor',
        source: 'STASHDB',
        title: 'Probe Swallow Scene',
        studioName: 'Probe Studio',
      });
    const swallowSibling = (rawId: string, source: 'STASHDB' | 'TPDB') =>
      sceneFixture({
        rawId,
        source,
        title: 'Probe Swallow Scene',
        studioName: 'Probe Studio',
      });

    const singleSourced = (
      rows: ReadonlyArray<{
        sources: readonly string[];
        scene: { rawId: string };
      }>,
    ) =>
      Object.fromEntries(
        rows.map((row) => [
          row.scene.rawId,
          { sources: [...row.sources], reasons: 'matchReasons' in row },
        ]),
      );

    it('keeps both TPDB ids when a STASHDB anchor corroborates by metadata', () => {
      const anchor = swallowAnchor();
      const first = swallowSibling('swallow-b1', 'TPDB');
      const second = swallowSibling('swallow-b2', 'TPDB');
      for (const input of [
        [anchor, first, second],
        [first, second, anchor],
        [second, anchor, first],
      ]) {
        const rows = deduplicateScenes(input);
        expect(rows.map((row) => row.scene.rawId).sort()).toEqual([
          'swallow-anchor',
          'swallow-b1',
          'swallow-b2',
        ]);
        // The anchor could equally describe either sibling, so neither is
        // attributed to it and no provenance is claimed.
        expect(singleSourced(rows)).toEqual({
          'swallow-anchor': { sources: ['STASHDB'], reasons: false },
          'swallow-b1': { sources: ['TPDB'], reasons: false },
          'swallow-b2': { sources: ['TPDB'], reasons: false },
        });
      }
    });

    it('keeps both TPDB ids when one shared scene URL corroborates', () => {
      const shared = 'https://source.example/scenes/987654';
      const rows = deduplicateScenes([
        { ...swallowAnchor(), sourceUrls: [shared] },
        { ...swallowSibling('swallow-url-b1', 'TPDB'), sourceUrls: [shared] },
        { ...swallowSibling('swallow-url-b2', 'TPDB'), sourceUrls: [shared] },
      ]);
      expect(rows.map((row) => row.scene.rawId).sort()).toEqual([
        'swallow-anchor',
        'swallow-url-b1',
        'swallow-url-b2',
      ]);
      expect(rows.every((row) => row.sources.length === 1)).toBe(true);
      expect(rows.every((row) => row.matchReasons === undefined)).toBe(true);
    });

    it('still merges a genuine three-source identity without a competitor', () => {
      const rows = deduplicateScenes([
        sceneFixture({
          rawId: 'three-stashdb',
          source: 'STASHDB',
          title: 'Probe Three Way Scene',
          studioName: 'Probe Studio',
        }),
        sceneFixture({
          rawId: 'three-fansdb',
          source: 'FANSDB',
          title: 'Probe Three Way Scene',
          studioName: 'Probe Studio',
        }),
        sceneFixture({
          rawId: 'three-tpdb',
          source: 'TPDB',
          title: 'Probe Three Way Scene',
          studioName: 'Probe Studio',
        }),
      ]);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.sources).toEqual(['STASHDB', 'FANSDB', 'TPDB']);
      expect(rows[0]?.matchReasons).toEqual(['SCENE_METADATA']);
      expect(rows[0]?.matchedRefs).toHaveLength(3);
    });

    it('leaves a third-source row separate when two anchors are equally plausible', () => {
      const anchors = ['order-a1', 'order-a2'].map((rawId) =>
        sceneFixture({
          rawId,
          source: 'STASHDB',
          title: 'Probe Order Scene',
          studioName: 'Probe Studio',
        }),
      );
      const third = sceneFixture({
        rawId: 'order-b1',
        source: 'TPDB',
        title: 'Probe Order Scene',
        studioName: 'Probe Studio',
      });
      const forward = deduplicateScenes([...anchors, third]);
      const reversed = deduplicateScenes([...anchors].reverse().concat(third));
      // The identity evidence, not the row order, must decide the grouping.
      expect(singleSourced(forward)).toEqual(singleSourced(reversed));
      expect(singleSourced(forward)).toEqual({
        'order-a1': { sources: ['STASHDB'], reasons: false },
        'order-a2': { sources: ['STASHDB'], reasons: false },
        'order-b1': { sources: ['TPDB'], reasons: false },
      });
    });
  });

  describe('cross-ref groups that contradict themselves', () => {
    it('gives no evidence when one group claims two ids from one provider', () => {
      const crossRefs = buildCrossRefGroupMap([
        { linkedCatalogRefs: ['STASHDB|conflict-anchor', 'TPDB|conflict-b1'] },
        { linkedCatalogRefs: ['STASHDB|conflict-anchor', 'TPDB|conflict-b2'] },
      ]);
      expect(crossRefs.size).toBe(0);

      const rows = deduplicateScenes(
        [
          sceneFixture({
            rawId: 'conflict-anchor',
            source: 'STASHDB',
            title: 'Probe Conflict Anchor',
          }),
          sceneFixture({
            rawId: 'conflict-b1',
            source: 'TPDB',
            title: 'Probe Conflict One',
          }),
          sceneFixture({
            rawId: 'conflict-b2',
            source: 'TPDB',
            title: 'Probe Conflict Two',
          }),
        ],
        crossRefs,
      );
      expect(rows.map((row) => row.scene.rawId).sort()).toEqual([
        'conflict-anchor',
        'conflict-b1',
        'conflict-b2',
      ]);
      expect(rows.every((row) => row.sources.length === 1)).toBe(true);
      expect(rows.every((row) => row.matchReasons === undefined)).toBe(true);
    });

    it('still merges a consistent group on its own evidence', () => {
      const crossRefs = buildCrossRefGroupMap([
        { linkedCatalogRefs: ['STASHDB|consistent-a', 'TPDB|consistent-b'] },
      ]);
      const rows = deduplicateScenes(
        [
          sceneFixture({
            rawId: 'consistent-b',
            source: 'TPDB',
            title: 'Probe Consistent B',
          }),
          sceneFixture({
            rawId: 'consistent-a',
            source: 'STASHDB',
            title: 'Probe Consistent A',
          }),
        ],
        crossRefs,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]?.sources).toEqual(['STASHDB', 'TPDB']);
      expect(rows[0]?.matchReasons).toEqual(['CROSS_REFERENCE']);
    });
  });

  describe('real calendar dates only', () => {
    it('rejects impossible days, months and century leap rules', () => {
      for (const value of [
        '2026-02-30',
        '2026-02-31',
        '2026-05-99',
        '2026-04-31',
        '2025-02-29',
        '1900-02-29',
        '2100-02-29',
        '2026-13-01',
        '0000-00-00',
      ]) {
        expect(isPlausibleSceneReleaseDate(value)).toBe(false);
        expect(isPlausibleCalendarDate(value)).toBe(false);
      }
    });

    it('accepts real leap days and ordinary dates', () => {
      for (const value of [
        '2024-02-29',
        '2000-02-29',
        '2026-12-31',
        '1900-02-28',
      ]) {
        expect(isPlausibleSceneReleaseDate(value)).toBe(true);
        expect(isPlausibleCalendarDate(value)).toBe(true);
      }
    });

    it('does not merge two rows that only share an impossible date', () => {
      const rows = deduplicateScenes([
        sceneFixture({
          rawId: 'impossible-date-a',
          source: 'STASHDB',
          title: 'Probe Impossible Date',
          studioName: 'Probe Studio',
          releaseDate: '2026-02-30',
          date: '2026-02-30',
        }),
        sceneFixture({
          rawId: 'impossible-date-b',
          source: 'FANSDB',
          title: 'Probe Impossible Date',
          studioName: 'Probe Studio',
          releaseDate: '2026-02-30',
          date: '2026-02-30',
        }),
      ]);
      expect(rows).toHaveLength(2);
      expect(rows.every((row) => row.matchReasons === undefined)).toBe(true);
    });

    it('still merges two rows on a real leap day', () => {
      const rows = deduplicateScenes([
        sceneFixture({
          rawId: 'leap-date-a',
          source: 'STASHDB',
          title: 'Probe Leap Date',
          studioName: 'Probe Studio',
          releaseDate: '2024-02-29',
          date: '2024-02-29',
        }),
        sceneFixture({
          rawId: 'leap-date-b',
          source: 'FANSDB',
          title: 'Probe Leap Date',
          studioName: 'Probe Studio',
          releaseDate: '2024-02-29',
          date: '2024-02-29',
        }),
      ]);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.matchReasons).toEqual(['SCENE_METADATA']);
    });
  });

  describe('scene evidence URLs only', () => {
    it('rejects performer, model, studio, category, search and root ids', () => {
      const candidates = [
        'https://probe.example/performers/1234',
        'https://probe.example/models/1234',
        'https://probe.example/studios/1234',
        'https://probe.example/categories/1234',
        'https://probe.example/tags/1234',
        'https://probe.example/search/1234',
        'https://probe.example/?id=1234',
      ];
      for (const candidate of candidates) {
        expect(sceneEvidenceUrl(candidate)).toBeNull();
        const rows = deduplicateScenes([
          sceneFixture({
            rawId: 'p-entity-a',
            source: 'STASHDB',
            title: 'Probe Entity Alpha',
            sourceUrls: [candidate],
          }),
          sceneFixture({
            rawId: 'p-entity-b',
            source: 'TPDB',
            title: 'Probe Entity Beta',
            sourceUrls: [candidate],
          }),
        ]);
        expect(rows).toHaveLength(2);
        expect(rows.every((row) => row.matchReasons === undefined)).toBe(true);
      }
    });

    it('keeps a scene page nested under a studio path as valid identity', () => {
      const nested = 'https://probe.example/studios/acme/scenes/1234';
      expect(sceneEvidenceUrl(nested)).toBe(nested);
      const rows = deduplicateScenes([
        sceneFixture({
          rawId: 'p-nested-a',
          source: 'STASHDB',
          title: 'Probe Nested Alpha',
          sourceUrls: [nested],
        }),
        sceneFixture({
          rawId: 'p-nested-b',
          source: 'TPDB',
          title: 'Probe Nested Beta',
          sourceUrls: [nested],
        }),
      ]);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.matchReasons).toEqual(['SOURCE_URL']);
    });
  });

  describe('explicit group and URL slots outrank weaker competitors', () => {
    const permutations = <T>(items: readonly T[]): T[][] => {
      if (items.length <= 1) return [[...items]];
      const out: T[][] = [];
      for (let index = 0; index < items.length; index += 1) {
        const rest = [...items.slice(0, index), ...items.slice(index + 1)];
        for (const tail of permutations(rest))
          out.push([items[index], ...tail]);
      }
      return out;
    };

    const linkedAnchor = () =>
      sceneFixture({
        rawId: 'slot-a',
        source: 'STASHDB',
        title: 'Slot Linked Anchor',
        studioName: 'Slot Studio',
      });
    const linkedPartner = () =>
      sceneFixture({
        rawId: 'slot-b1',
        source: 'TPDB',
        title: 'Slot Linked Partner',
        studioName: 'Slot Partner Studio',
      });
    const metadataTwin = () =>
      sceneFixture({
        rawId: 'slot-b2',
        source: 'TPDB',
        title: 'Slot Linked Anchor',
        studioName: 'Slot Studio',
      });
    const mergedRefs = (
      rows: ReturnType<typeof deduplicateScenes>,
    ): string[][] =>
      rows
        .filter((row) => row.sources.length > 1)
        .map((row) =>
          row.matchedRefs.map((ref) => `${ref.provider}|${ref.rawId}`).sort(),
        );

    it('keeps a two-provider group in every order when a same-provider metadata twin competes', () => {
      const crossRefs = buildCrossRefGroupMap([
        { linkedCatalogRefs: ['STASHDB|slot-a', 'TPDB|slot-b1'] },
      ]);
      for (const input of permutations([
        linkedAnchor(),
        linkedPartner(),
        metadataTwin(),
      ])) {
        const rows = deduplicateScenes(input, crossRefs);
        expect(rows).toHaveLength(2);
        expect(mergedRefs(rows)).toEqual([['STASHDB|slot-a', 'TPDB|slot-b1']]);
        const merged = rows.find((row) => row.sources.length > 1);
        expect(merged?.matchReasons).toEqual(['CROSS_REFERENCE']);
        const twin = rows.find((row) => row.scene.rawId === 'slot-b2');
        expect(twin?.sources).toEqual(['TPDB']);
        expect(twin && 'matchReasons' in twin).toBe(false);
      }
    });

    it('keeps a three-provider group in every order when a metadata twin competes', () => {
      const crossRefs = buildCrossRefGroupMap([
        {
          linkedCatalogRefs: [
            'STASHDB|slot-a',
            'TPDB|slot-b1',
            'FANSDB|slot-c1',
          ],
        },
      ]);
      const third = sceneFixture({
        rawId: 'slot-c1',
        source: 'FANSDB',
        title: 'Slot Linked Third',
        studioName: 'Slot Third Studio',
      });
      for (const input of permutations([
        linkedAnchor(),
        linkedPartner(),
        third,
        metadataTwin(),
      ])) {
        const rows = deduplicateScenes(input, crossRefs);
        expect(rows).toHaveLength(2);
        expect(mergedRefs(rows)).toEqual([
          ['FANSDB|slot-c1', 'STASHDB|slot-a', 'TPDB|slot-b1'],
        ]);
      }
    });

    it('reserves a third provider slot for the linked row whatever its order', () => {
      const crossRefs = buildCrossRefGroupMap([
        {
          linkedCatalogRefs: [
            'STASHDB|slot-a',
            'TPDB|slot-b1',
            'FANSDB|slot-c1',
          ],
        },
      ]);
      const third = sceneFixture({
        rawId: 'slot-c1',
        source: 'FANSDB',
        title: 'Slot Linked Third',
        studioName: 'Slot Third Studio',
      });
      const thirdTwin = sceneFixture({
        rawId: 'slot-c2',
        source: 'FANSDB',
        title: 'Slot Linked Anchor',
        studioName: 'Slot Studio',
      });
      for (const input of permutations([
        linkedAnchor(),
        linkedPartner(),
        third,
        thirdTwin,
      ])) {
        const rows = deduplicateScenes(input, crossRefs);
        expect(rows).toHaveLength(2);
        expect(mergedRefs(rows)).toEqual([
          ['FANSDB|slot-c1', 'STASHDB|slot-a', 'TPDB|slot-b1'],
        ]);
        expect(
          rows.find((row) => row.scene.rawId === 'slot-c2')?.sources,
        ).toEqual(['FANSDB']);
      }
    });

    it('keeps a URL-proven pair in every order when a metadata twin competes', () => {
      const shared = 'https://source.example/scenes/slot-url';
      const anchor = { ...linkedAnchor(), sourceUrls: [shared] };
      const partner = { ...linkedPartner(), sourceUrls: [shared] };
      for (const input of permutations([anchor, partner, metadataTwin()])) {
        const rows = deduplicateScenes(input);
        expect(rows).toHaveLength(2);
        expect(mergedRefs(rows)).toEqual([['STASHDB|slot-a', 'TPDB|slot-b1']]);
        const merged = rows.find((row) => row.sources.length > 1);
        expect(merged?.matchReasons).toEqual(['SOURCE_URL']);
      }
    });

    it('keeps a URL-proven pair when the weaker twin is ordered first', () => {
      const shared = 'https://source.example/scenes/slot-url-first';
      const rows = deduplicateScenes([
        { ...linkedAnchor(), sourceUrls: [shared] },
        metadataTwin(),
        { ...linkedPartner(), sourceUrls: [shared] },
      ]);
      expect(rows).toHaveLength(2);
      expect(mergedRefs(rows)).toEqual([['STASHDB|slot-a', 'TPDB|slot-b1']]);
      expect(rows.find((row) => row.sources.length > 1)?.matchReasons).toEqual([
        'SOURCE_URL',
      ]);
    });

    it('keeps two same-strength twins apart from the explicit link', () => {
      const crossRefs = buildCrossRefGroupMap([
        { linkedCatalogRefs: ['STASHDB|slot-a', 'TPDB|slot-b1'] },
      ]);
      const twinTwo = sceneFixture({
        rawId: 'slot-b3',
        source: 'TPDB',
        title: 'Slot Linked Anchor',
        studioName: 'Slot Studio',
      });
      for (const input of permutations([
        linkedAnchor(),
        linkedPartner(),
        metadataTwin(),
        twinTwo,
      ])) {
        const rows = deduplicateScenes(input, crossRefs);
        expect(rows).toHaveLength(3);
        expect(mergedRefs(rows)).toEqual([['STASHDB|slot-a', 'TPDB|slot-b1']]);
        for (const row of rows.filter((entry) => entry.sources.length === 1)) {
          expect(row.scene.source).toBe('TPDB');
          expect('matchReasons' in row).toBe(false);
        }
      }
    });

    it('merges a duplicated group row into one library identity', () => {
      const crossRefs = buildCrossRefGroupMap([
        { linkedCatalogRefs: ['STASHDB|slot-a', 'TPDB|slot-b1'] },
      ]);
      const rows = deduplicateScenes(
        [linkedAnchor(), linkedPartner(), linkedPartner()],
        crossRefs,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]?.sources).toEqual(['STASHDB', 'TPDB']);
      expect(rows[0]?.matchReasons).toEqual(['CROSS_REFERENCE']);
    });
  });

  describe('performer ids survive a cross-source anchor', () => {
    const performersFor = (siblings: string[]) => [
      performerFixture({
        rawId: 'perp-anchor',
        source: 'STASHDB',
        name: 'Probe Performer Name',
        gender: 'FEMALE',
      }),
      ...siblings.map((rawId) =>
        performerFixture({
          rawId,
          source: 'TPDB',
          name: 'Probe Performer Name',
          gender: 'FEMALE',
        }),
      ),
    ];

    it('keeps both TPDB performers when a STASHDB twin corroborates', () => {
      for (const input of [
        performersFor(['perp-b1', 'perp-b2']),
        performersFor(['perp-b1', 'perp-b2']).reverse(),
      ]) {
        const rows = deduplicatePerformers(input);
        expect(rows.map((row) => row.performer.rawId).sort()).toEqual([
          'perp-anchor',
          'perp-b1',
          'perp-b2',
        ]);
        expect(rows.every((row) => row.sources.length === 1)).toBe(true);
        expect(rows.every((row) => row.matchReasons === undefined)).toBe(true);
      }
    });

    it('leaves a third-source performer separate when two anchors are equally plausible', () => {
      const anchors = ['performer-order-a1', 'performer-order-a2'].map(
        (rawId) =>
          performerFixture({
            rawId,
            source: 'STASHDB',
            name: 'Probe Performer Name',
            gender: 'FEMALE',
          }),
      );
      const third = performerFixture({
        rawId: 'performer-order-b1',
        source: 'TPDB',
        name: 'Probe Performer Name',
        gender: 'FEMALE',
      });
      const forward = deduplicatePerformers([...anchors, third]);
      const reversed = deduplicatePerformers(
        [...anchors].reverse().concat(third),
      );
      const evidence = (
        rows: ReadonlyArray<{
          performer: { rawId: string };
          sources: readonly string[];
          matchReasons?: readonly string[];
        }>,
      ) =>
        Object.fromEntries(
          rows.map((row) => [
            row.performer.rawId,
            {
              sources: [...row.sources],
              reasons: row.matchReasons ?? null,
            },
          ]),
        );
      expect(evidence(forward)).toEqual(evidence(reversed));
      expect(evidence(forward)).toEqual({
        'performer-order-a1': { sources: ['STASHDB'], reasons: null },
        'performer-order-a2': { sources: ['STASHDB'], reasons: null },
        'performer-order-b1': { sources: ['TPDB'], reasons: null },
      });
    });

    it('does not corroborate on an impossible birth date', () => {
      const rows = deduplicatePerformers([
        performerFixture({
          rawId: 'impossible-birth-a',
          source: 'STASHDB',
          name: 'Probe Performer Name',
          birthDate: '1990-02-30',
        }),
        performerFixture({
          rawId: 'impossible-birth-b',
          source: 'TPDB',
          name: 'Probe Performer Name',
          birthDate: '1990-02-30',
        }),
      ]);
      expect(rows).toHaveLength(2);
      expect(rows.every((row) => row.matchReasons === undefined)).toBe(true);
    });
  });
});
