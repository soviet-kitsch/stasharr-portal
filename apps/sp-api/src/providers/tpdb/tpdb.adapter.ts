import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  CatalogFeedRateLimitError,
  markTimeoutFailure,
  normalizeFeedCount,
  parseRetryAfterMs,
} from '../catalog/catalog-feed-error';
import { fetchWithTimeout } from '../fetch-with-timeout';
import type {
  StashdbAdapterBaseConfig,
  StashdbAdapterSceneFeedConfig,
  StashdbPerformerDetails,
  StashdbPerformerFeedConfig,
  StashdbPerformerFeedItem,
  StashdbPerformerGender,
  StashdbPerformerScenesConfig,
  StashdbPerformersFeedResult,
  StashdbPerformerSort,
  StashdbScene,
  StashdbSceneDetails,
  StashdbSceneFeedSort,
  StashdbSceneImage,
  StashdbScenePerformer,
  StashdbSceneTag,
  StashdbSceneUrl,
  StashdbSortDirection,
  StashdbStudioDetails,
  StashdbStudioFeedItem,
  StashdbStudioOption,
  StashdbStudiosFeedConfig,
  StashdbStudiosFeedResult,
  StashdbTagOption,
  StashdbTagSearchConfig,
  StashdbTrendingScenesResult,
} from '../stashdb/stashdb.adapter';

interface TpdbImageVariant {
  full?: unknown;
  large?: unknown;
  medium?: unknown;
  small?: unknown;
}

interface TpdbSiteRecord {
  id?: unknown;
  uuid?: unknown;
  name?: unknown;
  url?: unknown;
  logo?: unknown;
  poster?: unknown;
  network?: {
    id?: unknown;
    uuid?: unknown;
    name?: unknown;
    url?: unknown;
  } | null;
}

interface TpdbPerformerExtras {
  gender?: unknown;
  birthday?: unknown;
  deathday?: unknown;
  birthplace?: unknown;
  ethnicity?: unknown;
  nationality?: unknown;
  eye_colour?: unknown;
  hair_colour?: unknown;
  height?: unknown;
  cupsize?: unknown;
  waist?: unknown;
  hips?: unknown;
  career_start_year?: unknown;
  career_end_year?: unknown;
}

interface TpdbPerformerRecord {
  id?: unknown;
  _id?: unknown;
  slug?: unknown;
  name?: unknown;
  full_name?: unknown;
  disambiguation?: unknown;
  aliases?: unknown;
  image?: unknown;
  thumbnail?: unknown;
  face?: unknown;
  posters?: Array<{
    id?: unknown;
    url?: unknown;
  }>;
  extras?: TpdbPerformerExtras | null;
  parent?: TpdbPerformerRecord | null;
  extra?: { gender?: unknown } | null;
  scene_count?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
}

export interface TpdbHashRecord {
  type?: unknown;
  submissions?: unknown;
  users?: unknown;
  hash?: unknown;
  duration?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
}

export interface TpdbTrendingSceneCandidate {
  id: string;
  title: string;
  description: string | null;
  imageUrl: string | null;
  studioId: string | null;
  studioName: string | null;
  studioImageUrl: string | null;
  studioNetworkId: string | null;
  releaseDate: string | null;
  duration: number | null;
  sourceUrls: string[];
  performerIds: string[];
  performerNames: string[];
  tagIds: string[];
  phashSubmissions: number;
}

interface TpdbSceneRecord {
  id?: unknown;
  _id?: unknown;
  title?: unknown;
  description?: unknown;
  date?: unknown;
  duration?: unknown;
  url?: unknown;
  links?: unknown;
  image?: unknown;
  poster?: unknown;
  posters?: TpdbImageVariant | null;
  background?: TpdbImageVariant | null;
  site?: TpdbSiteRecord | null;
  performers?: TpdbPerformerRecord[];
  tags?: Array<{ id?: unknown; uuid?: unknown; name?: unknown }>;
  hashes?: TpdbHashRecord[];
  created_at?: unknown;
  updated_at?: unknown;
}

interface TpdbListResponse<T> {
  data?: T[];
  meta?: {
    total?: unknown;
    current_page?: unknown;
    per_page?: unknown;
  };
}

const TPDB_GENDER_TO_PARAM: Partial<Record<StashdbPerformerGender, string>> = {
  FEMALE: 'Female',
  MALE: 'Male',
  TRANSGENDER_FEMALE: 'Transgender Female',
  TRANSGENDER_MALE: 'Transgender Male',
  NON_BINARY: 'Non-Binary',
  INTERSEX: 'Intersex',
};

const TPDB_NUMERIC_ID_CACHE_MAX = 2000;
const TPDB_SCENES_MAX_PER_PAGE = 25;
/**
 * Hard cap on explicit performer filters fused into one scene request. It
 * matches the discovery capability `tpdbMultiPerformerCap` and is exported so
 * the filtered-scenes helper rejects with the same limit instead of defining a
 * second one.
 */
export const TPDB_SCENES_MAX_PERFORMER_FANOUT = 4;
/** Provider calls kept in flight while a multi-performer request fans out. */
const TPDB_SCENES_FANOUT_CONCURRENCY = 3;
/** Bounded /sites pool used to enforce the advertised NAME order locally. */
const TPDB_SITES_POOL_MAX = 200;
const TPDB_SITES_PAGE_MAX = 100;
/** Hard cap on provider requests for one ordered /sites pool build. */
const TPDB_SITES_MAX_REQUESTS = 20;

export class TpdbRateLimitError extends CatalogFeedRateLimitError {
  constructor(
    retryAfterMs: number | null,
    message = 'ThePornDB API responded with status 429.',
  ) {
    super(retryAfterMs, message);
    this.name = 'TpdbRateLimitError';
  }
}

/** Trim, drop blanks and deduplicate performer filters without reordering. */
function normalizePerformerFilterIds(
  ids: readonly string[] | undefined,
): string[] {
  if (!Array.isArray(ids)) {
    return [];
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of ids) {
    if (typeof raw !== 'string') {
      continue;
    }
    const id = raw.trim();
    if (!id || seen.has(id)) {
      continue;
    }
    seen.add(id);
    result.push(id);
  }
  return result;
}

/**
 * Run `worker` over `items` with at most `limit` calls in flight and keep the
 * results in input order.
 *
 * After the first failure no new item starts. Calls already in flight are
 * allowed to settle before the first error is rethrown, so a rejected fan-out
 * leaves no provider request running behind it.
 */
async function runBoundedFanOut<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  if (items.length === 0) {
    return results;
  }
  const concurrency = Math.max(1, Math.min(limit, items.length));
  let nextIndex = 0;
  let failed = false;
  let firstFailure: unknown;

  const run = async (): Promise<void> => {
    while (!failed) {
      const index = nextIndex;
      if (index >= items.length) {
        return;
      }
      nextIndex += 1;
      try {
        results[index] = await worker(items[index], index);
      } catch (error) {
        if (!failed) {
          failed = true;
          firstFailure = error;
        }
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => run()));
  if (failed) {
    throw firstFailure;
  }
  return results;
}

