import {
  SCENES_COMBINED_LIMITS,
  ScenesFeedCursorStore,
  combinedFeedCoverage,
  combinedFeedFingerprint,
  combinedFeedHasMore,
  combinedFeedRowSignature,
  combinedFeedRowUrls,
  combinedFeedSourceScopedEntry,
  compareCombinedFeedRows,
  parseCombinedFeedSourceScopedEntry,
  summarizeCombinedFeed,
  withCombinedFeedTimeout,
  type CombinedFeedCursorState,
  type CombinedFeedRow,
  type CombinedFeedSourceState,
} from './scenes-combined-feed';

function row(
  overrides: Partial<CombinedFeedRow> &
    Pick<CombinedFeedRow, 'rawId' | 'source'>,
): CombinedFeedRow {
  return {
    title: `Scene ${overrides.rawId}`,
    details: null,
    imageUrl: null,
    studioId: null,
    studioName: null,
    studioImageUrl: null,
    date: '2026-12-01',
    releaseDate: '2026-12-01',
    productionDate: null,
    duration: null,
    sequenceIndex: 0,
    ...overrides,
  };
}

function sourceState(
  overrides: Partial<CombinedFeedSourceState> &
    Pick<CombinedFeedSourceState, 'source'>,
): CombinedFeedSourceState {
  return {
    providerKey: overrides.source === 'STASH' ? null : overrides.source,
    initialised: true,
    nextPage: 2,
    buffer: [],
    fetchedCount: 0,
    exhausted: false,
    total: 0,
    totalKnown: true,
    lastPageFull: false,
    resolvedStudioIds: [],
    ...overrides,
  };
}

function cursorState(token = 'token-1'): CombinedFeedCursorState {
  return {
    version: 1,
    token,
    fingerprint: 'fingerprint',
    nextPage: 2,
    perPage: 24,
    sort: 'DATE',
    direction: 'DESC',
    primaryProviderKey: 'STASHDB',
    providerKeys: ['STASHDB'],
    includeStash: false,
    sources: [sourceState({ source: 'STASHDB' })],
    seenRefs: [],
    seenUrls: [],
    seenSignatures: [],
    seenGroups: [],
    dedupRemoved: 0,
    emittedCount: 0,
    limited: false,
    terminal: false,
    createdAt: 0,
    lastUsedAt: 0,
  };
}

describe('combined feed cursor store', () => {
  it('expires cursors after the idle TTL and reports them as missing', () => {
    let now = 1_000;
    const store = new ScenesFeedCursorStore({ ttlMs: 1_000, now: () => now });
    const state = cursorState();
    state.lastUsedAt = now;
    expect(store.set(state)).toBe(true);
    expect(store.get('token-1')).toBeDefined();

    now += 1_001;
    expect(store.get('token-1')).toBeUndefined();
    expect(store.size()).toBe(0);
  });

  it('evicts least-recently-used sessions beyond the session cap', () => {
    const now = 1_000;
    const store = new ScenesFeedCursorStore({
      ttlMs: 60_000,
      maxSessions: 2,
      now: () => now,
    });
    for (const token of ['a', 'b', 'c']) {
      expect(store.set(cursorState(token))).toBe(true);
    }

    expect(store.get('a')).toBeUndefined();
    expect(store.get('b')).toBeDefined();
    expect(store.get('c')).toBeDefined();
  });

  it('refuses a session that exceeds the per-session row bound', () => {
    const store = new ScenesFeedCursorStore({
      ttlMs: 60_000,
      maxRowsPerSession: 4,
      now: () => 1_000,
    });
    const state = cursorState();
    state.seenRefs = [
      'STASHDB|1',
      'STASHDB|2',
      'STASHDB|3',
      'STASHDB|4',
      'STASHDB|5',
    ];
    expect(store.set(state)).toBe(false);
    expect(store.get('token-1')).toBeUndefined();
  });

  it('keeps legacy hints bounded and expires them with the same TTL', () => {
    let now = 1_000;
    const store = new ScenesFeedCursorStore({
      ttlMs: 1_000,
      maxLegacyHints: 2,
      now: () => now,
    });
    store.rememberLegacy('q1', 2, 't1');
    store.rememberLegacy('q2', 2, 't2');
    store.rememberLegacy('q3', 2, 't3');

    expect(store.readLegacy('q1')).toBeUndefined();
    expect(store.readLegacy('q2')).toEqual({ nextPage: 2, token: 't2' });
    expect(store.readLegacy('q3')).toEqual({ nextPage: 2, token: 't3' });

    now += 1_001;
    expect(store.readLegacy('q2')).toBeUndefined();
  });
});

