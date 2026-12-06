import {
  BadRequestException,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { IntegrationStatus, IntegrationType } from '@prisma/client';
import { IntegrationsService } from '../integrations/integrations.service';
import { LibrarySceneQueryService } from '../library/library-scene-query.service';
import { LibrarySceneFeedItemDto } from '../library/dto/library-scenes-feed.dto';
import { integrationBrowserBaseUrl } from '../integrations/browser-url.util';
import { PrismaService } from '../prisma/prisma.service';
import {
  buildCrossRefGroupMap,
  buildSceneSourceRef,
  deduplicateScenes,
  linkedSceneSources,
  normalizeComparableText,
  sceneSourcePriority,
  type CatalogEntityRef,
  type DeduplicatableScene,
} from '../providers/catalog/catalog-dedup.util';
import {
  CatalogProviderService,
  ConfiguredCatalogProvider,
} from '../providers/catalog/catalog-provider.service';
import {
  WHISPARR_STASHDB_ONLY_REASON,
  buildCatalogSceneRef,
  catalogSourceFilter,
  decodeCatalogEntityId,
  encodeCatalogEntityId,
  isWhisparrRequestableProvider,
  type CatalogProviderKey,
  type DiscoverySource,
  type DiscoverySourceFilter,
} from '../providers/catalog/catalog-provider.util';
import { StashAdapter } from '../providers/stash/stash.adapter';
import {
  StashdbAdapter,
  StashdbScene,
  StashdbSceneDetails,
  StashdbTrendingScenesResult,
} from '../providers/stashdb/stashdb.adapter';
import { withStashImageSize } from '../providers/stashdb/stashdb-image-url.util';
import { TpdbAdapter } from '../providers/tpdb/tpdb.adapter';
import { TpdbTrendingService } from '../tpdb-trending/tpdb-trending.service';
import type { TpdbTrendingStatus } from '../tpdb-trending/tpdb-trending.types';
import { WhisparrAdapter } from '../providers/whisparr/whisparr.adapter';
import {
  SceneStatusDto,
  isSceneStatusRequestable,
} from '../scene-status/dto/scene-status.dto';
import { SceneStatusService } from '../scene-status/scene-status.service';
import {
  SceneDetailsDto,
  SceneStashAvailabilityDto,
  SceneWhisparrAvailabilityDto,
} from './dto/scene-details.dto';
import { SceneTagOptionDto } from './dto/scene-tag-option.dto';
import { ScenesFeedItemDto, ScenesFeedResponseDto } from './dto/scenes-feed.dto';
import {
  SceneFavoritesFilter,
  SceneFeedSort,
  SceneTagMatchMode,
  SortDirection,
} from './dto/scenes-query.dto';

interface SourcedScene extends DeduplicatableScene {
  sequenceIndex: number;
  localItem?: LibrarySceneFeedItemDto;
}

@Injectable()
export class ScenesService {
  private static readonly DEFAULT_PAGE = 1;
  private static readonly DEFAULT_PER_PAGE = 24;
  private static readonly MAX_MULTI_PROVIDER_WINDOW = 100;

  private readonly logger = new Logger(ScenesService.name);

  constructor(
    private readonly integrationsService: IntegrationsService,
    private readonly catalogProviderService: CatalogProviderService,
    private readonly stashdbAdapter: StashdbAdapter,
    private readonly sceneStatusService: SceneStatusService,
    private readonly stashAdapter: StashAdapter,
    private readonly whisparrAdapter: WhisparrAdapter,
    private readonly prisma: PrismaService,
    @Optional() private readonly tpdbAdapter?: TpdbAdapter,
    @Optional() private readonly libraryScenes?: LibrarySceneQueryService,
    @Optional() private readonly tpdbTrendingService?: TpdbTrendingService,
  ) {}

  async getScenesFeed(
    page = ScenesService.DEFAULT_PAGE,
    perPage = ScenesService.DEFAULT_PER_PAGE,
    sort: SceneFeedSort = 'TRENDING',
    direction: SortDirection = 'DESC',
    tagIds: string[] = [],
    tagMode: SceneTagMatchMode = 'OR',
    favorites?: SceneFavoritesFilter,
    studioIds: string[] = [],
    performerIds: string[] = [],
    performerMode: SceneTagMatchMode = 'OR',
    source?: DiscoverySourceFilter,
    studioIdentity?: { name: string; parentName?: string },
  ): Promise<ScenesFeedResponseDto> {
    if (source === 'STASH' && sort === 'POPULARITY') {
      throw new BadRequestException(
        'Select StashDB or FansDB to sort scenes by popularity.',
      );
    }

    const localFeed = async (targetPage: number, targetPerPage: number) => {
      if (!this.libraryScenes) return null;
      const localIds = (ids: string[]) =>
        ids
          .filter((id) => id.startsWith('stash:'))
          .map((id) => id.slice('stash:'.length));
      const localTagIds = localIds(tagIds);
      let localStudioIds = studioIds.flatMap((id) =>
        id.startsWith('network:stash:')
          ? [`network:${id.slice('network:stash:'.length)}`]
          : localIds([id]),
      );
      if (studioIdentity && studioIds.length === 1 && !localStudioIds.length) {
        const stash = await this.catalogProviderService.getStashSource();
        if (stash) {
          const studios = await this.stashAdapter.browseStudios(stash, {
            page: 1,
            perPage: 25,
            name: studioIdentity.name,
          });
          const match = this.findStudioMatch(studios.studios, studioIdentity);
          if (match)
            localStudioIds = [
              studioIds[0].startsWith('network:')
                ? `network:${match.id}`
                : match.id,
            ];
        }
      }
      const localPerformerIds = localIds(performerIds);
      if (
        (tagIds.length &&
          (!localTagIds.length ||
            (tagMode === 'AND' && localTagIds.length !== tagIds.length))) ||
        (studioIds.length && !localStudioIds.length) ||
        (performerIds.length &&
          (!localPerformerIds.length ||
            (performerMode === 'AND' &&
              localPerformerIds.length !== performerIds.length)))
      ) {
        return null;
      }
      return this.libraryScenes.getScenesFeed(targetPage, targetPerPage, {
        sort:
          sort === 'DATE' || sort === 'TRENDING' || sort === 'POPULARITY'
            ? 'RELEASE_DATE'
            : sort,
        direction,
        tagIds: localTagIds,
        tagMode,
        studioIds: localStudioIds,
        performerIds: localPerformerIds,
        performerMode,
        favoriteMatch: favorites,
      });
    };

    if (source === 'STASH') {
      const local = await localFeed(page, perPage);
      return {
        total: local?.total ?? 0,
        page,
        perPage,
        hasMore: local?.hasMore ?? false,
        items: local?.items.map((item) => this.toLocalScene(item)) ?? [],
      };
    }

    const { primary, providers } = await this.resolveTargetProviders(
      catalogSourceFilter(source),
    );
    const includeStash = source === 'ALL' && !!this.libraryScenes;
    if (sort === 'POPULARITY') {
      if (providers.length !== 1 || includeStash) {
        throw new BadRequestException(
          'Select StashDB or FansDB to sort scenes by popularity.',
        );
      }
      if (providers[0].providerKey === 'TPDB') {
        throw new BadRequestException(
          'ThePornDB does not support sorting scenes by popularity.',
        );
      }
    }

    const normalizedTagIds = this.normalizeIds(tagIds);
    const normalizedStudioIds = this.normalizeIds(studioIds);
    const normalizedPerformerIds = this.normalizeIds(performerIds);
    const resolveStudioIds = async (provider: ConfiguredCatalogProvider) => {
      if (!studioIdentity || normalizedStudioIds.length !== 1)
        return normalizedStudioIds;
      if (
        !this.partitionStudioIdsForProvider(
          normalizedStudioIds,
          provider.providerKey,
          primary.providerKey,
        ).excludedByOtherProvider
      ) {
        return normalizedStudioIds;
      }
      const query = {
        ...provider,
        page: 1,
        perPage: 25,
        name: studioIdentity.name,
      };
      const result = await (provider.providerKey === 'TPDB'
        ? this.tpdbAdapter?.getStudiosFeed(query)
        : this.stashdbAdapter.getStudiosFeed(query));
      const match = this.findStudioMatch(result?.studios ?? [], studioIdentity);
      if (!match) return normalizedStudioIds;
      const id = encodeCatalogEntityId(
        provider.providerKey,
        match.id,
        primary.providerKey,
      );
      return [
        normalizedStudioIds[0].startsWith('network:') ? `network:${id}` : id,
      ];
    };

    if (providers.length === 1 && !includeStash) {
      return this.getSingleProviderScenesFeed(
        providers[0],
        primary.providerKey,
        {
          page,
          perPage,
          sort,
          direction,
          tagIds: normalizedTagIds,
          tagMode,
          favorites,
          studioIds: await resolveStudioIds(providers[0]),
          performerIds: normalizedPerformerIds,
          performerMode,
        },
      );
    }

    const fetchWindow = Math.min(
      Math.max(page * perPage + perPage, 48),
      ScenesService.MAX_MULTI_PROVIDER_WINDOW,
    );
    const fetchPage = page * perPage <= ScenesService.MAX_MULTI_PROVIDER_WINDOW ? 1 : page;
    const fetchPerPage =
      fetchPage === 1 ? fetchWindow : perPage;

    const catalogResults = Promise.allSettled(
      providers.map(async (provider) =>
        this.fetchProviderScenesFeed(provider, primary.providerKey, {
          page: fetchPage,
          perPage: fetchPerPage,
          sort,
          direction,
          tagIds: normalizedTagIds,
          tagMode,
          favorites,
          studioIds: await resolveStudioIds(provider),
          performerIds: normalizedPerformerIds,
          performerMode,
        }),
      ),
    );
    const [results, localOutcome] = await Promise.all([
      catalogResults,
      Promise.allSettled(
        includeStash ? [localFeed(fetchPage, fetchPerPage)] : [],
      ),
    ]);
    const local =
      localOutcome[0]?.status === 'fulfilled' ? localOutcome[0].value : null;
    if (localOutcome[0]?.status === 'rejected')
      this.logger.warn('Failed to query Stash scenes for the combined feed.');

    const successful: Array<{
      provider: ConfiguredCatalogProvider;
      result: StashdbTrendingScenesResult;
    }> = [];
    let primaryError: unknown = null;
    let firstError: unknown = null;

    results.forEach((outcome, index) => {
      const provider = providers[index];
      if (outcome.status === 'fulfilled') {
        successful.push({ provider, result: outcome.value });
        return;
      }
      if (!firstError) {
        firstError = outcome.reason;
      }
      if (provider.providerKey === primary.providerKey) {
        primaryError = outcome.reason;
      }
      this.logger.warn(
        `Failed to query scenes feed from ${provider.providerKey}: ${
          outcome.reason instanceof Error
            ? outcome.reason.message
            : 'unknown error'
        }`,
      );
    });

    if (successful.length === 0 && !local) {
      throw primaryError ?? firstError;
    }

    const sourcedItems: SourcedScene[] = [];
    let rawTotalSum = 0;
    let rawReturnedCount = 0;
    for (const entry of successful) {
      rawTotalSum += entry.result.total;
      rawReturnedCount += entry.result.scenes.length;
      entry.result.scenes.forEach((scene, index) => {
        sourcedItems.push({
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
          source: entry.provider.providerKey,
          sourceUrls: scene.sourceUrls,
          performerNames: scene.performerNames,
          sequenceIndex: index,
        });
      });
    }
    if (local) {
      rawTotalSum += local.total;
      rawReturnedCount += local.items.length;
      local.items.forEach((item, index) =>
        sourcedItems.push({
          rawId: item.id,
          title: item.title,
          details: item.description,
          imageUrl: item.imageUrl,
          studioId: item.studioId,
          studioName: item.studio,
          studioImageUrl: item.studioImageUrl,
          date: item.releaseDate,
          releaseDate: item.releaseDate,
          productionDate: null,
          duration: item.duration,
          source: 'STASH',
          sequenceIndex: index,
          localItem: item,
        }),
      );
    }

    const allSourceRefs = sourcedItems
      .map((item) => buildSceneSourceRef(item.source, item.rawId))
      .filter((ref): ref is string => !!ref);
    const { crossRefGroups, stashOwnedRefs, membership } =
      await this.loadLibrarySceneCrossRefs(allSourceRefs);

    const deduped = deduplicateScenes(sourcedItems, crossRefGroups);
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

    const total = Math.max(
      deduped.length,
      rawTotalSum - removedDuplicates,
    );

    return {
      total,
      page,
      perPage,
      hasMore: page * perPage < total,
      items: pageWinners.map((entry) =>
        this.toFeedDtoFromWinner(
          entry.scene,
          [
            ...new Set([
              ...entry.sources,
              ...entry.matchedRefs.flatMap(
                ({ provider, rawId }) =>
                  membership.get(buildSceneSourceRef(provider, rawId) ?? '') ??
                  [],
              ),
            ]),
          ],
          entry.matchedRefs,
          primary.providerKey,
          stashdbStatuses,
          stashOwnedRefs,
        ),
      ),
    };
  }

  private findStudioMatch<
    T extends { name: string; parentStudio: { name: string } | null },
  >(
    candidates: T[],
    studio: { name: string; parentName?: string },
  ): T | undefined {
    const name = normalizeComparableText(studio.name);
    const parent = normalizeComparableText(studio.parentName);
    const matches = candidates.filter(
      (candidate) =>
        normalizeComparableText(candidate.name) === name &&
        normalizeComparableText(candidate.parentStudio?.name) === parent,
    );
    return matches.length === 1 ? matches[0] : undefined;
  }

  async searchSceneTags(
    query?: string,
    source?: DiscoverySourceFilter,
  ): Promise<SceneTagOptionDto[]> {
    const normalizedQuery = query?.trim() ?? '';
    if (!normalizedQuery) {
      return [];
    }

    const localOptions = async (): Promise<SceneTagOptionDto[]> => {
      const config = await this.catalogProviderService.getStashSource();
      if (!config) return [];
      const tags = await this.stashAdapter.searchTags(normalizedQuery, config);
      return tags.map(({ id, name }) => ({
        id: `stash:${id}`,
        name: source === 'ALL' ? `${name} (Stash)` : name,
        description: null,
        aliases: [],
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
              ? await this.tpdbAdapter.searchTags({
                  ...config,
                  query: normalizedQuery,
                })
              : []
            : await this.stashdbAdapter.searchTags({
                ...config,
                query: normalizedQuery,
              });

        return options.map((option) => ({
          ...option,
          id: encodeCatalogEntityId(
            provider.providerKey,
            option.id,
            primary.providerKey,
          ),
          name:
            providers.length > 1 && provider.providerKey !== primary.providerKey
              ? `${option.name} (${provider.label})`
              : option.name,
        }));
      }),
      ...(source === 'ALL' ? [localOptions()] : []),
    ]);

    const merged: SceneTagOptionDto[] = [];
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

  async getSceneById(stashId: string): Promise<SceneDetailsDto> {
    const trimmedInput = stashId.trim();
    if (!trimmedInput) {
      throw new BadRequestException('Scene stashId is required.');
    }

    const primary =
      await this.catalogProviderService.getConfiguredCatalogProvider();
    const decoded = decodeCatalogEntityId(trimmedInput, primary.providerKey);
    const targetProvider =
      decoded.provider === primary.providerKey
        ? primary
        : await this.catalogProviderService.getCatalogProviderByKey(
            decoded.provider,
          );
    const externalId = decoded.externalId.trim();
    if (!externalId) {
      throw new BadRequestException('Scene stashId is required.');
    }

    const scene: StashdbSceneDetails =
      targetProvider.providerKey === 'TPDB'
        ? await this.loadTpdbScene(externalId, targetProvider)
        : await this.stashdbAdapter.getSceneById(externalId, {
            baseUrl: targetProvider.baseUrl,
            apiKey: targetProvider.apiKey,
          });

    const whisparrRequestable = isWhisparrRequestableProvider(
      targetProvider.providerKey,
    );
    const stash = await this.resolveStashAvailability(
      scene.id,
      targetProvider.providerKey,
    );

    const [status, studioFavorite, networkFavorite, whisparr] =
      await Promise.all([
        whisparrRequestable
          ? this.sceneStatusService.resolveForScene(scene.id)
          : Promise.resolve<SceneStatusDto>(
              stash?.exists ? { state: 'AVAILABLE' } : { state: 'NOT_REQUESTED' },
            ),
        targetProvider.providerKey === 'TPDB' && scene.studioId
          ? this.prisma.catalogFavorite?.findUnique?.({
              where: {
                provider_entityType_entityId: {
                  provider: 'TPDB',
                  entityType: 'STUDIO',
                  entityId: scene.studioId,
                },
              },
            }) ?? Promise.resolve(null)
          : Promise.resolve(null),
        targetProvider.providerKey !== 'TPDB' && scene.studioId
          ? this.prisma.studioNetworkFavorite.findUnique({
              where: {
                provider_studioId: {
                  provider: targetProvider.providerKey,
                  studioId: scene.studioId,
                },
              },
            })
          : Promise.resolve(null),
        whisparrRequestable
          ? this.resolveWhisparrAvailability(scene.id)
          : Promise.resolve(null),
      ]);

    return {
      id: encodeCatalogEntityId(
        targetProvider.providerKey,
        scene.id,
        primary.providerKey,
      ),
      title: scene.title,
      description: scene.details,
      imageUrl: scene.imageUrl,
      images: scene.images,
      studioId: scene.studioId
        ? encodeCatalogEntityId(
            targetProvider.providerKey,
            scene.studioId,
            primary.providerKey,
          )
        : null,
      studioIsFavorite:
        targetProvider.providerKey === 'TPDB'
          ? studioFavorite !== null
          : scene.studioIsFavorite,
      studioIsNetworkFavorite: networkFavorite !== null,
      studioCanFavoriteNetwork:
        targetProvider.providerKey === 'TPDB'
          ? false
          : scene.studioCanFavoriteNetwork,
      studio: scene.studioName,
      studioImageUrl: scene.studioImageUrl,
      studioUrl: this.resolveStudioUrl(scene.sourceUrls),
      releaseDate: scene.releaseDate,
      duration: scene.duration,
      tags: scene.tags.map((tag) => ({
        ...tag,
        id: encodeCatalogEntityId(
          targetProvider.providerKey,
          tag.id,
          primary.providerKey,
        ),
      })),
      performers: scene.performers.map((performer) => ({
        ...performer,
        id: encodeCatalogEntityId(
          targetProvider.providerKey,
          performer.id,
          primary.providerKey,
        ),
        cardImageUrl:
          targetProvider.providerKey === 'TPDB'
            ? performer.imageUrl
            : withStashImageSize(performer.imageUrl, 300),
      })),
      sourceUrls: scene.sourceUrls,
      source: targetProvider.providerKey,
      sources: [targetProvider.providerKey],
      status,
      stash,
      whisparr,
      whisparrRequestable,
      whisparrUnavailableReason: whisparrRequestable
        ? null
        : WHISPARR_STASHDB_ONLY_REASON,
    };
  }

  async favoriteStudio(
    studioId: string,
    favorite: boolean,
  ): Promise<{ favorited: boolean; alreadyFavorited: boolean }> {
    const normalizedInput = studioId.trim();
    if (!normalizedInput) {
      throw new BadRequestException('Studio id is required.');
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
      throw new BadRequestException('Studio id is required.');
    }

    if (targetProvider.providerKey === 'TPDB') {
      if (favorite) {
        const existing = await this.prisma.catalogFavorite?.findUnique?.({
          where: {
            provider_entityType_entityId: {
              provider: 'TPDB',
              entityType: 'STUDIO',
              entityId: externalId,
            },
          },
        });
        await this.prisma.catalogFavorite?.createMany?.({
          data: [
            {
              provider: 'TPDB',
              entityType: 'STUDIO',
              entityId: externalId,
            },
          ],
          skipDuplicates: true,
        });
        return { favorited: true, alreadyFavorited: existing !== null };
      }

      await this.prisma.catalogFavorite?.deleteMany?.({
        where: {
          provider: 'TPDB',
          entityType: 'STUDIO',
          entityId: externalId,
        },
      });
      return { favorited: false, alreadyFavorited: false };
    }

    return this.stashdbAdapter.favoriteStudio(externalId, favorite, {
      baseUrl: targetProvider.baseUrl,
      apiKey: targetProvider.apiKey,
    });
  }

  private async getSingleProviderScenesFeed(
    provider: ConfiguredCatalogProvider,
    primaryProviderKey: CatalogProviderKey,
    options: {
      page: number;
      perPage: number;
      sort: SceneFeedSort;
      direction: SortDirection;
      tagIds: string[];
      tagMode: SceneTagMatchMode;
      favorites?: SceneFavoritesFilter;
      studioIds: string[];
      performerIds: string[];
      performerMode: SceneTagMatchMode;
    },
  ): Promise<ScenesFeedResponseDto> {
    const scenes = await this.fetchProviderScenesFeed(
      provider,
      primaryProviderKey,
      options,
    );

    const rawIds = scenes.scenes.map((scene) => scene.id);
    const refs = rawIds
      .map((rawId) => buildCatalogSceneRef(provider.providerKey, rawId))
      .filter((ref): ref is string => !!ref);
    const [statuses, { membership }] = await Promise.all([
      isWhisparrRequestableProvider(provider.providerKey)
        ? this.sceneStatusService.resolveForScenes(rawIds)
        : new Map<string, SceneStatusDto>(),
      this.loadLibrarySceneCrossRefs(refs),
    ]);

    return {
      total: scenes.total,
      page: options.page,
      perPage: options.perPage,
      hasMore: options.page * options.perPage < scenes.total,
      ...('trendingStatus' in scenes && scenes.trendingStatus
        ? { trendingStatus: scenes.trendingStatus }
        : {}),
      items: scenes.scenes.map((scene) => {
        const ref = buildCatalogSceneRef(provider.providerKey, scene.id);
        const linkedSources = membership.get(ref ?? '') ?? [];
        const resolvedStatus = statuses.get(scene.id);
        const status: SceneStatusDto =
          linkedSources.includes('STASH') &&
          (!resolvedStatus || resolvedStatus.state === 'NOT_REQUESTED')
            ? { state: 'AVAILABLE' }
            : (resolvedStatus ?? { state: 'NOT_REQUESTED' });
        const requestable =
          isWhisparrRequestableProvider(provider.providerKey) &&
          isSceneStatusRequestable(status);

        return this.toScenesFeedItem(
          {
            ...scene,
            id: encodeCatalogEntityId(
              provider.providerKey,
              scene.id,
              primaryProviderKey,
            ),
            studioId: scene.studioId
              ? encodeCatalogEntityId(
                  provider.providerKey,
                  scene.studioId,
                  primaryProviderKey,
                )
              : null,
          },
          provider.providerKey,
          [...new Set([provider.providerKey, ...linkedSources])],
          status,
          requestable,
        );
      }),
    };
  }

  private async fetchProviderScenesFeed(
    provider: ConfiguredCatalogProvider,
    primaryProviderKey: CatalogProviderKey,
    options: {
      page: number;
      perPage: number;
      sort: SceneFeedSort;
      direction: SortDirection;
      tagIds: string[];
      tagMode: SceneTagMatchMode;
      favorites?: SceneFavoritesFilter;
      studioIds: string[];
      performerIds: string[];
      performerMode: SceneTagMatchMode;
    },
  ): Promise<
    StashdbTrendingScenesResult & { trendingStatus?: TpdbTrendingStatus }
  > {
    const partitionedTags = this.partitionIdsForProvider(
      options.tagIds,
      provider.providerKey,
      primaryProviderKey,
    );
    const partitionedStudios = this.partitionStudioIdsForProvider(
      options.studioIds,
      provider.providerKey,
      primaryProviderKey,
    );
    const partitionedPerformers = this.partitionIdsForProvider(
      options.performerIds,
      provider.providerKey,
      primaryProviderKey,
    );

    if (
      partitionedTags.excludedByOtherProvider ||
      partitionedStudios.excludedByOtherProvider ||
      partitionedPerformers.excludedByOtherProvider
    ) {
      return { total: 0, scenes: [] };
    }

    if (provider.providerKey === 'TPDB') {
      if (options.sort === 'TRENDING' && this.tpdbTrendingService) {
        const result = await this.tpdbTrendingService.getTrendingScenesFeed({
          page: options.page,
          perPage: options.perPage,
          direction: options.direction,
          studioIds: partitionedStudios.matchingIds,
          performerIds: partitionedPerformers.matchingIds,
          performerMode: options.performerMode,
          tagFilter:
            partitionedTags.matchingIds.length > 0
              ? {
                  tagIds: partitionedTags.matchingIds,
                  mode: options.tagMode,
                }
              : undefined,
          favorites: options.favorites,
        });
        if (
          result.trendingStatus.state === 'BUILDING' &&
          result.trendingStatus.trackedCount === 0
        ) {
          this.tpdbTrendingService.triggerRefreshIfDue('feed-request');
        }
        return result;
      }

      if (!this.tpdbAdapter) {
        return { total: 0, scenes: [] };
      }

      if (options.favorites) {
        const favoriteRows =
          (await this.prisma.catalogFavorite?.findMany?.({
            where: { provider: 'TPDB' },
            select: { entityType: true, entityId: true },
          })) ?? [];
        const favPerformerIds = favoriteRows
          .filter((row) => row.entityType === 'PERFORMER')
          .map((row) => row.entityId);
        const favStudioIds = favoriteRows
          .filter((row) => row.entityType === 'STUDIO')
          .map((row) => row.entityId);

        if (
          options.favorites === 'PERFORMER' &&
          partitionedPerformers.matchingIds.length === 0
        ) {
          if (favPerformerIds.length === 0) {
            return { total: 0, scenes: [] };
          }
          return this.tpdbAdapter.getScenesBySort({
            baseUrl: provider.baseUrl,
            apiKey: provider.apiKey,
            page: options.page,
            perPage: options.perPage,
            sort: options.sort,
            direction: options.direction,
            studioIds: partitionedStudios.matchingIds,
            performerIds: favPerformerIds,
            performerMode: 'OR',
            tagFilter:
              partitionedTags.matchingIds.length > 0
                ? {
                    tagIds: partitionedTags.matchingIds,
                    mode: options.tagMode,
                  }
                : undefined,
          });
        }

        if (
          options.favorites === 'STUDIO' &&
          partitionedStudios.matchingIds.length === 0
        ) {
          if (favStudioIds.length === 0) {
            return { total: 0, scenes: [] };
          }
          return this.tpdbAdapter.getScenesBySort({
            baseUrl: provider.baseUrl,
            apiKey: provider.apiKey,
            page: options.page,
            perPage: options.perPage,
            sort: options.sort,
            direction: options.direction,
            studioIds: favStudioIds,
            performerIds: partitionedPerformers.matchingIds,
            performerMode: options.performerMode,
            tagFilter:
              partitionedTags.matchingIds.length > 0
                ? {
                    tagIds: partitionedTags.matchingIds,
                    mode: options.tagMode,
                  }
                : undefined,
          });
        }

        if (
          options.favorites === 'ALL' &&
          favPerformerIds.length === 0 &&
          favStudioIds.length === 0
        ) {
          return { total: 0, scenes: [] };
        }
      }

      return this.tpdbAdapter.getScenesBySort({
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        page: options.page,
        perPage: options.perPage,
        sort: options.sort,
        direction: options.direction,
        studioIds: partitionedStudios.matchingIds,
        ...(partitionedPerformers.matchingIds.length > 0
          ? {
              performerIds: partitionedPerformers.matchingIds,
              performerMode: options.performerMode,
            }
          : {}),
        tagFilter:
          partitionedTags.matchingIds.length > 0
            ? { tagIds: partitionedTags.matchingIds, mode: options.tagMode }
            : undefined,
      });
    }

    const networkFavorites =
      options.favorites === 'STUDIO'
        ? await this.prisma.studioNetworkFavorite.findMany({
            where: { provider: provider.providerKey },
            select: { studioId: true },
          })
        : [];

    return this.stashdbAdapter.getScenesBySort({
      baseUrl: provider.baseUrl,
      apiKey: provider.apiKey,
      page: options.page,
      perPage: options.perPage,
      sort: options.sort,
      direction: options.direction,
      favorites: options.favorites,
      ...(networkFavorites.length
        ? { favoriteNetworkIds: networkFavorites.map(({ studioId }) => studioId) }
        : {}),
      studioIds: partitionedStudios.matchingIds,
      ...(partitionedPerformers.matchingIds.length > 0
        ? {
            performerIds: partitionedPerformers.matchingIds,
            performerMode: options.performerMode,
          }
        : {}),
      tagFilter:
        partitionedTags.matchingIds.length > 0
          ? {
              tagIds: partitionedTags.matchingIds,
              mode: options.tagMode,
            }
          : undefined,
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

  private async loadTpdbScene(
    sceneId: string,
    provider: { baseUrl: string; apiKey: string | null },
  ): Promise<StashdbSceneDetails> {
    if (!this.tpdbAdapter) {
      throw new BadRequestException('ThePornDB adapter is unavailable.');
    }
    return this.tpdbAdapter.getSceneById(sceneId, {
      baseUrl: provider.baseUrl,
      apiKey: provider.apiKey,
    });
  }

  private async loadLibrarySceneCrossRefs(refs: string[]): Promise<{
    crossRefGroups: Map<string, string>;
    stashOwnedRefs: Set<string>;
    membership: Map<string, DiscoverySource[]>;
  }> {
    const membership = new Map<string, DiscoverySource[]>();
    if (refs.length === 0 || !this.prisma.librarySceneIndex?.findMany) {
      return {
        crossRefGroups: new Map(),
        stashOwnedRefs: new Set(),
        membership,
      };
    }

    const localIds = refs
      .filter((ref) => ref.startsWith('STASH|'))
      .map((ref) => ref.slice(6));
    const catalogRefs = refs.filter((ref) => !ref.startsWith('STASH|'));
    const rows = await this.prisma.librarySceneIndex.findMany({
      where: {
        OR: [
          { linkedCatalogRefs: { hasSome: catalogRefs } },
          ...(localIds.length ? [{ stashSceneId: { in: localIds } }] : []),
        ],
      },
      select: {
        stashSceneId: true,
        linkedCatalogRefs: true,
      },
    });

    const stashOwnedRefs = new Set<string>();
    for (const row of rows) {
      const sourceKeys: DiscoverySource[] = [
        'STASH',
        ...linkedSceneSources(row.linkedCatalogRefs),
      ];
      const rowRefs = [...row.linkedCatalogRefs];
      if (row.stashSceneId) rowRefs.push(`STASH|${row.stashSceneId}`);
      for (const ref of rowRefs) {
        stashOwnedRefs.add(ref);
        membership.set(ref, [
          ...new Set([...(membership.get(ref) ?? []), ...sourceKeys]),
        ]);
      }
    }

    return {
      crossRefGroups: buildCrossRefGroupMap(rows),
      stashOwnedRefs,
      membership,
    };
  }

  private sortDedupedScenes(
    items: Array<{
      scene: SourcedScene;
      sources: DiscoverySource[];
      matchedRefs: CatalogEntityRef<DiscoverySource>[];
    }>,
    sort: SceneFeedSort,
    direction: SortDirection,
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
        sceneSourcePriority(a.scene.source) -
        sceneSourcePriority(b.scene.source)
      );
    });
  }

  private toFeedDtoFromWinner(
    scene: SourcedScene,
    sources: DiscoverySource[],
    matchedRefs: CatalogEntityRef<DiscoverySource>[],
    primaryProviderKey: CatalogProviderKey,
    stashdbStatuses: Map<string, SceneStatusDto>,
    stashOwnedRefs: Set<string>,
  ): ScenesFeedItemDto {
    if (scene.source === 'STASH' && scene.localItem) {
      return this.toLocalScene(scene.localItem, sources);
    }

    if (scene.source === 'STASH') throw new Error('Missing local scene data');

    const anyOwnedInStash = matchedRefs.some((ref) => {
      const key = buildSceneSourceRef(ref.provider, ref.rawId);
      return key ? stashOwnedRefs.has(key) : false;
    });

    let status: SceneStatusDto;
    if (scene.source === 'STASHDB') {
      status = stashdbStatuses.get(scene.rawId) ?? { state: 'NOT_REQUESTED' };
      if (anyOwnedInStash && status.state === 'NOT_REQUESTED') {
        status = { state: 'AVAILABLE' };
      }
    } else {
      status = anyOwnedInStash
        ? { state: 'AVAILABLE' }
        : { state: 'NOT_REQUESTED' };
    }

    const requestable =
      isWhisparrRequestableProvider(scene.source) &&
      isSceneStatusRequestable(status);

    return this.toScenesFeedItem(
      {
        ...scene,
        id: encodeCatalogEntityId(scene.source, scene.rawId, primaryProviderKey),
        studioId: scene.studioId
          ? encodeCatalogEntityId(
              scene.source,
              scene.studioId,
              primaryProviderKey,
            )
          : null,
      },
      scene.source,
      sources,
      status,
      requestable,
    );
  }

  private toLocalScene(
    item: LibrarySceneFeedItemDto,
    sources = item.sources,
  ): ScenesFeedItemDto {
    return {
      ...item,
      id: `stash:${item.id}`,
      studioId: item.studioId ? `stash:${item.studioId}` : null,
      sources: sources ?? ['STASH'],
      status: { state: 'AVAILABLE' },
      requestable: false,
    };
  }

  private async resolveStashAvailability(
    stashId: string,
    activeCatalogProviderKey: CatalogProviderKey | null,
  ): Promise<SceneStashAvailabilityDto | null> {
    try {
      if (!activeCatalogProviderKey) {
        return null;
      }

      const integration = await this.integrationsService.findOne(
        IntegrationType.STASH,
      );

      if (
        !integration.enabled ||
        integration.status !== IntegrationStatus.CONFIGURED
      ) {
        return null;
      }

      const baseUrl = integration.baseUrl?.trim();
      if (!baseUrl) {
        return null;
      }

      const copies = await this.stashAdapter.findScenesByStashId(
        stashId,
        {
          baseUrl,
          apiKey: integration.apiKey,
          ...(integration.browserUrl
            ? { browserUrl: integration.browserUrl }
            : {}),
        },
        {
          providerKey: activeCatalogProviderKey,
        },
      );

      return {
        exists: copies.length > 0,
        hasMultipleCopies: copies.length > 1,
        copies,
      };
    } catch {
      return null;
    }
  }

  private toScenesFeedItem(
    scene: Pick<
      StashdbScene,
      | 'id'
      | 'title'
      | 'details'
      | 'imageUrl'
      | 'studioId'
      | 'studioName'
      | 'studioImageUrl'
      | 'releaseDate'
      | 'productionDate'
      | 'date'
      | 'duration'
    >,
    source: CatalogProviderKey,
    sources: DiscoverySource[],
    status: SceneStatusDto,
    requestable: boolean,
  ): ScenesFeedItemDto {
    return {
      id: scene.id,
      title: scene.title,
      description: scene.details,
      imageUrl: scene.imageUrl,
      cardImageUrl:
        source === 'TPDB'
          ? scene.imageUrl
          : withStashImageSize(scene.imageUrl, 600),
      studioId: scene.studioId,
      studio: scene.studioName,
      studioImageUrl: scene.studioImageUrl,
      releaseDate: scene.releaseDate ?? scene.productionDate ?? scene.date,
      duration: scene.duration,
      type: 'SCENE' as const,
      source,
      sources,
      status,
      requestable,
    };
  }

  private partitionIdsForProvider(
    ids: string[],
    targetProvider: CatalogProviderKey,
    primaryProvider: CatalogProviderKey,
  ): { matchingIds: string[]; excludedByOtherProvider: boolean } {
    if (ids.length === 0) {
      return { matchingIds: [], excludedByOtherProvider: false };
    }
    const matchingIds: string[] = [];
    for (const id of ids) {
      if (id.startsWith('stash:')) continue;
      const decoded = decodeCatalogEntityId(id, primaryProvider);
      if (decoded.provider === targetProvider && decoded.externalId) {
        matchingIds.push(decoded.externalId);
      }
    }
    return {
      matchingIds,
      excludedByOtherProvider: matchingIds.length === 0,
    };
  }

  private partitionStudioIdsForProvider(
    ids: string[],
    targetProvider: CatalogProviderKey,
    primaryProvider: CatalogProviderKey,
  ): { matchingIds: string[]; excludedByOtherProvider: boolean } {
    if (ids.length === 0) {
      return { matchingIds: [], excludedByOtherProvider: false };
    }
    const matchingIds: string[] = [];
    for (const rawValue of ids) {
      const isNetwork = rawValue.startsWith('network:');
      const inner = isNetwork ? rawValue.slice('network:'.length) : rawValue;
      if (inner.startsWith('stash:')) continue;
      const decoded = decodeCatalogEntityId(inner, primaryProvider);
      if (decoded.provider === targetProvider && decoded.externalId) {
        matchingIds.push(
          isNetwork && targetProvider !== 'TPDB'
            ? `network:${decoded.externalId}`
            : decoded.externalId,
        );
      }
    }
    return {
      matchingIds,
      excludedByOtherProvider: matchingIds.length === 0,
    };
  }

  private normalizeIds(ids: string[]): string[] {
    return [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
  }

  private resolveStudioUrl(
    sourceUrls: Array<{ url: string; type: string | null }>,
  ): string | null {
    const studioEntry = sourceUrls.find((entry) => {
      const normalizedType = entry.type?.trim().toLowerCase() ?? '';
      return normalizedType.includes('studio');
    });

    return studioEntry?.url ?? null;
  }

  private async resolveWhisparrAvailability(
    stashId: string,
  ): Promise<SceneWhisparrAvailabilityDto | null> {
    try {
      const integration = await this.integrationsService.findOne(
        IntegrationType.WHISPARR,
      );

      if (
        !integration.enabled ||
        integration.status !== IntegrationStatus.CONFIGURED
      ) {
        return null;
      }

      const baseUrl = integration.baseUrl?.trim();
      if (!baseUrl) {
        return null;
      }

      const movie = await this.whisparrAdapter.findMovieByStashId(stashId, {
        baseUrl,
        apiKey: integration.apiKey,
      });

      if (!movie) {
        return null;
      }

      return {
        exists: true,
        viewUrl: this.whisparrAdapter.buildSceneViewUrl(
          integrationBrowserBaseUrl(integration) ?? baseUrl,
          movie.movieId,
        ),
      };
    } catch {
      return null;
    }
  }
}