@Injectable()
export class TpdbAdapter {
  private readonly performerNumericIdCache = new Map<string, string>();

  resolveApiBaseUrl(baseUrl: string): string {
    const trimmed = baseUrl.trim().replace(/\/+$/, '');
    if (!trimmed) {
      throw new BadRequestException('ThePornDB base URL is required.');
    }

    try {
      const parsed = new URL(trimmed);
      const host = parsed.hostname.toLowerCase();
      if (host === 'theporndb.net' || host === 'www.theporndb.net') {
        return 'https://api.theporndb.net';
      }
      if (host === 'api.theporndb.net') {
        const cleanedPath = parsed.pathname
          .replace(/\/+(graphql|api)\/?$/i, '')
          .replace(/\/+$/, '');
        return `${parsed.origin}${cleanedPath}`;
      }
      const cleanedPath = parsed.pathname
        .replace(/\/+graphql\/?$/i, '')
        .replace(/\/+$/, '');
      return `${parsed.origin}${cleanedPath}`;
    } catch {
      return trimmed.replace(/\/+graphql\/?$/i, '').replace(/\/+$/, '');
    }
  }

  async testConnection(config: StashdbAdapterBaseConfig): Promise<void> {
    const payload = await this.getJson<TpdbListResponse<TpdbSceneRecord>>(
      config,
      '/scenes',
      { per_page: '1', page: '1' },
    );
    if (!Array.isArray(payload.data)) {
      throw new BadGatewayException(
        'ThePornDB API response did not include a scenes data array.',
      );
    }
  }

  async getScenesBySort(
    config: StashdbAdapterSceneFeedConfig,
  ): Promise<StashdbTrendingScenesResult> {
    const performerIds = normalizePerformerFilterIds(config.performerIds);
    if (performerIds.length > TPDB_SCENES_MAX_PERFORMER_FANOUT) {
      // Reject before any request: never silently drop an explicit filter.
      throw new BadRequestException(
        `ThePornDB scenes support at most ${TPDB_SCENES_MAX_PERFORMER_FANOUT} performer filters per request.`,
      );
    }

    const sortParam = this.mapSceneSortParam(config.sort, config.direction);
    const scenesPerPage = this.clampScenesPerPage(config.perPage);
    const baseParams: Record<string, string> = {
      page: String(config.page),
      per_page: scenesPerPage,
    };
    if (sortParam) {
      baseParams.sort = sortParam;
    }

    const studioId = (config.studioIds ?? [])
      .map((entry) => entry.replace(/^network:/i, '').trim())
      .find((entry) => entry.length > 0);
    if (studioId) {
      baseParams.site_id = studioId;
    }

    const tagId = (config.tagFilter?.tagIds ?? [])
      .map((entry) => entry.trim())
      .find((entry) => entry.length > 0);
    if (tagId) {
      baseParams.tag = tagId;
    }

    if (performerIds.length === 0) {
      const payload = await this.getJson<TpdbListResponse<TpdbSceneRecord>>(
        config,
        '/scenes',
        baseParams,
      );
      return this.mapScenesListResponse(
        payload,
        config.page,
        Number(scenesPerPage),
      );
    }

    if (performerIds.length === 1) {
      const numericId = await this.resolvePerformerNumericId(
        performerIds[0],
        config,
      );
      const payload = await this.getJson<TpdbListResponse<TpdbSceneRecord>>(
        config,
        '/scenes',
        { ...baseParams, performer_id: numericId },
      );
      return this.mapScenesListResponse(
        payload,
        config.page,
        Number(scenesPerPage),
      );
    }

    // One numeric resolution per unique performer, at most three provider
    // calls in flight. The pool stops starting new lookups after the first
    // failure and settles what is already running before rethrowing, so no
    // request outlives the rejection.
    const numericIds = await runBoundedFanOut(
      performerIds,
      TPDB_SCENES_FANOUT_CONCURRENCY,
      (id) => this.resolvePerformerNumericId(id, config),
    );
    const mode = config.performerMode ?? 'OR';
    const perQuerySize = this.clampScenesPerPage(
      mode === 'AND' ? TPDB_SCENES_MAX_PER_PAGE : config.perPage,
    );
    const responses = await runBoundedFanOut(
      numericIds,
      TPDB_SCENES_FANOUT_CONCURRENCY,
      (numericId) =>
        this.getJson<TpdbListResponse<TpdbSceneRecord>>(config, '/scenes', {
          ...baseParams,
          page: '1',
          per_page: perQuerySize,
          performer_id: numericId,
        }),
    );
    const mappedLists = responses.map((payload) =>
      this.mapScenesListResponse(payload, 1, Number(perQuerySize)),
    );
    const anyIncomplete = mappedLists.some(
      (entry) => entry.incomplete === true,
    );
    const anyTotalUnknown = mappedLists.some(
      (entry) => entry.totalKnown === false,
    );
    // Only upstream page 1 is merged, so a full/underfilled page with a larger
    // declared total cannot be presented as the complete merged set.
    const hasKnownMoreRows = mappedLists.some((entry) =>
      entry.totalKnown === false
        ? entry.scenes.length >= Number(perQuerySize)
        : entry.total > entry.scenes.length,
    );
    const scenesLists = mappedLists.map((entry) => entry.scenes);
    if (mode === 'AND') {
      const requiredSets = scenesLists
        .slice(1)
        .map((list) => new Set(list.map((scene) => scene.id)));
      const intersected = (scenesLists[0] ?? []).filter((scene) =>
        requiredSets.every((set) => set.has(scene.id)),
      );
      const result: StashdbTrendingScenesResult = {
        total: intersected.length,
        scenes: intersected.slice(
          (config.page - 1) * config.perPage,
          config.page * config.perPage,
        ),
      };
      if (anyIncomplete || hasKnownMoreRows) {
        result.incomplete = true;
      }
      if (anyTotalUnknown || hasKnownMoreRows) {
        result.totalKnown = false;
      }
      return result;
    }

    const byId = new Map<string, StashdbScene>();
    for (const list of scenesLists) {
      for (const scene of list) {
        if (!byId.has(scene.id)) {
          byId.set(scene.id, scene);
        }
      }
    }
    const merged = [...byId.values()];
    const result: StashdbTrendingScenesResult = {
      total: merged.length,
      scenes: merged.slice(
        (config.page - 1) * config.perPage,
        config.page * config.perPage,
      ),
    };
    if (anyIncomplete || hasKnownMoreRows) {
      result.incomplete = true;
    }
    if (anyTotalUnknown || hasKnownMoreRows) {
      result.totalKnown = false;
    }
    return result;
  }

