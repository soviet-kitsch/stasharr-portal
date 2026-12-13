/**
 * Checked-in synthetic data for the Stasharr evaluation harness.
 *
 * The builders are deterministic and credential-free: no real provider IDs,
 * tokens or clocks leak in. They describe the desired provider payloads only;
 * specs decide which behaviour is currently supported.
 */

export const FIXED_NOW = new Date('2026-12-12T12:00:00.000Z');
export const FIXED_NOW_ISO = FIXED_NOW.toISOString();

export function fixedIso(offsetMs = 0): string {
  return new Date(FIXED_NOW.getTime() + offsetMs).toISOString();
}

/* ------------------------------------------------------------------------- */
/* ThePornDB                                                                  */
/* ------------------------------------------------------------------------- */

export const TPDB_FEED_SIZE = 120;
export const TPDB_MAX_PER_PAGE = 25;
export const TPDB_CALLER_PER_PAGE = 24;
export const SHARED_PERFORMER_IDS = ['101', '102'] as const;

export interface TpdbSceneFixture {
  id: string;
  title: string;
  description: string;
  date: string;
  duration: number;
  url: string;
  site: {
    id: number;
    uuid: string;
    name: string;
    logo: string;
  };
  performers: Array<{
    id: string;
    _id: number;
    name: string;
  }>;
  tags: Array<{ id: number; uuid: string; name: string }>;
}

export function buildTpdbScene(index: number): TpdbSceneFixture {
  const padded = String(index).padStart(3, '0');
  return {
    id: `tpdb-scene-${padded}`,
    title: `Synthetic TPDB Scene ${padded}`,
    description: `Deterministic fixture scene ${padded}`,
    date: '2026-12-01',
    duration: 600 + (index % 60),
    url: `https://tpdb.fixture/scenes/${padded}`,
    site: {
      id: 515,
      uuid: 'site-uuid-515',
      name: 'Synthetic Studio',
      logo: 'https://tpdb.fixture/studio.png',
    },
    performers: [
      {
        id: 'performer-uuid-101',
        _id: 101,
        name: 'Fixture Performer',
      },
    ],
    tags: [{ id: 88, uuid: 'tag-uuid-88', name: 'Synthetic Tag' }],
  };
}

export function buildTpdbScenes(count = TPDB_FEED_SIZE): TpdbSceneFixture[] {
  return Array.from({ length: count }, (_, index) => buildTpdbScene(index));
}

export interface TpdbFeedPage {
  data: TpdbSceneFixture[];
  meta: { total: number; current_page: number; per_page: number };
}

export function buildTpdbFeedPage(options: {
  page: number;
  perPage: number;
  items?: TpdbSceneFixture[];
}): TpdbFeedPage {
  const items = options.items ?? buildTpdbScenes();
  const page = Math.max(1, Math.trunc(options.page));
  const perPage = Math.max(0, Math.trunc(options.perPage));
  const start = (page - 1) * perPage;
  return {
    data: items.slice(start, start + perPage),
    meta: {
      total: items.length,
      current_page: page,
      per_page: perPage,
    },
  };
}

export interface SharedPerformerScenes {
  performerIds: readonly [string, string];
  byPerformer: Record<string, TpdbSceneFixture[]>;
  sharedIds: string[];
}

/**
 * Two performer queries that share the same 100 scene IDs. The union and the
 * intersection are both 100, which keeps the multi-performer fixture usable
 * once All Sources pagination supports it.
 */
export function buildSharedPerformerScenes(count = 100): SharedPerformerScenes {
  const scenes = buildTpdbScenes(count);
  return {
    performerIds: SHARED_PERFORMER_IDS,
    byPerformer: {
      [SHARED_PERFORMER_IDS[0]]: scenes,
      [SHARED_PERFORMER_IDS[1]]: scenes.map((scene) => ({ ...scene })),
    },
    sharedIds: scenes.map((scene) => scene.id),
  };
}

/* ------------------------------------------------------------------------- */
/* Stash                                                                      */
/* ------------------------------------------------------------------------- */

export interface StashSceneFixture {
  id: string;
  files: Array<{ height: number; width: number }>;
  stash_ids: Array<{ endpoint: string; stash_id: string }>;
}

export interface StashAvailabilityPayload {
  data: {
    findScenes: {
      count: number;
      scenes: StashSceneFixture[];
    };
  };
}

export function buildStashScene(index: number): StashSceneFixture {
  const id = `local-stash-${String(index).padStart(2, '0')}`;
  return {
    id,
    files: [{ height: 1080 + index, width: 1920 }],
    stash_ids: [
      {
        endpoint: 'https://stashdb.fixture/graphql',
        stash_id: `scene-${String(index).padStart(2, '0')}`,
      },
    ],
  };
}

export function completeStashAvailability(count = 2): StashAvailabilityPayload {
  const scenes = Array.from({ length: count }, (_, index) =>
    buildStashScene(index),
  );
  return { data: { findScenes: { count: scenes.length, scenes } } };
}

/**
 * A response whose reported count disagrees with the rows is truncated, not a
 * confirmed negative: callers must not treat it as absence.
 */
export function truncatedStashAvailability(): StashAvailabilityPayload {
  const complete = completeStashAvailability(2);
  return {
    data: {
      findScenes: {
        count: 2,
        scenes: complete.data.findScenes.scenes.slice(0, 1),
      },
    },
  };
}

/* ------------------------------------------------------------------------- */
/* Request diagnostics history                                                */
/* ------------------------------------------------------------------------- */

export interface HistoryRecordFixture {
  id: number;
  movieId: number;
  date: string;
  eventType: string;
}

export function buildHistoryRecords(
  count: number,
  overrides: Partial<Omit<HistoryRecordFixture, 'id'>> = {},
): HistoryRecordFixture[] {
  return Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    movieId: 7,
    date: fixedIso(index),
    eventType: 'grabbed',
    ...overrides,
  }));
}
