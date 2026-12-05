import {
  BadRequestException,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { DiscoverResponseDto } from '../discover/dto/discover-item.dto';
import { PrismaService } from '../prisma/prisma.service';
import { StashAdapter } from '../providers/stash/stash.adapter';
import { ScenesService } from '../scenes/scenes.service';
import { appendBrowserPath } from '../integrations/browser-url.util';
import {
  buildCrossRefGroupMap,
  deduplicatePerformers,
  deduplicateScenes,
  normalizeComparableText,
  sceneSourcePriority,
  type CatalogEntityRef,
  type DeduplicatablePerformer,
  type DeduplicatableScene,
} from '../providers/catalog/catalog-dedup.util';
import {
  CatalogProviderService,
  ConfiguredCatalogProvider,
} from '../providers/catalog/catalog-provider.service';
import {
  CATALOG_PROVIDER_PRIORITY,
  buildCatalogSceneRef,
  catalogSourceFilter,
  decodeCatalogEntityId,
  encodeCatalogEntityId,
  isWhisparrRequestableProvider,
  type CatalogProviderKey,
  type DiscoverySource,
  type DiscoverySourceFilter,
} from '../providers/catalog/catalog-provider.util';
import { hasStudioNetworks } from '../providers/studio-selection';
import {
  StashdbAdapter,
  StashdbPerformerDetails,
  StashdbPerformersFeedResult,
  StashdbTrendingScenesResult,
} from '../providers/stashdb/stashdb.adapter';
import { withStashImageSize } from '../providers/stashdb/stashdb-image-url.util';
import { TpdbAdapter } from '../providers/tpdb/tpdb.adapter';
import { SceneStatusDto } from '../scene-status/dto/scene-status.dto';
import { SceneStatusService } from '../scene-status/scene-status.service';
import { PerformerDetailsDto } from './dto/performer-details.dto';
import { PerformerFeedResponseDto } from './dto/performer-feed-response.dto';
import {
  PerformerScenesSort,
  SortDirection as PerformerScenesSortDirection,
} from './dto/performer-scenes-query.dto';
import { PerformerStudioOptionDto } from './dto/performer-studio-option.dto';
import {
  PerformerGender,
  PerformerSort,
  SortDirection as PerformerSortDirection,
} from './dto/performers-query.dto';

interface SourcedPerformer extends DeduplicatablePerformer {
  gender: PerformerGender | null;
  sequenceIndex: number;
  viewUrl?: string;
}

interface SourcedPerformerScene extends DeduplicatableScene {
  source: CatalogProviderKey;
  sequenceIndex: number;
}

@Injectable()
export class PerformersService {
  private static readonly DEFAULT_PAGE = 1;
  private static readonly DEFAULT_PER_PAGE = 24;
  private static readonly DEFAULT_SCENES_PER_PAGE = 24;
  private static readonly DEFAULT_PERFORMERS_SORT_DIRECTION: PerformerSortDirection =
    'ASC';
  private static readonly DEFAULT_SCENES_SORT_DIRECTION: PerformerScenesSortDirection =
    'DESC';
  private static readonly MAX_MULTI_PROVIDER_WINDOW = 100;

  private readonly logger = new Logger(PerformersService.name);

  constructor(
    private readonly catalogProviderService: CatalogProviderService,
    private readonly stashdbAdapter: StashdbAdapter,
    private readonly sceneStatusService: SceneStatusService,
    @Optional() private readonly tpdbAdapter?: TpdbAdapter,
    @Optional() private readonly prisma?: PrismaService,
    @Optional() private readonly stashAdapter?: StashAdapter,
    @Optional() private readonly scenesService?: ScenesService,
  ) {}

  async getPerformersFeed(
    page = PerformersService.DEFAULT_PAGE,
    perPage = PerformersService.DEFAULT_PER_PAGE,
    filters?: {
      name?: string;
      gender?: PerformerGender;
      sort?: PerformerSort;
      direction?: PerformerSortDirection;
      favoritesOnly?: boolean;
      studioId?: string;
      source?: DiscoverySourceFilter;
    },
  ): Promise<PerformerFeedResponseDto> {
    const source = filters?.source;
    const stash =
      this.stashAdapter && (source === 'ALL' || source === 'STASH')
        ? await this.catalogProviderService.getStashSource()
        : null;
    const browseStash = async (
      targetPage: number,
      targetPerPage: number,
    ): Promise<PerformerFeedResponseDto> => {
      const localStudioId = filters?.studioId?.startsWith('stash:')
        ? filters.studioId.slice(6)
        : undefined;
      if (
        !stash ||
        !this.stashAdapter ||
        (filters?.studioId && !localStudioId)
      ) {
        return {
          total: 0,
          page: targetPage,
          perPage: targetPerPage,
          hasMore: false,
          items: [],
        };
      }
      const result = await this.stashAdapter.browsePerformers(stash, {
        ...filters,
        page: targetPage,
        perPage: targetPerPage,
        studioId: localStudioId,
      });
      return {
        total: result.total,
        page: targetPage,
        perPage: targetPerPage,
        hasMore: targetPage * targetPerPage < result.total,
        items: result.performers.map((performer) => ({
          ...performer,
          id: `stash:${performer.id}`,
          gender: performer.gender as PerformerGender | null,
          cardImageUrl: performer.imageUrl,
          source: 'STASH',
          sources: ['STASH'],
          viewUrl: stash.browserBase
            ? (appendBrowserPath(
                stash.browserBase,
                `performers/${encodeURIComponent(performer.id)}`,
              ) ?? undefined)
            : undefined,
        })),
      };
    };
    if (
      source === 'STASH' ||
      (filters?.studioId?.startsWith('stash:') && source === 'ALL')
    ) {
      return browseStash(page, perPage);
    }

    const { primary, providers } = await this.resolveTargetProviders(
      catalogSourceFilter(source),
    );
    const trimmedStudioId = filters?.studioId?.trim();
    const decodedStudio = trimmedStudioId
      ? decodeCatalogEntityId(trimmedStudioId, primary.providerKey)
      : null;

    const eligibleProviders = decodedStudio
      ? providers.filter(
          (provider) => provider.providerKey === decodedStudio.provider,
        )
      : providers;

    if (eligibleProviders.length === 0) {
      return { total: 0, page, perPage, hasMore: false, items: [] };
    }

    if (eligibleProviders.length === 1 && (!stash || trimmedStudioId)) {
      const target = eligibleProviders[0];
      const performers = await this.fetchProviderPerformersFeed(target, {
        page,
        perPage,
        name: filters?.name,
        gender: filters?.gender,
        sort: filters?.sort ?? 'NAME',
        direction:
          filters?.direction ??
          PerformersService.DEFAULT_PERFORMERS_SORT_DIRECTION,
        favoritesOnly: filters?.favoritesOnly === true,
        studioId: decodedStudio?.externalId,
      });

      const hasMore = page * perPage < performers.total;
      return {
        total: performers.total,
        page,
        perPage,
        hasMore,
        items: performers.performers.map((performer) => ({
          id: encodeCatalogEntityId(
            target.providerKey,
            performer.id,
            primary.providerKey,
          ),
          name: performer.name,
          gender: performer.gender,
          sceneCount: performer.sceneCount,
          isFavorite: performer.isFavorite,
          imageUrl: performer.imageUrl,
          cardImageUrl:
            target.providerKey === 'TPDB'
              ? performer.imageUrl
              : withStashImageSize(performer.imageUrl, 300),
          source: target.providerKey,
          sources: [target.providerKey],
        })),
      };
    }

    const fetchWindow = Math.min(
      Math.max(page * perPage + perPage, 48),
      PerformersService.MAX_MULTI_PROVIDER_WINDOW,
    );
    const fetchPage =
      page * perPage <= PerformersService.MAX_MULTI_PROVIDER_WINDOW ? 1 : page;
    const fetchPerPage = fetchPage === 1 ? fetchWindow : perPage;
    const sort = filters?.sort ?? 'NAME';
    const direction =
      filters?.direction ?? PerformersService.DEFAULT_PERFORMERS_SORT_DIRECTION;

    const catalogResults = Promise.allSettled(
      eligibleProviders.map((provider) =>
        this.fetchProviderPerformersFeed(provider, {
          page: fetchPage,
          perPage: fetchPerPage,
          name: filters?.name,
          gender: filters?.gender,
          sort,
          direction,
          favoritesOnly: filters?.favoritesOnly === true,
          studioId: decodedStudio?.externalId,
        }),
      ),
    );
    const [results, localOutcome] = await Promise.all([
      catalogResults,
      Promise.allSettled(
        stash && !trimmedStudioId && sort !== 'POPULARITY'
          ? [browseStash(fetchPage, fetchPerPage)]
          : [],
      ),
    ]);
    const local =
      localOutcome[0]?.status === 'fulfilled' ? localOutcome[0].value : null;
    if (localOutcome[0]?.status === 'rejected')
      this.logger.warn(
        'Failed to query Stash performers for the combined feed.',
      );

    const successful: Array<{
      provider: ConfiguredCatalogProvider;
      result: StashdbPerformersFeedResult;
    }> = [];
    let primaryError: unknown = null;
    let firstError: unknown = null;

    results.forEach((outcome, index) => {
      const provider = eligibleProviders[index];
      if (outcome.status === 'fulfilled') {
        successful.push({ provider, result: outcome.value });
        return;
      }
      if (!firstError) firstError = outcome.reason;
      if (provider.providerKey === primary.providerKey) {
        primaryError = outcome.reason;
      }
      this.logger.warn(
        `Failed to query performers feed from ${provider.providerKey}: ${
          outcome.reason instanceof Error
            ? outcome.reason.message
            : 'unknown error'
        }`,
      );
    });

    if (successful.length === 0 && !local) {
      throw primaryError ?? firstError;
    }

    const sourced: SourcedPerformer[] = [];
    let rawTotalSum = 0;
    let rawReturnedCount = 0;
    for (const entry of successful) {
      rawTotalSum += entry.result.total;
      rawReturnedCount += entry.result.performers.length;
      entry.result.performers.forEach((performer, index) => {
        sourced.push({
          rawId: performer.id,
          name: performer.name,
          aliases: performer.aliases,
          gender: performer.gender,
          birthDate: performer.birthDate,
          sceneCount: performer.sceneCount,
          isFavorite: performer.isFavorite,
          imageUrl: performer.imageUrl,
          source: entry.provider.providerKey,
          sequenceIndex: index,
        });
      });
    }
    if (local) {
      rawTotalSum += local.total;
      rawReturnedCount += local.items.length;
      local.items.forEach((performer, index) => {
        sourced.push({
          rawId: performer.id.slice(6),
          name: performer.name,
          gender: performer.gender,
          sceneCount: performer.sceneCount,
          isFavorite: performer.isFavorite,
          imageUrl: performer.imageUrl,
          source: 'STASH',
          sequenceIndex: index,
          viewUrl: performer.viewUrl,
        });
      });
    }

    const deduped = deduplicatePerformers(sourced);
    const removedDuplicates = Math.max(0, rawReturnedCount - deduped.length);
    const sorted = this.sortDedupedPerformers(deduped, sort, direction);

    const sliceStart = fetchPage === 1 ? (page - 1) * perPage : 0;
    const pageWinners = sorted.slice(sliceStart, sliceStart + perPage);
    const total = Math.max(deduped.length, rawTotalSum - removedDuplicates);

    return {
      total,
      page,
      perPage,
      hasMore: page * perPage < total,
      items: pageWinners.map((entry) => ({
        id:
          entry.performer.source === 'STASH'
            ? `stash:${entry.performer.rawId}`
            : encodeCatalogEntityId(
                entry.performer.source,
                entry.performer.rawId,
                primary.providerKey,
              ),
        name: entry.performer.name,
        gender: entry.performer.gender,
        sceneCount: entry.performer.sceneCount,
        isFavorite: entry.performer.isFavorite,
        imageUrl: entry.performer.imageUrl,
        cardImageUrl:
          entry.performer.source === 'TPDB'
            ? entry.performer.imageUrl
            : withStashImageSize(entry.performer.imageUrl, 300),
        source: entry.performer.source,
        sources: entry.sources,
        ...(entry.performer.viewUrl
          ? { viewUrl: entry.performer.viewUrl }
          : {}),
      })),
    };
  }

  async searchNetworkPerformers(name?: string, studioId?: string) {
    const query = name?.trim();
    const selection = studioId?.trim();
    if (!query || !selection || !hasStudioNetworks([selection])) return [];

    const primary =
      await this.catalogProviderService.getConfiguredCatalogProvider();
    const innerSelection = selection.slice('network:'.length);
    const decoded = decodeCatalogEntityId(innerSelection, primary.providerKey);
    if (decoded.provider === 'TPDB') {
      return [];
    }
    const targetProvider =
      decoded.provider === primary.providerKey
        ? primary
        : await this.catalogProviderService.getCatalogProviderByKey(
            decoded.provider,
          );
    const results = await this.stashdbAdapter.searchPerformersInStudioNetwork(
      query,
      `network:${decoded.externalId}`,
      { baseUrl: targetProvider.baseUrl, apiKey: targetProvider.apiKey },
    );
    return results.map((performer) => ({
      ...performer,
      id: encodeCatalogEntityId(
        targetProvider.providerKey,
        performer.id,
        primary.providerKey,
      ),
    }));
  }

  async getPerformerById(performerId: string): Promise<PerformerDetailsDto> {
    const normalizedInput = performerId.trim();
    if (!normalizedInput) {
      throw new BadRequestException('Performer id is required.');
    }

    const primary =
      await this.catalogProviderService.getConfiguredCatalogProvider();
    const decoded = decodeCatalogEntityId(normalizedInput, primary.providerKey);
    const targetProvider =
      decoded.provider === primary.providerKey
        ? primary
        : await this.catalogProviderService.getCatalogProviderByKey(
            decoded.provider,
          );
    const externalId = decoded.externalId.trim();
    if (!externalId) {
      throw new BadRequestException('Performer id is required.');
    }

    const performer = await this.fetchPerformerDetailsFromProvider(
      targetProvider,
      externalId,
    );

    return {
      ...performer,
      id: encodeCatalogEntityId(
        targetProvider.providerKey,
        performer.id,
        primary.providerKey,
      ),
      source: targetProvider.providerKey,
      sources: [targetProvider.providerKey],
    };
  }

  async getPerformerScenes(
    performerId: string,
    page = PerformersService.DEFAULT_PAGE,
    perPage = PerformersService.DEFAULT_SCENES_PER_PAGE,
    filters?: {
      studioIds?: string[];
      tagIds?: string[];
      sort?: PerformerScenesSort;
      direction?: PerformerScenesSortDirection;
      onlyFavoriteStudios?: boolean;
      source?: DiscoverySourceFilter;
    },
  ): Promise<DiscoverResponseDto> {
    const normalizedInput = performerId.trim();
    if (!normalizedInput) {
      throw new BadRequestException('Performer id is required.');
    }

    const primary =
      await this.catalogProviderService.getConfiguredCatalogProvider();
    const decoded = decodeCatalogEntityId(normalizedInput, primary.providerKey);
    const externalId = decoded.externalId.trim();
    if (!externalId) {
      throw new BadRequestException('Performer id is required.');
    }

    const targetProvider =
      decoded.provider === primary.providerKey
        ? primary
        : await this.catalogProviderService.getCatalogProviderByKey(
            decoded.provider,
          );
    const allConfigured = this.catalogProviderService
      .getConfiguredCatalogProviders
      ? await this.catalogProviderService.getConfiguredCatalogProviders()
      : [targetProvider];
    const configuredProviders =
      allConfigured.length > 0 ? allConfigured : [targetProvider];
    const normalizedStudioIds = this.normalizeIds(filters?.studioIds ?? []);
    const normalizedTagIds = this.normalizeIds(filters?.tagIds ?? []);
    const sort = filters?.sort ?? 'DATE';
    const direction =
      filters?.direction ?? PerformersService.DEFAULT_SCENES_SORT_DIRECTION;
    const source = filters?.source;
    const browseLocal = source === 'STASH' || source === 'ALL';

    const shouldUseSingleProviderFastPath =
      configuredProviders.length <= 1 &&
      (!source || source === targetProvider.providerKey);

    if (shouldUseSingleProviderFastPath) {
      return this.getSingleProviderPerformerScenes(
        targetProvider,
        externalId,
        primary.providerKey,
        page,
        perPage,
        {
          studioIds: normalizedStudioIds,
          tagIds: normalizedTagIds,
          sort,
          direction,
          onlyFavoriteStudios: filters?.onlyFavoriteStudios === true,
        },
      );
    }

    const basePerformer = await this.fetchPerformerDetailsFromProvider(
      targetProvider,
      externalId,
    );

    const providerTargets =
      source === 'STASH'
        ? []
        : catalogSourceFilter(source)
          ? configuredProviders.filter((p) => p.providerKey === source)
          : configuredProviders;

    const matchedProviderPerformers = await Promise.all(
      providerTargets.map(async (provider) => {
        if (provider.providerKey === targetProvider.providerKey) {
          return { provider, matchedId: externalId };
        }
        const matchedId = await this.findMatchingPerformerIdOnProvider(
          provider,
          basePerformer,
        );
        return matchedId ? { provider, matchedId } : null;
      }),
    );

    const activeTargets = matchedProviderPerformers.filter(
      (entry): entry is { provider: ConfiguredCatalogProvider; matchedId: string } =>
        entry !== null,
    );

    if (browseLocal && this.scenesService) {
      const performerIds = activeTargets.map(({ provider, matchedId }) =>
        encodeCatalogEntityId(
          provider.providerKey,
          matchedId,
          primary.providerKey,
        ),
      );
      const localId = await this.findStashPerformerId(
        basePerformer,
        source === 'STASH',
      );
      if (localId) performerIds.push(`stash:${localId}`);
      if (!performerIds.length)
        return { total: 0, page, perPage, hasMore: false, items: [] };
      return this.scenesService.getScenesFeed(
        page,
        perPage,
        sort,
        direction,
        normalizedTagIds,
        'OR',
        filters?.onlyFavoriteStudios ? 'STUDIO' : undefined,
        normalizedStudioIds,
        performerIds,
        'OR',
        source,
      );
    }

    if (activeTargets.length === 0) {
      return { total: 0, page, perPage, hasMore: false, items: [] };
    }

    if (activeTargets.length === 1) {
      return this.getSingleProviderPerformerScenes(
        activeTargets[0].provider,
        activeTargets[0].matchedId,
        primary.providerKey,
        page,
        perPage,
        {
          studioIds: normalizedStudioIds,
          tagIds: normalizedTagIds,
          sort,
          direction,
          onlyFavoriteStudios: filters?.onlyFavoriteStudios === true,
        },
      );
    }

    const fetchWindow = Math.min(
      Math.max(page * perPage + perPage, 48),
      PerformersService.MAX_MULTI_PROVIDER_WINDOW,
    );
    const fetchPage =
      page * perPage <= PerformersService.MAX_MULTI_PROVIDER_WINDOW ? 1 : page;
    const fetchPerPage = fetchPage === 1 ? fetchWindow : perPage;

    const settledScenes = await Promise.allSettled(
      activeTargets.map(({ provider, matchedId }) =>
        this.fetchProviderPerformerScenes(
          provider,
          matchedId,
          primary.providerKey,
          fetchPage,
          fetchPerPage,
          {
            studioIds: normalizedStudioIds,
            tagIds: normalizedTagIds,
            sort,
            direction,
            onlyFavoriteStudios: filters?.onlyFavoriteStudios === true,
          },
        ),
      ),
    );

    const sourced: SourcedPerformerScene[] = [];
    let rawTotalSum = 0;
    let rawReturnedCount = 0;

    settledScenes.forEach((outcome, index) => {
      if (outcome.status !== 'fulfilled') {
        return;
      }
      const { provider } = activeTargets[index];
      rawTotalSum += outcome.value.total;
      rawReturnedCount += outcome.value.scenes.length;
      outcome.value.scenes.forEach((scene, seq) => {
        sourced.push({
          rawId: scene.id,
          title: scene.title,
          details: scene.details,
          imageUrl: scene.imageUrl,
          studioId: scene.studioId,
          studioName: scene.studioName,
          studioImageUrl: scene.studioImageUrl,
          date: scene.date,
          releaseDate: scene.releaseDate,
          productionDate: scene.productionDate,
          duration: scene.duration,
          source: provider.providerKey,
          sourceUrls: scene.sourceUrls,
          performerNames: scene.performerNames,
          sequenceIndex: seq,
        });
      });
    });

    const refs = sourced
      .map((item) => buildCatalogSceneRef(item.source, item.rawId))
      .filter((ref): ref is string => !!ref);
    const { crossRefGroups, stashOwnedRefs } =
      await this.loadLibrarySceneCrossRefs(refs);
    const deduped = deduplicateScenes(sourced, crossRefGroups);
    const removedDuplicates = Math.max(0, rawReturnedCount - deduped.length);
    const sorted = this.sortDedupedScenes(deduped, sort, direction);
    const sliceStart = fetchPage === 1 ? (page - 1) * perPage : 0;
    const pageWinners = sorted.slice(sliceStart, sliceStart + perPage);

    const stashdbRawIds = pageWinners
      .filter((entry) => entry.scene.source === 'STASHDB')
      .map((entry) => entry.scene.rawId);
    const stashdbStatuses =
      stashdbRawIds.length > 0
        ? await this.sceneStatusService.resolveForScenes(stashdbRawIds)
        : new Map<string, SceneStatusDto>();
    const total = Math.max(deduped.length, rawTotalSum - removedDuplicates);

    return {
      total,
      page,
      perPage,
      hasMore: page * perPage < total,
      items: pageWinners.map((entry) => {
        const anyOwned = entry.matchedRefs.some((ref) => {
          const key = buildCatalogSceneRef(ref.provider, ref.rawId);
          return key ? stashOwnedRefs.has(key) : false;
        });
        let status: SceneStatusDto =
          entry.scene.source === 'STASHDB'
            ? (stashdbStatuses.get(entry.scene.rawId) ?? {
                state: 'NOT_REQUESTED',
              })
            : anyOwned
              ? { state: 'AVAILABLE' }
              : { state: 'NOT_REQUESTED' };
        if (anyOwned && status.state === 'NOT_REQUESTED') {
          status = { state: 'AVAILABLE' };
        }
        return {
          id: encodeCatalogEntityId(
            entry.scene.source,
            entry.scene.rawId,
            primary.providerKey,
          ),
          title: entry.scene.title,
          description: entry.scene.details,
          imageUrl: entry.scene.imageUrl,
          cardImageUrl:
            entry.scene.source === 'TPDB'
              ? entry.scene.imageUrl
              : withStashImageSize(entry.scene.imageUrl, 600),
          studioId: entry.scene.studioId
            ? encodeCatalogEntityId(
                entry.scene.source,
                entry.scene.studioId,
                primary.providerKey,
              )
            : null,
          studio: entry.scene.studioName,
          studioImageUrl: entry.scene.studioImageUrl,
          releaseDate:
            entry.scene.releaseDate ??
            entry.scene.productionDate ??
            entry.scene.date,
          duration: entry.scene.duration,
          type: 'SCENE',
          source: entry.scene.source,
          sources: entry.sources,
          status,
        };
      }),
    };
  }

  private async findStashPerformerId(
    reference: StashdbPerformerDetails,
    required: boolean,
  ) {
    if (!this.stashAdapter) return null;
    try {
      const stash = await this.catalogProviderService.getStashSource();
      if (!stash) return null;
      const names = new Set(
        [reference.name, ...reference.aliases].map(normalizeComparableText),
      );
      const result = await this.stashAdapter.browsePerformers(stash, {
        page: 1,
        perPage: 25,
        name: reference.name,
      });
      const matches = result.performers.filter(
        (performer) =>
          names.has(normalizeComparableText(performer.name)) &&
          (!reference.birthDate ||
            !performer.birthDate ||
            reference.birthDate === performer.birthDate) &&
          (!reference.gender ||
            reference.gender === 'UNKNOWN' ||
            !performer.gender ||
            reference.gender === performer.gender),
      );
      return matches.length === 1 ? matches[0].id : null;
    } catch (error) {
      if (required) throw error;
      this.logger.warn('Could not look up the performer in Stash.');
      return null;
    }
  }

  async searchStudios(
    query?: string,
    source?: DiscoverySourceFilter,
  ): Promise<PerformerStudioOptionDto[]> {
    const normalizedQuery = query?.trim() ?? '';
    if (!normalizedQuery) {
      return [];
    }

    const localOptions = async (): Promise<PerformerStudioOptionDto[]> => {
      const config =
        this.stashAdapter &&
        (await this.catalogProviderService.getStashSource());
      if (!config || !this.stashAdapter) return [];
      const studios = await this.stashAdapter.searchStudios(
        normalizedQuery,
        config,
      );
      const label = (name: string) =>
        source === 'ALL' ? `${name} (Stash)` : name;
      return studios.map(({ id, name, childStudios }) => ({
        id: `stash:${id}`,
        name: label(name),
        childStudios: childStudios.map((child) => ({
          id: `stash:${child.id}`,
          name: label(child.name),
        })),
      }));
    };
    if (source === 'STASH') return localOptions();

    const { primary, providers } = await this.resolveTargetProviders(
      catalogSourceFilter(source),
    );
    const settled = await Promise.allSettled([
      ...providers.map(async (provider) => {
        const config = { baseUrl: provider.baseUrl, apiKey: provider.apiKey };
        const options =
          provider.providerKey === 'TPDB'
            ? this.tpdbAdapter
              ? await this.tpdbAdapter.searchStudios(normalizedQuery, config)
              : []
            : await this.stashdbAdapter.searchStudios(normalizedQuery, config);

        return options.map((option) => ({
          id: encodeCatalogEntityId(
            provider.providerKey,
            option.id,
            primary.providerKey,
          ),
          name:
            providers.length > 1 && provider.providerKey !== primary.providerKey
              ? `${option.name} (${provider.label})`
              : option.name,
          childStudios: option.childStudios.map((child) => ({
            id: encodeCatalogEntityId(
              provider.providerKey,
              child.id,
              primary.providerKey,
            ),
            name:
              providers.length > 1 &&
              provider.providerKey !== primary.providerKey
                ? `${child.name} (${provider.label})`
                : child.name,
          })),
        }));
      }),
      ...(source === 'ALL' ? [localOptions()] : []),
    ]);

    const merged: PerformerStudioOptionDto[] = [];
    for (const outcome of settled) {
      if (outcome.status === 'fulfilled') {
        merged.push(...outcome.value);
      }
    }

    if (merged.length === 0 && settled[0]?.status === 'rejected') {
      throw settled[0].reason;
    }

    return merged;
  }

  async favoritePerformer(
    performerId: string,
    favorite: boolean,
  ): Promise<{ favorited: boolean; alreadyFavorited: boolean }> {
    const normalizedInput = performerId.trim();
    if (!normalizedInput) {
      throw new BadRequestException('Performer id is required.');
    }

    const primary =
      await this.catalogProviderService.getConfiguredCatalogProvider();
    const decoded = decodeCatalogEntityId(normalizedInput, primary.providerKey);
    const targetProvider =
      decoded.provider === primary.providerKey
        ? primary
        : await this.catalogProviderService.getCatalogProviderByKey(
            decoded.provider,
          );
    const externalId = decoded.externalId.trim();
    if (!externalId) {
      throw new BadRequestException('Performer id is required.');
    }

    if (targetProvider.providerKey === 'TPDB') {
      if (favorite) {
        const existing = await this.prisma?.catalogFavorite?.findUnique?.({
          where: {
            provider_entityType_entityId: {
              provider: 'TPDB',
              entityType: 'PERFORMER',
              entityId: externalId,
            },
          },
        });
        await this.prisma?.catalogFavorite?.createMany?.({
          data: [
            {
              provider: 'TPDB',
              entityType: 'PERFORMER',
              entityId: externalId,
            },
          ],
          skipDuplicates: true,
        });
        return { favorited: true, alreadyFavorited: !!existing };
      }

      await this.prisma?.catalogFavorite?.deleteMany?.({
        where: {
          provider: 'TPDB',
          entityType: 'PERFORMER',
          entityId: externalId,
        },
      });
      return { favorited: false, alreadyFavorited: false };
    }

    return this.stashdbAdapter.favoritePerformer(externalId, favorite, {
      baseUrl: targetProvider.baseUrl,
      apiKey: targetProvider.apiKey,
    });
  }

  private async resolveTargetProviders(source?: CatalogProviderKey): Promise<{
    primary: ConfiguredCatalogProvider;
    providers: ConfiguredCatalogProvider[];
  }> {
    const primary =
      await this.catalogProviderService.getConfiguredCatalogProvider();

    if (source) {
      if (source === primary.providerKey) {
        return { primary, providers: [primary] };
      }
      const target =
        await this.catalogProviderService.getCatalogProviderByKey(source);
      return { primary, providers: [target] };
    }

    const allConfigured = this.catalogProviderService
      .getConfiguredCatalogProviders
      ? await this.catalogProviderService.getConfiguredCatalogProviders()
      : [primary];

    return {
      primary,
      providers: allConfigured.length > 0 ? allConfigured : [primary],
    };
  }

  private async fetchProviderPerformersFeed(
    provider: ConfiguredCatalogProvider,
    config: {
      page: number;
      perPage: number;
      name?: string;
      gender?: PerformerGender;
      sort: PerformerSort;
      direction: PerformerSortDirection;
      favoritesOnly: boolean;
      studioId?: string;
    },
  ): Promise<StashdbPerformersFeedResult> {
    if (provider.providerKey === 'TPDB') {
      if (!this.tpdbAdapter) {
        return { total: 0, performers: [] };
      }

      const favoriteRows =
        (await this.prisma?.catalogFavorite?.findMany?.({
          where: { provider: 'TPDB', entityType: 'PERFORMER' },
          select: { entityId: true },
        })) ?? [];
      const favoriteIds = new Set(favoriteRows.map((row) => row.entityId));

      if (config.favoritesOnly) {
        if (favoriteIds.size === 0) {
          return { total: 0, performers: [] };
        }
        const ids = [...favoriteIds];
        const details = await Promise.allSettled(
          ids
            .slice(
              (config.page - 1) * config.perPage,
              config.page * config.perPage,
            )
            .map((id) =>
              this.tpdbAdapter!.getPerformerById(id, {
                baseUrl: provider.baseUrl,
                apiKey: provider.apiKey,
              }),
            ),
        );
        const performers = details
          .filter(
            (r): r is PromiseFulfilledResult<StashdbPerformerDetails> =>
              r.status === 'fulfilled',
          )
          .map((r) => r.value)
          .filter((performer) => {
            if (
              config.name?.trim() &&
              !performer.name
                .toLowerCase()
                .includes(config.name.trim().toLowerCase())
            ) {
              return false;
            }
            if (config.gender && performer.gender !== config.gender) {
              return false;
            }
            return true;
          })
          .map((performer) => ({
            id: performer.id,
            name: performer.name,
            gender: performer.gender,
            sceneCount: 0,
            isFavorite: true,
            imageUrl: performer.imageUrl,
            aliases: performer.aliases,
            birthDate: performer.birthDate,
          }));
        return { total: performers.length, performers };
      }

      if (config.studioId) {
        return { total: 0, performers: [] };
      }

      const result = await this.tpdbAdapter.getPerformersFeed({
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        page: config.page,
        perPage: config.perPage,
        name: config.name,
        gender: config.gender,
        sort: config.sort,
        direction: config.direction,
      });
      return {
        total: result.total,
        performers: result.performers.map((performer) => ({
          ...performer,
          isFavorite: favoriteIds.has(performer.id),
        })),
      };
    }

    return this.stashdbAdapter.getPerformersFeed({
      baseUrl: provider.baseUrl,
      apiKey: provider.apiKey,
      page: config.page,
      perPage: config.perPage,
      name: config.name,
      gender: config.gender,
      sort: config.sort,
      direction: config.direction,
      favoritesOnly: config.favoritesOnly,
      studioId: config.studioId,
    });
  }

  private async fetchPerformerDetailsFromProvider(
    provider: ConfiguredCatalogProvider,
    externalId: string,
  ): Promise<StashdbPerformerDetails> {
    if (provider.providerKey === 'TPDB') {
      if (!this.tpdbAdapter) {
        throw new BadRequestException('ThePornDB adapter is unavailable.');
      }
      const [performer, favorite] = await Promise.all([
        this.tpdbAdapter.getPerformerById(externalId, {
          baseUrl: provider.baseUrl,
          apiKey: provider.apiKey,
        }),
        this.prisma?.catalogFavorite?.findUnique?.({
          where: {
            provider_entityType_entityId: {
              provider: 'TPDB',
              entityType: 'PERFORMER',
              entityId: externalId,
            },
          },
        }) ?? Promise.resolve(null),
      ]);
      return {
        ...performer,
        isFavorite: favorite !== null,
      };
    }

    return this.stashdbAdapter.getPerformerById(externalId, {
      baseUrl: provider.baseUrl,
      apiKey: provider.apiKey,
    });
  }

  private async findMatchingPerformerIdOnProvider(
    provider: ConfiguredCatalogProvider,
    reference: StashdbPerformerDetails,
  ): Promise<string | null> {
    try {
      const feed =
        provider.providerKey === 'TPDB'
          ? this.tpdbAdapter
            ? await this.tpdbAdapter.getPerformersFeed({
                baseUrl: provider.baseUrl,
                apiKey: provider.apiKey,
                page: 1,
                perPage: 10,
                name: reference.name,
              })
            : { total: 0, performers: [] }
          : await this.stashdbAdapter.getPerformersFeed({
              baseUrl: provider.baseUrl,
              apiKey: provider.apiKey,
              page: 1,
              perPage: 10,
              name: reference.name,
            });

      const targetName = normalizeComparableText(reference.name);
      const targetBirthDate = reference.birthDate?.slice(0, 10) ?? null;
      const targetGender =
        reference.gender && reference.gender !== 'UNKNOWN'
          ? reference.gender
          : null;

      const match = feed.performers.find((candidate) => {
        if (normalizeComparableText(candidate.name) !== targetName) {
          return false;
        }
        const candGender =
          candidate.gender && candidate.gender !== 'UNKNOWN'
            ? candidate.gender
            : null;
        if (targetGender && candGender && targetGender !== candGender) {
          return false;
        }
        const candBirthDate = candidate.birthDate?.slice(0, 10) ?? null;
        if (
          targetBirthDate &&
          candBirthDate &&
          targetBirthDate !== candBirthDate
        ) {
          return false;
        }
        return true;
      });

      return match?.id ?? null;
    } catch {
      return null;
    }
  }

  private async getSingleProviderPerformerScenes(
    provider: ConfiguredCatalogProvider,
    matchedId: string,
    primaryProviderKey: CatalogProviderKey,
    page: number,
    perPage: number,
    filters: {
      studioIds: string[];
      tagIds: string[];
      sort: PerformerScenesSort;
      direction: PerformerScenesSortDirection;
      onlyFavoriteStudios: boolean;
    },
  ): Promise<DiscoverResponseDto> {
    const scenes = await this.fetchProviderPerformerScenes(
      provider,
      matchedId,
      primaryProviderKey,
      page,
      perPage,
      filters,
    );

    const rawIds = scenes.scenes.map((scene) => scene.id);
    let statuses = new Map<string, SceneStatusDto>();
    let stashOwnedRefs = new Set<string>();

    if (isWhisparrRequestableProvider(provider.providerKey)) {
      statuses = await this.sceneStatusService.resolveForScenes(rawIds);
    } else {
      const refs = rawIds
        .map((rawId) => buildCatalogSceneRef(provider.providerKey, rawId))
        .filter((ref): ref is string => !!ref);
      ({ stashOwnedRefs } = await this.loadLibrarySceneCrossRefs(refs));
    }

    const hasMore = page * perPage < scenes.total;
    return {
      total: scenes.total,
      page,
      perPage,
      hasMore,
      items: scenes.scenes.map((scene) => {
        const ref = buildCatalogSceneRef(provider.providerKey, scene.id);
        const status: SceneStatusDto = isWhisparrRequestableProvider(
          provider.providerKey,
        )
          ? (statuses.get(scene.id) ?? { state: 'NOT_REQUESTED' })
          : ref && stashOwnedRefs.has(ref)
            ? { state: 'AVAILABLE' }
            : { state: 'NOT_REQUESTED' };
        return {
          id: encodeCatalogEntityId(
            provider.providerKey,
            scene.id,
            primaryProviderKey,
          ),
          title: scene.title,
          description: scene.details,
          imageUrl: scene.imageUrl,
          cardImageUrl:
            provider.providerKey === 'TPDB'
              ? scene.imageUrl
              : withStashImageSize(scene.imageUrl, 600),
          studioId: scene.studioId
            ? encodeCatalogEntityId(
                provider.providerKey,
                scene.studioId,
                primaryProviderKey,
              )
            : null,
          studio: scene.studioName,
          studioImageUrl: scene.studioImageUrl,
          releaseDate: scene.releaseDate ?? scene.productionDate ?? scene.date,
          duration: scene.duration,
          type: 'SCENE',
          source: provider.providerKey,
          sources: [provider.providerKey],
          status,
        };
      }),
    };
  }

  private async fetchProviderPerformerScenes(
    provider: ConfiguredCatalogProvider,
    matchedPerformerId: string,
    primaryProviderKey: CatalogProviderKey,
    page: number,
    perPage: number,
    filters: {
      studioIds: string[];
      tagIds: string[];
      sort: PerformerScenesSort;
      direction: PerformerScenesSortDirection;
      onlyFavoriteStudios: boolean;
    },
  ): Promise<StashdbTrendingScenesResult> {
    const studioIds = this.filterScopedIds(
      filters.studioIds,
      provider.providerKey,
      primaryProviderKey,
      true,
    );
    const tagIds = this.filterScopedIds(
      filters.tagIds,
      provider.providerKey,
      primaryProviderKey,
      false,
    );

    if (
      (filters.studioIds.length > 0 && studioIds.length === 0) ||
      (filters.tagIds.length > 0 && tagIds.length === 0)
    ) {
      return { total: 0, scenes: [] };
    }

    if (provider.providerKey === 'TPDB') {
      if (!this.tpdbAdapter) {
        return { total: 0, scenes: [] };
      }
      return this.tpdbAdapter.getScenesForPerformer({
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        performerId: matchedPerformerId,
        page,
        perPage,
        sort: filters.sort,
        direction: filters.direction,
        studioIds,
        tagIds,
      });
    }

    return this.stashdbAdapter.getScenesForPerformer({
      baseUrl: provider.baseUrl,
      apiKey: provider.apiKey,
      performerId: matchedPerformerId,
      page,
      perPage,
      sort: filters.sort,
      direction: filters.direction,
      studioIds,
      tagIds,
      onlyFavoriteStudios: filters.onlyFavoriteStudios,
    });
  }

  private filterScopedIds(
    ids: string[],
    targetProvider: CatalogProviderKey,
    primaryProvider: CatalogProviderKey,
    allowNetworkPrefix: boolean,
  ): string[] {
    const matching: string[] = [];
    for (const rawValue of ids) {
      const hasNet = allowNetworkPrefix && rawValue.startsWith('network:');
      const inner = hasNet ? rawValue.slice('network:'.length) : rawValue;
      const decoded = decodeCatalogEntityId(inner, primaryProvider);
      if (decoded.provider === targetProvider && decoded.externalId) {
        matching.push(
          hasNet && targetProvider !== 'TPDB'
            ? `network:${decoded.externalId}`
            : decoded.externalId,
        );
      }
    }
    return matching;
  }

  private async loadLibrarySceneCrossRefs(refs: string[]): Promise<{
    crossRefGroups: Map<string, string>;
    stashOwnedRefs: Set<string>;
  }> {
    if (refs.length === 0 || !this.prisma?.librarySceneIndex?.findMany) {
      return {
        crossRefGroups: new Map(),
        stashOwnedRefs: new Set(),
      };
    }

    const rows = await this.prisma.librarySceneIndex.findMany({
      where: {
        linkedCatalogRefs: {
          hasSome: refs,
        },
      },
      select: {
        linkedCatalogRefs: true,
      },
    });

    const stashOwnedRefs = new Set<string>();
    for (const row of rows) {
      for (const ref of row.linkedCatalogRefs) {
        stashOwnedRefs.add(ref);
      }
    }

    return {
      crossRefGroups: buildCrossRefGroupMap(rows),
      stashOwnedRefs,
    };
  }

  private sortDedupedPerformers(
    items: Array<{
      performer: SourcedPerformer;
      sources: DiscoverySource[];
      matchedRefs: CatalogEntityRef<DiscoverySource>[];
    }>,
    sort: PerformerSort,
    direction: PerformerSortDirection,
  ) {
    const dir = direction === 'DESC' ? -1 : 1;
    return [...items].sort((a, b) => {
      if (sort === 'SCENE_COUNT') {
        const cmp = a.performer.sceneCount - b.performer.sceneCount;
        if (cmp !== 0) return cmp * dir;
      } else if (sort === 'NAME') {
        const cmp = a.performer.name.localeCompare(b.performer.name);
        if (cmp !== 0) return cmp * dir;
      }
      if (a.performer.sequenceIndex !== b.performer.sequenceIndex) {
        return a.performer.sequenceIndex - b.performer.sequenceIndex;
      }
      return (
        sceneSourcePriority(a.performer.source) -
        sceneSourcePriority(b.performer.source)
      );
    });
  }

  private sortDedupedScenes(
    items: Array<{
      scene: SourcedPerformerScene;
      sources: CatalogProviderKey[];
      matchedRefs: CatalogEntityRef[];
    }>,
    sort: PerformerScenesSort,
    direction: PerformerScenesSortDirection,
  ) {
    const dir = direction === 'ASC' ? 1 : -1;
    return [...items].sort((a, b) => {
      if (sort === 'TITLE') {
        const cmp = a.scene.title.localeCompare(b.scene.title);
        if (cmp !== 0) return cmp * dir;
      } else {
        const aDate =
          a.scene.releaseDate ?? a.scene.productionDate ?? a.scene.date ?? '';
        const bDate =
          b.scene.releaseDate ?? b.scene.productionDate ?? b.scene.date ?? '';
        if (aDate !== bDate) {
          if (!aDate) return 1;
          if (!bDate) return -1;
          return aDate.localeCompare(bDate) * dir;
        }
      }
      if (a.scene.sequenceIndex !== b.scene.sequenceIndex) {
        return a.scene.sequenceIndex - b.scene.sequenceIndex;
      }
      return (
        CATALOG_PROVIDER_PRIORITY[a.scene.source] -
        CATALOG_PROVIDER_PRIORITY[b.scene.source]
      );
    });
  }

  private normalizeIds(ids: string[]): string[] {
    return [
      ...new Set(ids.map((id) => id.trim()).filter((id) => id.length > 0)),
    ];
  }
}