  /** Sum community submissions for PHASH fingerprints only, ignoring OSHASH and other hash types. */
  countPhashSubmissions(hashes?: TpdbHashRecord[]): number {
    if (!Array.isArray(hashes)) {
      return 0;
    }

    let total = 0;
    for (const entry of hashes) {
      const type = this.normalizeOptionalString(entry?.type)?.toUpperCase();
      if (type !== 'PHASH') {
        continue;
      }

      const submissions = this.normalizeOptionalInt(entry.submissions);
      if (submissions !== null) {
        if (submissions > 0) {
          total += submissions;
        }
      } else if (Array.isArray(entry.users)) {
        total += entry.users.length;
      }
    }

    return total;
  }

  /** Fetch bounded scene list pages for TPDB trending refresh (ThePornDB rejects per_page > 25). */
  async fetchScenesForTrending(
    config: StashdbAdapterBaseConfig,
    options: {
      page?: number;
      perPage?: number;
      orderBy?: string;
      date?: string;
      dateOperation?: '=' | '>' | '>=' | '<' | '<=';
    } = {},
  ): Promise<TpdbTrendingSceneCandidate[]> {
    const page = Math.max(1, Math.trunc(options.page ?? 1));
    const perPage = Math.min(
      TPDB_SCENES_MAX_PER_PAGE,
      Math.max(1, Math.trunc(options.perPage ?? TPDB_SCENES_MAX_PER_PAGE)),
    );
    const params: Record<string, string> = {
      page: String(page),
      per_page: String(perPage),
    };
    if (options.orderBy?.trim()) {
      params.orderBy = options.orderBy.trim();
    }
    if (options.date?.trim()) {
      params.date = options.date.trim();
    }
    if (options.dateOperation?.trim()) {
      params.date_operation = options.dateOperation.trim();
    }

    const payload = await this.getJson<unknown>(config, '/scenes', params);
    return this.extractTrendingScenePage(payload, page, perPage);
  }

  /** Re-sample a single tracked scene for trending snapshots; returns null only on a real upstream 404. */
  async getSceneForTrending(
    sceneId: string,
    config: StashdbAdapterBaseConfig,
  ): Promise<TpdbTrendingSceneCandidate | null> {
    const requestedId = this.normalizeId(sceneId) ?? sceneId.trim();
    try {
      const payload = await this.getJson<unknown>(
        config,
        `/scenes/${encodeURIComponent(sceneId.trim())}`,
      );
      if (!this.isRecord(payload)) {
        throw this.trendingInputError(
          'a /scenes detail response was not a JSON object',
        );
      }
      const envelope = payload as { data?: unknown };
      if (envelope.data === undefined || envelope.data === null) {
        throw this.trendingInputError(
          'a /scenes detail response did not include a data record',
        );
      }
      const candidate = this.extractTpdbTrendingCandidate(
        envelope.data,
        'a /scenes detail record',
      );
      if (candidate.id !== requestedId) {
        throw this.trendingInputError(
          'a /scenes detail response returned a different scene id',
        );
      }
      return candidate;
    } catch (error) {
      if (error instanceof NotFoundException) {
        return null;
      }
      throw error;
    }
  }

  async getSceneById(
    sceneId: string,
    config: StashdbAdapterBaseConfig,
  ): Promise<StashdbSceneDetails> {
    const payload = await this.getJson<{ data?: TpdbSceneRecord }>(
      config,
      `/scenes/${encodeURIComponent(sceneId.trim())}`,
    );
    const scene = payload.data;
    if (!scene || !scene.id || typeof scene.title !== 'string') {
      throw new NotFoundException(`Scene ${sceneId} not found in ThePornDB.`);
    }

    const normalizedScene = this.mapSceneRecord(scene);
    if (!normalizedScene) {
      throw new BadGatewayException(
        'ThePornDB scene response is missing required fields.',
      );
    }

    const images = this.collectSceneImages(scene);
    const tags: StashdbSceneTag[] = (scene.tags ?? [])
      .map((tag): StashdbSceneTag | null => {
        const id = this.normalizeId(tag.id ?? tag.uuid);
        const name = this.normalizeOptionalString(tag.name);
        if (!id || !name) {
          return null;
        }
        return { id, name, description: null };
      })
      .filter((tag): tag is StashdbSceneTag => tag !== null);

    const performers: StashdbScenePerformer[] = (scene.performers ?? [])
      .map((entry): StashdbScenePerformer | null => {
        const target = entry.parent ?? entry;
        const id = this.normalizeId(target.id ?? entry.id);
        const name = this.normalizeOptionalString(target.name ?? entry.name);
        if (!id || !name) {
          return null;
        }
        this.rememberPerformerNumericId(id, target._id ?? entry._id);
        return {
          id,
          name,
          gender: this.normalizePerformerGender(
            target.extras?.gender ?? entry.extra?.gender,
          ),
          isFavorite: false,
          imageUrl: this.pickPerformerImage(target, entry),
        };
      })
      .filter((p): p is StashdbScenePerformer => p !== null);

    const sourceUrls: StashdbSceneUrl[] = [];
    const seenUrls = new Set<string>();
    const mainUrl = this.normalizeOptionalString(scene.url);
    if (mainUrl) {
      seenUrls.add(mainUrl);
      sourceUrls.push({ url: mainUrl, type: 'STUDIO' });
    }
    if (Array.isArray(scene.links)) {
      for (const link of scene.links) {
        const raw =
          typeof link === 'string'
            ? this.normalizeOptionalString(link)
            : typeof link === 'object' && link !== null
              ? this.normalizeOptionalString((link as { url?: unknown }).url)
              : null;
        if (raw && !seenUrls.has(raw)) {
          seenUrls.add(raw);
          sourceUrls.push({ url: raw, type: null });
        }
      }
    }

    return {
      ...normalizedScene,
      performerNames: performers.map((p) => p.name),
      images,
      studioIsFavorite: false,
      studioCanFavoriteNetwork: false,
      tags,
      performers,
      sourceUrls,
    };
  }

  async getPerformersFeed(
    config: StashdbPerformerFeedConfig,
  ): Promise<StashdbPerformersFeedResult> {
    const params: Record<string, string> = {
      page: String(config.page),
      per_page: String(config.perPage),
    };
    const q = config.name?.trim();
    if (q) {
      params.q = q;
    }
    const genderParam = config.gender
      ? TPDB_GENDER_TO_PARAM[config.gender]
      : undefined;
    if (genderParam) {
      params.gender = genderParam;
    }
    const sortParam = this.mapPerformerSortParam(
      config.sort,
      config.direction ?? 'ASC',
    );
    if (sortParam) {
      params.sort = sortParam;
    }

    const payload = await this.getJson<TpdbListResponse<TpdbPerformerRecord>>(
      config,
      '/performers',
      params,
    );
    const count = normalizeFeedCount(payload.meta?.total);
    const seen = new Set<string>();
    const performers: StashdbPerformerFeedItem[] = [];
    for (const entry of payload.data ?? []) {
      const id = this.normalizeId(entry.id);
      const name = this.normalizeOptionalString(entry.name);
      if (!id || !name || seen.has(id)) {
        continue;
      }
      seen.add(id);
      this.rememberPerformerNumericId(id, entry._id);
      const sceneCount =
        typeof entry.scene_count === 'number' &&
        Number.isFinite(entry.scene_count)
          ? entry.scene_count
          : null;
      performers.push({
        id,
        name,
        gender: this.normalizePerformerGender(entry.extras?.gender),
        sceneCount: sceneCount ?? 0,
        ...(sceneCount === null ? { sceneCountKnown: false as const } : {}),
        isFavorite: false,
        imageUrl: this.pickPerformerImage(entry),
        aliases: this.normalizeStringArray(entry.aliases),
        birthDate: this.normalizeOptionalString(entry.extras?.birthday),
      });
    }

    const total = count ?? performers.length;
    const result: StashdbPerformersFeedResult = { total, performers };
    if (count === null) {
      result.totalKind = 'UNKNOWN';
    }
    return result;
  }