describe('combined feed query fingerprint', () => {
  const base = {
    sort: 'DATE' as const,
    direction: 'DESC' as const,
    perPage: 24,
    tagIds: ['tag-2', 'tag-1'],
    tagMode: 'OR' as const,
    favorites: undefined,
    studioIds: [] as string[],
    performerIds: [] as string[],
    performerMode: 'OR' as const,
    source: 'ALL' as const,
    studioIdentity: undefined,
    providers: [
      {
        providerKey: 'STASHDB' as const,
        baseUrl: 'http://stashdb.fixture/graphql',
      },
    ],
    includeStash: true,
  };

  it('is stable across id order and ignores no-op whitespace', () => {
    expect(combinedFeedFingerprint(base)).toBe(
      combinedFeedFingerprint({
        ...base,
        tagIds: [' tag-1 ', 'tag-2', 'tag-1'],
        studioIds: [],
      }),
    );
  });

  it('changes with the query, page size and provider configuration', () => {
    const fingerprint = combinedFeedFingerprint(base);
    expect(combinedFeedFingerprint({ ...base, sort: 'TITLE' })).not.toBe(
      fingerprint,
    );
    expect(combinedFeedFingerprint({ ...base, perPage: 48 })).not.toBe(
      fingerprint,
    );
    expect(combinedFeedFingerprint({ ...base, includeStash: false })).not.toBe(
      fingerprint,
    );
    expect(
      combinedFeedFingerprint({
        ...base,
        providers: [
          {
            providerKey: 'STASHDB',
            baseUrl: 'http://other-stashdb.fixture/graphql',
          },
        ],
      }),
    ).not.toBe(fingerprint);
  });

  it('does not persist provider credentials in the digest', () => {
    const fingerprint = combinedFeedFingerprint(base);
    expect(fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(fingerprint).not.toContain('stashdb.fixture');
  });
});

describe('combined feed ordering and totals', () => {
  it('keeps native TRENDING rank and orders local date-fallback rows last', () => {
    const tpdbOlder = row({
      rawId: 'older',
      source: 'TPDB',
      sequenceIndex: 0,
      releaseDate: '2026-01-01',
    });
    const tpdbNewer = row({
      rawId: 'newer',
      source: 'TPDB',
      sequenceIndex: 1,
      releaseDate: '2026-12-01',
    });
    const stashdb = row({
      rawId: 'stashdb-1',
      source: 'STASHDB',
      sequenceIndex: 0,
      releaseDate: '2026-12-05',
    });
    const local = row({
      rawId: 'local-1',
      source: 'STASH',
      sequenceIndex: 0,
      releaseDate: '2026-12-09',
    });

    const ordered = [tpdbNewer, local, stashdb, tpdbOlder].sort(
      compareCombinedFeedRows('TRENDING', 'DESC'),
    );
    expect(ordered.map((scene) => `${scene.source}:${scene.rawId}`)).toEqual([
      'STASHDB:stashdb-1',
      'TPDB:older',
      'TPDB:newer',
      'STASH:local-1',
    ]);
  });

  it('breaks date ties by source priority and then qualified identity', () => {
    const a = row({ rawId: 'same', source: 'STASHDB' });
    const b = row({ rawId: 'same', source: 'FANSDB' });
    const c = row({ rawId: 'other', source: 'STASHDB' });
    const ordered = [b, c, a].sort(compareCombinedFeedRows('DATE', 'DESC'));
    expect(ordered.map((scene) => `${scene.source}:${scene.rawId}`)).toEqual([
      'STASHDB:other',
      'STASHDB:same',
      'FANSDB:same',
    ]);
  });

  it('breaks an equal-date tie by provider priority before native sequence', () => {
    const fansdbFirst = row({
      rawId: 'fans-first',
      source: 'FANSDB',
      sequenceIndex: 0,
    });
    const stashdbLater = row({
      rawId: 'stashdb-later',
      source: 'STASHDB',
      sequenceIndex: 5,
    });
    const ordered = [fansdbFirst, stashdbLater].sort(
      compareCombinedFeedRows('DATE', 'DESC'),
    );
    expect(ordered.map((scene) => `${scene.source}:${scene.rawId}`)).toEqual([
      'STASHDB:stashdb-later',
      'FANSDB:fans-first',
    ]);
  });

  it('breaks an equal-title tie by provider priority before native sequence', () => {
    const fansdb = row({
      rawId: 'fans-titled',
      source: 'FANSDB',
      title: 'Shared Title',
      sequenceIndex: 0,
    });
    const stashdb = row({
      rawId: 'stashdb-titled',
      source: 'STASHDB',
      title: 'Shared Title',
      sequenceIndex: 7,
    });
    const ordered = [fansdb, stashdb].sort(
      compareCombinedFeedRows('TITLE', 'DESC'),
    );
    expect(ordered.map((scene) => `${scene.source}:${scene.rawId}`)).toEqual([
      'STASHDB:stashdb-titled',
      'FANSDB:fans-titled',
    ]);
  });

  it('keeps TRENDING native positions instead of date or priority ordering', () => {
    const tpdbFirst = row({
      rawId: 'tpdb-first',
      source: 'TPDB',
      sequenceIndex: 0,
      releaseDate: '2026-01-01',
    });
    const stashdbSecond = row({
      rawId: 'stashdb-second',
      source: 'STASHDB',
      sequenceIndex: 3,
      releaseDate: '2026-12-30',
    });
    const ordered = [stashdbSecond, tpdbFirst].sort(
      compareCombinedFeedRows('TRENDING', 'DESC'),
    );
    expect(ordered.map((scene) => `${scene.source}:${scene.rawId}`)).toEqual([
      'TPDB:tpdb-first',
      'STASHDB:stashdb-second',
    ]);
  });

  it('estimates a known multi-provider sum while unseen rows may still dedup', () => {
    const estimated = summarizeCombinedFeed(
      [
        sourceState({ source: 'STASHDB', total: 10, totalKnown: true }),
        sourceState({ source: 'FANSDB', total: 5, totalKnown: true }),
      ],
      2,
      0,
    );
    expect(estimated).toMatchObject({ total: 15, totalKind: 'ESTIMATED' });
  });

  it('keeps a closed multi-provider sum exact once every source is exhausted', () => {
    const exact = summarizeCombinedFeed(
      [
        sourceState({
          source: 'STASHDB',
          total: 10,
          totalKnown: true,
          exhausted: true,
        }),
        sourceState({
          source: 'FANSDB',
          total: 5,
          totalKnown: true,
          exhausted: true,
        }),
      ],
      15,
      0,
    );
    expect(exact).toMatchObject({ total: 15, totalKind: 'EXACT' });
  });

  it('keeps a single populated known source exact while it still pages', () => {
    const exact = summarizeCombinedFeed(
      [
        sourceState({ source: 'STASHDB', total: 120, totalKnown: true }),
        sourceState({ source: 'FANSDB', total: 0, totalKnown: true }),
        sourceState({ source: 'TPDB', total: 0, totalKnown: true }),
      ],
      24,
      0,
    );
    expect(exact).toMatchObject({ total: 120, totalKind: 'EXACT' });
  });

  it('never claims an exact total across a failure, dedup, or unknown count', () => {
    const exact = summarizeCombinedFeed(
      [
        sourceState({ source: 'STASHDB', total: 24, totalKnown: true }),
        sourceState({ source: 'STASH', total: 0, totalKnown: true }),
      ],
      24,
      0,
    );
    expect(exact).toMatchObject({ total: 24, totalKind: 'EXACT' });

    const failed = summarizeCombinedFeed(
      [
        sourceState({ source: 'STASHDB', total: 24, totalKnown: true }),
        sourceState({
          source: 'FANSDB',
          failure: { reason: 'UNAVAILABLE', retryable: true },
        }),
      ],
      24,
      0,
    );
    expect(failed.totalKind).toBe('ESTIMATED');

    const deduped = summarizeCombinedFeed(
      [sourceState({ source: 'STASHDB', total: 48, totalKnown: true })],
      24,
      1,
    );
    expect(deduped.totalKind).toBe('ESTIMATED');

    const unknown = summarizeCombinedFeed(
      [
        sourceState({
          source: 'STASHDB',
          total: 0,
          totalKnown: false,
        }),
      ],
      0,
      0,
    );
    expect(unknown.totalKind).toBe('UNKNOWN');
  });

  it('labels coverage per source and derives hasMore only from real continuation', () => {
    const sources = [
      sourceState({
        source: 'STASHDB',
        buffer: [row({ rawId: '1', source: 'STASHDB' })],
      }),
      sourceState({
        source: 'FANSDB',
        failure: { reason: 'TIMEOUT', retryable: true },
      }),
      sourceState({
        source: 'TPDB',
        excludedReason: 'FILTER',
        exhausted: true,
      }),
    ];
    expect(combinedFeedCoverage(sources)).toEqual([
      { source: 'STASHDB', state: 'OK' },
      { source: 'FANSDB', state: 'FAILED', reason: 'TIMEOUT' },
      { source: 'TPDB', state: 'EXCLUDED', reason: 'FILTER' },
    ]);
    expect(combinedFeedHasMore(sources)).toBe(true);
    expect(
      combinedFeedHasMore([
        sourceState({ source: 'STASHDB', exhausted: true }),
        sourceState({
          source: 'FANSDB',
          failure: { reason: 'TIMEOUT', retryable: true },
        }),
      ]),
    ).toBe(false);
  });

  it('builds a stable signature for cross-page duplicate detection', () => {
    expect(
      combinedFeedRowSignature(
        row({
          rawId: '1',
          source: 'TPDB',
          title: '  Same   Title ',
          releaseDate: '2026-12-01T00:00:00.000Z',
        }),
      ),
    ).toBe('same title|2026-12-01|');
    expect(
      combinedFeedRowSignature(
        row({
          rawId: '2',
          source: 'TPDB',
          title: 'Same, Title!',
          studioName: 'A/B Studio',
          releaseDate: '2026-12-01',
        }),
      ),
    ).toBe('same title|2026-12-01|a b studio');
    expect(
      combinedFeedRowSignature(
        row({
          rawId: '3',
          source: 'TPDB',
          title: 'Placeholder Date Scene',
          releaseDate: '0000-00-00',
        }),
      ),
    ).toBe('');
  });

  it('refuses to persist an impossible calendar date in a signature', () => {
    for (const value of [
      '2026-02-30',
      '2026-02-31',
      '2026-05-99',
      '2025-02-29',
      '1900-02-29',
    ]) {
      expect(
        combinedFeedRowSignature(
          row({
            rawId: 'impossible',
            source: 'TPDB',
            title: 'Probe Impossible Signature',
            studioName: 'Probe Studio',
            releaseDate: value,
            date: value,
          }),
        ),
      ).toBe('');
    }
    expect(
      combinedFeedRowSignature(
        row({
          rawId: 'real-leap-day',
          source: 'TPDB',
          title: 'Probe Real Leap Day',
          studioName: 'Probe Studio',
          releaseDate: '2024-02-29',
          date: '2024-02-29',
        }),
      ),
    ).toBe('probe real leap day|2024-02-29|probe studio');
  });

  it('collects only scene evidence URLs for cursor suppression', () => {
    for (const candidate of [
      'https://probe.example/performers/1234',
      'https://probe.example/models/1234',
      'https://probe.example/studios/1234',
      'https://probe.example/categories/1234',
      'https://probe.example/search/1234',
      'https://probe.example/?id=1234',
    ]) {
      expect(
        combinedFeedRowUrls(
          row({ rawId: 'urls', source: 'TPDB', sourceUrls: [candidate] }),
        ),
      ).toEqual([]);
    }
    expect(
      combinedFeedRowUrls(
        row({
          rawId: 'urls',
          source: 'TPDB',
          sourceUrls: [
            'https://probe.example/studios/acme/scenes/1234',
            'https://probe.example/scenes/1234?b=2&a=1',
            'https://probe.example/scenes/1234?a=1&b=2',
          ],
        }),
      ),
    ).toEqual([
      'https://probe.example/studios/acme/scenes/1234',
      'https://probe.example/scenes/1234?a=1&b=2',
    ]);
  });

  it('qualifies and parses suppression entries by source', () => {
    const entry = combinedFeedSourceScopedEntry(
      'TPDB',
      'https://probe.example/scenes/1234',
    );
    expect(entry.startsWith('TPDB\u0000')).toBe(true);
    expect(parseCombinedFeedSourceScopedEntry(entry)).toEqual({
      source: 'TPDB',
      value: 'https://probe.example/scenes/1234',
    });
    expect(
      parseCombinedFeedSourceScopedEntry('https://probe.example/scenes/1234'),
    ).toBeNull();
    expect(parseCombinedFeedSourceScopedEntry('TPDB\u0000')).toBeNull();
  });
});

describe('combined feed timeout', () => {
  it('rejects a hung source with an explicit timedOut marker and ignores late work', async () => {
    jest.useFakeTimers();
    try {
      let resolveLate: ((value: string) => void) | undefined;
      const hung = new Promise<string>((resolve) => {
        resolveLate = resolve;
      });
      const outcome = withCombinedFeedTimeout(
        hung,
        SCENES_COMBINED_LIMITS.fetchTimeoutMs,
      ).catch((error: unknown) => error);

      await jest.advanceTimersByTimeAsync(
        SCENES_COMBINED_LIMITS.fetchTimeoutMs + 1,
      );
      const error = await outcome;
      expect((error as { timedOut?: boolean }).timedOut).toBe(true);

      resolveLate?.('late result');
      await Promise.resolve();
      await expect(hung).resolves.toBe('late result');
    } finally {
      jest.useRealTimers();
    }
  });
});
