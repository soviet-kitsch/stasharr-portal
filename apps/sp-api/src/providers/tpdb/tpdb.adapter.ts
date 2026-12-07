import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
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

export class TpdbRateLimitError extends BadGatewayException {
  constructor(
    public readonly retryAfterMs: number | null,
    message = 'ThePornDB API responded with status 429.',
  ) {
    super(message);
    this.name = 'TpdbRateLimitError';
  }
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
    const sortParam = this.mapSceneSortParam(config.sort, config.direction);
    const baseParams: Record<string, string> = {
      page: String(config.page),
      per_page: this.clampScenesPerPage(config.perPage),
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

    const performerIds = (config.performerIds ?? [])
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);

    if (performerIds.length === 0) {
      const payload = await this.getJson<TpdbListResponse<TpdbSceneRecord>>(
        config,
        '/scenes',
        baseParams,
      );
      return this.mapScenesListResponse(payload);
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
      return this.mapScenesListResponse(payload);
    }

    const numericIds = await Promise.all(
      performerIds.map((id) => this.resolvePerformerNumericId(id, config)),
    );
    const mode = config.performerMode ?? 'OR';
    const perQuerySize = this.clampScenesPerPage(
      mode === 'AND' ? TPDB_SCENES_MAX_PER_PAGE : config.perPage,
    );
    const responses = await Promise.all(
      numericIds.map((numericId) =>
        this.getJson<TpdbListResponse<TpdbSceneRecord>>(config, '/scenes', {
          ...baseParams,
          page: '1',
          per_page: perQuerySize,
          performer_id: numericId,
        }),
      ),
    );
    const mappedLists = responses.map(
      (payload) => this.mapScenesListResponse(payload).scenes,
    );
    if (mode === 'AND') {
      const requiredSets = mappedLists
        .slice(1)
        .map((list) => new Set(list.map((scene) => scene.id)));
      const intersected = (mappedLists[0] ?? []).filter((scene) =>
        requiredSets.every((set) => set.has(scene.id)),
      );
      return {
        total: intersected.length,
        scenes: intersected.slice(
          (config.page - 1) * config.perPage,
          config.page * config.perPage,
        ),
      };
    }

    const byId = new Map<string, StashdbScene>();
    for (const list of mappedLists) {
      for (const scene of list) {
        if (!byId.has(scene.id)) {
          byId.set(scene.id, scene);
        }
      }
    }
    const merged = [...byId.values()];
    return {
      total: merged.length,
      scenes: merged.slice(
        (config.page - 1) * config.perPage,
        config.page * config.perPage,
      ),
    };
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