  async getPerformerById(
    performerId: string,
    config: StashdbAdapterBaseConfig,
  ): Promise<StashdbPerformerDetails> {
    const payload = await this.getJson<{ data?: TpdbPerformerRecord }>(
      config,
      `/performers/${encodeURIComponent(performerId.trim())}`,
    );
    const performer = payload.data;
    const id = this.normalizeId(performer?.id);
    const name = this.normalizeOptionalString(performer?.name);
    if (!performer || !id || !name) {
      throw new NotFoundException(
        `Performer ${performerId} not found in ThePornDB.`,
      );
    }

    this.rememberPerformerNumericId(id, performer._id);
    const extras = performer.extras ?? {};
    const images = this.collectPerformerImages(performer);
    const primaryImage =
      this.pickPerformerImage(performer) ?? images[0]?.url ?? null;

    return {
      id,
      name,
      disambiguation: this.normalizeOptionalString(performer.disambiguation),
      aliases: this.normalizeStringArray(performer.aliases),
      gender: this.normalizePerformerGender(extras.gender),
      birthDate: this.normalizeOptionalString(extras.birthday),
      deathDate: this.normalizeOptionalString(extras.deathday),
      age: null,
      ethnicity: this.normalizeOptionalString(extras.ethnicity),
      country: this.normalizeOptionalString(extras.nationality),
      eyeColor: this.normalizeOptionalString(extras.eye_colour),
      hairColor: this.normalizeOptionalString(extras.hair_colour),
      height: this.normalizeOptionalString(extras.height),
      cupSize: this.normalizeOptionalString(extras.cupsize),
      bandSize: null,
      waistSize: this.normalizeOptionalInt(extras.waist),
      hipSize: this.normalizeOptionalInt(extras.hips),
      breastType: null,
      careerStartYear: this.normalizeOptionalInt(extras.career_start_year),
      careerEndYear: this.normalizeOptionalInt(extras.career_end_year),
      deleted: false,
      mergedIds: [],
      mergedIntoId: null,
      isFavorite: false,
      createdAt: this.normalizeOptionalTimestamp(performer.created_at),
      updatedAt: this.normalizeOptionalTimestamp(performer.updated_at),
      imageUrl: primaryImage,
      images,
    };
  }

  async getScenesForPerformer(
    config: StashdbPerformerScenesConfig,
  ): Promise<StashdbTrendingScenesResult> {
    const numericPerformerId = await this.resolvePerformerNumericId(
      config.performerId,
      config,
    );
    const sortParam = this.mapSceneSortParam(config.sort, config.direction);
    const scenesPerPage = this.clampScenesPerPage(config.perPage);
    const params: Record<string, string> = {
      performer_id: numericPerformerId,
      page: String(config.page),
      per_page: scenesPerPage,
    };
    if (sortParam) {
      params.sort = sortParam;
    }

    const studioId = (config.studioIds ?? [])
      .map((entry) => entry.replace(/^network:/i, '').trim())
      .find((entry) => entry.length > 0);
    if (studioId) {
      params.site_id = studioId;
    }

    const tagId = (config.tagIds ?? [])
      .map((entry) => entry.trim())
      .find((entry) => entry.length > 0);
    if (tagId) {
      params.tag = tagId;
    }

    const payload = await this.getJson<TpdbListResponse<TpdbSceneRecord>>(
      config,
      '/scenes',
      params,
    );
    return this.mapScenesListResponse(
      payload,
      config.page,
      Number(scenesPerPage),
    );
  }

  async searchStudios(
    query: string,
    config: StashdbAdapterBaseConfig,
  ): Promise<StashdbStudioOption[]> {
    const normalizedQuery = query.trim();
    if (!normalizedQuery) {
      return [];
    }

    const payload = await this.getJson<TpdbListResponse<TpdbSiteRecord>>(
      config,
      '/sites',
      { q: normalizedQuery, per_page: '25' },
    );

    return (payload.data ?? [])
      .map((site): StashdbStudioOption | null => {
        const id = this.normalizeId(site.id);
        const name = this.normalizeOptionalString(site.name);
        if (!id || !name) {
          return null;
        }
        return { id, name, childStudios: [] };
      })
      .filter((site): site is StashdbStudioOption => site !== null);
  }

