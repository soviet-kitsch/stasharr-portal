import {
  BadRequestException,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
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
  type CatalogMatchReason,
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
  StashdbPerformerFeedItem,
  StashdbPerformersFeedResult,
  StashdbTrendingScenesResult,
} from '../providers/stashdb/stashdb.adapter';
import {
  buildDirectoryCapabilities,
  rejectUnsupportedFilter,
  requireSupportedChoice,
} from './directory-capabilities.util';
import {
  findDiscoveryCapabilityChoice,
  type DiscoveryCapabilities,
  type DiscoveryCapabilityChoice,
  type DiscoveryCapabilitySource,
  type DiscoveryCapabilitySort,
} from '../discover/discovery-capabilities';
import type { PerformerScenesResponseDto } from './dto/performer-scenes-response.dto';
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
  sceneCountKnown?: false;
  sequenceIndex: number;
  viewUrl?: string;
}

interface SourcedPerformerScene extends DeduplicatableScene {
  source: CatalogProviderKey;
  sequenceIndex: number;
}

/** Explicit catalog prefix on a selection id, or null for local/unqualified ids. */
function catalogProviderPrefix(id: string): CatalogProviderKey | null {
  const match = /^(stashdb|fansdb|tpdb):/i.exec(id.trim());
  return match ? (match[1].toUpperCase() as CatalogProviderKey) : null;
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
  private static readonly TPDB_FAVORITE_POOL_MAX = 100;
  private static readonly TPDB_FAVORITE_CONCURRENCY = 5;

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
    const requestedSort = filters?.sort ?? 'NAME';
    const stashStudioScoped = filters?.studioId?.startsWith('stash:') === true;
    const stash =
      this.stashAdapter && (source === 'ALL' || source === 'STASH')
        ? await this.getStashSourceOrNull()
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
    if (source === 'STASH' || (stashStudioScoped && source === 'ALL')) {
      // An explicit source/filter is validated before the local shortcut, so a
      // disabled Stash or an unsupported sort cannot return unvalidated rows.
      // Local-only instances still work because this path never asks for a
      // configured catalog provider.
      const capabilities =
        await this.loadDirectoryCapabilitiesAcrossProviders();
      const capabilitySource: DiscoveryCapabilitySource =
        source === 'STASH' ? 'STASH' : 'ALL';
      const choice = requireSupportedChoice(
        capabilities,
        'PERFORMERS',
        capabilitySource,
        requestedSort,
      );
      if (source === 'STASH') {
        this.assertPerformerStudioFilterSource(
          filters?.studioId,
          'STASH',
          choice,
        );
      }
      return browseStash(page, perPage);
    }

    const { primary, providers } = await this.resolveTargetProviders(
      catalogSourceFilter(source),
    );
    const trimmedStudioId = filters?.studioId?.trim();
    const decodedStudio = trimmedStudioId
      ? decodeCatalogEntityId(trimmedStudioId, primary.providerKey)
      : null;

    const capabilitySource = this.resolvePerformerFeedCapabilitySource({
      source,
      primary,
      eligibleProviders: providers,
      studioId: trimmedStudioId,
      stashConfigured: stash !== null,
    });
    const capabilities = await this.loadDirectoryCapabilities(
      primary,
      providers,
    );
    const choice = requireSupportedChoice(
      capabilities,
      'PERFORMERS',
      capabilitySource,
      requestedSort,
    );
    this.assertPerformerStudioFilterSource(filters?.studioId, source, choice, {
      capabilities,
      requestedSort,
      primaryKey: primary.providerKey,
    });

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
      const response: PerformerFeedResponseDto = {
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
          ...(performer.sceneCountKnown === false
            ? { sceneCountKnown: false as const }
            : {}),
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
      if (performers.totalKind && performers.totalKind !== 'EXACT') {
        response.totalKind = performers.totalKind;
      }
      if (performers.limited) {
        response.limited = true;
      }
      return response;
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
    let unknownTotals = false;
    let estimatedTotals = false;
    for (const entry of successful) {
      rawTotalSum += entry.result.total;
      rawReturnedCount += entry.result.performers.length;
      if (entry.result.totalKind === 'UNKNOWN') {
        unknownTotals = true;
      } else if (entry.result.totalKind === 'ESTIMATED') {
        estimatedTotals = true;
      }
      entry.result.performers.forEach((performer, index) => {
        sourced.push({
          rawId: performer.id,
          name: performer.name,
          aliases: performer.aliases,
          gender: performer.gender,
          birthDate: performer.birthDate,
          sceneCount: performer.sceneCount,
          ...(performer.sceneCountKnown === false
            ? { sceneCountKnown: false as const }
            : {}),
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
    const combinedSourceCount = successful.length + (local ? 1 : 0);

    const response: PerformerFeedResponseDto = {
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
        ...(entry.performer.sceneCountKnown === false
          ? { sceneCountKnown: false as const }
          : {}),
        isFavorite: entry.performer.isFavorite,
        imageUrl: entry.performer.imageUrl,
        cardImageUrl:
          entry.performer.source === 'TPDB'
            ? entry.performer.imageUrl
            : withStashImageSize(entry.performer.imageUrl, 300),
        source: entry.performer.source,
        sources: entry.sources,
        ...(entry.sources.length > 1 &&
        entry.matchReasons &&
        entry.matchReasons.length > 0
          ? { matchReasons: [...entry.matchReasons] }
          : {}),
        ...(entry.performer.viewUrl
          ? { viewUrl: entry.performer.viewUrl }
          : {}),
      })),
    };

    if (unknownTotals) {
      response.totalKind = 'UNKNOWN';
    } else if (estimatedTotals || combinedSourceCount > 1) {
      // Cross-source dedupe and the bounded prefix window can only estimate a
      // combined total, even when every provider count is exact.
      response.totalKind = 'ESTIMATED';
    }
    if (
      successful.some((entry) => entry.result.limited === true) ||
      (fetchPage === 1 && total > fetchWindow)
    ) {
      response.limited = true;
    }
    return response;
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
  ): Promise<PerformerScenesResponseDto> {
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

    const capabilitySource: DiscoveryCapabilitySource =
      source === 'STASH' || source === 'ALL'
        ? source
        : (source ??
          (configuredProviders.length <= 1
            ? targetProvider.providerKey
            : 'ALL'));
    const capabilities = await this.loadDirectoryCapabilities(
      primary,
      configuredProviders,
    );
    const choice = requireSupportedChoice(
      capabilities,
      'PERFORMER_SCENES',
      capabilitySource,
      sort as DiscoveryCapabilitySort,
    );
    if (
      filters?.onlyFavoriteStudios === true &&
      !choice.filters.favorites.includes('STUDIO')
    ) {
      rejectUnsupportedFilter(
        `${capabilitySource} performer scenes do not support a favorite-studio filter. Remove it or choose a source that does.`,
        choice.fallback,
      );
    }
    if (normalizedStudioIds.length > choice.filters.maxStudios) {
      rejectUnsupportedFilter(
        `${capabilitySource} performer scenes support at most ${choice.filters.maxStudios} studio filters.`,
        choice.fallback,
      );
    }
    if (normalizedTagIds.length > choice.filters.maxTags) {
      rejectUnsupportedFilter(
        `${capabilitySource} performer scenes support at most ${choice.filters.maxTags} tag filters.`,
        choice.fallback,
      );
    }
    this.assertPerformerSceneFiltersMatchSource({
      source,
      studioIds: normalizedStudioIds,
      tagIds: normalizedTagIds,
      primaryKey: primary.providerKey,
      choice,
    });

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
      (
        entry,
      ): entry is {
        provider: ConfiguredCatalogProvider;
        matchedId: string;
      } => entry !== null,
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
    let failures = 0;
    let unknownTotals = false;
    let incomplete = false;

    settledScenes.forEach((outcome, index) => {
      if (outcome.status !== 'fulfilled') {
        failures += 1;
        return;
      }
      if (outcome.value.totalKnown === false) {
        unknownTotals = true;
      }
      if (outcome.value.incomplete === true) {
        incomplete = true;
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

    const response: PerformerScenesResponseDto = {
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
          ...(entry.sources.length > 1 &&
          entry.matchReasons &&
          entry.matchReasons.length > 0
            ? { matchReasons: [...entry.matchReasons] }
            : {}),
          status,
        };
      }),
    };
    if (failures > 0 || unknownTotals) {
      response.totalKind = 'UNKNOWN';
    } else if (activeTargets.length > 1) {
      response.totalKind = 'ESTIMATED';
    }
    if (incomplete || (fetchPage === 1 && total > fetchWindow)) {
      response.limited = true;
    }
    return response;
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

  private async getStashSourceOrNull() {
    if (!this.catalogProviderService.getStashSource) {
      return null;
    }
    try {
      return await this.catalogProviderService.getStashSource();
    } catch {
      return null;
    }
  }

  private async getConfiguredCatalogProvidersOrEmpty(): Promise<
    ConfiguredCatalogProvider[]
  > {
    if (!this.catalogProviderService.getConfiguredCatalogProviders) {
      return [];
    }
    try {
      return await this.catalogProviderService.getConfiguredCatalogProviders();
    } catch {
      return [];
    }
  }

  private async buildDirectoryCapabilitiesFor(
    providers: readonly ConfiguredCatalogProvider[],
    primarySource: CatalogProviderKey | null,
  ) {
    const stash = await this.getStashSourceOrNull();
    return buildDirectoryCapabilities({
      primarySource,
      configuredCatalogSources: providers.map(
        (provider) => provider.providerKey,
      ),
      stashConfigured: stash !== null,
    });
  }

  private async loadDirectoryCapabilities(
    primary: ConfiguredCatalogProvider,
    providers: readonly ConfiguredCatalogProvider[],
  ) {
    return this.buildDirectoryCapabilitiesFor(providers, primary.providerKey);
  }

  /**
   * Build the matrix without requiring a catalog. Explicit local-only Stash
   * requests must still be validated when no catalog is configured.
   */
  private async loadDirectoryCapabilitiesAcrossProviders() {
    const providers = await this.getConfiguredCatalogProvidersOrEmpty();
    return this.buildDirectoryCapabilitiesFor(providers, null);
  }

  /**
   * An explicit source wins over a studio identity. A studio id that resolves
   * to another source is a conflict, not an empty result, and is rejected
   * before any provider request.
   */
  private assertPerformerStudioFilterSource(
    studioId: string | undefined,
    source: DiscoverySourceFilter | undefined,
    choice: DiscoveryCapabilityChoice,
    scoped?: {
      capabilities: DiscoveryCapabilities;
      requestedSort: DiscoveryCapabilitySort;
      primaryKey: CatalogProviderKey;
    },
  ): void {
    const trimmed = studioId?.trim();
    if (!trimmed) {
      return;
    }
    const local = trimmed.startsWith('stash:');

    if (source === 'STASH') {
      const provider = catalogProviderPrefix(trimmed);
      if (provider) {
        rejectUnsupportedFilter(
          `Stash performer search cannot use a ${provider} studio filter. Remove the studio filter or choose ${provider}.`,
          choice.fallback,
        );
      }
      return;
    }

    if (source === 'ALL') {
      if (local || !scoped) {
        return;
      }
      const provider = decodeCatalogEntityId(
        trimmed,
        scoped.primaryKey,
      ).provider;
      const scopedChoice = findDiscoveryCapabilityChoice(
        scoped.capabilities,
        'PERFORMERS',
        provider,
        scoped.requestedSort,
      );
      if (!scopedChoice?.filters.studio) {
        rejectUnsupportedFilter(
          `${provider} performer search has no studio filter. Remove the studio filter or choose a source that supports it.`,
          choice.fallback,
        );
      }
      return;
    }

    if (source) {
      if (local) {
        rejectUnsupportedFilter(
          `${source} performer search cannot use a Stash studio filter. Remove the studio filter or choose Stash.`,
          choice.fallback,
        );
      }
      const provider = scoped
        ? decodeCatalogEntityId(trimmed, scoped.primaryKey).provider
        : source;
      if (provider !== source) {
        rejectUnsupportedFilter(
          `${source} performer search cannot use a ${provider} studio filter. Remove the studio filter or choose ${provider}.`,
          choice.fallback,
        );
      }
      if (!choice.filters.studio) {
        rejectUnsupportedFilter(
          `${source} performer search has no studio filter. Remove the studio filter or choose a source that supports it.`,
          choice.fallback,
        );
      }
      return;
    }

    // Omitted source keeps the legacy choice; the matrix still applies.
    if (!choice.filters.studio) {
      rejectUnsupportedFilter(
        `${choice.source} performer search has no studio filter. Remove the studio filter or choose a source that supports it.`,
        choice.fallback,
      );
    }
  }

  /**
   * Studio and tag selection ids must belong to an explicit scene source. Local
   * Stash selections and mixed `ALL` selections stay valid; only explicit
   * cross-source ids are rejected before details or scenes traffic.
   */
  private assertPerformerSceneFiltersMatchSource(input: {
    source?: DiscoverySourceFilter;
    studioIds: readonly string[];
    tagIds: readonly string[];
    primaryKey: CatalogProviderKey;
    choice: DiscoveryCapabilityChoice;
  }): void {
    const { source } = input;
    if (!source || source === 'ALL') {
      return;
    }

    const assertIds = (
      ids: readonly string[],
      kind: 'studio' | 'tag',
    ): void => {
      for (const raw of ids) {
        const trimmed = raw.trim();
        if (!trimmed) {
          continue;
        }
        const inner =
          kind === 'studio' && trimmed.startsWith('network:')
            ? trimmed.slice('network:'.length)
            : trimmed;

        if (source === 'STASH') {
          const provider = catalogProviderPrefix(inner);
          if (provider) {
            rejectUnsupportedFilter(
              `Stash performer scenes cannot use a ${provider} ${kind} filter. Remove it or choose ${provider}.`,
              input.choice.fallback,
            );
          }
          continue;
        }

        if (inner.startsWith('stash:')) {
          rejectUnsupportedFilter(
            `${source} performer scenes cannot use a Stash ${kind} filter. Remove it or choose Stash.`,
            input.choice.fallback,
          );
        }
        const provider = decodeCatalogEntityId(
          inner,
          input.primaryKey,
        ).provider;
        if (provider !== source) {
          rejectUnsupportedFilter(
            `${source} performer scenes cannot use a ${provider} ${kind} filter. Remove it or choose ${provider}.`,
            input.choice.fallback,
          );
        }
      }
    };

    assertIds(input.studioIds, 'studio');
    assertIds(input.tagIds, 'tag');
  }

  private resolvePerformerFeedCapabilitySource(input: {
    source?: DiscoverySourceFilter;
    primary: ConfiguredCatalogProvider;
    eligibleProviders: readonly ConfiguredCatalogProvider[];
    studioId?: string;
    stashConfigured: boolean;
  }): DiscoveryCapabilitySource {
    // An explicit source is validated as requested, even when a studio filter
    // narrows the providers that will actually be queried.
    if (input.source === 'STASH') {
      return 'STASH';
    }
    if (input.source === 'ALL') {
      return 'ALL';
    }
    if (input.source) {
      return input.source;
    }
    if (input.studioId?.startsWith('stash:')) {
      return 'STASH';
    }
    if (input.studioId) {
      return decodeCatalogEntityId(input.studioId, input.primary.providerKey)
        .provider;
    }
    if (input.eligibleProviders.length === 1) {
      return input.eligibleProviders[0].providerKey;
    }
    return input.eligibleProviders.length > 1 ||
      (input.stashConfigured && input.eligibleProviders.length > 0)
      ? 'ALL'
      : (input.eligibleProviders[0]?.providerKey ?? 'ALL');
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
        return { total: 0, performers: [], totalKind: 'UNKNOWN' };
      }

      const favoriteRows =
        (await this.prisma?.catalogFavorite?.findMany?.({
          where: { provider: 'TPDB', entityType: 'PERFORMER' },
          select: { entityId: true },
        })) ?? [];
      const favoriteIds = new Set(
        this.normalizeIds(favoriteRows.map((row) => row.entityId)),
      );

      if (config.favoritesOnly) {
        return this.fetchTpdbFavoritePerformers(provider, config, favoriteIds);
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
      const mapped: StashdbPerformersFeedResult = {
        total: result.total,
        performers: result.performers.map((performer) => ({
          ...performer,
          isFavorite: favoriteIds.has(performer.id),
        })),
      };
      if (result.totalKind) {
        mapped.totalKind = result.totalKind;
      }
      if (result.limited) {
        mapped.limited = true;
      }
      return mapped;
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

  /**
   * TPDB has no provider-side favorite filter. Read the local favorite ids,
   * resolve a bounded pool of details with capped concurrency, then filter,
   * deduplicate, sort and slice locally so search/gender apply before paging.
   */
  private async fetchTpdbFavoritePerformers(
    provider: ConfiguredCatalogProvider,
    config: {
      page: number;
      perPage: number;
      name?: string;
      gender?: PerformerGender;
      sort: PerformerSort;
      direction: PerformerSortDirection;
    },
    favoriteIds: ReadonlySet<string>,
  ): Promise<StashdbPerformersFeedResult> {
    const ids = [...favoriteIds];
    if (ids.length === 0) {
      return { total: 0, performers: [], totalKind: 'EXACT' };
    }

    const poolIds = ids.slice(0, PerformersService.TPDB_FAVORITE_POOL_MAX);
    const limited = ids.length > poolIds.length;
    const search = config.name?.trim().toLowerCase() ?? '';
    const byId = new Map<
      string,
      { performer: StashdbPerformerDetails; item: StashdbPerformerFeedItem }
    >();
    let failures = 0;

    await this.runWithConcurrency(
      poolIds,
      PerformersService.TPDB_FAVORITE_CONCURRENCY,
      async (id) => {
        try {
          const performer = await this.tpdbAdapter!.getPerformerById(id, {
            baseUrl: provider.baseUrl,
            apiKey: provider.apiKey,
          });
          if (search && !performer.name.toLowerCase().includes(search)) {
            return;
          }
          if (config.gender && performer.gender !== config.gender) {
            return;
          }
          const item: StashdbPerformerFeedItem = {
            id: performer.id,
            name: performer.name,
            gender: performer.gender,
            sceneCount: 0,
            sceneCountKnown: false,
            isFavorite: true,
            imageUrl: performer.imageUrl,
            aliases: performer.aliases,
            birthDate: performer.birthDate,
          };
          if (!byId.has(item.id)) {
            byId.set(item.id, { performer, item });
          }
        } catch {
          failures += 1;
        }
      },
    );

    const direction = config.direction === 'DESC' ? -1 : 1;
    const sorted = [...byId.values()].sort((left, right) => {
      if (config.sort === 'CREATED_AT' || config.sort === 'UPDATED_AT') {
        const leftKey =
          config.sort === 'CREATED_AT'
            ? left.performer.createdAt
            : left.performer.updatedAt;
        const rightKey =
          config.sort === 'CREATED_AT'
            ? right.performer.createdAt
            : right.performer.updatedAt;
        const leftTime = this.timestampValue(leftKey);
        const rightTime = this.timestampValue(rightKey);
        if (leftTime === null || rightTime === null) {
          if (leftTime === null && rightTime === null) {
            return left.item.id.localeCompare(right.item.id);
          }
          return leftTime === null ? 1 : -1;
        }
        if (leftTime !== rightTime) {
          return (leftTime - rightTime) * direction;
        }
      } else {
        const comparison = left.item.name.localeCompare(right.item.name);
        if (comparison !== 0) {
          return comparison * direction;
        }
      }
      return left.item.id.localeCompare(right.item.id);
    });

    const offset = (config.page - 1) * config.perPage;
    const result: StashdbPerformersFeedResult = {
      total: sorted.length,
      performers: sorted
        .slice(offset, offset + config.perPage)
        .map((entry) => entry.item),
    };
    if (limited || failures > 0) {
      result.totalKind = 'UNKNOWN';
    }
    if (limited) {
      result.limited = true;
    }
    return result;
  }

  private timestampValue(value: string | null | undefined): number | null {
    if (!value) {
      return null;
    }
    const trimmed = value.trim();
    if (!trimmed) {
      return null;
    }
    if (/^\d+$/.test(trimmed)) {
      const numeric = Number(trimmed);
      return Number.isFinite(numeric) ? numeric : null;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }

  private async runWithConcurrency<T>(
    items: readonly T[],
    limit: number,
    worker: (item: T) => Promise<void>,
  ): Promise<void> {
    let next = 0;
    const runners = Array.from(
      { length: Math.min(Math.max(limit, 1), items.length) },
      async () => {
        while (true) {
          const index = next;
          next += 1;
          if (index >= items.length) {
            return;
          }
          await worker(items[index]);
        }
      },
    );
    await Promise.all(runners);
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
  ): Promise<PerformerScenesResponseDto> {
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
    const response: PerformerScenesResponseDto = {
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
    if (scenes.totalKnown === false || scenes.incomplete === true) {
      response.totalKind = 'UNKNOWN';
    }
    if (scenes.incomplete === true) {
      response.limited = true;
    }
    return response;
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
      matchReasons?: CatalogMatchReason[];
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
      matchReasons?: CatalogMatchReason[];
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
