import {
  BadGatewayException,
  BadRequestException,
  GoneException,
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
  isMeaningfulSceneStudio,
  isMeaningfulSceneTitle,
  linkedSceneSources,
  normalizeComparableText,
  type CatalogEntityRef,
  type CatalogMatchReason,
  type DeduplicatableScene,
  type DeduplicatedSceneResult,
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
import {
  StashAdapter,
  StashAvailabilityIncompleteException,
} from '../providers/stash/stash.adapter';
import {
  StashdbAdapter,
  StashdbSceneDetails,
  StashdbTrendingScenesResult,
} from '../providers/stashdb/stashdb.adapter';
import { withStashImageSize } from '../providers/stashdb/stashdb-image-url.util';
import { TpdbAdapter } from '../providers/tpdb/tpdb.adapter';
import {
  buildDiscoveryCapabilities,
  DISCOVERY_CAPABILITY_SORT_LABELS,
  DISCOVERY_CAPABILITY_SOURCE_LABELS,
  findDiscoveryCapabilityChoice,
  type DiscoveryCapabilitiesInput,
} from '../discover/discovery-capabilities';
import {
  getTpdbFilteredScenes,
  TPDB_FILTERED_SCENES_LIMITS,
  type TpdbFilteredScenesFavorites,
} from '../discover/tpdb-filtered-scenes';
import { TpdbTrendingService } from '../tpdb-trending/tpdb-trending.service';
import type {
  SceneWithTrendingEvidence,
  TpdbTrendingEvidence,
  TpdbTrendingStatus,
} from '../tpdb-trending/tpdb-trending.types';
import { WhisparrAdapter } from '../providers/whisparr/whisparr.adapter';
import {
  SceneStatusDto,
  isSceneStatusRequestable,
} from '../scene-status/dto/scene-status.dto';
import { SceneStatusService } from '../scene-status/scene-status.service';
import {
  SceneDetailsDto,
  SceneStashAvailabilityDto,
  SceneStashCheckDto,
  SceneStashCheckState,
  SceneStashCopyDto,
  SceneWhisparrAvailabilityDto,
} from './dto/scene-details.dto';
import { SceneTagOptionDto } from './dto/scene-tag-option.dto';
import {
  ScenesFeedCoverageReason,
  ScenesFeedItemDto,
  ScenesFeedResponseDto,
} from './dto/scenes-feed.dto';
import {
  SceneFavoritesFilter,
  SceneFeedSort,
  SceneTagMatchMode,
  SortDirection,
} from './dto/scenes-query.dto';
import {
  SCENES_COMBINED_LIMITS,
  ScenesFeedCursorStore,
  combinedFeedCoverage,
  combinedFeedFingerprint,
  combinedFeedHasMore,
  combinedFeedRowSignature,
  combinedFeedRowUrls,
  combinedFeedSourceRef,
  combinedFeedSourceScopedEntry,
  compareCombinedFeedRows,
  parseCombinedFeedSourceScopedEntry,
  summarizeCombinedFeed,
  withCombinedFeedTimeout,
  type CombinedFeedCursorState,
  type CombinedFeedRow,
  type CombinedFeedSourceFailure,
  type CombinedFeedSourceState,
  type ScenesFeedOptions,
} from './scenes-combined-feed';

interface SourcedScene extends DeduplicatableScene {
  sequenceIndex: number;
  localItem?: LibrarySceneFeedItemDto;
  trendingEvidence?: TpdbTrendingEvidence;
}

interface ProviderScenesFeedResult extends StashdbTrendingScenesResult {
  scenes: SceneWithTrendingEvidence[];
  trendingStatus?: TpdbTrendingStatus;
}

interface CombinedFetchBudget {
  remaining: number;
  perSource: Map<string, number>;
  deadline: number;
}

interface CombinedFeedRequest {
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
  source?: DiscoverySourceFilter;
  studioIdentity?: { name: string; parentName?: string };
  primary: ConfiguredCatalogProvider;
  providers: ConfiguredCatalogProvider[];
  includeStash: boolean;
  resolveStudioIds: (provider: ConfiguredCatalogProvider) => Promise<string[]>;
  fetchLocal: (
    page: number,
    perPage: number,
  ) => Promise<{
    total: number;
    items: LibrarySceneFeedItemDto[];
    hasMore: boolean;
  } | null>;
}

type SceneFeedSelection = Pick<
  CombinedFeedRequest,
  'sort' | 'tagIds' | 'tagMode' | 'studioIds' | 'performerIds' | 'performerMode'
>;

const NETWORK_STUDIO_PREFIX = /^network:/i;

interface LegacyLocalFeed {
  total: number;
  items: LibrarySceneFeedItemDto[];
  hasMore: boolean;
}

@Injectable()
export class ScenesService {
  private static readonly DEFAULT_PAGE = 1;
  private static readonly DEFAULT_PER_PAGE = 24;

  private readonly logger = new Logger(ScenesService.name);
  private readonly combinedFeedCursors = new ScenesFeedCursorStore();
  private readonly combinedFeedInflight = new Map<
    string,
    Promise<ScenesFeedResponseDto>
  >();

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
    requestedSort?: SceneFeedSort,
    direction: SortDirection = 'DESC',
    tagIds: string[] = [],
    tagMode: SceneTagMatchMode = 'OR',
    favorites?: SceneFavoritesFilter,
    studioIds: string[] = [],
    performerIds: string[] = [],
    performerMode: SceneTagMatchMode = 'OR',
    source?: DiscoverySourceFilter,
    studioIdentity?: { name: string; parentName?: string },
    options: ScenesFeedOptions = {},
  ): Promise<ScenesFeedResponseDto> {
    const sort = requestedSort ?? (source === 'STASH' ? 'DATE' : 'TRENDING');
    const requestedCursor = options.cursor?.trim();
    if (options.retryFailed === true && !requestedCursor) {
      throw new BadRequestException(
        'Retrying failed scenes feed sources requires an explicit cursor.',
      );
    }
    if (requestedCursor && source === 'STASH') {
      throw new GoneException(
        'This scenes feed cursor belongs to the combined feed and cannot be used with the local Stash source. Reload the feed.',
      );
    }

    const selection: SceneFeedSelection = {
      sort,
      tagIds: this.normalizeIds(tagIds),
      tagMode,
      studioIds: this.normalizeIds(studioIds),
      performerIds: this.normalizeIds(performerIds),
      performerMode,
    };

    const localFeed = async (targetPage: number, targetPerPage: number) => {
      if (!this.libraryScenes) return null;
      const localIds = (ids: string[]) =>
        ids
          .filter((id) => id.startsWith('stash:'))
          .map((id) => id.slice('stash:'.length));
      const localTagIds = localIds(selection.tagIds);
      let localStudioIds = selection.studioIds.flatMap((id) =>
        NETWORK_STUDIO_PREFIX.test(id)
          ? localIds([id.replace(NETWORK_STUDIO_PREFIX, '')]).map(
              (localId) => `network:${localId}`,
            )
          : localIds([id]),
      );
      if (
        studioIdentity &&
        selection.studioIds.length === 1 &&
        !localStudioIds.length
      ) {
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
              NETWORK_STUDIO_PREFIX.test(selection.studioIds[0])
                ? `network:${match.id}`
                : match.id,
            ];
        }
      }
      const localPerformerIds = localIds(selection.performerIds);
      if (
        (selection.tagIds.length &&
          (!localTagIds.length ||
            (tagMode === 'AND' &&
              localTagIds.length !== selection.tagIds.length))) ||
        (selection.studioIds.length && !localStudioIds.length) ||
        (selection.performerIds.length &&
          (!localPerformerIds.length ||
            (performerMode === 'AND' &&
              localPerformerIds.length !== selection.performerIds.length)))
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
      // The local route can return an empty feed without a connected Stash.
      // Apply its query rules without adding a configuration dependency.
      this.assertSceneQuery('STASH', selection, {
        primarySource: null,
        configuredCatalogSources: [],
        stashConfigured: true,
      });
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
    const normalizedStudioIds = selection.studioIds;
    const isCombinedFeed =
      source === 'ALL' || (!source && providers.length > 1);
    // Older ALL requests could use popularity when there was just one catalog
    // to rank and no local feed. Validate that route as the single source.
    const routesSingleProvider =
      !isCombinedFeed ||
      (sort === 'POPULARITY' && providers.length === 1 && !includeStash);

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
        NETWORK_STUDIO_PREFIX.test(normalizedStudioIds[0])
          ? `network:${id}`
          : id,
      ];
    };

    if (requestedCursor && routesSingleProvider) {
      throw new GoneException(
        'This scenes feed cursor belongs to the combined feed and cannot be used with this source. Reload the feed.',
      );
    }

    if (routesSingleProvider) {
      this.assertSceneQuery(providers[0].providerKey, selection, {
        primarySource: primary.providerKey,
        configuredCatalogSources: [providers[0].providerKey],
        stashConfigured: false,
      });
      return this.getSingleProviderScenesFeed(
        providers[0],
        primary.providerKey,
        {
          page,
          perPage,
          ...selection,
          direction,
          favorites,
          studioIds: await resolveStudioIds(providers[0]),
        },
      );
    }

    return this.getCombinedScenesFeed(
      {
        page,
        perPage,
        ...selection,
        direction,
        favorites,
        source,
        studioIdentity,
        primary,
        providers,
        includeStash,
        resolveStudioIds,
        fetchLocal: (targetPage, targetPerPage) =>
          localFeed(targetPage, targetPerPage),
      },
      options,
    );
  }

  private combinedCursorExpired(): GoneException {
    return new GoneException(
      'This scenes feed cursor expired. Reload the feed to continue.',
    );
  }

  private async getCombinedScenesFeed(
    params: CombinedFeedRequest,
    options: ScenesFeedOptions,
  ): Promise<ScenesFeedResponseDto> {
    const cursor = options.cursor?.trim();
    // A continuation must match a feed we already validated. Check its
    // identity first so changed filters or providers still get a 410.
    if (!cursor) {
      this.assertSceneQuery('ALL', params, {
        primarySource: params.primary.providerKey,
        configuredCatalogSources: params.providers.map(
          ({ providerKey }) => providerKey,
        ),
        stashConfigured: params.includeStash,
      });
    }

    const fingerprint = combinedFeedFingerprint({
      sort: params.sort,
      direction: params.direction,
      perPage: params.perPage,
      tagIds: params.tagIds,
      tagMode: params.tagMode,
      favorites: params.favorites,
      studioIds: params.studioIds,
      performerIds: params.performerIds,
      performerMode: params.performerMode,
      source: params.source,
      studioIdentity: params.studioIdentity,
      providers: params.providers.map(({ providerKey, baseUrl }) => ({
        providerKey,
        baseUrl,
      })),
      includeStash: params.includeStash,
    });

    if (cursor) {
      if (cursor.length > 256) {
        throw this.combinedCursorExpired();
      }
      const state = this.combinedFeedCursors.get(cursor);
      if (!state) {
        throw this.combinedCursorExpired();
      }
      return this.serveCombinedCursor(
        state,
        params,
        fingerprint,
        options.retryFailed === true,
      );
    }

    const hint = this.combinedFeedCursors.readLegacy(fingerprint);
    if (hint && hint.nextPage === params.page) {
      const hinted = this.combinedFeedCursors.get(hint.token);
      if (hinted) {
        return this.serveCombinedCursor(
          hinted,
          params,
          fingerprint,
          options.retryFailed === true,
        );
      }
    }

    if (params.page === 1) {
      const state = await this.createCombinedFeedState(params, fingerprint);
      return this.serveCombinedCursor(
        state,
        params,
        fingerprint,
        options.retryFailed === true,
      );
    }

    const offset = (params.page - 1) * params.perPage;
    if (offset >= SCENES_COMBINED_LIMITS.maxLegacyDepthRows) {
      throw new GoneException(
        'This page is beyond the supported legacy scenes feed depth. Reload the feed.',
      );
    }

    return this.scanLegacyCombinedFeed(params, fingerprint);
  }

  private async serveCombinedCursor(
    state: CombinedFeedCursorState,
    params: CombinedFeedRequest,
    fingerprint: string,
    retryFailed: boolean,
  ): Promise<ScenesFeedResponseDto> {
    if (state.fingerprint !== fingerprint) {
      throw new GoneException(
        'This scenes feed cursor does not match the requested filters. Reload the feed.',
      );
    }
    if (state.primaryProviderKey !== params.primary.providerKey) {
      throw new GoneException(
        'This scenes feed cursor was issued for a different primary provider. Reload the feed.',
      );
    }
    if (params.page !== state.nextPage) {
      throw new GoneException(
        'This scenes feed cursor belongs to a different page. Reload the feed.',
      );
    }

    const cached = retryFailed ? state.responseRetry : state.responseNormal;
    if (cached) {
      return cached;
    }

    const key = `${state.token}|${retryFailed ? 'retry' : 'normal'}`;
    const inflight = this.combinedFeedInflight.get(key);
    if (inflight) {
      return inflight;
    }

    const task = (async () => {
      const budget = this.createCombinedFetchBudget();
      const { response, nextState } = await this.produceCombinedPage(
        state,
        params,
        retryFailed,
        budget,
      );
      this.commitCombinedContinuation(
        state,
        response,
        nextState,
        fingerprint,
        retryFailed,
      );
      return response;
    })();

    this.combinedFeedInflight.set(key, task);
    try {
      return await task;
    } finally {
      this.combinedFeedInflight.delete(key);
    }
  }

  private async scanLegacyCombinedFeed(
    params: CombinedFeedRequest,
    fingerprint: string,
  ): Promise<ScenesFeedResponseDto> {
    const budget = this.createCombinedFetchBudget(
      SCENES_COMBINED_LIMITS.maxLegacyFetchesPerRequest,
    );
    let state = await this.createCombinedFeedState(params, fingerprint);
    let produced: {
      response: ScenesFeedResponseDto;
      nextState: CombinedFeedCursorState;
    } | null = null;

    for (let page = 1; page <= params.page; page += 1) {
      produced = await this.produceCombinedPage(state, params, false, budget);
      state = produced.nextState;
    }

    const response = produced!.response;
    this.commitCombinedContinuation(
      null,
      response,
      state,
      fingerprint,
      false,
      false,
    );
    return response;
  }

  private createCombinedFetchBudget(
    total: number = SCENES_COMBINED_LIMITS.maxFetchesPerRequest,
  ): CombinedFetchBudget {
    return {
      remaining: total,
      perSource: new Map<string, number>(),
      deadline:
        this.combinedFeedCursors.now() + SCENES_COMBINED_LIMITS.fetchTimeoutMs,
    };
  }

  private combinedSourcePageSize(perPage: number): number {
    return Math.max(1, Math.min(perPage, 25));
  }

  private async createCombinedFeedState(
    params: CombinedFeedRequest,
    fingerprint: string,
  ): Promise<CombinedFeedCursorState> {
    const now = this.combinedFeedCursors.now();
    const state: CombinedFeedCursorState = {
      version: 1,
      token: this.combinedFeedCursors.nextToken(),
      fingerprint,
      nextPage: 1,
      perPage: params.perPage,
      sort: params.sort,
      direction: params.direction,
      primaryProviderKey: params.primary.providerKey,
      providerKeys: params.providers.map((provider) => provider.providerKey),
      includeStash: params.includeStash,
      sources: [],
      seenRefs: [],
      seenUrls: [],
      seenSignatures: [],
      seenGroups: [],
      dedupRemoved: 0,
      emittedCount: 0,
      limited: false,
      terminal: false,
      createdAt: now,
      lastUsedAt: now,
    };

    for (const provider of params.providers) {
      let resolvedStudioIds = params.studioIds;
      let excludedReason: ScenesFeedCoverageReason | undefined;
      if (provider.providerKey === 'TPDB' && !this.tpdbAdapter) {
        excludedReason = 'UNSUPPORTED';
      } else {
        let excluded = this.combinedProviderExcluded(
          provider,
          params,
          resolvedStudioIds,
        );
        if (
          excluded &&
          params.studioIdentity &&
          params.studioIds.length === 1
        ) {
          try {
            resolvedStudioIds = await withCombinedFeedTimeout(
              params.resolveStudioIds(provider),
              SCENES_COMBINED_LIMITS.fetchTimeoutMs,
            );
          } catch {
            resolvedStudioIds = params.studioIds;
          }
          excluded = this.combinedProviderExcluded(
            provider,
            params,
            resolvedStudioIds,
          );
        }
        if (excluded) {
          excludedReason = 'FILTER';
        }
      }

      state.sources.push({
        source: provider.providerKey,
        providerKey: provider.providerKey,
        initialised: false,
        nextPage: 1,
        buffer: [],
        fetchedCount: 0,
        exhausted: !!excludedReason,
        total: 0,
        totalKnown: false,
        lastPageFull: false,
        resolvedStudioIds: [...resolvedStudioIds],
        ...(excludedReason
          ? { excludedReason, degradedReason: undefined }
          : {}),
      });
    }

    if (params.includeStash) {
      state.sources.push({
        source: 'STASH',
        providerKey: null,
        initialised: false,
        nextPage: 1,
        buffer: [],
        fetchedCount: 0,
        exhausted: false,
        total: 0,
        totalKnown: false,
        lastPageFull: false,
        resolvedStudioIds: [],
      });
    }

    return state;
  }

  private combinedProviderExcluded(
    provider: ConfiguredCatalogProvider,
    params: CombinedFeedRequest,
    studioIds: string[],
  ): boolean {
    const primaryKey = params.primary.providerKey;
    return (
      this.partitionIdsForProvider(
        params.tagIds,
        provider.providerKey,
        primaryKey,
      ).excludedByOtherProvider ||
      this.partitionStudioIdsForProvider(
        studioIds,
        provider.providerKey,
        primaryKey,
      ).excludedByOtherProvider ||
      this.partitionIdsForProvider(
        params.performerIds,
        provider.providerKey,
        primaryKey,
      ).excludedByOtherProvider
    );
  }

  private cloneCombinedState(
    state: CombinedFeedCursorState,
  ): CombinedFeedCursorState {
    const { responseNormal, responseRetry, ...rest } = state;
    void responseNormal;
    void responseRetry;
    return structuredClone(rest) as CombinedFeedCursorState;
  }

  private async produceCombinedPage(
    state: CombinedFeedCursorState,
    params: CombinedFeedRequest,
    retryFailed: boolean,
    budget: CombinedFetchBudget,
  ): Promise<{
    response: ScenesFeedResponseDto;
    nextState: CombinedFeedCursorState;
  }> {
    const working = this.cloneCombinedState(state);
    working.nextPage = state.nextPage;

    const now = this.combinedFeedCursors.now();
    for (const source of working.sources) {
      const failure = source.failure;
      if (!failure || typeof failure.cooldownUntil !== 'number') {
        continue;
      }
      const remaining = failure.cooldownUntil - now;
      if (remaining > 0) {
        // Passive pages must report the wait left on the absolute deadline, not
        // restart the originally reported delay.
        failure.retryAfterMs = remaining;
      } else {
        delete failure.retryAfterMs;
      }
    }

    if (working.terminal && (!retryFailed || working.limited)) {
      return this.produceTerminalCombinedPage(working, params);
    }

    if (!retryFailed) {
      const sourcesToInitialise = working.sources.filter(
        (source) => !source.initialised && !source.excludedReason,
      );
      await Promise.all(
        sourcesToInitialise.map((source) =>
          this.attemptCombinedSourceFetch(source, params, budget),
        ),
      );
      const results = await this.selectCombinedFeedResults(
        working,
        params,
        budget,
        null,
        true,
      );
      return this.buildCombinedPage(working, params, results);
    }

    const retrySources = working.sources.filter(
      (source) => !source.excludedReason && source.failure?.retryable,
    );
    for (const source of retrySources) {
      await this.attemptCombinedSourceFetch(source, params, budget);
    }
    const retryKeys = new Set(retrySources.map((source) => source.source));
    const results = await this.selectCombinedFeedResults(
      working,
      params,
      budget,
      retryKeys,
      false,
    );
    return this.buildCombinedPage(working, params, results);
  }

  private produceTerminalCombinedPage(
    state: CombinedFeedCursorState,
    params: CombinedFeedRequest,
  ): {
    response: ScenesFeedResponseDto;
    nextState: CombinedFeedCursorState;
  } {
    const totals = summarizeCombinedFeed(
      state.sources,
      state.emittedCount,
      state.dedupRemoved,
      state.limited,
    );
    const nextState = this.cloneCombinedState(state);
    nextState.token = this.combinedFeedCursors.nextToken();
    nextState.nextPage = state.nextPage + 1;
    nextState.terminal = true;
    const response: ScenesFeedResponseDto = {
      total: totals.total,
      page: state.nextPage,
      perPage: params.perPage,
      hasMore: false,
      items: [],
      totalKind: totals.totalKind,
      nextCursor: nextState.token,
      coverage: combinedFeedCoverage(state.sources),
      ...(totals.limited || state.limited ? { limited: true } : {}),
    };
    return { response, nextState };
  }

  private async selectCombinedFeedResults(
    state: CombinedFeedCursorState,
    params: CombinedFeedRequest,
    budget: CombinedFetchBudget,
    restrictSources: ReadonlySet<DiscoverySource> | null,
    allowRefill: boolean,
  ): Promise<DeduplicatedSceneResult<CombinedFeedRow>[]> {
    const activeSources = state.sources.filter(
      (source) =>
        !source.excludedReason &&
        (!restrictSources || restrictSources.has(source.source)),
    );
    const seenRefs = new Set(state.seenRefs);
    /** Deep-enough copy so this request's additions cannot rewrite a snapshot. */
    const cloneEvidenceOwners = (
      ownersByValue: ReadonlyMap<string, ReadonlySet<DiscoverySource>>,
    ): Map<string, Set<DiscoverySource>> => {
      const clone = new Map<string, Set<DiscoverySource>>();
      for (const [value, owners] of ownersByValue) {
        clone.set(value, new Set(owners));
      }
      return clone;
    };
    /**
     * URL, cross-ref and signature evidence only proves duplication across
     * sources. Each value remembers every source of the identity that emitted
     * it, so a row from a source that identity already covers is a distinct
     * row, not a repeat.
     */
    const seenEvidenceOwners = new Map<string, Set<DiscoverySource>>();
    const recordSeenEntries = (entries: readonly string[]): void => {
      for (const entry of entries) {
        const parsed = parseCombinedFeedSourceScopedEntry(entry);
        if (!parsed) {
          continue;
        }
        const owners =
          seenEvidenceOwners.get(parsed.value) ?? new Set<DiscoverySource>();
        owners.add(parsed.source);
        seenEvidenceOwners.set(parsed.value, owners);
      }
    };
    recordSeenEntries(state.seenUrls);
    recordSeenEntries(state.seenGroups);
    recordSeenEntries(state.seenSignatures);
    const selected: DeduplicatedSceneResult<CombinedFeedRow>[] = [];
    /**
     * Evidence suppresses a later identity only when the earlier identity shares
     * no source with it. Two identities that share a source can only be
     * different rows (the matcher keeps same-source ids distinct), so a prior
     * merge must never hide a distinct sibling row.
     */
    const evidenceSeenFromOtherSource = (
      evidence: Iterable<string>,
      ownersByValue: ReadonlyMap<string, ReadonlySet<DiscoverySource>>,
      sources: ReadonlySet<DiscoverySource>,
    ): boolean => {
      for (const value of evidence) {
        const owners = ownersByValue.get(value);
        if (!owners || owners.size === 0) {
          continue;
        }
        let sharesSource = false;
        for (const owner of owners) {
          if (sources.has(owner)) {
            sharesSource = true;
            break;
          }
        }
        if (!sharesSource) {
          return true;
        }
      }
      return false;
    };

    for (let iteration = 0; iteration < 16; iteration += 1) {
      if (selected.length >= params.perPage) {
        break;
      }

      let progressed = false;
      if (allowRefill) {
        for (const source of activeSources) {
          if (
            source.buffer.length > 0 ||
            source.exhausted ||
            source.failure ||
            !source.initialised
          ) {
            continue;
          }
          const beforeFetched = source.fetchedCount;
          const beforeFailure = source.failure;
          const beforeExhausted = source.exhausted;
          await this.attemptCombinedSourceFetch(source, params, budget);
          if (
            source.fetchedCount !== beforeFetched ||
            source.failure !== beforeFailure ||
            source.exhausted !== beforeExhausted
          ) {
            progressed = true;
          }
        }
      }

      const pool = activeSources.flatMap((source) => source.buffer);
      if (pool.length === 0) {
        break;
      }

      const poolByRef = new Map(
        pool.map((row) => [combinedFeedSourceRef(row), row]),
      );
      const refs = [...poolByRef.keys()];
      const { crossRefGroups } = await this.loadLibrarySceneCrossRefs(refs);
      const deduped = deduplicateScenes(pool, crossRefGroups);

      // Evidence recorded earlier in this request may suppress a row from a
      // later upstream window. Inside one dedup snapshot the matcher has
      // already decided which rows are the same scene, so a snapshot of the
      // cursor evidence is what a row in this pool is compared against.
      const seenRefsAtSnapshot = new Set(seenRefs);
      const evidenceAtSnapshot = cloneEvidenceOwners(seenEvidenceOwners);

      const identities = deduped.map((result) => {
        const resultRefs = result.matchedRefs
          .map((ref) => buildSceneSourceRef(ref.provider, ref.rawId))
          .filter((ref): ref is string => !!ref);
        const rows = resultRefs
          .map((ref) => poolByRef.get(ref))
          .filter((row): row is CombinedFeedRow => !!row);
        const urls = new Set<string>();
        const signatures = new Set<string>();
        const sources = new Set<DiscoverySource>();
        for (const row of [...rows, result.scene]) {
          sources.add(row.source);
          for (const url of combinedFeedRowUrls(row)) {
            urls.add(url);
          }
          // Use the catalog matcher's minimum evidence for the studio shortcut.
          // A title and date alone cannot identify a scene across providers.
          if (
            row.source === 'STASH' ||
            !isMeaningfulSceneTitle(row.title) ||
            !isMeaningfulSceneStudio(row.studioName)
          ) {
            continue;
          }
          const signature = combinedFeedRowSignature(row);
          if (signature) {
            signatures.add(signature);
          }
        }
        const groups = new Set<string>();
        for (const ref of result.matchedRefs) {
          const key = buildSceneSourceRef(ref.provider, ref.rawId);
          if (!key) {
            continue;
          }
          const group = crossRefGroups.get(key);
          if (group) {
            groups.add(group);
          }
        }
        const isRefSeen = resultRefs.some((ref) => seenRefsAtSnapshot.has(ref));
        const isSeen =
          isRefSeen ||
          evidenceSeenFromOtherSource(urls, evidenceAtSnapshot, sources) ||
          evidenceSeenFromOtherSource(
            signatures,
            evidenceAtSnapshot,
            sources,
          ) ||
          evidenceSeenFromOtherSource(groups, evidenceAtSnapshot, sources);
        return {
          result,
          refs: resultRefs,
          urls,
          sources,
          signatures,
          groups,
          isRefSeen,
          isSeen,
        };
      });

      /**
       * A URL, signature or library group that the matcher deliberately kept
       * apart under two or more distinct refs is ambiguous evidence: it may
       * prove one pairing but it cannot identify any of them alone. Such a
       * value is neither trusted for suppression nor persisted, so a sibling
       * emitted in one window can never hide the distinct anchor that arrives
       * on the next one. Repeated refs of one row are not distinct identities.
       */
      const evidenceOwners = new Map<string, number>();
      for (const identity of identities) {
        if (identity.isRefSeen) {
          continue;
        }
        for (const value of [
          ...identity.urls,
          ...identity.signatures,
          ...identity.groups,
        ]) {
          evidenceOwners.set(value, (evidenceOwners.get(value) ?? 0) + 1);
        }
      }
      const trustedEvidence = (values: ReadonlySet<string>): string[] =>
        [...values].filter((value) => (evidenceOwners.get(value) ?? 0) <= 1);
      for (const identity of identities) {
        identity.isSeen =
          identity.isRefSeen ||
          evidenceSeenFromOtherSource(
            trustedEvidence(identity.urls),
            evidenceAtSnapshot,
            identity.sources,
          ) ||
          evidenceSeenFromOtherSource(
            trustedEvidence(identity.signatures),
            evidenceAtSnapshot,
            identity.sources,
          ) ||
          evidenceSeenFromOtherSource(
            trustedEvidence(identity.groups),
            evidenceAtSnapshot,
            identity.sources,
          );
      }

      identities.sort((a, b) =>
        compareCombinedFeedRows(params.sort, params.direction)(
          a.result.scene,
          b.result.scene,
        ),
      );

      const roundConsumed = new Set<string>();
      const initialBySource = new Map<DiscoverySource, number>(
        activeSources.map((source) => [source.source, source.buffer.length]),
      );
      const remainingBySource = new Map<DiscoverySource, number>(
        initialBySource,
      );
      const needsRefill = (): boolean =>
        activeSources.some(
          (source) =>
            (initialBySource.get(source.source) ?? 0) > 0 &&
            (remainingBySource.get(source.source) ?? 0) === 0 &&
            !source.exhausted &&
            !source.failure,
        );
      const consumeIdentity = (identity: (typeof identities)[number]) => {
        for (const ref of identity.refs) {
          if (roundConsumed.has(ref)) {
            continue;
          }
          roundConsumed.add(ref);
          const row = poolByRef.get(ref);
          if (!row) {
            continue;
          }
          remainingBySource.set(
            row.source,
            Math.max(0, (remainingBySource.get(row.source) ?? 0) - 1),
          );
        }
      };
      const recordEvidence = (
        values: Iterable<string>,
        sources: ReadonlySet<DiscoverySource>,
        push: (entry: string) => void,
      ): void => {
        for (const value of values) {
          for (const source of sources) {
            const known =
              seenEvidenceOwners.get(value) ?? new Set<DiscoverySource>();
            if (known.has(source)) {
              continue;
            }
            known.add(source);
            seenEvidenceOwners.set(value, known);
            push(combinedFeedSourceScopedEntry(source, value));
          }
        }
      };

      let pickedThisRound = 0;
      let refillPending = false;
      for (const identity of identities) {
        if (identity.isSeen) {
          consumeIdentity(identity);
          state.dedupRemoved += identity.refs.length;
          // The consumed seen rows may have been a source's last buffered head:
          // refill before letting a lower-priority old row go out.
          if (needsRefill()) {
            refillPending = true;
            break;
          }
          continue;
        }

        consumeIdentity(identity);
        for (const ref of identity.refs) {
          if (!seenRefs.has(ref)) {
            seenRefs.add(ref);
            state.seenRefs.push(ref);
          }
        }
        recordEvidence(
          trustedEvidence(identity.urls),
          identity.sources,
          (entry) => state.seenUrls.push(entry),
        );
        recordEvidence(
          trustedEvidence(identity.signatures),
          identity.sources,
          (entry) => state.seenSignatures.push(entry),
        );
        recordEvidence(
          trustedEvidence(identity.groups),
          identity.sources,
          (entry) => state.seenGroups.push(entry),
        );
        state.dedupRemoved += Math.max(0, identity.refs.length - 1);
        selected.push(identity.result);
        pickedThisRound += 1;

        if (selected.length >= params.perPage) {
          break;
        }
        // Never emit past the point where a source emptied while it still has
        // more upstream pages: refill it first so the head merge stays sorted.
        if (needsRefill()) {
          break;
        }
      }

      for (const source of activeSources) {
        source.buffer = source.buffer.filter(
          (row) => !roundConsumed.has(combinedFeedSourceRef(row)),
        );
      }

      if (pickedThisRound === 0 && !progressed && !refillPending) {
        break;
      }
    }

    if (
      selected.length < params.perPage &&
      activeSources.some(
        (source) =>
          !source.exhausted && !source.failure && source.buffer.length === 0,
      )
    ) {
      state.limited = true;
    }

    return selected;
  }

  private async attemptCombinedSourceFetch(
    source: CombinedFeedSourceState,
    params: CombinedFeedRequest,
    budget: CombinedFetchBudget,
  ): Promise<void> {
    const now = this.combinedFeedCursors.now();
    if (source.failure?.cooldownUntil && source.failure.cooldownUntil > now) {
      source.failure.retryAfterMs = source.failure.cooldownUntil - now;
      return;
    }
    if (source.providerKey) {
      await this.fetchCombinedProviderSource(source, params, budget);
    } else {
      await this.fetchCombinedLocalSource(source, params, budget);
    }
  }

  private consumeCombinedFetchBudget(
    source: CombinedFeedSourceState,
    budget: CombinedFetchBudget,
  ): boolean {
    if (
      budget.remaining <= 0 ||
      this.combinedFeedCursors.now() >= budget.deadline
    ) {
      return false;
    }
    const used = budget.perSource.get(source.source) ?? 0;
    if (used >= SCENES_COMBINED_LIMITS.maxFetchesPerSourcePerRequest) {
      return false;
    }
    budget.remaining -= 1;
    budget.perSource.set(source.source, used + 1);
    return true;
  }

  private async fetchCombinedProviderSource(
    source: CombinedFeedSourceState,
    params: CombinedFeedRequest,
    budget: CombinedFetchBudget,
  ): Promise<void> {
    if (!this.consumeCombinedFetchBudget(source, budget)) {
      this.markCombinedSourceLimited(source);
      return;
    }
    const provider = params.providers.find(
      (candidate) => candidate.providerKey === source.providerKey,
    );
    if (!provider) {
      source.failure = { reason: 'UNAVAILABLE', retryable: true };
      source.initialised = true;
      return;
    }

    const pageNumber = Math.max(1, source.nextPage);
    const pageSize = this.combinedSourcePageSize(params.perPage);
    const timeout = Math.max(
      1,
      budget.deadline - this.combinedFeedCursors.now(),
    );

    try {
      const result = await withCombinedFeedTimeout(
        this.fetchProviderScenesFeed(provider, params.primary.providerKey, {
          page: pageNumber,
          perPage: pageSize,
          sort: params.sort,
          direction: params.direction,
          tagIds: params.tagIds,
          tagMode: params.tagMode,
          favorites: params.favorites,
          studioIds: source.resolvedStudioIds,
          performerIds: params.performerIds,
          performerMode: params.performerMode,
        }),
        timeout,
      );
      const advance = this.applyCombinedProviderResult(
        source,
        provider.providerKey,
        result,
        pageSize,
      );
      if (!source.failure && advance) {
        source.nextPage = pageNumber + 1;
      }
    } catch (error) {
      source.failure = this.classifyCombinedFailure(error);
      this.logger.warn(
        `Combined scenes feed omitted ${source.source} for this page.`,
      );
    } finally {
      source.initialised = true;
    }
  }

  /**
   * Applies one provider page. Returns false when the offset must not advance
   * because the payload cannot reach a known positive total (for example an
   * empty or malformed page): that source stops with INCOMPLETE coverage so the
   * original mismatch is not skipped by scanning further pages.
   */
  private applyCombinedProviderResult(
    source: CombinedFeedSourceState,
    providerKey: ConfiguredCatalogProvider['providerKey'],
    result: ProviderScenesFeedResult,
    pageSize: number,
  ): boolean {
    const scenes = Array.isArray(result?.scenes) ? result.scenes : [];
    const baseRank = source.fetchedCount;
    const rows: SourcedScene[] = scenes.map((scene, index) => ({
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
      source: providerKey,
      sourceUrls: scene.sourceUrls,
      performerNames: scene.performerNames,
      ...(scene.trendingEvidence
        ? { trendingEvidence: scene.trendingEvidence }
        : {}),
      sequenceIndex: baseRank + index,
    }));

    source.buffer.push(...rows);
    source.fetchedCount += rows.length;
    const reportedTotal =
      typeof result?.total === 'number' && Number.isFinite(result.total)
        ? Math.max(0, Math.trunc(result.total))
        : null;
    source.total = reportedTotal ?? source.total;
    source.totalKnown =
      reportedTotal !== null &&
      (result as { totalKnown?: unknown }).totalKnown !== false;
    source.lastPageFull = rows.length >= pageSize;

    if (source.totalKnown && source.fetchedCount < source.total) {
      if (rows.length === 0) {
        source.exhausted = true;
        source.degradedReason ??= 'INCOMPLETE';
        source.failure = undefined;
        return false;
      }
    }

    source.exhausted = source.totalKnown
      ? source.fetchedCount >= source.total
      : !source.lastPageFull;

    if ((result as { incomplete?: unknown }).incomplete === true) {
      source.degradedReason = 'INCOMPLETE';
    }
    const trendingState = result?.trendingStatus?.state;
    if (trendingState === 'BUILDING') {
      source.degradedReason ??= 'BUILDING';
    } else if (trendingState === 'STALE') {
      source.degradedReason ??= 'STALE';
    } else if (trendingState === 'FAILED') {
      source.failure = { reason: 'UNAVAILABLE', retryable: true };
      source.exhausted = false;
      return false;
    }

    source.failure = undefined;
    return true;
  }

  private async fetchCombinedLocalSource(
    source: CombinedFeedSourceState,
    params: CombinedFeedRequest,
    budget: CombinedFetchBudget,
  ): Promise<void> {
    if (!this.consumeCombinedFetchBudget(source, budget)) {
      this.markCombinedSourceLimited(source);
      return;
    }
    const pageNumber = Math.max(1, source.nextPage);
    const pageSize = this.combinedSourcePageSize(params.perPage);
    const timeout = Math.max(
      1,
      budget.deadline - this.combinedFeedCursors.now(),
    );

    try {
      const feed: LegacyLocalFeed | null = await withCombinedFeedTimeout(
        params.fetchLocal(pageNumber, pageSize),
        timeout,
      );
      if (!feed) {
        source.excludedReason = 'FILTER';
        source.exhausted = true;
        return;
      }
      const baseRank = source.fetchedCount;
      const rows: CombinedFeedRow[] = feed.items.map((item, index) => ({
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
        sequenceIndex: baseRank + index,
        localItem: item,
      }));
      source.buffer.push(...rows);
      source.fetchedCount += rows.length;
      source.total =
        typeof feed.total === 'number' && Number.isFinite(feed.total)
          ? Math.max(0, Math.trunc(feed.total))
          : source.fetchedCount;
      source.totalKnown = true;
      source.lastPageFull = rows.length >= pageSize;
      source.exhausted =
        feed.hasMore === false || source.fetchedCount >= source.total;
      // Only real local fallback rows make TRENDING partially unsupported; an
      // empty local library must not turn a healthy empty feed into a fault.
      if (params.sort === 'TRENDING' && rows.length > 0) {
        source.degradedReason ??= 'UNSUPPORTED';
      }
      source.failure = undefined;
      source.nextPage = pageNumber + 1;
    } catch (error) {
      source.failure = this.classifyCombinedFailure(error);
      this.logger.warn('Failed to query Stash scenes for the combined feed.');
    } finally {
      source.initialised = true;
    }
  }

  private markCombinedSourceLimited(source: CombinedFeedSourceState): void {
    source.limited = true;
    source.degradedReason ??= 'LIMIT';
    source.initialised = true;
  }

  private classifyCombinedFailure(error: unknown): CombinedFeedSourceFailure {
    const retryAfterMs = readCombinedRetryAfterMs(error);
    if (retryAfterMs !== undefined) {
      return {
        reason: 'RATE_LIMITED',
        retryable: true,
        ...(typeof retryAfterMs === 'number'
          ? {
              retryAfterMs,
              cooldownUntil:
                this.combinedFeedCursors.now() + Math.max(0, retryAfterMs),
            }
          : {}),
      };
    }
    if (isCombinedTimeoutError(error)) {
      return { reason: 'TIMEOUT', retryable: true };
    }
    if (hasCombinedFlag(error, 'incomplete')) {
      return { reason: 'INCOMPLETE', retryable: true };
    }
    return { reason: 'UNAVAILABLE', retryable: true };
  }

  private async buildCombinedPage(
    state: CombinedFeedCursorState,
    params: CombinedFeedRequest,
    results: DeduplicatedSceneResult<CombinedFeedRow>[],
  ): Promise<{
    response: ScenesFeedResponseDto;
    nextState: CombinedFeedCursorState;
  }> {
    const winners = results.map((result) => result.scene);
    const winnerRefs = results
      .flatMap((result) =>
        result.matchedRefs.map((ref) =>
          buildSceneSourceRef(ref.provider, ref.rawId),
        ),
      )
      .filter((ref): ref is string => !!ref);
    const { stashOwnedRefs, membership } =
      await this.loadLibrarySceneCrossRefs(winnerRefs);

    const stashdbRawIds = winners
      .filter((scene) => scene.source === 'STASHDB')
      .map((scene) => scene.rawId);
    const stashdbStatuses =
      stashdbRawIds.length > 0
        ? await this.sceneStatusService.resolveForScenes(stashdbRawIds)
        : new Map<string, SceneStatusDto>();

    const emittedCount = state.emittedCount + winners.length;
    const totals = summarizeCombinedFeed(
      state.sources,
      emittedCount,
      state.dedupRemoved,
      state.limited,
    );
    const hasMore = combinedFeedHasMore(state.sources);

    if (this.shouldFailCombinedFeed(state, winners.length)) {
      throw new BadGatewayException({
        statusCode: 502,
        message: 'No catalog source returned scenes for this feed.',
        coverage: combinedFeedCoverage(state.sources),
      });
    }

    const nextState = this.cloneCombinedState(state);
    nextState.token = this.combinedFeedCursors.nextToken();
    nextState.nextPage = state.nextPage + 1;
    nextState.emittedCount = emittedCount;
    nextState.terminal = !hasMore;

    const response: ScenesFeedResponseDto = {
      total: totals.total,
      page: state.nextPage,
      perPage: params.perPage,
      hasMore,
      items: results.map((result) =>
        this.toFeedDtoFromWinner(
          result.scene,
          [
            ...new Set([
              ...result.sources,
              ...result.matchedRefs.flatMap(
                ({ provider, rawId }) =>
                  membership.get(buildSceneSourceRef(provider, rawId) ?? '') ??
                  [],
              ),
            ]),
          ],
          result.matchedRefs,
          state.primaryProviderKey,
          stashdbStatuses,
          stashOwnedRefs,
          result.matchReasons,
        ),
      ),
      totalKind: totals.totalKind,
      nextCursor: nextState.token,
      coverage: combinedFeedCoverage(state.sources),
      ...(totals.limited || state.limited ? { limited: true } : {}),
    };

    return { response, nextState };
  }

  private shouldFailCombinedFeed(
    state: CombinedFeedCursorState,
    emittedThisPage: number,
  ): boolean {
    const relevantCatalogs = state.sources.filter(
      (source) => !!source.providerKey && !source.excludedReason,
    );
    if (relevantCatalogs.length === 0) {
      return false;
    }
    const allCatalogsFailed = relevantCatalogs.every(
      (source) => !!source.failure,
    );
    if (!allCatalogsFailed || state.emittedCount > 0 || emittedThisPage > 0) {
      return false;
    }
    const local = state.sources.find((source) => source.source === 'STASH');
    const localEmpty =
      !local ||
      !!local.excludedReason ||
      !!local.failure ||
      local.fetchedCount === 0;
    return localEmpty;
  }

  private commitCombinedContinuation(
    state: CombinedFeedCursorState | null,
    response: ScenesFeedResponseDto,
    nextState: CombinedFeedCursorState,
    fingerprint: string,
    retryFailed: boolean,
    cacheResponse = true,
  ): void {
    const stored = this.combinedFeedCursors.set(nextState);
    if (!stored) {
      const limitedTerminal = this.createLimitedTerminalState(nextState);
      this.combinedFeedCursors.set(limitedTerminal);
      response.nextCursor = limitedTerminal.token;
      response.limited = true;
      response.hasMore = false;
      if (response.totalKind === 'EXACT') {
        response.totalKind = 'ESTIMATED';
      }
    }

    if (state && cacheResponse) {
      if (retryFailed) {
        state.responseRetry = response;
      } else {
        state.responseNormal = response;
      }
    }

    // A selective retry continuation only covers the retried sources; sharing
    // it as a page-only hint would skip the healthy sources' pending rows.
    if (!retryFailed) {
      this.combinedFeedCursors.rememberLegacy(
        fingerprint,
        nextState.nextPage,
        response.nextCursor ?? nextState.token,
      );
    }
  }

  private createLimitedTerminalState(
    state: CombinedFeedCursorState,
  ): CombinedFeedCursorState {
    const now = this.combinedFeedCursors.now();
    return {
      ...state,
      token: this.combinedFeedCursors.nextToken(),
      sources: state.sources.map((source) => ({
        ...source,
        buffer: [],
        exhausted: true,
        failure: source.failure ? { ...source.failure } : undefined,
      })),
      seenRefs: [],
      seenUrls: [],
      seenSignatures: [],
      seenGroups: [],
      limited: true,
      terminal: true,
      createdAt: now,
      lastUsedAt: now,
      responseNormal: undefined,
      responseRetry: undefined,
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
    const stashResult = await this.resolveStashAvailability(
      scene.id,
      targetProvider.providerKey,
    );
    const stash = stashResult.stash;
    const stashCheck = await this.resolveStashCheck(
      scene.id,
      stashResult.state,
      targetProvider.providerKey,
      primary.providerKey,
    );

    const [status, studioFavorite, networkFavorite, whisparr] =
      await Promise.all([
        whisparrRequestable
          ? this.sceneStatusService.resolveForScene(scene.id)
          : Promise.resolve<SceneStatusDto>(
              stash?.exists
                ? { state: 'AVAILABLE' }
                : { state: 'NOT_REQUESTED' },
            ),
        targetProvider.providerKey === 'TPDB' && scene.studioId
          ? (this.prisma.catalogFavorite?.findUnique?.({
              where: {
                provider_entityType_entityId: {
                  provider: 'TPDB',
                  entityType: 'STUDIO',
                  entityId: scene.studioId,
                },
              },
            }) ?? Promise.resolve(null))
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
      stashCheck,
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

    const exact = scenes.totalKnown !== false && scenes.incomplete !== true;
    const hasMore = exact
      ? options.page * options.perPage < scenes.total
      : scenes.scenes.length >= options.perPage;

    return {
      total: scenes.total,
      page: options.page,
      perPage: options.perPage,
      hasMore,
      ...(exact
        ? {}
        : {
            totalKind: scenes.total > 0 ? 'ESTIMATED' : 'UNKNOWN',
            limited: true,
          }),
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
  ): Promise<ProviderScenesFeedResult> {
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
          (result.trendingStatus.state === 'BUILDING' ||
            result.trendingStatus.state === 'FAILED') &&
          result.trendingStatus.trackedCount === 0
        ) {
          this.tpdbTrendingService.triggerRefreshIfDue('feed-request');
        }
        return result;
      }

      if (options.sort === 'TRENDING') {
        // No ranked snapshot service is available, so keep the legacy native
        // adapter request instead of claiming a filtered ranked order.
        const adapter = this.tpdbAdapter;
        if (!adapter) {
          return { total: 0, scenes: [] };
        }
        return adapter.getScenesBySort({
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
              ? {
                  tagIds: partitionedTags.matchingIds,
                  mode: options.tagMode,
                }
              : undefined,
        });
      }

      return this.fetchFilteredTpdbScenes(
        provider,
        options,
        partitionedTags.matchingIds,
        partitionedStudios.matchingIds,
        partitionedPerformers.matchingIds,
      );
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
        ? {
            favoriteNetworkIds: networkFavorites.map(
              ({ studioId }) => studioId,
            ),
          }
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

  private assertSceneQuery(
    source: DiscoverySourceFilter,
    selection: SceneFeedSelection,
    input: DiscoveryCapabilitiesInput,
  ): void {
    const { sort, performerIds, performerMode, tagIds, tagMode, studioIds } =
      selection;
    const { primarySource } = input;
    const label = DISCOVERY_CAPABILITY_SOURCE_LABELS[source];
    const choice = findDiscoveryCapabilityChoice(
      buildDiscoveryCapabilities(input),
      'SCENES',
      source,
      sort,
    );
    if (!choice) {
      throw new BadRequestException(`Unsupported scene sort for ${label}.`);
    }
    // The combined feed can replay its legacy interleave of native ranks.
    // Its filter rules still apply when that sort is requested.
    if (!choice.supported && !(source === 'ALL' && sort === 'TRENDING')) {
      if (
        source === 'ALL' &&
        (sort === 'CREATED_AT' || sort === 'UPDATED_AT')
      ) {
        const label = sort === 'CREATED_AT' ? 'Creation time' : 'Update time';
        throw new BadRequestException(
          `${label} is per source and cannot be compared across All Sources. Use Release Date or Title, or choose one catalog source.`,
        );
      }
      if (sort === 'POPULARITY' && source === 'ALL') {
        throw new BadRequestException(
          `${choice.reason} Select StashDB or FansDB to sort scenes by popularity.`,
        );
      }
      if (sort === 'POPULARITY' && source === 'TPDB') {
        const fallback = choice.fallback?.sort ?? 'DATE';
        throw new BadRequestException(
          `ThePornDB does not support sorting scenes by popularity. Use ${DISCOVERY_CAPABILITY_SORT_LABELS[fallback]}.`,
        );
      }
      throw new BadRequestException(choice.reason);
    }

    const { filters } = choice;
    const hasNetworkStudio = studioIds.some(
      (id) =>
        NETWORK_STUDIO_PREFIX.test(id) ||
        (primarySource !== null &&
          NETWORK_STUDIO_PREFIX.test(
            decodeCatalogEntityId(id, primarySource).externalId,
          )),
    );
    if (!filters.networkStudios && hasNetworkStudio) {
      const restriction =
        source === 'ALL' ? ' when ThePornDB is configured' : '';
      throw new BadRequestException(
        `${label} does not support network studios${restriction}. Choose an individual studio.`,
      );
    }

    this.assertSceneAndSources(
      performerMode,
      performerIds,
      'performers',
      primarySource,
    );
    this.assertSceneAndSources(tagMode, tagIds, 'tags', primarySource);

    const countSelections = (ids: string[]) =>
      source === 'ALL' || source === 'STASH' || !primarySource
        ? ids.length
        : this.partitionIdsForProvider(ids, source, primarySource).matchingIds
            .length;
    const studioCount =
      source === 'ALL' || source === 'STASH' || !primarySource
        ? studioIds.length
        : this.partitionStudioIdsForProvider(studioIds, source, primarySource)
            .matchingIds.length;
    const counts = [
      [countSelections(performerIds), filters.maxPerformers, 'performer'],
      [studioCount, filters.maxStudios, 'studio'],
      [countSelections(tagIds), filters.maxTags, 'tag'],
    ] as const;
    for (const [count, max, noun] of counts) {
      if (count > max) {
        const limit = max === 1 ? `one ${noun}` : `${max} ${noun}s`;
        throw new BadRequestException(
          `${label} filtered scenes support at most ${limit}. Reduce the selection to ${limit}.`,
        );
      }
    }
  }

  private assertSceneAndSources(
    mode: SceneTagMatchMode,
    ids: string[],
    noun: 'performers' | 'tags',
    primarySource: CatalogProviderKey | null,
  ): void {
    if (mode !== 'AND' || ids.length < 2) {
      return;
    }
    const sources = new Set<DiscoverySource>();
    for (const id of ids) {
      if (id.startsWith('stash:')) {
        sources.add('STASH');
        continue;
      }
      // Local Stash ignores unqualified ids. Use a catalog key only to decode
      // qualified ids when there is no primary catalog in this route.
      const decoded = decodeCatalogEntityId(id, primarySource ?? 'STASHDB');
      if (decoded.externalId && (primarySource || decoded.qualified)) {
        sources.add(decoded.provider);
      }
    }
    if (sources.size > 1) {
      throw new BadRequestException(
        `AND cannot match ${noun} across sources. Use OR or choose IDs from one source.`,
      );
    }
  }

  /**
   * Ordinary ThePornDB scene queries go through the shared filtered helper so
   * every filter is applied upstream or proven locally inside a fixed budget:
   * one tag, one studio and one to four performers with AND/OR semantics,
   * favorites intersected with explicit filters and applied before paging, and
   * no silent use of only the first filter when a larger set is unsupported.
   */
  private async fetchFilteredTpdbScenes(
    provider: ConfiguredCatalogProvider,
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
    tagIds: string[],
    studioIds: string[],
    performerIds: string[],
  ): Promise<StashdbTrendingScenesResult> {
    if (!this.tpdbAdapter) {
      return { total: 0, scenes: [] };
    }
    const unfiltered =
      tagIds.length === 0 &&
      studioIds.length === 0 &&
      performerIds.length === 0 &&
      !options.favorites;
    if (unfiltered && options.perPage <= TPDB_FILTERED_SCENES_LIMITS.pageSize) {
      // One unfiltered page below the provider limit is already exact: the
      // adapter applies the native order, count and page slice. Keeping this
      // path also preserves the combined feed's surplus-row buffering for an
      // overfull upstream page that the filtered helper treats as malformed.
      return this.tpdbAdapter.getScenesBySort({
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        page: options.page,
        perPage: options.perPage,
        sort: options.sort,
        direction: options.direction,
      });
    }
    const favorites = options.favorites
      ? await this.loadTpdbFavoriteIds()
      : undefined;

    return getTpdbFilteredScenes(
      this.tpdbAdapter,
      {
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        page: options.page,
        perPage: options.perPage,
        sort: options.sort,
        direction: options.direction,
        ...(tagIds.length > 0
          ? { tagFilter: { tagIds: [...tagIds], mode: options.tagMode } }
          : {}),
        ...(studioIds.length > 0 ? { studioIds: [...studioIds] } : {}),
        ...(performerIds.length > 0
          ? {
              performerIds: [...performerIds],
              performerMode: options.performerMode,
            }
          : {}),
        ...(options.favorites ? { favorites: options.favorites } : {}),
      },
      favorites,
    );
  }

  private async loadTpdbFavoriteIds(): Promise<TpdbFilteredScenesFavorites> {
    const favoriteRows =
      (await this.prisma.catalogFavorite?.findMany?.({
        where: { provider: 'TPDB' },
        select: { entityType: true, entityId: true },
      })) ?? [];

    return {
      performerIds: favoriteRows
        .filter((row) => row.entityType === 'PERFORMER')
        .map((row) => row.entityId),
      studioIds: favoriteRows
        .filter((row) => row.entityType === 'STUDIO')
        .map((row) => row.entityId),
    };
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

  private toFeedDtoFromWinner(
    scene: SourcedScene,
    sources: DiscoverySource[],
    matchedRefs: CatalogEntityRef<DiscoverySource>[],
    primaryProviderKey: CatalogProviderKey,
    stashdbStatuses: Map<string, SceneStatusDto>,
    stashOwnedRefs: Set<string>,
    matchReasons?: readonly CatalogMatchReason[],
  ): ScenesFeedItemDto {
    if (scene.source === 'STASH' && scene.localItem) {
      return this.toLocalScene(scene.localItem, sources, matchReasons);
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
        id: encodeCatalogEntityId(
          scene.source,
          scene.rawId,
          primaryProviderKey,
        ),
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
      matchReasons,
    );
  }

  private toLocalScene(
    item: LibrarySceneFeedItemDto,
    sources = item.sources,
    matchReasons?: readonly CatalogMatchReason[],
  ): ScenesFeedItemDto {
    return {
      ...item,
      id: `stash:${item.id}`,
      studioId: item.studioId ? `stash:${item.studioId}` : null,
      sources: sources ?? ['STASH'],
      status: { state: 'AVAILABLE' },
      requestable: false,
      ...(matchReasons && matchReasons.length > 0
        ? { matchReasons: [...matchReasons] }
        : {}),
    };
  }

  private async resolveStashAvailability(
    stashId: string,
    activeCatalogProviderKey: CatalogProviderKey | null,
  ): Promise<{
    stash: SceneStashAvailabilityDto | null;
    state: SceneStashCheckState;
  }> {
    try {
      if (!activeCatalogProviderKey) {
        return { stash: null, state: 'NOT_CONFIGURED' };
      }

      const integration = await this.integrationsService.findOne(
        IntegrationType.STASH,
      );

      if (
        !integration.enabled ||
        integration.status !== IntegrationStatus.CONFIGURED
      ) {
        return { stash: null, state: 'NOT_CONFIGURED' };
      }

      const baseUrl = integration.baseUrl?.trim();
      if (!baseUrl) {
        return { stash: null, state: 'NOT_CONFIGURED' };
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

      // Only the public copy contract leaves this service. Fallback matches
      // also carry SOURCE_IDENTITY evidence (file paths, sizes and source
      // metadata) that must stay available to import review in the adapter
      // result, not leak through the scene-details response.
      const publicCopies: SceneStashCopyDto[] = copies.map((copy) => ({
        id: copy.id,
        viewUrl: copy.viewUrl,
        width: copy.width,
        height: copy.height,
        label: copy.label,
      }));

      return {
        stash: {
          exists: publicCopies.length > 0,
          hasMultipleCopies: publicCopies.length > 1,
          copies: publicCopies,
        },
        state: publicCopies.length > 0 ? 'AVAILABLE' : 'NOT_FOUND',
      };
    } catch (error) {
      return {
        stash: null,
        state:
          error instanceof StashAvailabilityIncompleteException
            ? 'INCOMPLETE'
            : 'UNAVAILABLE',
      };
    }
  }

  private async resolveStashCheck(
    sceneId: string,
    liveState: SceneStashCheckState,
    targetProviderKey: CatalogProviderKey,
    primaryProviderKey: CatalogProviderKey,
  ): Promise<SceneStashCheckDto> {
    let lastVerifiedAt: string | null = null;
    let lastVerifiedAvailable: boolean | null = null;

    if (targetProviderKey === primaryProviderKey) {
      try {
        const row = await this.prisma.sceneIndex?.findUnique?.({
          where: { stashId: sceneId },
          select: {
            stashAvailable: true,
            stashLastSyncedAt: true,
          },
        });
        if (row?.stashLastSyncedAt) {
          lastVerifiedAt = new Date(row.stashLastSyncedAt).toISOString();
          lastVerifiedAvailable =
            typeof row.stashAvailable === 'boolean' ? row.stashAvailable : null;
        }
      } catch {
        // A cache read failure must not replace the live answer with absence.
      }
    }

    if (liveState === 'AVAILABLE') {
      // A live file-backed match wins over a stale negative cache entry.
      if (lastVerifiedAvailable !== true) {
        lastVerifiedAt = null;
      }
      lastVerifiedAvailable = true;
    }

    return {
      state: liveState,
      lastVerifiedAt,
      lastVerifiedAvailable,
    };
  }

  private toScenesFeedItem(
    scene: Pick<
      SceneWithTrendingEvidence,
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
      | 'trendingEvidence'
    >,
    source: CatalogProviderKey,
    sources: DiscoverySource[],
    status: SceneStatusDto,
    requestable: boolean,
    matchReasons?: readonly CatalogMatchReason[],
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
      ...(matchReasons && matchReasons.length > 0
        ? { matchReasons: [...matchReasons] }
        : {}),
      ...(source === 'TPDB' && scene.trendingEvidence
        ? { trendingEvidence: scene.trendingEvidence }
        : {}),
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
      const isNetwork = NETWORK_STUDIO_PREFIX.test(rawValue);
      const inner = rawValue.replace(NETWORK_STUDIO_PREFIX, '');
      if (inner.startsWith('stash:')) continue;
      const decoded = decodeCatalogEntityId(inner, primaryProvider);
      if (decoded.provider === targetProvider && decoded.externalId) {
        matchingIds.push(
          isNetwork ? `network:${decoded.externalId}` : decoded.externalId,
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

function readCombinedRetryAfterMs(error: unknown): number | null | undefined {
  if (!error || typeof error !== 'object' || !('retryAfterMs' in error)) {
    return undefined;
  }
  const value = (error as { retryAfterMs?: unknown }).retryAfterMs;
  if (value === null) {
    return null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.max(0, value);
  }
  return undefined;
}

function isCombinedTimeoutError(error: unknown): boolean {
  return hasCombinedFlag(error, 'timedOut');
}

function hasCombinedFlag(error: unknown, flag: string): boolean {
  return (
    !!error &&
    typeof error === 'object' &&
    (error as Record<string, unknown>)[flag] === true
  );
}