  async getStudiosFeed(
    config: StashdbStudiosFeedConfig,
  ): Promise<StashdbStudiosFeedResult> {
    if (config.sort !== undefined && config.sort !== 'NAME') {
      throw new BadRequestException(
        'ThePornDB studio search supports only NAME ordering. Use NAME.',
      );
    }

    if (config.sort === undefined) {
      // Internal callers that only need a provider page (for example a studio
      // name lookup) keep the single-request path. Directory consumers pass
      // NAME explicitly and get the bounded ordered pool below.
      const payload = await this.getJson<TpdbListResponse<TpdbSiteRecord>>(
        config,
        '/sites',
        {
          page: String(config.page),
          per_page: String(config.perPage),
          ...(config.name?.trim() ? { q: config.name.trim() } : {}),
        },
      );
      const count = normalizeFeedCount(payload.meta?.total);
      const studios = (payload.data ?? []).flatMap((site) => {
        const studio = this.mapSiteRecord(site);
        return studio ? [studio] : [];
      });
      const result: StashdbStudiosFeedResult = {
        total: count ?? studios.length,
        studios,
      };
      if (count === null) {
        result.totalKind = 'UNKNOWN';
      }
      return result;
    }

    const requestedPage = Number.isFinite(config.page)
      ? Math.max(1, Math.trunc(config.page))
      : 1;
    const requestedPerPage = Number.isFinite(config.perPage)
      ? Math.max(1, Math.trunc(config.perPage))
      : 1;
    const providerPageSize = Math.min(
      Math.max(requestedPerPage, 25),
      TPDB_SITES_PAGE_MAX,
    );
    const direction = config.direction === 'DESC' ? -1 : 1;

    const pool = new Map<string, StashdbStudioFeedItem>();
    let upstreamTotal: number | null = null;
    let totalsContradictory = false;
    let incomplete = false;
    let exhausted = false;
    let requests = 0;
    let page = 1;

    while (
      pool.size < TPDB_SITES_POOL_MAX &&
      !exhausted &&
      requests < TPDB_SITES_MAX_REQUESTS
    ) {
      const payload = await this.getJson<TpdbListResponse<TpdbSiteRecord>>(
        config,
        '/sites',
        {
          page: String(page),
          per_page: String(providerPageSize),
          ...(config.name?.trim() ? { q: config.name.trim() } : {}),
        },
      );
      requests += 1;
      const count = normalizeFeedCount(payload.meta?.total);
      if (count !== null) {
        if (upstreamTotal === null) {
          upstreamTotal = count;
        } else if (count !== upstreamTotal) {
          // Contradictory advertised totals cannot be trusted for paging.
          totalsContradictory = true;
          incomplete = true;
        }
      }
      const rows = payload.data ?? [];
      const currentPage = this.readPaginationInt(payload.meta?.current_page);
      const upstreamPerPage = this.readPaginationInt(payload.meta?.per_page);
      const effectivePageSize =
        upstreamPerPage.present && upstreamPerPage.value !== null
          ? upstreamPerPage.value
          : providerPageSize;

      if (currentPage.present && currentPage.value !== page) {
        // The provider returned a different sequence than requested: never let
        // those rows into the ordered pool.
        incomplete = true;
        exhausted = true;
      } else {
        const sizeBefore = pool.size;
        for (const site of rows) {
          if (pool.size >= TPDB_SITES_POOL_MAX) {
            break;
          }
          const studio = this.mapSiteRecord(site);
          if (studio && !pool.has(studio.id)) {
            pool.set(studio.id, studio);
          }
        }
        const added = pool.size - sizeBefore;
        if (rows.length === 0) {
          exhausted = true;
        } else if (added === 0) {
          // A page that only repeats known ids cannot advance the pool.
          incomplete = true;
          exhausted = true;
        } else if (rows.length < effectivePageSize) {
          // A short page is the only reliable end marker when the advertised
          // total is missing or larger than the reachable rows.
          exhausted = true;
        } else if (upstreamTotal !== null && pool.size >= upstreamTotal) {
          exhausted = true;
        } else if (pool.size >= TPDB_SITES_POOL_MAX) {
          exhausted = true;
        }
      }
      page += 1;
    }

    const requestBudgetExhausted =
      !exhausted && pool.size < TPDB_SITES_POOL_MAX;
    const limited =
      incomplete ||
      requestBudgetExhausted ||
      pool.size >= TPDB_SITES_POOL_MAX ||
      (upstreamTotal !== null && pool.size < upstreamTotal);
    const studios = [...pool.values()].sort(
      (left, right) =>
        left.name.localeCompare(right.name) * direction ||
        left.id.localeCompare(right.id),
    );
    const total =
      upstreamTotal === null || totalsContradictory ? pool.size : upstreamTotal;
    const offset = (requestedPage - 1) * requestedPerPage;
    const result: StashdbStudiosFeedResult = {
      total,
      studios: studios.slice(offset, offset + requestedPerPage),
      reachableTotal: pool.size,
    };
    if (limited) {
      result.limited = true;
      result.totalKind =
        upstreamTotal === null || totalsContradictory ? 'UNKNOWN' : 'ESTIMATED';
    } else if (upstreamTotal === null) {
      // The provider omitted the count; the reachable rows are real but a
      // complete total is not known.
      result.totalKind = 'UNKNOWN';
    }
    return result;
  }

  private mapSiteRecord(site: TpdbSiteRecord): StashdbStudioFeedItem | null {
    const id = this.normalizeId(site.id);
    const name = this.normalizeOptionalString(site.name);
    if (!id || !name) {
      return null;
    }
    const parentId = this.normalizeId(site.network?.id);
    const parentName = this.normalizeOptionalString(site.network?.name);
    return {
      id,
      name,
      isFavorite: false,
      canFavoriteNetwork: false,
      imageUrl:
        this.normalizeOptionalString(site.logo) ??
        this.normalizeOptionalString(site.poster),
      parentStudio:
        parentId && parentName ? { id: parentId, name: parentName } : null,
      childStudios: [],
    };
  }

  async getStudioById(
    studioId: string,
    config: StashdbAdapterBaseConfig,
  ): Promise<StashdbStudioDetails> {
    const payload = await this.getJson<{ data?: TpdbSiteRecord }>(
      config,
      `/sites/${encodeURIComponent(studioId.trim())}`,
    );
    const site = payload.data;
    const id = this.normalizeId(site?.id);
    const name = this.normalizeOptionalString(site?.name);
    if (!site || !id || !name) {
      throw new NotFoundException(`Studio ${studioId} not found in ThePornDB.`);
    }

    const logoUrl =
      this.normalizeOptionalString(site.logo) ??
      this.normalizeOptionalString(site.poster);
    const siteUrl = this.normalizeOptionalString(site.url);
    const parentId = this.normalizeId(site.network?.id);
    const parentName = this.normalizeOptionalString(site.network?.name);

    return {
      id,
      name,
      aliases: [],
      deleted: false,
      isFavorite: false,
      createdAt: null,
      updatedAt: null,
      imageUrl: logoUrl,
      images: logoUrl
        ? [{ id: `${id}-logo`, url: logoUrl, width: null, height: null }]
        : [],
      urls: siteUrl
        ? [
            {
              url: siteUrl,
              type: 'HOME',
              siteName: name,
              siteUrl,
              siteIcon: null,
            },
          ]
        : [],
      parentStudio:
        parentId && parentName
          ? {
              id: parentId,
              name: parentName,
              aliases: [],
              isFavorite: false,
              urls: [],
            }
          : null,
      childStudios: [],
    };
  }

  async searchTags(config: StashdbTagSearchConfig): Promise<StashdbTagOption[]> {
    const query = config.query.trim();
    if (!query) {
      return [];
    }

    const payload = await this.getJson<
      TpdbListResponse<{ id?: unknown; uuid?: unknown; name?: unknown }>
    >(config, '/tags', { q: query, per_page: '25' });

    return (payload.data ?? [])
      .map((tag): StashdbTagOption | null => {
        const id = this.normalizeId(tag.id ?? tag.uuid);
        const name = this.normalizeOptionalString(tag.name);
        if (!id || !name) {
          return null;
        }
        return {
          id,
          name,
          description: null,
          aliases: [],
        };
      })
      .filter((tag): tag is StashdbTagOption => tag !== null);
  }

  private async resolvePerformerNumericId(
    performerId: string,
    config: StashdbAdapterBaseConfig,
  ): Promise<string> {
    const trimmed = performerId.trim();
    if (/^\d+$/.test(trimmed)) {
      return trimmed;
    }

    const cached = this.performerNumericIdCache.get(trimmed);
    if (cached) {
      return cached;
    }

    await this.getPerformerById(trimmed, config);
    const resolved = this.performerNumericIdCache.get(trimmed);
    if (!resolved) {
      throw new NotFoundException(
        `ThePornDB performer ${trimmed} is missing a numeric ID.`,
      );
    }
    return resolved;
  }