    const payload = await this.getJson<TpdbListResponse<TpdbSceneRecord>>(
      config,
      '/scenes',
      params,
    );
    return (payload.data ?? [])
      .map((scene) => this.extractTpdbTrendingCandidate(scene))
      .filter((entry): entry is TpdbTrendingSceneCandidate => entry !== null);
  }

  /** Re-sample a single tracked scene for trending snapshots; returns null if removed upstream. */
  async getSceneForTrending(
    sceneId: string,
    config: StashdbAdapterBaseConfig,
  ): Promise<TpdbTrendingSceneCandidate | null> {
    try {
      const payload = await this.getJson<{ data?: TpdbSceneRecord }>(
        config,
        `/scenes/${encodeURIComponent(sceneId.trim())}`,
      );
      return payload.data
        ? this.extractTpdbTrendingCandidate(payload.data)
        : null;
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
    const total =
      typeof payload.meta?.total === 'number'
        ? payload.meta.total
        : (payload.data?.length ?? 0);
    const performers = (payload.data ?? [])
      .map((entry): StashdbPerformerFeedItem | null => {
        const id = this.normalizeId(entry.id);
        const name = this.normalizeOptionalString(entry.name);
        if (!id || !name) {
          return null;
        }
        this.rememberPerformerNumericId(id, entry._id);
        return {
          id,
          name,
          gender: this.normalizePerformerGender(entry.extras?.gender),
          sceneCount:
            typeof entry.scene_count === 'number' ? entry.scene_count : 0,
          isFavorite: false,
          imageUrl: this.pickPerformerImage(entry),
          aliases: this.normalizeStringArray(entry.aliases),
          birthDate: this.normalizeOptionalString(entry.extras?.birthday),
        };
      })
      .filter((entry): entry is StashdbPerformerFeedItem => entry !== null);

    return { total, performers };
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
      createdAt: null,
      updatedAt: null,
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
    const params: Record<string, string> = {
      performer_id: numericPerformerId,
      page: String(config.page),
      per_page: this.clampScenesPerPage(config.perPage),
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
    return this.mapScenesListResponse(payload);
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
    const payload = await this.getJson<TpdbListResponse<TpdbSiteRecord>>(
      config,
      '/sites',
      {
        page: String(config.page),
        per_page: String(config.perPage),
        ...(config.name?.trim() ? { q: config.name.trim() } : {}),
      },
    );
    const studios = (payload.data ?? []).flatMap((site) => {
      const id = this.normalizeId(site.id);
      const name = this.normalizeOptionalString(site.name);
      if (!id || !name) return [];
      const parentId = this.normalizeId(site.network?.id);
      const parentName = this.normalizeOptionalString(site.network?.name);
      return [
        {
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
        },
      ];
    });
    return {
      total: this.normalizeOptionalInt(payload.meta?.total) ?? studios.length,
      studios,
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
    } catch {
      throw new BadGatewayException(
        'Failed to reach ThePornDB API endpoint.',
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
      throw new TpdbRateLimitError(this.parseRetryAfterMs(response.headers));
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

  private parseRetryAfterMs(headers?: Headers | null): number | null {
    const clampDelay = (ms: number): number | null => {
      if (!Number.isFinite(ms) || ms <= 0) {
        return null;
      }
      return Math.min(120_000, Math.max(1_000, Math.round(ms)));
    };

    const retryAfter = headers?.get?.('retry-after')?.trim();
    if (retryAfter) {
      if (/^\d+(\.\d+)?$/.test(retryAfter)) {
        return clampDelay(Number(retryAfter) * 1000);
      }
      const parsedDate = Date.parse(retryAfter);
      if (Number.isFinite(parsedDate)) {
        return clampDelay(parsedDate - Date.now());
      }
    }

    const rateLimitReset = headers?.get?.('x-ratelimit-reset')?.trim();
    if (rateLimitReset && /^\d+(\.\d+)?$/.test(rateLimitReset)) {
      const numeric = Number(rateLimitReset);
      if (numeric > 1_000_000_000) {
        return clampDelay(numeric * 1000 - Date.now());
      }
      return clampDelay(numeric * 1000);
    }

    return null;
  }

  private mapScenesListResponse(
    payload: TpdbListResponse<TpdbSceneRecord>,
  ): StashdbTrendingScenesResult {
    const total =
      typeof payload.meta?.total === 'number'
        ? payload.meta.total
        : (payload.data?.length ?? 0);
    const scenes = (payload.data ?? [])
      .map((entry) => this.mapSceneRecord(entry))
      .filter((entry): entry is StashdbScene => entry !== null);

    return { total, scenes };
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
      ...(sourceUrls.length > 0 ? { sourceUrls } : {}),
      ...(performerNames.length > 0 ? { performerNames } : {}),
    };
  }

  private extractTpdbTrendingCandidate(
    scene: TpdbSceneRecord,
  ): TpdbTrendingSceneCandidate | null {
    const base = this.mapSceneRecord(scene);
    if (!base) {
      return null;
    }

    const performerIds = new Set<string>();
    for (const entry of scene.performers ?? []) {
      const target = entry.parent ?? entry;
      const performerId = this.normalizeId(target.id ?? entry.id);
      if (performerId) {
        performerIds.add(performerId);
      }
    }

    const tagIds = new Set<string>();
    for (const tag of scene.tags ?? []) {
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
      studioNetworkId: this.normalizeId(scene.site?.network?.id),
      releaseDate: base.releaseDate,
      duration: base.duration,
      sourceUrls: base.sourceUrls ?? [],
      performerIds: [...performerIds],
      performerNames: base.performerNames ?? [],
      tagIds: [...tagIds],
      phashSubmissions: this.countPhashSubmissions(scene.hashes),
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
