import { resolveStudioSelection } from '../studio-selection';
import {
  BadGatewayException,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import {
  CatalogSourceIdentityService,
  sceneSourceUrl,
} from '../catalog/catalog-source-identity.service';
import { RuntimeHealthServiceKey } from '@prisma/client';
import {
  type CatalogProviderKey,
  findCatalogExternalIdForProvider,
  hasCatalogSceneRef,
  normalizeCatalogSceneRefs,
  resolveCatalogProviderKey,
} from '../catalog/catalog-provider.util';
import { RuntimeHealthService } from '../../runtime-health/runtime-health.service';
import { fetchWithTimeout } from '../fetch-with-timeout';
import {
  appendBrowserPath,
  integrationBrowserBaseUrl,
} from '../../integrations/browser-url.util';

export interface StashAdapterBaseConfig {
  baseUrl: string;
  browserUrl?: string | null;
  apiKey?: string | null;
}

/**
 * A provider-key availability answer is only final when the whole provider set
 * was received. Malformed, truncated or ambiguous answers are unknown, which
 * must never be reported as absence.
 */
export class StashAvailabilityIncompleteException extends BadGatewayException {
  constructor(message = 'The Stash availability response is incomplete.') {
    super(message);
  }
}

export interface StashSceneMatch {
  id: string;
  width: number | null;
  height: number | null;
  viewUrl: string;
  label: string;
  evidence?: 'SOURCE_IDENTITY';
  sourceIdentity?: {
    url: string;
    studioId: string;
    duration: number;
    title: string | null;
    catalogIds: string[];
    files: { path: string; size: number | null }[];
  };
}

export const STASH_SCENE_FEED_SORT_VALUES = [
  'CREATED_AT',
  'UPDATED_AT',
  'TITLE',
] as const;
export type StashSceneFeedSort = (typeof STASH_SCENE_FEED_SORT_VALUES)[number];

export const STASH_SCENE_FEED_DIRECTION_VALUES = ['ASC', 'DESC'] as const;
export type StashSceneFeedDirection =
  (typeof STASH_SCENE_FEED_DIRECTION_VALUES)[number];
export const STASH_SCENE_FEED_TAG_MODE_VALUES = ['OR', 'AND'] as const;
export type StashSceneFeedTagMode =
  (typeof STASH_SCENE_FEED_TAG_MODE_VALUES)[number];

export interface StashLocalSceneFeedConfig {
  page: number;
  perPage: number;
  sort: StashSceneFeedSort;
  direction: StashSceneFeedDirection;
  titleQuery?: string | null;
  tagIds?: string[];
  tagMode?: StashSceneFeedTagMode | null;
  studioIds?: string[];
  favoritePerformersOnly?: boolean;
  favoriteStudiosOnly?: boolean;
  favoriteTagsOnly?: boolean;
}

export interface StashLocalSceneIdentityPageConfig {
  page: number;
  perPage: number;
}

export interface StashLocalLibraryScenePageConfig {
  page: number;
  perPage: number;
}

export interface StashLinkedSceneStashId {
  endpoint: string;
  stashId: string;
}

export interface StashLocalSceneIdentityItem {
  id: string;
  linkedStashIds: StashLinkedSceneStashId[];
}

export interface StashLocalSceneIdentityPage {
  total: number;
  page: number;
  perPage: number;
  hasMore: boolean;
  items: StashLocalSceneIdentityItem[];
}

export interface StashLocalLibrarySceneItem {
  id: string;
  activeCatalogSceneId: string | null;
  linkedCatalogRefs: string[];
  hasFile: boolean;
  title: string;
  description: string | null;
  imageUrl: string | null;
  studioId: string | null;
  studio: string | null;
  studioImageUrl: string | null;
  performerIds: string[];
  performerNames: string[];
  tagIds: string[];
  tagNames: string[];
  releaseDate: string | null;
  duration: number | null;
  viewUrl: string;
  createdAt: Date | null;
  updatedAt: Date | null;
  hasFavoritePerformer: boolean;
  favoriteStudio: boolean;
  hasFavoriteTag: boolean;
}

export interface StashLocalLibraryScenePage {
  total: number;
  page: number;
  perPage: number;
  hasMore: boolean;
  items: StashLocalLibrarySceneItem[];
}

export interface StashSceneMatchOverlayConfig {
  /** An explicit availability check must not infer absence from a partial response. */
  requireComplete?: boolean;
  providerKey?: CatalogProviderKey | null;
  favoritePerformersOnly?: boolean;
  favoriteStudiosOnly?: boolean;
  favoriteTagsOnly?: boolean;
}

export interface StashLocalSceneFeedItem {
  id: string;
  title: string;
  description: string | null;
  imageUrl: string | null;
  cardImageUrl: string | null;
  studioId: string | null;
  studio: string | null;
  studioImageUrl: string | null;
  releaseDate: string | null;
  duration: number | null;
  viewUrl: string;
}

export interface StashLocalSceneFeed {
  total: number;
  items: StashLocalSceneFeedItem[];
}

export interface StashLocalTagOption {
  id: string;
  name: string;
}

export interface StashLocalStudioOption {
  id: string;
  name: string;
  childStudios: Array<{
    id: string;
    name: string;
  }>;
}

export interface StashProtectedAssetResponse {
  body: Buffer;
  contentType: string | null;
  contentLength: string | null;
  cacheControl: string | null;
}

interface StashLocalSceneRecord {
  id?: unknown;
  title?: unknown;
  details?: unknown;
  date?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
  stash_ids?: Array<{
    endpoint?: unknown;
    stash_id?: unknown;
  }> | null;
  paths?: {
    screenshot?: unknown;
  } | null;
  studio?: {
    id?: unknown;
    name?: unknown;
    image_path?: unknown;
    favorite?: unknown;
    stash_ids?: Array<{
      endpoint?: unknown;
      stash_id?: unknown;
    }> | null;
  } | null;
  urls?: unknown;
  performers?: Array<{
    id?: unknown;
    name?: unknown;
    favorite?: unknown;
  }> | null;
  tags?: Array<{
    id?: unknown;
    name?: unknown;
    favorite?: unknown;
  }> | null;
  files?: Array<{
    width?: unknown;
    height?: unknown;
    duration?: unknown;
    path?: unknown;
    size?: unknown;
  }>;
}

interface StashSceneAssetRecord {
  id?: unknown;
  paths?: {
    screenshot?: unknown;
  } | null;
}

interface StashStudioAssetRecord {
  id?: unknown;
  image_path?: unknown;
}

interface StashTagRecord {
  id?: unknown;
  name?: unknown;
}

interface StashStudioSearchRecord {
  id?: unknown;
  name?: unknown;
  favorite?: boolean;
  image_path?: string | null;
  parent_studio?: {
    id?: unknown;
    name?: unknown;
  } | null;
  child_studios?: Array<{
    id?: unknown;
    name?: unknown;
  }> | null;
}

interface StashGraphqlResponse {
  data?: {
    findScenes?: {
      count?: unknown;
      scenes?: StashLocalSceneRecord[];
    };
    findScene?: StashSceneAssetRecord | null;
    findStudio?: StashStudioAssetRecord | null;
    findTags?: {
      tags?: StashTagRecord[];
    };
    findStudios?: {
      count?: number;
      studios?: StashStudioSearchRecord[];
    };
    findPerformers?: {
      count?: number;
      performers?: Array<{
        id: string;
        name: string;
        gender: string | null;
        birthdate: string | null;
        alias_list: string[];
        favorite: boolean;
        scene_count: number;
      }>;
    };
  };
  errors?: Array<{ message?: unknown }>;
}

@Injectable()
export class StashAdapter {
  private readonly logger = new Logger(StashAdapter.name);

  constructor(
    private readonly runtimeHealthService: RuntimeHealthService,
    @Optional()
    private readonly sourceIdentities?: CatalogSourceIdentityService,
  ) {}

  async testConnection(config: StashAdapterBaseConfig): Promise<void> {
    await this.checkConnection(config, false);
  }

  async probeConnection(config: StashAdapterBaseConfig): Promise<void> {
    await this.checkConnection(config, true);
  }

  private async checkConnection(
    config: StashAdapterBaseConfig,
    trackRuntimeHealth: boolean,
  ): Promise<void> {
    const query = `
      query ConnectivityCheck {
        __typename
      }
    `;

    await this.executeQuery(config, query, undefined, trackRuntimeHealth);
  }

  async findScenesByStashId(
    stashId: string,
    config: StashAdapterBaseConfig,
    overlays?: StashSceneMatchOverlayConfig,
  ): Promise<StashSceneMatch[]> {
    const normalizedStashId = stashId.trim();
    if (!normalizedStashId) {
      return [];
    }

    const query = `
      query FindScenes($sceneFilter: SceneFilterType) {
        findScenes(scene_filter: $sceneFilter) {
          count
          scenes {
            id
            files {
              height
              width
            }
            stash_ids {
              endpoint
              stash_id
            }
          }
        }
      }
    `;

    const payload = await this.executeQuery(config, query, {
      sceneFilter: this.buildSceneMatchFilter(normalizedStashId, overlays),
    });

    const strict =
      overlays?.requireComplete === true || !!overlays?.providerKey;
    const result = payload.data?.findScenes;
    const scenes = strict
      ? this.assertCompleteSceneSet(
          result,
          'The Stash availability response is incomplete.',
        ).scenes
      : (result?.scenes ?? []);

    const matches = scenes
      .map((scene) =>
        this.toSceneMatch(
          scene,
          integrationBrowserBaseUrl(config) ?? config.baseUrl,
          normalizedStashId,
          overlays?.providerKey ?? null,
        ),
      )
      .filter((scene): scene is StashSceneMatch => scene !== null)
      .sort((a, b) => {
        const aHeight = a.height ?? 0;
        const bHeight = b.height ?? 0;
        if (bHeight !== aHeight) {
          return bHeight - aHeight;
        }

        return a.id.localeCompare(b.id);
      });
    if (matches.length || !overlays?.providerKey || !this.sourceIdentities)
      return matches;
    return this.findSourceIdentityMatches(normalizedStashId, config, overlays);
  }

  private async findSourceIdentityMatches(
    id: string,
    config: StashAdapterBaseConfig,
    overlays: StashSceneMatchOverlayConfig,
  ): Promise<StashSceneMatch[]> {
    const provider = overlays.providerKey!;
    const identity = await this.sourceIdentities!.get(id, provider);
    if (!identity) return [];
    const matches = new Map<string, StashSceneMatch>();
    for (const sourceUrl of identity.urls) {
      const sceneFilter = this.buildSceneMatchFilter(id, overlays);
      delete sceneFilter['stash_id_endpoint'];
      sceneFilter['url'] = { value: sourceUrl, modifier: 'EQUALS' };
      const payload = await this.executeQuery(
        config,
        `query SourceIdentityMatch($sceneFilter: SceneFilterType) {
        findScenes(scene_filter: $sceneFilter, filter: {page: 1, per_page: 20}) {
          count scenes { id title urls stash_ids {endpoint stash_id}
            studio { stash_ids {endpoint stash_id} }
            files { path size width height duration }
          }
        }
      }`,
        { sceneFilter },
      );
      const result = this.assertCompleteSceneSet(
        payload.data?.findScenes,
        'Stash source-identity lookup is incomplete.',
      );
      if (result.count > 20) {
        throw new StashAvailabilityIncompleteException(
          'Stash source-identity lookup is incomplete.',
        );
      }
      for (const raw of result.scenes) {
        this.assertSourceIdentityShape(raw);
        const urls = Array.isArray(raw.urls)
          ? raw.urls.filter((url): url is string => typeof url === 'string')
          : [];
        const refs = (raw.stash_ids ?? []).filter(
          (ref) =>
            resolveCatalogProviderKey(
              typeof ref.endpoint === 'string' ? ref.endpoint : null,
            ) === provider,
        );
        // Manual imports may lack scene catalog IDs; source, studio and file duration still must agree.
        if (
          !raw.studio?.stash_ids?.some(
            (ref) =>
              resolveCatalogProviderKey(
                typeof ref.endpoint === 'string' ? ref.endpoint : null,
              ) === provider && ref.stash_id === identity.studioId,
          )
        )
          continue;
        if (!urls.some((url) => sceneSourceUrl(url) === sourceUrl)) continue;
        const tolerance = Math.min(15, Math.max(2, identity.duration * 0.01));
        const matchingFile = raw.files?.find((file) => {
          if (typeof file.path !== 'string' || file.path.length === 0) {
            return false;
          }
          const size = Number(file.size);
          const duration = Number(file.duration);
          return (
            Number.isSafeInteger(size) &&
            size > 0 &&
            Number.isFinite(duration) &&
            duration > 0 &&
            Math.abs(duration - identity.duration) <= tolerance
          );
        });
        if (!matchingFile) continue;
        const match = this.toSceneMatch(
          raw,
          integrationBrowserBaseUrl(config) ?? config.baseUrl,
          id,
          null,
        );
        if (match)
          matches.set(match.id, {
            ...match,
            evidence: 'SOURCE_IDENTITY',
            sourceIdentity: {
              url: sourceUrl,
              studioId: identity.studioId,
              duration: identity.duration,
              title: typeof raw.title === 'string' ? raw.title : null,
              catalogIds: refs.flatMap((ref) =>
                typeof ref.stash_id === 'string' ? [ref.stash_id] : [],
              ),
              files: (raw.files ?? []).flatMap((file) => {
                if (typeof file.path !== 'string' || file.path.length === 0) {
                  return [];
                }
                const size = Number(file.size);
                return [
                  {
                    path: file.path,
                    size: Number.isSafeInteger(size) && size > 0 ? size : null,
                  },
                ];
              }),
            },
          });
      }
    }
    return [...matches.values()];
  }

  async getLocalSceneFeed(
    config: StashAdapterBaseConfig,
    feedConfig: StashLocalSceneFeedConfig,
  ): Promise<StashLocalSceneFeed> {
    const page = this.normalizePositiveInteger(feedConfig.page, 1);
    const perPage = this.normalizePositiveInteger(feedConfig.perPage, 16);
    const sort = this.resolveFeedSort(feedConfig.sort);
    const direction = this.resolveFeedDirection(feedConfig.direction);
    const sceneFilter = this.buildSceneFilter(feedConfig);

    const query = `
      query FindScenes($filter: FindFilterType, $sceneFilter: SceneFilterType) {
        findScenes(filter: $filter, scene_filter: $sceneFilter) {
          count
          scenes {
            id
            title
            details
            date
            paths {
              screenshot
            }
            studio {
              id
              name
              image_path
            }
            files {
              width
              height
              duration
            }
          }
        }
      }
    `;

    const payload = await this.executeQuery(config, query, {
      filter: {
        page,
        per_page: perPage,
        sort,
        direction,
      },
      sceneFilter,
    });

    const scenes = payload.data?.findScenes?.scenes ?? [];
    const total =
      typeof payload.data?.findScenes?.count === 'number'
        ? payload.data.findScenes.count
        : 0;

    return {
      total,
      items: scenes
        .map((scene) =>
          this.toLocalSceneFeedItem(
            scene,
            integrationBrowserBaseUrl(config) ?? config.baseUrl,
          ),
        )
        .filter((scene): scene is StashLocalSceneFeedItem => scene !== null),
    };
  }

  async getLocalSceneIdentityPage(
    config: StashAdapterBaseConfig,
    pageConfig: StashLocalSceneIdentityPageConfig,
  ): Promise<StashLocalSceneIdentityPage> {
    const page = this.normalizePositiveInteger(pageConfig.page, 1);
    const perPage = this.normalizePositiveInteger(pageConfig.perPage, 250);

    const query = `
      query FindScenes($filter: FindFilterType) {
        findScenes(filter: $filter) {
          count
          scenes {
            id
            stash_ids {
              endpoint
              stash_id
            }
          }
        }
      }
    `;

    const payload = await this.executeQuery(config, query, {
      filter: {
        page,
        per_page: perPage,
      },
    });

    const scenes = payload.data?.findScenes?.scenes ?? [];
    const total =
      typeof payload.data?.findScenes?.count === 'number'
        ? payload.data.findScenes.count
        : 0;

    return {
      total,
      page,
      perPage,
      hasMore: page * perPage < total,
      items: scenes
        .map((scene) => this.toLocalSceneIdentityItem(scene))
        .filter(
          (scene): scene is StashLocalSceneIdentityItem => scene !== null,
        ),
    };
  }

  async getLocalLibraryScenePage(
    config: StashAdapterBaseConfig,
    pageConfig: StashLocalLibraryScenePageConfig,
    activeCatalogProviderKey?: CatalogProviderKey | null,
  ): Promise<StashLocalLibraryScenePage> {
    const page = this.normalizePositiveInteger(pageConfig.page, 1);
    const perPage = this.normalizePositiveInteger(pageConfig.perPage, 100);

    const query = `
      query FindScenes($filter: FindFilterType) {
        findScenes(filter: $filter) {
          count
          scenes {
            id
            title
            details
            date
            created_at
            updated_at
            stash_ids {
              endpoint
              stash_id
            }
            paths {
              screenshot
            }
            studio {
              id
              name
              image_path
              favorite
            }
            performers {
              id
              name
              favorite
            }
            tags {
              id
              name
              favorite
            }
            files {
              duration
            }
          }
        }
      }
    `;

    const payload = await this.executeQuery(config, query, {
      filter: {
        page,
        per_page: perPage,
        sort: 'updated_at',
        direction: 'DESC',
      },
    });

    const reportedCount = payload.data?.findScenes?.count;
    const message = 'Stash returned an incomplete library snapshot.';
    if (
      !payload.data?.findScenes ||
      typeof reportedCount !== 'number' ||
      !Number.isSafeInteger(reportedCount) ||
      reportedCount < 0
    ) {
      throw new StashAvailabilityIncompleteException(message);
    }
    const total = reportedCount;
    const scenes = this.assertStrictSceneRecords(
      payload.data.findScenes.scenes,
      message,
    );
    // The reported count is the whole library, not this page, so the page must
    // still contain its exact slice of that overall count.
    const expectedPageSize = Math.max(
      0,
      Math.min(perPage, total - (page - 1) * perPage),
    );
    if (scenes.length !== expectedPageSize) {
      throw new StashAvailabilityIncompleteException(message);
    }

    return {
      total,
      page,
      perPage,
      hasMore: page * perPage < total,
      items: scenes
        .map((scene) =>
          this.toLocalLibrarySceneItem(
            scene,
            integrationBrowserBaseUrl(config) ?? config.baseUrl,
            activeCatalogProviderKey ?? null,
          ),
        )
        .filter((scene): scene is StashLocalLibrarySceneItem => scene !== null),
    };
  }

  async searchTags(
    query: string,
    config: StashAdapterBaseConfig,
  ): Promise<StashLocalTagOption[]> {
    const normalizedQuery = query.trim();
    if (!normalizedQuery) {
      return [];
    }

    const gql = `
      query FindTags($filter: FindFilterType) {
        findTags(filter: $filter) {
          tags {
            id
            name
          }
        }
      }
    `;

    const payload = await this.executeQuery(config, gql, {
      filter: {
        q: normalizedQuery,
        page: 1,
        per_page: 25,
      },
    });

    return (payload.data?.findTags?.tags ?? [])
      .map((tag) => this.toTagOption(tag))
      .filter((tag): tag is StashLocalTagOption => tag !== null)
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  resolveStudioIds(
    values: string[],
    config: StashAdapterBaseConfig,
  ): Promise<string[]> {
    return resolveStudioSelection(
      values,
      async (query, variables) =>
        (await this.executeQuery(config, query, variables)).data,
    );
  }

  async browseStudios(
    config: StashAdapterBaseConfig,
    filters: {
      page: number;
      perPage: number;
      name?: string;
      sort?: string;
      direction?: 'ASC' | 'DESC';
      favoritesOnly?: boolean;
    },
  ) {
    const data = (
      await this.executeQuery(
        config,
        `
      query BrowseStudios($filter: FindFilterType, $studio: StudioFilterType) {
        findStudios(filter: $filter, studio_filter: $studio) {
          count
          studios {
            id name favorite image_path
            parent_studio { id name }
            child_studios { id name }
          }
        }
      }`,
        {
          filter: {
            q: filters.name?.trim() || undefined,
            page: filters.page,
            per_page: filters.perPage,
            sort: (filters.sort ?? 'NAME').toLowerCase(),
            direction: filters.direction ?? 'ASC',
          },
          studio: filters.favoritesOnly ? { favorite: true } : undefined,
        },
      )
    ).data?.findStudios;
    const summary = (
      value: { id?: unknown; name?: unknown } | null | undefined,
    ) =>
      typeof value?.id === 'string' && typeof value.name === 'string'
        ? { id: value.id, name: value.name }
        : null;
    return {
      total: data?.count ?? 0,
      studios: (data?.studios ?? []).flatMap((studio) => {
        const item = summary(studio);
        return item
          ? [
              {
                ...item,
                isFavorite: studio.favorite === true,
                canFavoriteNetwork: false,
                imageUrl: studio.image_path
                  ? `/api/media/stash/studios/${encodeURIComponent(item.id)}/logo`
                  : null,
                parentStudio: summary(studio.parent_studio),
                childStudios: (studio.child_studios ?? []).flatMap(
                  (child) => summary(child) ?? [],
                ),
              },
            ]
          : [];
      }),
    };
  }

  async browsePerformers(
    config: StashAdapterBaseConfig,
    filters: {
      page: number;
      perPage: number;
      name?: string;
      gender?: string;
      sort?: string;
      direction?: 'ASC' | 'DESC';
      favoritesOnly?: boolean;
      studioId?: string;
    },
  ) {
    const sortFields: Record<string, string> = {
      NAME: 'name',
      BIRTHDATE: 'birthdate',
      SCENE_COUNT: 'scenes_count',
      CAREER_START_YEAR: 'career_start',
      LAST_SCENE: 'latest_scene',
      CREATED_AT: 'created_at',
      UPDATED_AT: 'updated_at',
    };
    const data = (
      await this.executeQuery(
        config,
        `
      query BrowsePerformers($filter: FindFilterType, $performer: PerformerFilterType) {
        findPerformers(filter: $filter, performer_filter: $performer) {
          count
          performers { id name gender birthdate alias_list favorite scene_count }
        }
      }`,
        {
          filter: {
            q: filters.name?.trim() || undefined,
            page: filters.page,
            per_page: filters.perPage,
            sort: sortFields[filters.sort ?? 'NAME'] ?? 'name',
            direction: filters.direction ?? 'ASC',
          },
          performer: {
            filter_favorites: filters.favoritesOnly || undefined,
            gender:
              filters.gender && filters.gender !== 'UNKNOWN'
                ? { value: filters.gender, modifier: 'EQUALS' }
                : undefined,
            is_missing: filters.gender === 'UNKNOWN' ? 'gender' : undefined,
            studios: filters.studioId
              ? { value: [filters.studioId], modifier: 'INCLUDES', depth: 0 }
              : undefined,
          },
        },
      )
    ).data?.findPerformers;
    return {
      total: data?.count ?? 0,
      performers: (data?.performers ?? []).map((performer) => ({
        id: performer.id,
        name: performer.name,
        gender: performer.gender,
        sceneCount: performer.scene_count,
        isFavorite: performer.favorite,
        imageUrl: null,
        aliases: performer.alias_list,
        birthDate: performer.birthdate,
      })),
    };
  }

  async searchStudios(
    query: string,
    config: StashAdapterBaseConfig,
  ): Promise<StashLocalStudioOption[]> {
    const normalizedQuery = query.trim();
    if (!normalizedQuery) {
      return [];
    }

    const gql = `
      query FindStudios($filter: FindFilterType) {
        findStudios(filter: $filter) {
          studios {
            id
            name
            parent_studio {
              id
              name
            }
            child_studios {
              id
              name
            }
          }
        }
      }
    `;

    const payload = await this.executeQuery(config, gql, {
      filter: {
        q: normalizedQuery,
        page: 1,
        per_page: 25,
      },
    });

    return this.toStudioOptions(payload.data?.findStudios?.studios ?? []);
  }

  async openSceneScreenshot(
    sceneId: string,
    config: StashAdapterBaseConfig,
  ): Promise<StashProtectedAssetResponse | null> {
    const normalizedSceneId = this.normalizeEntityId(sceneId);
    if (!normalizedSceneId) {
      return null;
    }

    const query = `
      query FindScene($id: ID!) {
        findScene(id: $id) {
          id
          paths {
            screenshot
          }
        }
      }
    `;

    const payload = await this.executeQuery(config, query, {
      id: normalizedSceneId,
    });
    const screenshotUrl = this.parseAssetUrl(
      payload.data?.findScene?.paths?.screenshot,
    );
    if (!screenshotUrl) {
      return null;
    }

    return this.fetchProtectedAsset(config, screenshotUrl);
  }

  async openStudioLogo(
    studioId: string,
    config: StashAdapterBaseConfig,
  ): Promise<StashProtectedAssetResponse | null> {
    const normalizedStudioId = this.normalizeEntityId(studioId);
    if (!normalizedStudioId) {
      return null;
    }

    const query = `
      query FindStudio($id: ID!) {
        findStudio(id: $id) {
          id
          image_path
        }
      }
    `;

    const payload = await this.executeQuery(config, query, {
      id: normalizedStudioId,
    });
    const imageUrl = this.parseAssetUrl(payload.data?.findStudio?.image_path);
    if (!imageUrl) {
      return null;
    }

    return this.fetchProtectedAsset(config, imageUrl);
  }

  private pickBestResolution(
    files: Array<{ width?: unknown; height?: unknown }>,
  ): { width: number | null; height: number | null } {
    if (files.length === 0) {
      return { width: null, height: null };
    }

    return files.reduce<{ width: number | null; height: number | null }>(
      (best, file) => {
        const width = typeof file.width === 'number' ? file.width : null;
        const height = typeof file.height === 'number' ? file.height : null;
        const bestHeight = best.height ?? 0;
        const currentHeight = height ?? 0;

        if (currentHeight > bestHeight) {
          return { width, height };
        }

        if (currentHeight === bestHeight) {
          const bestWidth = best.width ?? 0;
          const currentWidth = width ?? 0;
          if (currentWidth > bestWidth) {
            return { width, height };
          }
        }

        return best;
      },
      { width: null, height: null },
    );
  }

  private buildSceneLabel(id: string, height: number | null): string {
    if (height && height > 0) {
      return `${height}p`;
    }

    return `Scene #${id}`;
  }

  private async fetchProtectedAsset(
    config: StashAdapterBaseConfig,
    assetUrl: string,
  ): Promise<StashProtectedAssetResponse | null> {
    const resolvedUrl = this.resolveProtectedAssetUrl(config.baseUrl, assetUrl);
    const headers: Record<string, string> = {};
    if (config.apiKey?.trim()) {
      headers.ApiKey = config.apiKey.trim();
    }

    let response: Response;
    try {
      response = await fetchWithTimeout(resolvedUrl, { headers });
    } catch (error) {
      await this.reportRuntimeFailure(error);
      throw new BadGatewayException('Failed to reach Stash provider endpoint.');
    }

    if (response.status === 404) {
      await this.reportRuntimeSuccess();
      return null;
    }

    if (!response.ok) {
      await this.reportRuntimeFailure(
        `Stash provider returned ${response.status} for media request.`,
      );
      throw new BadGatewayException(
        `Stash provider returned ${response.status} for media request.`,
      );
    }

    const buffer = Buffer.from(await response.arrayBuffer());
    await this.reportRuntimeSuccess();

    return {
      body: buffer,
      contentType: response.headers.get('content-type'),
      contentLength: String(buffer.byteLength),
      cacheControl: response.headers.get('cache-control'),
    };
  }

  private toLocalSceneFeedItem(
    scene: StashLocalSceneRecord,
    baseUrl: string,
  ): StashLocalSceneFeedItem | null {
    if (typeof scene.id !== 'string' || scene.id.trim().length === 0) {
      return null;
    }

    const title =
      typeof scene.title === 'string' && scene.title.trim().length > 0
        ? scene.title.trim()
        : `Scene #${scene.id}`;
    const description =
      typeof scene.details === 'string' && scene.details.trim().length > 0
        ? scene.details.trim()
        : null;
    const releaseDate =
      typeof scene.date === 'string' && scene.date.trim().length > 0
        ? scene.date.trim()
        : null;
    const imageUrl =
      scene.paths &&
      typeof scene.paths.screenshot === 'string' &&
      scene.paths.screenshot.trim().length > 0
        ? scene.paths.screenshot.trim()
        : null;
    const studioId =
      scene.studio &&
      typeof scene.studio.id === 'string' &&
      scene.studio.id.trim().length > 0
        ? scene.studio.id.trim()
        : null;
    const studio =
      scene.studio &&
      typeof scene.studio.name === 'string' &&
      scene.studio.name.trim().length > 0
        ? scene.studio.name.trim()
        : null;
    const studioImageUrl =
      scene.studio &&
      typeof scene.studio.image_path === 'string' &&
      scene.studio.image_path.trim().length > 0
        ? scene.studio.image_path.trim()
        : null;
    const { width, height } = this.pickBestResolution(scene.files ?? []);
    const duration = this.pickFirstDuration(scene.files ?? []);

    return {
      id: scene.id,
      title,
      description,
      imageUrl,
      cardImageUrl: imageUrl,
      studioId,
      studio,
      studioImageUrl,
      releaseDate,
      duration,
      viewUrl: this.resolveSceneViewUrl(baseUrl, scene.id),
    };
  }

  private toLocalSceneIdentityItem(
    scene: StashLocalSceneRecord,
  ): StashLocalSceneIdentityItem | null {
    const id = this.normalizeOptionalString(scene.id);
    if (!id) {
      return null;
    }

    const linkedStashIds = Array.isArray(scene.stash_ids)
      ? scene.stash_ids
          .map((entry) => this.toLinkedSceneStashId(entry))
          .filter((entry): entry is StashLinkedSceneStashId => entry !== null)
      : [];

    return {
      id,
      linkedStashIds,
    };
  }

  private toLinkedSceneStashId(value: {
    endpoint?: unknown;
    stash_id?: unknown;
  }): StashLinkedSceneStashId | null {
    const endpoint = this.normalizeOptionalString(value.endpoint);
    const stashId = this.normalizeOptionalString(value.stash_id);
    if (!endpoint || !stashId) {
      return null;
    }

    return {
      endpoint,
      stashId,
    };
  }

  private toLocalLibrarySceneItem(
    scene: StashLocalSceneRecord,
    baseUrl: string,
    activeCatalogProviderKey: CatalogProviderKey | null,
  ): StashLocalLibrarySceneItem | null {
    const id = this.normalizeOptionalString(scene.id);
    if (!id) {
      return null;
    }

    const linkedEntries = Array.isArray(scene.stash_ids)
      ? scene.stash_ids
          .map((entry) => this.toLinkedSceneStashId(entry))
          .filter((entry): entry is StashLinkedSceneStashId => entry !== null)
      : [];
    const linkedCatalogRefs = this.toLinkedCatalogRefs(linkedEntries);
    const performers = this.toNamedEntities(scene.performers ?? []);
    const tags = this.toNamedEntities(scene.tags ?? []);
    const duration = this.pickFirstDuration(scene.files ?? []);

    return {
      id,
      activeCatalogSceneId: activeCatalogProviderKey
        ? findCatalogExternalIdForProvider(
            linkedCatalogRefs,
            activeCatalogProviderKey,
          )
        : null,
      linkedCatalogRefs,
      hasFile: Array.isArray(scene.files) && scene.files.length > 0,
      title: this.normalizeOptionalString(scene.title) ?? `Scene #${id}`,
      description: this.normalizeOptionalString(scene.details),
      imageUrl: this.parseAssetUrl(scene.paths?.screenshot),
      studioId: this.normalizeOptionalString(scene.studio?.id),
      studio: this.normalizeOptionalString(scene.studio?.name),
      studioImageUrl: this.normalizeOptionalString(scene.studio?.image_path),
      performerIds: performers.ids,
      performerNames: performers.names,
      tagIds: tags.ids,
      tagNames: tags.names,
      releaseDate: this.normalizeOptionalString(scene.date),
      duration,
      viewUrl: this.resolveSceneViewUrl(baseUrl, id),
      createdAt: this.parseOptionalDate(scene.created_at),
      updatedAt: this.parseOptionalDate(scene.updated_at),
      hasFavoritePerformer: Array.isArray(scene.performers)
        ? scene.performers.some((performer) => performer?.favorite === true)
        : false,
      favoriteStudio: scene.studio?.favorite === true,
      hasFavoriteTag: Array.isArray(scene.tags)
        ? scene.tags.some((tag) => tag?.favorite === true)
        : false,
    };
  }

  private assertCompleteSceneSet(
    result:
      | {
          count?: unknown;
          scenes?: StashLocalSceneRecord[];
        }
      | null
      | undefined,
    message: string,
  ): { count: number; scenes: StashLocalSceneRecord[] } {
    if (
      !result ||
      typeof result.count !== 'number' ||
      !Number.isSafeInteger(result.count) ||
      result.count < 0 ||
      !Array.isArray(result.scenes)
    ) {
      throw new StashAvailabilityIncompleteException(message);
    }

    const scenes = this.assertStrictSceneRecords(result.scenes, message);
    if (scenes.length !== result.count) {
      throw new StashAvailabilityIncompleteException(message);
    }

    return { count: result.count, scenes };
  }

  /**
   * One strict scene-record contract for exact/fallback lookups and the
   * paginated library path: a record is trusted only when its identity, file
   * list and catalog links are structurally complete. A fileless record is
   * valid metadata; a missing or malformed one is unknown, never absence.
   */
  private assertStrictSceneRecords(
    scenes: unknown,
    message: string,
  ): StashLocalSceneRecord[] {
    if (!Array.isArray(scenes)) {
      throw new StashAvailabilityIncompleteException(message);
    }

    const normalizedIds = new Set<string>();
    for (const scene of scenes) {
      if (!this.isPlainObject(scene)) {
        throw new StashAvailabilityIncompleteException(message);
      }

      const id =
        typeof scene.id === 'string' ? scene.id.trim().normalize('NFC') : '';
      if (!id || normalizedIds.has(id)) {
        throw new StashAvailabilityIncompleteException(message);
      }
      normalizedIds.add(id);

      if (!Array.isArray(scene.files)) {
        throw new StashAvailabilityIncompleteException(message);
      }
      for (const file of scene.files) {
        if (!this.isPlainObject(file)) {
          throw new StashAvailabilityIncompleteException(message);
        }
      }

      if (!Array.isArray(scene.stash_ids)) {
        throw new StashAvailabilityIncompleteException(message);
      }
      for (const link of scene.stash_ids) {
        if (!this.isCatalogLink(link)) {
          throw new StashAvailabilityIncompleteException(message);
        }
      }
    }

    return scenes as StashLocalSceneRecord[];
  }

  private assertSourceIdentityShape(scene: StashLocalSceneRecord): void {
    const message = 'Stash source-identity lookup is incomplete.';
    if (scene.studio !== undefined && scene.studio !== null) {
      if (!this.isPlainObject(scene.studio)) {
        throw new StashAvailabilityIncompleteException(message);
      }
      const links = scene.studio.stash_ids;
      if (links !== undefined && links !== null) {
        if (!Array.isArray(links)) {
          throw new StashAvailabilityIncompleteException(message);
        }
        for (const link of links) {
          if (!this.isCatalogLink(link)) {
            throw new StashAvailabilityIncompleteException(message);
          }
        }
      }
    }

    if (scene.urls !== undefined && scene.urls !== null) {
      if (
        !Array.isArray(scene.urls) ||
        scene.urls.some(
          (url) => typeof url !== 'string' || url.trim().length === 0,
        )
      ) {
        throw new StashAvailabilityIncompleteException(message);
      }
    }
  }

  private isCatalogLink(value: unknown): boolean {
    return (
      this.isPlainObject(value) &&
      typeof value.endpoint === 'string' &&
      value.endpoint.trim().length > 0 &&
      typeof value.stash_id === 'string' &&
      value.stash_id.trim().length > 0
    );
  }

  private isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }

  private toSceneMatch(
    scene: StashLocalSceneRecord,
    baseUrl: string,
    stashId: string,
    providerKey: CatalogProviderKey | null,
  ): StashSceneMatch | null {
    const id = this.normalizeOptionalString(scene.id);
    if (!id) {
      return null;
    }

    // An orphaned metadata record is not a playable library copy.
    if (!Array.isArray(scene.files) || scene.files.length === 0) return null;

    if (providerKey) {
      const linkedEntries = Array.isArray(scene.stash_ids)
        ? scene.stash_ids
            .map((entry) => this.toLinkedSceneStashId(entry))
            .filter((entry): entry is StashLinkedSceneStashId => entry !== null)
        : [];
      const linkedCatalogRefs = this.toLinkedCatalogRefs(linkedEntries);

      if (!hasCatalogSceneRef(linkedCatalogRefs, providerKey, stashId)) {
        return null;
      }
    }

    const { width, height } = this.pickBestResolution(scene.files ?? []);

    return {
      id,
      width,
      height,
      viewUrl: this.resolveSceneViewUrl(baseUrl, id),
      label: this.buildSceneLabel(id, height),
    };
  }

  private buildSceneFilter(
    feedConfig: StashLocalSceneFeedConfig,
  ): Record<string, unknown> | undefined {
    const titleQuery = this.normalizeOptionalString(feedConfig.titleQuery);
    const tagIds = this.normalizeStringArray(feedConfig.tagIds);
    const studioIds = this.normalizeStringArray(feedConfig.studioIds);
    const favoritePerformersOnly = feedConfig.favoritePerformersOnly === true;
    const favoriteStudiosOnly = feedConfig.favoriteStudiosOnly === true;
    const favoriteTagsOnly = feedConfig.favoriteTagsOnly === true;
    const filter: Record<string, unknown> = {};

    if (titleQuery) {
      filter['title'] = {
        value: titleQuery,
        modifier: 'INCLUDES',
      };
    }

    if (tagIds.length > 0) {
      filter['tags'] = {
        value: tagIds,
        modifier: feedConfig.tagMode === 'AND' ? 'INCLUDES_ALL' : 'INCLUDES',
      };
    }

    if (studioIds.length > 0) {
      filter['studios'] = {
        value: studioIds,
        modifier: 'INCLUDES',
      };
    }

    if (favoritePerformersOnly) {
      filter['performers_filter'] = {
        filter_favorites: true,
      };
    }

    if (favoriteStudiosOnly) {
      filter['studios_filter'] = {
        favorite: true,
      };
    }

    if (favoriteTagsOnly) {
      filter['tags_filter'] = {
        favorite: true,
      };
    }

    return Object.keys(filter).length > 0 ? filter : undefined;
  }

  private buildSceneMatchFilter(
    stashId: string,
    overlays?: StashSceneMatchOverlayConfig,
  ): Record<string, unknown> {
    const filter: Record<string, unknown> = {
      stash_id_endpoint: {
        modifier: 'EQUALS',
        stash_id: stashId,
      },
    };

    if (overlays?.favoritePerformersOnly === true) {
      filter['performers_filter'] = {
        filter_favorites: true,
      };
    }

    if (overlays?.favoriteStudiosOnly === true) {
      filter['studios_filter'] = {
        favorite: true,
      };
    }

    if (overlays?.favoriteTagsOnly === true) {
      filter['tags_filter'] = {
        favorite: true,
      };
    }

    return filter;
  }

  private toTagOption(tag: StashTagRecord): StashLocalTagOption | null {
    const id = this.normalizeOptionalString(tag.id);
    const name = this.normalizeOptionalString(tag.name);
    if (!id || !name) {
      return null;
    }

    return { id, name };
  }

  private toNamedEntities(
    values: Array<{ id?: unknown; name?: unknown } | null | undefined>,
  ): { ids: string[]; names: string[] } {
    const deduped = new Map<string, string>();

    for (const value of values) {
      const id = this.normalizeOptionalString(value?.id);
      const name = this.normalizeOptionalString(value?.name);
      if (!id || !name || deduped.has(id)) {
        continue;
      }

      deduped.set(id, name);
    }

    return {
      ids: [...deduped.keys()],
      names: [...deduped.values()],
    };
  }

  private toLinkedCatalogRefs(
    linkedEntries: StashLinkedSceneStashId[],
  ): string[] {
    return normalizeCatalogSceneRefs(
      linkedEntries.map((entry) => ({
        endpoint: entry.endpoint,
        externalId: entry.stashId,
      })),
    );
  }

  private toStudioOptions(
    studios: StashStudioSearchRecord[],
  ): StashLocalStudioOption[] {
    const grouped = new Map<
      string,
      {
        id: string;
        name: string;
        childStudios: Map<string, string>;
      }
    >();

    for (const studio of studios) {
      const studioId = this.normalizeOptionalString(studio.id);
      const studioName = this.normalizeOptionalString(studio.name);
      if (!studioId || !studioName) {
        continue;
      }

      const parentId = this.normalizeOptionalString(studio.parent_studio?.id);
      const parentName = this.normalizeOptionalString(
        studio.parent_studio?.name,
      );

      if (parentId && parentName) {
        const group = this.getOrCreateStudioGroup(
          grouped,
          parentId,
          parentName,
        );
        group.childStudios.set(studioId, studioName);
        if (!studio.child_studios?.length) continue;
      }

      const group = this.getOrCreateStudioGroup(grouped, studioId, studioName);
      for (const child of studio.child_studios ?? []) {
        const childId = this.normalizeOptionalString(child.id);
        const childName = this.normalizeOptionalString(child.name);
        if (childId && childName) {
          group.childStudios.set(childId, childName);
        }
      }
    }

    return [...grouped.values()]
      .map((group) => ({
        id: group.id,
        name: group.name,
        childStudios: [...group.childStudios.entries()]
          .map(([id, name]) => ({ id, name }))
          .sort((left, right) => left.name.localeCompare(right.name)),
      }))
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  private getOrCreateStudioGroup(
    groups: Map<
      string,
      {
        id: string;
        name: string;
        childStudios: Map<string, string>;
      }
    >,
    id: string,
    name: string,
  ) {
    const existing = groups.get(id);
    if (existing) {
      return existing;
    }

    const created = {
      id,
      name,
      childStudios: new Map<string, string>(),
    };
    groups.set(id, created);
    return created;
  }

  private pickFirstDuration(
    files: Array<{ duration?: unknown }>,
  ): number | null {
    for (const file of files) {
      if (typeof file.duration === 'number' && Number.isFinite(file.duration)) {
        return file.duration;
      }
    }

    return null;
  }

  private normalizeEntityId(id: string): string | null {
    const normalized = id.trim();
    return /^[A-Za-z0-9_-]+$/.test(normalized) ? normalized : null;
  }

  private normalizeOptionalString(value: unknown): string | null {
    return typeof value === 'string' && value.trim().length > 0
      ? value.trim()
      : null;
  }

  private normalizeStringArray(values: string[] | undefined): string[] {
    const deduped = new Set<string>();
    for (const value of values ?? []) {
      const normalized = this.normalizeOptionalString(value);
      if (normalized) {
        deduped.add(normalized);
      }
    }

    return [...deduped];
  }

  private parseAssetUrl(value: unknown): string | null {
    return typeof value === 'string' && value.trim().length > 0
      ? value.trim()
      : null;
  }

  private parseOptionalDate(value: unknown): Date | null {
    if (typeof value !== 'string' || value.trim().length === 0) {
      return null;
    }

    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  private resolveProtectedAssetUrl(baseUrl: string, assetUrl: string): string {
    const base = new URL(baseUrl);
    const candidate = new URL(assetUrl, base);

    if (candidate.origin !== base.origin) {
      throw new BadGatewayException(
        'Stash provider returned an unexpected media URL.',
      );
    }

    return candidate.toString();
  }

  private resolveFeedSort(sort: StashSceneFeedSort): string {
    switch (sort) {
      case 'CREATED_AT':
        return 'created_at';
      case 'UPDATED_AT':
        return 'updated_at';
      case 'TITLE':
        return 'title';
      default:
        return 'created_at';
    }
  }

  private resolveFeedDirection(direction: StashSceneFeedDirection): string {
    return direction === 'ASC' ? 'ASC' : 'DESC';
  }

  private normalizePositiveInteger(value: number, fallback: number): number {
    const normalized = Math.floor(Number(value));
    return normalized > 0 ? normalized : fallback;
  }

  private async executeQuery(
    config: StashAdapterBaseConfig,
    query: string,
    variables?: Record<string, unknown>,
    trackRuntimeHealth = true,
  ): Promise<StashGraphqlResponse> {
    const endpoint = this.resolveGraphqlEndpoint(config.baseUrl);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };

    if (config.apiKey?.trim()) {
      headers.ApiKey = config.apiKey.trim();
    }

    let response: Response;
    try {
      response = await fetchWithTimeout(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({ query, variables }),
      });
    } catch (error) {
      if (trackRuntimeHealth) {
        await this.reportRuntimeFailure(error);
      }
      throw new BadGatewayException('Failed to reach Stash provider endpoint.');
    }

    if (!response.ok) {
      const errorBody = await response.text();
      if (trackRuntimeHealth) {
        await this.reportRuntimeFailure(
          `Stash provider returned ${response.status}: ${errorBody}`,
        );
      }
      throw new BadGatewayException(
        `Stash provider returned ${response.status}: ${errorBody}`,
      );
    }

    const payload = (await response.json()) as StashGraphqlResponse;

    if (payload.errors && payload.errors.length > 0) {
      const firstError = payload.errors[0]?.message;
      const message =
        typeof firstError === 'string' && firstError.length > 0
          ? firstError
          : 'Stash GraphQL request failed.';
      if (trackRuntimeHealth) {
        await this.reportRuntimeFailure(message);
      }
      throw new BadGatewayException(message);
    }

    if (trackRuntimeHealth) {
      await this.reportRuntimeSuccess();
    }

    return payload;
  }

  private async reportRuntimeSuccess(): Promise<void> {
    try {
      await this.runtimeHealthService.recordSuccess(
        RuntimeHealthServiceKey.STASH,
      );
    } catch (error) {
      this.logger.warn(
        `Failed to record Stash runtime recovery: ${this.errorMessage(error)}`,
      );
    }
  }

  private async reportRuntimeFailure(error: unknown): Promise<void> {
    try {
      await this.runtimeHealthService.recordFailure(
        RuntimeHealthServiceKey.STASH,
        error,
      );
    } catch (reportingError) {
      this.logger.warn(
        `Failed to record Stash runtime failure: ${this.errorMessage(reportingError)}`,
      );
    }
  }

  private errorMessage(error: unknown): string {
    if (error instanceof Error && error.message.trim().length > 0) {
      return error.message;
    }

    return 'unknown error';
  }

  private resolveGraphqlEndpoint(baseUrl: string): string {
    const parsed = new URL(baseUrl);
    const cleanPath = parsed.pathname.replace(/\/+$/, '');

    if (cleanPath.endsWith('/graphql')) {
      return parsed.toString();
    }

    parsed.pathname = `${cleanPath}/graphql`;
    return parsed.toString();
  }

  buildSceneViewUrl(baseUrl: string, sceneId: string): string {
    const browserBase = integrationBrowserBaseUrl({ baseUrl });
    return browserBase
      ? (appendBrowserPath(
          browserBase,
          `scenes/${encodeURIComponent(sceneId)}`,
        ) ?? '')
      : '';
  }

  private resolveSceneViewUrl(baseUrl: string, sceneId: string): string {
    return this.buildSceneViewUrl(baseUrl, sceneId);
  }
}