  private rememberPerformerNumericId(uuid: string, numericId: unknown): void {
    const numericStr = this.normalizeId(numericId);
    if (!numericStr || !/^\d+$/.test(numericStr)) {
      return;
    }
    if (this.performerNumericIdCache.size >= TPDB_NUMERIC_ID_CACHE_MAX) {
      const oldestKey = this.performerNumericIdCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.performerNumericIdCache.delete(oldestKey);
      }
    }
    this.performerNumericIdCache.set(uuid, numericStr);
  }

  private async getJson<T>(
    config: StashdbAdapterBaseConfig,
    path: string,
    params?: Record<string, string>,
  ): Promise<T> {
    const apiBase = this.resolveApiBaseUrl(config.baseUrl);
    const url = new URL(`${apiBase}${path}`);
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== '') {
          url.searchParams.set(key, value);
        }
      }
    }

    const headers: Record<string, string> = {
      Accept: 'application/json',
      'User-Agent': 'StasharrPortal/1.0',
    };
    const token = config.apiKey?.trim();
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    let response: Response;
    try {
      response = await fetchWithTimeout(url.toString(), {
        method: 'GET',
        headers,
      });
    } catch (error) {
      throw markTimeoutFailure(
        new BadGatewayException('Failed to reach ThePornDB API endpoint.'),
        error,
      );
    }

    if (response.status === 401 || response.status === 403) {
      throw new BadRequestException(
        'ThePornDB API token was rejected or lacks access.',
      );
    }

    if (response.status === 404) {
      throw new NotFoundException('Requested record was not found in ThePornDB.');
    }

    if (response.status === 429) {
      throw new TpdbRateLimitError(parseRetryAfterMs(response.headers));
    }

    if (!response.ok) {
      throw new BadGatewayException(
        `ThePornDB API responded with status ${response.status}.`,
      );
    }

    return (await response.json()) as T;
  }

  private clampScenesPerPage(perPage: number): string {
    const normalized = Number.isFinite(perPage)
      ? Math.trunc(perPage)
      : TPDB_SCENES_MAX_PER_PAGE;
    return String(Math.min(TPDB_SCENES_MAX_PER_PAGE, Math.max(1, normalized)));
  }

  private mapScenesListResponse(
    payload: TpdbListResponse<TpdbSceneRecord>,
    page = 1,
    perPage?: number,
  ): StashdbTrendingScenesResult {
    const count = normalizeFeedCount(payload.meta?.total);
    const data = payload.data;
    const total = count ?? (Array.isArray(data) ? data.length : 0);
    let scenes: StashdbScene[] = [];
    let incomplete = false;

    if (!Array.isArray(data)) {
      incomplete = true;
    } else {
      const currentPage = this.readPaginationInt(payload.meta?.current_page);
      const upstreamPerPage = this.readPaginationInt(payload.meta?.per_page);
      const pageMismatch = currentPage.present && currentPage.value !== page;
      const perPageMismatch =
        perPage !== undefined &&
        upstreamPerPage.present &&
        upstreamPerPage.value !== perPage;

      if (pageMismatch || perPageMismatch) {
        // The provider returned a different sequence than requested: never let
        // those rows enter the combined feed.
        incomplete = true;
      } else {
        scenes = data
          .map((entry) => this.mapSceneRecord(entry))
          .filter((entry): entry is StashdbScene => entry !== null);
        if (scenes.length !== data.length) {
          incomplete = true;
        }
        if (count !== null) {
          const offset =
            perPage !== undefined && perPage > 0 ? (page - 1) * perPage : null;
          if (offset !== null) {
            if (offset >= count && data.length > 0) {
              incomplete = true;
            } else if (offset < count && offset + data.length > count) {
              incomplete = true;
            } else if (data.length === 0 && offset < count) {
              incomplete = true;
            }
          } else if (data.length > count) {
            incomplete = true;
          } else if (page === 1 && count > 0 && data.length === 0) {
            incomplete = true;
          }
        }
      }
    }

    const result: StashdbTrendingScenesResult = { total, scenes };
    if (count === null) {
      result.totalKnown = false;
    }
    if (incomplete) {
      result.incomplete = true;
    }
    return result;
  }

  /** Read optional pagination metadata, accepting numeric strings. */
  private readPaginationInt(value: unknown): {
    present: boolean;
    value: number | null;
  } {
    if (value === undefined || value === null) {
      return { present: false, value: null };
    }
    const parsed =
      typeof value === 'number'
        ? value
        : typeof value === 'string' && /^\d+$/.test(value.trim())
          ? Number(value.trim())
          : Number.NaN;
    return {
      present: true,
      value: Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null,
    };
  }

  private mapSceneRecord(scene: TpdbSceneRecord): StashdbScene | null {
    const id = this.normalizeId(scene.id);
    const title = this.normalizeOptionalString(scene.title);
    if (!id || !title) {
      return null;
    }

    const studioId = this.normalizeId(scene.site?.id);
    const studioName = this.normalizeOptionalString(scene.site?.name);
    const studioImageUrl =
      this.normalizeOptionalString(scene.site?.logo) ??
      this.normalizeOptionalString(scene.site?.poster);
    const date = this.normalizeOptionalString(scene.date);

    const sourceUrls: string[] = [];
    const mainUrl = this.normalizeOptionalString(scene.url);
    if (mainUrl) {
      sourceUrls.push(mainUrl);
    }
    if (Array.isArray(scene.links)) {
      for (const link of scene.links) {
        const raw =
          typeof link === 'string'
            ? this.normalizeOptionalString(link)
            : typeof link === 'object' && link !== null
              ? this.normalizeOptionalString((link as { url?: unknown }).url)
              : null;
        if (raw && !sourceUrls.includes(raw)) {
          sourceUrls.push(raw);
        }
      }
    }

    const performerNames: string[] = [];
    for (const entry of scene.performers ?? []) {
      const target = entry.parent ?? entry;
      const pUuid = this.normalizeId(target.id ?? entry.id);
      if (pUuid) {
        this.rememberPerformerNumericId(pUuid, target._id ?? entry._id);
      }
      const pName = this.normalizeOptionalString(target.name ?? entry.name);
      if (pName && !performerNames.includes(pName)) {
        performerNames.push(pName);
      }
    }

    const createdAt = this.normalizeOptionalTimestamp(scene.created_at);
    const updatedAt = this.normalizeOptionalTimestamp(scene.updated_at);

    return {
      id,
      title,
      details: this.normalizeOptionalString(scene.description),
      imageUrl: this.pickPrimarySceneImageUrl(scene),
      studioId,
      studioName,
      studioImageUrl,
      date,
      releaseDate: date,
      productionDate: null,
      duration: typeof scene.duration === 'number' ? scene.duration : null,
      ...(createdAt ? { createdAt } : {}),
      ...(updatedAt ? { updatedAt } : {}),
      ...(sourceUrls.length > 0 ? { sourceUrls } : {}),
      ...(performerNames.length > 0 ? { performerNames } : {}),
    };
  }

  /**
   * Validate one trending discovery page. A trending refresh can replace the
   * whole published ranking, so a malformed HTTP 200 must fail the refresh
   * instead of reading as an empty or silently shrunken page.
   */
  private extractTrendingScenePage(
    payload: unknown,
    page: number,
    perPage: number,
  ): TpdbTrendingSceneCandidate[] {
    if (!this.isRecord(payload)) {
      throw this.trendingInputError('a /scenes page was not a JSON object');
    }
    const data = (payload as { data?: unknown }).data;
    if (!Array.isArray(data)) {
      throw this.trendingInputError(
        'a /scenes page did not include a data array',
      );
    }
    this.assertTrendingPageMeta(
      (payload as { meta?: unknown }).meta,
      page,
      perPage,
      data.length,
    );

    const seen = new Set<string>();
    const candidates: TpdbTrendingSceneCandidate[] = [];
    for (const [index, entry] of data.entries()) {
      const candidate = this.extractTpdbTrendingCandidate(
        entry,
        `page ${page} row ${index + 1}`,
      );
      if (seen.has(candidate.id)) {
        throw this.trendingInputError(
          `page ${page} repeated a scene id inside one page`,
        );
      }
      seen.add(candidate.id);
      candidates.push(candidate);
    }
    return candidates;
  }

  /**
   * Cross-check explicit pagination metadata against the requested sequence.
   * Missing metadata stays compatible; supplied metadata must agree.
   */
  private assertTrendingPageMeta(
    meta: unknown,
    page: number,
    perPage: number,
    rowCount: number,
  ): void {
    if (meta === undefined || meta === null) {
      this.assertTrendingPageCounts(null, page, perPage, rowCount);
      return;
    }
    if (!this.isRecord(meta)) {
      throw this.trendingInputError(
        'a /scenes page had malformed pagination metadata',
      );
    }
    const metadata = meta as {
      current_page?: unknown;
      per_page?: unknown;
      total?: unknown;
    };
    const currentPage = this.readPaginationInt(metadata.current_page);
    if (currentPage.present) {
      if (currentPage.value === null) {
        throw this.trendingInputError(
          'pagination current_page was not a positive integer',
        );
      }
      if (currentPage.value !== page) {
        throw this.trendingInputError(
          `a /scenes page reported page ${currentPage.value} instead of ${page}`,
        );
      }
    }
    const upstreamPerPage = this.readPaginationInt(metadata.per_page);
    if (upstreamPerPage.present) {
      if (upstreamPerPage.value === null) {
        throw this.trendingInputError(
          'pagination per_page was not a positive integer',
        );
      }
      if (upstreamPerPage.value !== perPage) {
        throw this.trendingInputError(
          `a /scenes page reported per_page ${upstreamPerPage.value} instead of ${perPage}`,
        );
      }
    }
    const rawTotal = metadata.total;
    const total = this.readTrendingTotal(rawTotal);
    if (rawTotal !== undefined && rawTotal !== null && total === null) {
      throw this.trendingInputError(
        'pagination total was not a non-negative integer',
      );
    }
    this.assertTrendingPageCounts(total, page, perPage, rowCount);
  }

  /**
   * Reject a page whose row count contradicts the advertised total. A genuine
   * empty page beyond the advertised total remains valid.
   */
  private assertTrendingPageCounts(
    total: number | null,
    page: number,
    perPage: number,
    rowCount: number,
  ): void {
    if (rowCount > perPage) {
      throw this.trendingInputError(
        `a /scenes page returned ${rowCount} rows for page size ${perPage}`,
      );
    }
    if (total === null) {
      return;
    }
    const offset = (page - 1) * perPage;
    if (rowCount > 0 && offset >= total) {
      throw this.trendingInputError(
        'a /scenes page returned rows past the advertised total',
      );
    }
    if (rowCount > 0 && offset + rowCount > total) {
      throw this.trendingInputError(
        'a /scenes page exceeded the advertised total',
      );
    }
    if (rowCount < perPage && offset + rowCount < total) {
      throw this.trendingInputError(
        'a /scenes page was truncated below the advertised total',
      );
    }
  }

  private readTrendingTotal(value: unknown): number | null {
    if (typeof value === 'number') {
      return normalizeFeedCount(value);
    }
    if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
      return normalizeFeedCount(Number(value.trim()));
    }
    return null;
  }

  /**
   * Require unambiguous PHASH count evidence. An empty hash array, a zero
   * submission count or the supported users fallback are all real zeroes;
   * absent, unreadable or contradictory evidence fails the refresh.
   */
  private readTrendingPhashSubmissions(
    hashes: unknown,
    context: string,
  ): number {
    if (!Array.isArray(hashes)) {
      throw this.trendingInputError(`${context} had no hash evidence array`);
    }
    for (const raw of hashes) {
      if (!this.isRecord(raw)) {
        throw this.trendingInputError(`${context} had a malformed hash record`);
      }
      const entry = raw as TpdbHashRecord;
      const type = this.normalizeOptionalString(entry.type);
      if (!type) {
        throw this.trendingInputError(`${context} had a hash without a type`);
      }
      if (type.toUpperCase() !== 'PHASH') {
        continue;
      }
      if (entry.submissions !== undefined && entry.submissions !== null) {
        const submissions = this.readTrendingTotal(entry.submissions);
        if (submissions === null) {
          throw this.trendingInputError(
            `${context} had an unreadable PHASH submission count`,
          );
        }
        if (
          submissions === 0 &&
          Array.isArray(entry.users) &&
          entry.users.length > 0
        ) {
          throw this.trendingInputError(
            `${context} had contradictory PHASH count evidence`,
          );
        }
        continue;
      }
      if (!Array.isArray(entry.users)) {
        throw this.trendingInputError(
          `${context} had no PHASH submission or user evidence`,
        );
      }
    }
    const total = this.countPhashSubmissions(hashes as TpdbHashRecord[]);
    // Both the scene and its snapshot store this count as a PostgreSQL integer.
    if (total > 2_147_483_647) {
      throw this.trendingInputError(
        `${context} exceeded the PHASH submission count range`,
      );
    }
    return total;
  }

  private isRecord(value: unknown): boolean {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }

  private isRealCalendarDate(value: string | null): value is string {
    if (value === null || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      return false;
    }
    const parsed = new Date(`${value}T00:00:00.000Z`);
    return (
      !Number.isNaN(parsed.getTime()) &&
      parsed.toISOString().slice(0, 10) === value
    );
  }

  /** Keep validation failures generic so provider content and tokens never leak. */
  private trendingInputError(detail: string): BadGatewayException {
    return new BadGatewayException(
      `ThePornDB trending response failed validation: ${detail}.`,
    );
  }

  private extractTpdbTrendingCandidate(
    scene: unknown,
    context: string,
  ): TpdbTrendingSceneCandidate {
    if (!this.isRecord(scene)) {
      throw this.trendingInputError(`${context} was not a scene object`);
    }
    const record = scene as TpdbSceneRecord;
    if (!this.normalizeId(record.id)) {
      throw this.trendingInputError(`${context} had no usable scene id`);
    }
    if (!this.normalizeOptionalString(record.title)) {
      throw this.trendingInputError(`${context} had no usable scene title`);
    }
    if (!this.isRealCalendarDate(this.normalizeOptionalString(record.date))) {
      throw this.trendingInputError(
        `${context} had no real release calendar date`,
      );
    }
    const phashSubmissions = this.readTrendingPhashSubmissions(
      record.hashes,
      context,
    );

    const base = this.mapSceneRecord(record);
    if (!base) {
      throw this.trendingInputError(`${context} could not be normalized`);
    }

    const performerIds = new Set<string>();
    for (const entry of record.performers ?? []) {
      const target = entry.parent ?? entry;
      const performerId = this.normalizeId(target.id ?? entry.id);
      if (performerId) {
        performerIds.add(performerId);
      }
    }

    const tagIds = new Set<string>();
    for (const tag of record.tags ?? []) {
      const tagId = this.normalizeId(tag.id ?? tag.uuid);
      if (tagId) {
        tagIds.add(tagId);
      }
    }

    return {
      id: base.id,
      title: base.title,
      description: base.details,
      imageUrl: base.imageUrl,
      studioId: base.studioId,
      studioName: base.studioName,
      studioImageUrl: base.studioImageUrl,
      studioNetworkId: this.normalizeId(record.site?.network?.id),
      releaseDate: base.releaseDate,
      duration: base.duration,
      sourceUrls: base.sourceUrls ?? [],
      performerIds: [...performerIds],
      performerNames: base.performerNames ?? [],
      tagIds: [...tagIds],
      phashSubmissions,
    };
  }

  private pickPrimarySceneImageUrl(scene: TpdbSceneRecord): string | null {
    return (
      this.normalizeOptionalString(scene.background?.large) ??
      this.normalizeOptionalString(scene.background?.full) ??
      this.normalizeOptionalString(scene.image) ??
      this.normalizeOptionalString(scene.poster) ??
      this.normalizeOptionalString(scene.posters?.large) ??
      this.normalizeOptionalString(scene.posters?.full) ??
      null
    );
  }

  private collectSceneImages(scene: TpdbSceneRecord): StashdbSceneImage[] {
    const candidates = [
      scene.background?.full,
      scene.background?.large,
      scene.image,
      scene.poster,
      scene.posters?.full,
      scene.posters?.large,
    ];
    const seen = new Set<string>();
    const images: StashdbSceneImage[] = [];

    for (const candidate of candidates) {
      const url = this.normalizeOptionalString(candidate);
      if (!url || seen.has(url)) {
        continue;
      }
      seen.add(url);
      images.push({
        id: url,
        url,
        width: null,
        height: null,
      });
    }

    return images;
  }

  private pickPerformerImage(
    primary: TpdbPerformerRecord,
    fallback?: TpdbPerformerRecord,
  ): string | null {
    return (
      this.normalizeOptionalString(primary.face) ??
      this.normalizeOptionalString(primary.thumbnail) ??
      this.normalizeOptionalString(primary.image) ??
      this.normalizeOptionalString(primary.posters?.[0]?.url) ??
      this.normalizeOptionalString(fallback?.face) ??
      this.normalizeOptionalString(fallback?.thumbnail) ??
      this.normalizeOptionalString(fallback?.image) ??
      null
    );
  }

  private collectPerformerImages(
    performer: TpdbPerformerRecord,
  ): StashdbSceneImage[] {
    const seen = new Set<string>();
    const images: StashdbSceneImage[] = [];
    const pushUrl = (rawUrl: unknown, rawId?: unknown) => {
      const url = this.normalizeOptionalString(rawUrl);
      if (!url || seen.has(url)) {
        return;
      }
      seen.add(url);
      images.push({
        id: this.normalizeId(rawId) ?? url,
        url,
        width: null,
        height: null,
      });
    };

    pushUrl(performer.image, 'image');
    for (const poster of performer.posters ?? []) {
      pushUrl(poster.url, poster.id);
    }
    return images;
  }

  private mapSceneSortParam(
    sort: StashdbSceneFeedSort,
    direction: StashdbSortDirection = 'DESC',
  ): string | undefined {
    let field: string;
    switch (sort) {
      case 'TITLE':
        field = 'title';
        break;
      case 'CREATED_AT':
        field = 'created_at';
        break;
      case 'UPDATED_AT':
        field = 'updated_at';
        break;
      case 'DATE':
      case 'TRENDING':
      default:
        field = 'date';
        break;
    }

    return direction === 'ASC' ? field : `-${field}`;
  }

  private mapPerformerSortParam(
    sort?: StashdbPerformerSort,
    direction: StashdbSortDirection = 'ASC',
  ): string | undefined {
    let field: string | null = null;
    switch (sort) {
      case 'NAME':
        field = 'name';
        break;
      case 'CREATED_AT':
        field = 'created_at';
        break;
      case 'UPDATED_AT':
        field = 'updated_at';
        break;
      default:
        return undefined;
    }

    return direction === 'ASC' ? field : `-${field}`;
  }

  private normalizePerformerGender(
    value: unknown,
  ): StashdbPerformerGender | null {
    if (typeof value !== 'string') {
      return null;
    }
    const normalized = value.trim().toLowerCase();
    switch (normalized) {
      case 'female':
        return 'FEMALE';
      case 'male':
        return 'MALE';
      case 'transgender female':
      case 'transgender_female':
        return 'TRANSGENDER_FEMALE';
      case 'transgender male':
      case 'transgender_male':
        return 'TRANSGENDER_MALE';
      case 'intersex':
        return 'INTERSEX';
      case 'non-binary':
      case 'non_binary':
      case 'non binary':
        return 'NON_BINARY';
      case 'unknown':
        return 'UNKNOWN';
      default:
        return null;
    }
  }

  private normalizeOptionalString(value: unknown): string | null {
    if (typeof value !== 'string') {
      return null;
    }
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  private normalizeOptionalInt(value: unknown): number | null {
    if (typeof value === 'number' && Number.isFinite(value)) {
      return Math.trunc(value);
    }
    if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
      return Number.parseInt(value.trim(), 10);
    }
    return null;
  }

  /**
   * Preserve only usable provider timestamps. Numeric epoch values are kept as
   * decimal strings so the shared merged-scene sorter can parse them without a
   * second timezone assumption.
   */
  private normalizeOptionalTimestamp(value: unknown): string | null {
    if (typeof value === 'number' && Number.isFinite(value)) {
      return String(value);
    }
    if (typeof value !== 'string') {
      return null;
    }
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  private normalizeId(value: unknown): string | null {
    if (typeof value === 'number' && Number.isFinite(value)) {
      return String(Math.trunc(value));
    }
    if (typeof value === 'string') {
      const trimmed = value.trim();
      return trimmed.length > 0 ? trimmed : null;
    }
    return null;
  }

  private normalizeStringArray(value: unknown): string[] {
    if (!Array.isArray(value)) {
      return [];
    }
    return value
      .map((entry) => this.normalizeOptionalString(entry))
      .filter((entry): entry is string => entry !== null);
  }
}
