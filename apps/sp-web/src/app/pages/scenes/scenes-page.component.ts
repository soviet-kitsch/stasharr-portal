import {
  discoverySourceOptions,
  readSourceFilter,
  type DiscoverySourceFilter,
} from '../../core/api/discovery-source';
import { isStudioNetwork, studioOptionsForGroup } from '../../shared/studio-options';
import {
  discoveryCapabilitiesFailure,
  discoveryFallbackParams,
  findDiscoveryChoice,
  readDiscoveryCapabilitiesRouteState,
  readDiscoveryFilterBounds,
  listSupportedTrendingChoices,
  type DiscoveryCapabilitiesFailedRouteData,
  type DiscoveryCapabilitiesRouteData,
  type DiscoveryCapabilitiesRouteState,
} from '../../core/discovery/discovery-capabilities.route-state';
import type {
  DiscoveryCapabilities,
  DiscoveryCapabilityFilters,
  DiscoveryCapabilitySort,
  DiscoveryCapabilitySource,
} from '../../core/discovery/discovery-capabilities.types';
import { DISCOVERY_CAPABILITIES_TIMEOUT_MS } from '../../core/discovery/discovery-capabilities.resolver';
import { DiscoveryCapabilitiesService } from '../../core/discovery/discovery-capabilities.service';
import {
  FeedState,
  FeedStateCache,
  injectFeedStateMemory,
} from '../../core/navigation/feed-state-memory';
import {
  FeedPaginationPolicy,
  mergeFeedPage,
  readFeedPageFailure,
  unexpectedPageMessage,
} from '../../core/navigation/feed-pagination';
import {
  AfterViewInit,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  OnDestroy,
  OnInit,
  ViewChild,
  afterNextRender,
  computed,
  inject,
  signal,
} from '@angular/core';
import { HttpErrorResponse } from '@angular/common/http';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import {
  Subject,
  Subscription,
  TimeoutError,
  catchError,
  distinctUntilChanged,
  finalize,
  map,
  of,
  switchMap,
  takeUntil,
  timer,
  timeout,
} from 'rxjs';
import { Message } from 'primeng/message';
import { MultiSelect } from 'primeng/multiselect';
import { ProgressSpinner } from 'primeng/progressspinner';
import { Select } from 'primeng/select';
import { DiscoverService } from '../../core/api/discover.service';
import { integrationLabel } from '../../core/api/integrations.types';
import {
  PerformerStudioOption,
  SceneFavoritesFilter,
  SceneFeedCoverageEntry,
  SceneFeedCoverageReason,
  SceneFeedSort,
  SceneFeedTotalKind,
  ScenesFeedResponse,
  ScenesFeedTrendingStatus,
  SceneExplorerItem,
  SceneRequestContext,
  SortDirection,
  SceneTagMatchMode,
  SceneTagOption,
  SceneTrendingEvidence,
  CatalogMatchProvenance,
  catalogMatchProvenance,
  isSceneStatusRequestable,
} from '../../core/api/discover.types';
import { RuntimeHealthService } from '../../core/api/runtime-health.service';
import { SetupStatusStore } from '../../core/api/setup-status.store';
import {
  type SceneCardBadge,
  SceneCardComponent,
} from '../../shared/scene-card/scene-card.component';
import { SceneRequestModalComponent } from '../../shared/scene-request-modal/scene-request-modal.component';
import {
  buildReadinessPageAlert,
  firstUseEmptyStateCopy,
  initialIndexingGuidance,
} from '../../shared/readiness/first-run-readiness.utils';

import {
  PerformerPickerComponent,
  PerformerSelection,
} from '../../shared/performer-picker/performer-picker.component';

type FavoritesFilterOption = 'NONE' | SceneFavoritesFilter;
interface MultiSelectOption {
  label: string;
  value: string;
}

interface MultiSelectGroup {
  label: string;
  items: MultiSelectOption[];
}

interface SelectedStudioChip {
  id: string;
  label: string;
}

interface ScenesPageFeedState extends FeedState<SceneExplorerItem> {
  readonly source: DiscoverySourceFilter;
  readonly sort: SceneFeedSort;
  readonly direction: SortDirection;
  readonly trendingStatus: ScenesFeedTrendingStatus | null;
  readonly nextCursor: string | null;
  readonly totalKind: SceneFeedTotalKind | null;
  readonly coverage: readonly SceneFeedCoverageEntry[];
  readonly limited: boolean;
  readonly cursorExpired: boolean;
  readonly retryCooldownUntil?: number | null;
}

interface FilterPill {
  readonly id: string;
  readonly group: string;
  readonly value: string;
}

type TrendingPanelTone = 'info' | 'warning' | 'danger';

/** Text-first status evidence for the single-source ThePornDB Trending scope. */
interface TpdbTrendingPanel {
  readonly tone: TrendingPanelTone;
  readonly testId: string;
  readonly title: string;
  readonly explanation: string;
  readonly metrics: string;
  readonly publication: string;
}

const ISO_DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const TRENDING_CONFIDENCES: readonly SceneTrendingEvidence['confidence'][] = [
  'EARLY',
  'SEVEN_DAY',
  'GAP',
];

interface SceneUrlState {
  sort: SceneFeedSort;
  direction: SortDirection;
  favorites: FavoritesFilterOption;
  source: DiscoverySourceFilter;
  mode: SceneTagMatchMode;
  tagIds: string[];
  tagNamesById: Map<string, string>;
  studioIds: string[];
  studioNamesById: Map<string, string>;
  performers: PerformerSelection[];
  performerMode: SceneTagMatchMode;
  /** Raw source/sort values the server does not offer, kept for the blocked scope. */
  sourceIssue: string | null;
  sortIssue: string | null;
}

const SCENES_SURFACE = 'SCENES' as const;
/** Sort control command: ALL cannot rank across sources, so it opens a scoped choice. */
const TRENDING_CHOOSER_VALUE = 'TRENDING_CHOOSER';
const SCENES_SORT_ORDER: readonly SceneFeedSort[] = [
  'TRENDING',
  'DATE',
  'TITLE',
  'CREATED_AT',
  'UPDATED_AT',
  'POPULARITY',
];

function isSceneFeedSort(value: DiscoveryCapabilitySort | null): value is SceneFeedSort {
  return (
    value !== null &&
    (['DATE', 'TRENDING', 'POPULARITY', 'TITLE', 'CREATED_AT', 'UPDATED_AT'] as const).includes(
      value as SceneFeedSort,
    )
  );
}

function sourceKey(value: string): string {
  return value.trim().toUpperCase();
}

const COVERAGE_REASON_COPY: Readonly<Record<SceneFeedCoverageReason, string>> = {
  RATE_LIMITED: 'rate limited',
  TIMEOUT: 'timed out',
  UNAVAILABLE: 'unavailable',
  INCOMPLETE: 'returned incomplete data',
  FILTER: 'filtered out',
  LIMIT: 'capped by the per-source limit',
  BUILDING: 'still building its ranking',
  STALE: 'using a stale ranking',
  UNSUPPORTED: 'does not support these filters',
};

/**
 * Truthful guidance for an explicitly requested All Sources rank when the
 * server matrix is delayed, failed or absent. A blended order is never a safe
 * guess, so the client names the constraint and offers the DATE default.
 */
const LEGACY_ALL_TRENDING_REASON =
  'Trending ranks are per source. All Sources cannot rank scenes across catalogs, and discovery options are unavailable. Open Release Date, or choose one catalog source to use its ranked Trending.';

@Component({
  selector: 'app-scenes-page',
  imports: [
    FormsModule,
    Message,
    ProgressSpinner,
    Select,
    MultiSelect,
    RouterLink,
    PerformerPickerComponent,
    SceneCardComponent,
    SceneRequestModalComponent,
  ],
  templateUrl: './scenes-page.component.html',
  styleUrl: './scenes-page.component.scss',
})
export class ScenesPageComponent implements OnInit, AfterViewInit, OnDestroy {
  private static readonly PAGE_SIZE = 24;
  private static readonly SEARCH_DEBOUNCE_MS = 250;
  private static readonly DEFAULT_SORT: SceneFeedSort = 'TRENDING';
  private static readonly DEFAULT_DIRECTION: SortDirection = 'DESC';
  private static readonly DEFAULT_FAVORITES: FavoritesFilterOption = 'NONE';
  private static readonly DEFAULT_TAG_MODE: SceneTagMatchMode = 'OR';
  protected static readonly SORT_OPTIONS: Array<{
    value: SceneFeedSort;
    label: string;
  }> = [
    { value: 'TRENDING', label: 'Trending' },
    { value: 'POPULARITY', label: 'Most popular' },
    { value: 'DATE', label: 'Release Date' },
    { value: 'TITLE', label: 'Title' },
    { value: 'CREATED_AT', label: 'Created At' },
    { value: 'UPDATED_AT', label: 'Updated At' },
  ];
  protected static readonly FAVORITES_OPTIONS: Array<{
    value: FavoritesFilterOption;
    label: string;
  }> = [
    { value: 'NONE', label: 'Any Scene' },
    { value: 'ALL', label: 'All Favorites' },
    { value: 'PERFORMER', label: 'Favorite Performers' },
    { value: 'STUDIO', label: 'Favorite Studios' },
  ];
  protected static readonly TAG_MATCH_OPTIONS: Array<{
    value: SceneTagMatchMode;
    label: string;
  }> = [
    { value: 'OR', label: 'OR (Any)' },
    { value: 'AND', label: 'AND (All)' },
  ];

  private readonly discoverService = inject(DiscoverService);
  private readonly runtimeHealthService = inject(RuntimeHealthService);
  private readonly setupStatusStore = inject(SetupStatusStore);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly feedStateCache = inject(FeedStateCache);
  private readonly destroyRef = inject(DestroyRef);
  private readonly pagination = new FeedPaginationPolicy();
  private readonly feedReset = new Subject<void>();
  private readonly feedMemory = injectFeedStateMemory<ScenesPageFeedState>(() => ({
    source: this.selectedSource(),
    sort: this.selectedSort(),
    direction: this.selectedDirection(),
    items: this.items(),
    page: this.page(),
    total: this.total(),
    hasMore: this.hasMore(),
    trendingStatus: this.trendingStatus(),
    nextCursor: this.nextCursor(),
    totalKind: this.totalKind(),
    coverage: [...this.coverage()],
    limited: this.limited(),
    cursorExpired: this.cursorExpired(),
    retryCooldownUntil: this.retryCooldownDeadline,
  }));
  private readonly studioSearchTerms = new Subject<string>();
  private readonly tagSearchTerms = new Subject<string>();
  private studioSearchSubscription: Subscription | null = null;
  private tagSearchSubscription: Subscription | null = null;
  private queryParamSubscription: Subscription | null = null;
  private capabilitiesSubscription: Subscription | null = null;
  private capabilitiesRetrySubscription: Subscription | null = null;
  private observer: IntersectionObserver | null = null;
  private sentinelElement: HTMLDivElement | null = null;
  private sentinelIntersecting = false;
  private feedVersion = 0;
  private lookupSource: DiscoverySourceFilter | null = null;
  private hasHydratedFromUrl = false;
  private destroyed = false;
  private retryCooldownTimer: ReturnType<typeof setInterval> | null = null;
  private retryCooldownDeadline: number | null = null;

  @ViewChild('loadMoreSentinel')
  set loadMoreSentinel(elementRef: ElementRef<HTMLDivElement> | undefined) {
    const nextElement = elementRef?.nativeElement ?? null;
    if (this.sentinelElement === nextElement) {
      return;
    }

    if (this.observer && this.sentinelElement) {
      this.observer.unobserve(this.sentinelElement);
    }

    this.sentinelElement = nextElement;

    if (this.observer && this.sentinelElement) {
      this.observer.observe(this.sentinelElement);
    }
  }

  @ViewChild('filtersToggle') private filtersToggleRef?: ElementRef<HTMLButtonElement>;
  @ViewChild('sortSelect') private sortSelectRef?: Select;
  @ViewChild('trendingChooser') private trendingChooserRef?: ElementRef<HTMLElement>;

  /**
   * PrimeNG appends the studio and tag overlays to <body>. A bounded width keeps
   * an extreme option inside the layout viewport at 320px, while the unique panel
   * class lets this page wrap the option labels.
   */
  protected readonly scenesOverlayPanelStyle = {
    width: '22rem',
    maxWidth: 'calc(100vw - 3rem)',
  };

  protected readonly loading = signal(false);
  protected readonly loadingMore = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly loadMoreError = signal<string | null>(null);
  protected readonly loadMorePaused = signal(false);
  protected readonly loadMoreRetrySelective = signal(false);
  protected readonly total = signal(0);
  protected readonly page = signal(0);
  protected readonly hasMore = signal(true);
  protected readonly inFlight = signal(false);
  protected readonly items = signal<SceneExplorerItem[]>([]);
  protected readonly trendingStatus = signal<ScenesFeedTrendingStatus | null>(null);
  protected readonly nextCursor = signal<string | null>(null);
  protected readonly totalKind = signal<SceneFeedTotalKind | null>(null);
  protected readonly coverage = signal<SceneFeedCoverageEntry[]>([]);
  protected readonly limited = signal(false);
  protected readonly cursorExpired = signal(false);
  protected readonly retryingUnavailable = signal(false);
  protected readonly retryWaitSeconds = signal(0);
  protected readonly requestModalOpen = signal(false);
  protected readonly requestContext = signal<SceneRequestContext | null>(null);
  private readonly capabilitiesRouteState = signal<DiscoveryCapabilitiesRouteState>({
    status: 'missing',
  });
  protected readonly capabilitiesRetrying = signal(false);
  protected readonly capabilitiesRetryError = signal<string | null>(null);
  private readonly requestedSourceIssue = signal<string | null>(null);
  private readonly requestedSortIssue = signal<string | null>(null);
  protected readonly capabilities = computed<DiscoveryCapabilities | null>(() => {
    const state = this.capabilitiesRouteState();
    return state.status === 'ready' ? state.capabilities : null;
  });
  protected readonly usingServerRules = computed(() => this.capabilities() !== null);
  private readonly capabilitiesFailure = computed<DiscoveryCapabilitiesFailedRouteData | null>(
    () => {
      const state = this.capabilitiesRouteState();
      return state.status === 'failed' ? state : null;
    },
  );
  /** Retryable failures are rendered as a recoverable error with one Retry. */
  protected readonly capabilitiesError = computed(() => {
    const failure = this.capabilitiesFailure();
    return failure && failure.retryable ? failure.message : null;
  });
  /** A missing legacy endpoint keeps the existing controls with a plain notice. */
  protected readonly capabilitiesNotice = computed(() => {
    const failure = this.capabilitiesFailure();
    return failure && !failure.retryable ? failure.message : null;
  });
  protected readonly selectedSort = signal<SceneFeedSort>(ScenesPageComponent.DEFAULT_SORT);
  protected readonly selectedDirection = signal<SortDirection>(
    ScenesPageComponent.DEFAULT_DIRECTION,
  );
  /**
   * Ranked sorts publish a server-owned order, so the generic direction toggle
   * never applies to them: the highest rank is always first.
   */
  protected readonly directionToggleAvailable = computed(
    () => !this.usesFixedRank(this.selectedSort()),
  );
  protected readonly selectedFavorites = signal<FavoritesFilterOption>(
    ScenesPageComponent.DEFAULT_FAVORITES,
  );
  protected readonly selectedSource = signal<DiscoverySourceFilter>('ALL');
  /** Natural server scope for a fresh entry; ALL in the legacy contract. */
  protected readonly scopeDefaultSource = computed<DiscoverySourceFilter>(() => {
    const capabilities = this.capabilities();
    return capabilities?.surfaces[SCENES_SURFACE]?.fallback.source ?? 'ALL';
  });
  protected readonly sourceOptions = computed(() => {
    const capabilities = this.capabilities();
    if (!capabilities) {
      return discoverySourceOptions(this.setupStatusStore.status(), this.selectedSource());
    }

    const selected = this.selectedSource();
    return capabilities.sources
      .filter((entry) => entry.configured || entry.source === selected)
      .map((entry) => ({
        label: entry.configured ? entry.label : `${entry.label} (not configured)`,
        value: entry.source as DiscoverySourceFilter,
      }));
  });
  protected readonly availableSources = computed(() =>
    this.sourceOptions().filter((option) => option.value !== 'ALL'),
  );
  protected readonly selectedPerformerMode = signal<SceneTagMatchMode>('OR');
  protected readonly performerMatchOptions = computed(() => {
    const modes = this.activeFilterBounds()?.performerModes;
    if (!modes) {
      return [
        { label: 'Any performer (OR)', value: 'OR' },
        { label: 'All performers (AND)', value: 'AND' },
      ];
    }
    return [
      { label: 'Any performer (OR)', value: 'OR' as SceneTagMatchMode },
      { label: 'All performers (AND)', value: 'AND' as SceneTagMatchMode },
    ].filter((option) => modes.includes(option.value));
  });
  protected readonly selectedPerformers = signal<PerformerSelection[]>([]);
  protected readonly tagSearchTerm = signal('');
  protected readonly selectedTagMode = signal<SceneTagMatchMode>(
    ScenesPageComponent.DEFAULT_TAG_MODE,
  );
  protected readonly selectedTags = signal<SceneTagOption[]>([]);
  protected readonly selectedTagIdsModel = signal<string[]>([]);
  protected readonly tagOptions = signal<SceneTagOption[]>([]);
  protected readonly tagSelectOptions = signal<MultiSelectOption[]>([]);
  protected readonly studioSearchTerm = signal('');
  protected readonly selectedStudios = signal<SelectedStudioChip[]>([]);
  protected readonly studioSelectedIdsModel = signal<string[]>([]);
  protected readonly studioOptions = signal<PerformerStudioOption[]>([]);
  protected readonly studioSelectOptions = signal<MultiSelectGroup[]>([]);
  protected readonly studioSearchLoading = signal(false);
  protected readonly studioSearchError = signal<string | null>(null);
  protected readonly tagSearchLoading = signal(false);
  protected readonly tagSearchError = signal<string | null>(null);
  protected readonly sortOptions = computed(() => {
    const capabilities = this.capabilities();
    if (!capabilities) {
      return ScenesPageComponent.SORT_OPTIONS.filter(
        (option) =>
          (option.value !== 'POPULARITY' || this.canSortByPopularity(this.selectedSource())) &&
          (option.value !== 'TRENDING' || this.selectedSource() !== 'STASH'),
      );
    }

    return ScenesPageComponent.SORT_OPTIONS.filter((option) =>
      this.supportedSortsFor(this.selectedSource()).includes(option.value),
    );
  });
  /**
   * One Sort entry. All Sources has no shared rank, so its Trending command
   * opens the eligible per-source choices instead of pretending to sort.
   */
  protected readonly trendingChooserAvailable = computed(
    () => this.selectedSource() === 'ALL' && this.eligibleTrendingChoices().length > 0,
  );
  protected readonly sortControlOptions = computed<Array<{ value: string; label: string }>>(() => {
    const allSources = this.selectedSource() === 'ALL';
    const options = this.sortOptions()
      .filter((option) => !(allSources && option.value === 'TRENDING'))
      .map((option) => ({ value: option.value as string, label: option.label }));
    if (!this.trendingChooserAvailable()) {
      return options;
    }
    return [...options, { value: TRENDING_CHOOSER_VALUE, label: 'Trending…' }];
  });
  protected readonly favoritesOptions = computed(() => {
    const favorites = this.activeFilterBounds()?.favorites;
    if (!favorites) {
      return ScenesPageComponent.FAVORITES_OPTIONS;
    }
    return ScenesPageComponent.FAVORITES_OPTIONS.filter(
      (option) =>
        option.value === 'NONE' ||
        favorites.includes(option.value as 'ALL' | 'STUDIO' | 'PERFORMER'),
    );
  });
  protected readonly tagMatchOptions = computed(() => {
    const modes = this.activeFilterBounds()?.tagModes;
    if (!modes) {
      return ScenesPageComponent.TAG_MATCH_OPTIONS;
    }
    return ScenesPageComponent.TAG_MATCH_OPTIONS.filter((option) => modes.includes(option.value));
  });
  private readonly activeFilterBounds = computed<DiscoveryCapabilityFilters | null>(() =>
    this.filterBoundsFor(this.selectedSource(), this.selectedSort()),
  );
  private filterBoundsFor(
    source: DiscoverySourceFilter,
    sort: SceneFeedSort,
  ): DiscoveryCapabilityFilters | null {
    const capabilities = this.capabilities();
    if (!capabilities) {
      return null;
    }
    return readDiscoveryFilterBounds(
      capabilities,
      SCENES_SURFACE,
      source,
      sort as DiscoveryCapabilitySort,
    );
  }
  /** Visible constraint for a source that only accepts a small filter slice. */
  protected readonly filterLimitNote = computed<string | null>(() => {
    const capabilities = this.capabilities();
    const bounds = this.activeFilterBounds();
    if (!capabilities || !bounds) {
      return null;
    }

    const parts: string[] = [];
    if (bounds.maxPerformers > 0 && bounds.maxPerformers < 20) {
      parts.push(`${bounds.maxPerformers} performers`);
    }
    if (bounds.maxStudios > 0 && bounds.maxStudios < 20) {
      parts.push(`${bounds.maxStudios} ${bounds.maxStudios === 1 ? 'studio' : 'studios'}`);
    }
    if (bounds.maxTags > 0 && bounds.maxTags < 20) {
      parts.push(`${bounds.maxTags} ${bounds.maxTags === 1 ? 'tag' : 'tags'}`);
    }

    const source = this.sourceLabel(this.selectedSource());
    const limitCopy =
      parts.length > 0 ? `${source} queries support up to ${parts.join(', ')} here.` : null;
    const networkCopy = bounds.networkStudios
      ? null
      : 'Network-wide studio selections are not available for this source.';
    return [limitCopy, networkCopy].filter((part): part is string => part !== null).join(' ');
  });
  /** A server reason that blocks the requested scope instead of broadening it. */
  private readonly unsupportedSelectionReason = computed<string | null>(() => {
    // A legacy/outage issue is named even without server rules, so an explicit
    // All Sources rank is explained instead of being guessed into a request.
    const issue = this.requestedSourceIssue() ?? this.requestedSortIssue();
    if (issue) {
      return issue;
    }

    const capabilities = this.capabilities();
    if (!capabilities) {
      // Also covers an in-page selection or any other path that reaches a
      // combined rank without a verified server matrix.
      return this.selectedSource() === 'ALL' && this.selectedSort() === 'TRENDING'
        ? LEGACY_ALL_TRENDING_REASON
        : null;
    }

    const source = this.selectedSource();
    const sort = this.selectedSort();
    const choice = findDiscoveryChoice(
      capabilities,
      SCENES_SURFACE,
      source,
      sort as DiscoveryCapabilitySort,
    );
    if (!choice) {
      return `${this.sortLabel(sort)} is not a supported Scenes sort on this server.`;
    }
    return choice.supported ? null : choice.reason;
  });
  protected readonly blockedScopeReason = computed(
    () =>
      this.unsupportedSelectionReason() ??
      this.filterConflict(this.selectedSource(), this.selectedSort()),
  );

  private filterConflict(source: DiscoverySourceFilter, sort: SceneFeedSort): string | null {
    const bounds = this.filterBoundsFor(source, sort);
    if (!bounds) return null;

    const label = this.sourceLabel(source);
    const tags = this.selectedTagIds();
    const studios = this.selectedStudioIds();
    const performers = this.selectedPerformers().map((performer) => performer.id);
    const limits = [
      { ids: performers, max: bounds.maxPerformers, label: 'performer' },
      { ids: studios, max: bounds.maxStudios, label: 'studio' },
      { ids: tags, max: bounds.maxTags, label: 'tag' },
    ];
    const exceeded = limits.find(({ ids, max }) => ids.length > max);
    if (exceeded) {
      const { ids, max, label: filter } = exceeded;
      return `${label} · ${this.sortLabel(sort)} supports up to ${max} ${filter}${max === 1 ? '' : 's'}. ${ids.length} are selected.`;
    }
    if (!bounds.networkStudios && studios.some((id) => isStudioNetwork(id))) {
      return `${label} does not support whole-network studio filters. Remove the network or select an individual studio.`;
    }
    const favorites = this.selectedFavorites();
    if (favorites !== 'NONE' && !bounds.favorites.includes(favorites)) {
      return `${label} · ${this.sortLabel(sort)} does not support the selected favorites filter.`;
    }
    if (performers.length > 0 && !bounds.performerModes.includes(this.selectedPerformerMode())) {
      return `${label} does not support ${this.selectedPerformerMode()} performer matching in this view.`;
    }
    if (tags.length > 0 && !bounds.tagModes.includes(this.selectedTagMode())) {
      return `${label} does not support ${this.selectedTagMode()} tag matching in this view.`;
    }
    if (source !== 'ALL') {
      const wrongSource = [...performers, ...studios, ...tags]
        .map((id) => this.filterSource(id))
        .find((owner) => owner !== null && owner !== source);
      if (wrongSource) {
        return `A selected filter belongs to ${this.sourceLabel(wrongSource)}. Remove that filter to browse ${label}.`;
      }
    }
    if (this.selectedPerformerMode() === 'AND' && this.hasMixedMatchSources(performers, source)) {
      return 'AND cannot match performers across sources. Use OR or choose IDs from one source.';
    }
    if (this.selectedTagMode() === 'AND' && this.hasMixedMatchSources(tags, source)) {
      return 'AND cannot match tags across sources. Use OR or choose IDs from one source.';
    }
    return null;
  }

  private hasMixedMatchSources(ids: string[], source: DiscoverySourceFilter): boolean {
    if (ids.length < 2) return false;

    // Match the scene API's ID ownership rules. Local Stash ignores bare IDs.
    // Unlike studio attribution, matching does not unwrap network studio IDs.
    const primary = source === 'STASH' ? null : this.capabilities()?.primarySource;
    const sources = new Set<string>();
    for (const id of ids) {
      const value = id.trim();
      if (value.startsWith('stash:')) {
        sources.add('STASH');
        continue;
      }
      const catalog = /^(stashdb|fansdb|tpdb):/i.exec(value);
      if (catalog) {
        if (value.slice(catalog[0].length).trim()) sources.add(catalog[1].toUpperCase());
      } else if (value && primary) {
        sources.add(primary);
      }
    }
    return sources.size > 1;
  }
  /** The single server-approved scope offered when the requested one is blocked. */
  private readonly supportedFallback = computed<{
    source: DiscoverySourceFilter;
    sort: SceneFeedSort;
  } | null>(() => {
    if (this.blockedScopeReason() === null) {
      return null;
    }
    const capabilities = this.capabilities();
    if (!capabilities) {
      // Legacy/outage recovery: keep the same scope on the safe DATE default.
      return { source: this.selectedSource(), sort: 'DATE' };
    }
    if (this.unsupportedSelectionReason() === null) {
      return { source: this.selectedSource(), sort: this.selectedSort() };
    }

    const direct = discoveryFallbackParams(
      capabilities,
      SCENES_SURFACE,
      this.selectedSource(),
      this.selectedSort() as DiscoveryCapabilitySort,
    );
    if (direct && isSceneFeedSort(direct.sort)) {
      return { source: direct.source, sort: direct.sort };
    }

    const surfaceFallback = capabilities.surfaces[SCENES_SURFACE].fallback;
    if (
      findDiscoveryChoice(
        capabilities,
        SCENES_SURFACE,
        surfaceFallback.source,
        surfaceFallback.sort,
      )?.supported &&
      isSceneFeedSort(surfaceFallback.sort)
    ) {
      return { source: surfaceFallback.source, sort: surfaceFallback.sort };
    }

    const firstSupported = capabilities.surfaces[SCENES_SURFACE].choices.find(
      (choice) => choice.supported && isSceneFeedSort(choice.sort),
    );
    return firstSupported && isSceneFeedSort(firstSupported.sort)
      ? { source: firstSupported.source, sort: firstSupported.sort }
      : null;
  });
  protected readonly unsupportedFallback = computed(() => {
    const fallback = this.supportedFallback();
    if (!fallback) return null;

    const clearsFilters = this.filterConflict(fallback.source, fallback.sort) !== null;
    return {
      ...fallback,
      clearsFilters,
      queryParams: {
        source: fallback.source,
        sort: fallback.sort,
        // A fixed rank carries no user direction; recovery must not inherit it.
        ...(this.usesFixedRank(this.selectedSort()) ? { dir: null } : {}),
        ...(clearsFilters
          ? {
              fav: null,
              performers: null,
              performerNames: null,
              performerMode: null,
              studios: null,
              studioNames: null,
              tags: null,
              tagNames: null,
              mode: null,
            }
          : {}),
      },
    };
  });
  protected readonly trendingChoices = computed(() =>
    listSupportedTrendingChoices(this.capabilities(), SCENES_SURFACE),
  );
  /**
   * A source is offered only when its own ranked Trending accepts every filter
   * the user already holds, so confirming can never silently drop or block one.
   */
  protected readonly eligibleTrendingChoices = computed(() =>
    this.trendingChoices().filter(
      (choice) => this.filterConflict(choice.source, 'TRENDING') === null,
    ),
  );
  protected readonly trendingDefaultSource = computed<DiscoveryCapabilitySource | null>(() => {
    const choices = this.eligibleTrendingChoices();
    if (choices.length === 0) {
      return null;
    }
    const primary = this.capabilities()?.primarySource ?? null;
    return choices.some((choice) => choice.source === primary) ? primary : choices[0].source;
  });
  /**
   * ThePornDB publishes enough evidence for a scoped status panel. Legacy
   * responses cannot prove counts or ages, so they keep the previous copy and
   * never see invented values.
   */
  protected readonly tpdbTrendingPanel = computed<TpdbTrendingPanel | null>(() => {
    if (this.selectedSource() !== 'TPDB' || this.selectedSort() !== 'TRENDING') {
      return null;
    }

    const status = this.trendingStatus();
    if (!status || typeof status.growthCount !== 'number') {
      return null;
    }

    const metrics = `${status.rankedCount} ranked of ${status.trackedCount} tracked in the 90-day pool · ${status.growthCount} with positive PHASH growth before filters`;
    const publication = this.trendingPublication(status);
    const lastAttemptFailed = status.lastAttemptFailed === true;
    const missedRun = status.missedRun === true;

    if (status.state === 'FAILED') {
      return {
        tone: 'danger',
        testId: 'tpdb-trending-panel-failed',
        title: 'ThePornDB ranking could not be published',
        explanation:
          'The first publication failed, so no scene has a ranking yet. Release Date remains available while the next refresh retries.',
        metrics,
        publication,
      };
    }

    if (status.state === 'BUILDING') {
      return {
        tone: 'info',
        testId: 'tpdb-trending-panel-building',
        title: 'Building the trending ranking',
        explanation:
          'A scene ranks once it has at least two daily PHASH samples. Seven days is the target window inside the 90-day pool.',
        metrics,
        publication,
      };
    }

    if (status.state === 'STALE') {
      if (lastAttemptFailed) {
        return {
          tone: 'warning',
          testId: 'tpdb-trending-panel-stale',
          title: 'Latest refresh failed; showing the last good ranking',
          explanation:
            'The last successful publication is kept, so these rows may be older than the current ThePornDB data.',
          metrics,
          publication,
        };
      }

      if (missedRun) {
        return {
          tone: 'warning',
          testId: 'tpdb-trending-panel-missed',
          title: 'ThePornDB ranking has not refreshed',
          explanation:
            'A scheduled refresh was missed. The last successful publication is still shown.',
          metrics,
          publication,
        };
      }

      return {
        tone: 'warning',
        testId: 'tpdb-trending-panel-stale',
        title: 'Showing the last good ThePornDB ranking',
        explanation: 'A newer publication is not available yet.',
        metrics,
        publication,
      };
    }

    return {
      tone: 'info',
      testId: 'tpdb-trending-panel-ready',
      title: 'ThePornDB ranking is ready',
      explanation:
        'The ranking uses PHASH submission growth across the 90-day release pool, with seven days as the target window.',
      metrics,
      publication,
    };
  });
  protected readonly filterPills = computed<FilterPill[]>(() => {
    const pills: FilterPill[] = [];
    const sourceLabel = this.sourceLabel(this.selectedSource());
    // Only add pills for settings that differ from the natural scope, so a
    // fresh entry does not look filtered.
    if (this.selectedSource() !== this.scopeDefaultSource()) {
      pills.push({ id: 'source', group: 'Source', value: sourceLabel });
    }
    if (this.selectedSort() !== this.defaultSortForSource(this.selectedSource())) {
      pills.push({ id: 'sort', group: 'Sort', value: this.sortLabel(this.selectedSort()) });
    }
    if (
      !this.usesFixedRank(this.selectedSort()) &&
      this.selectedDirection() !== ScenesPageComponent.DEFAULT_DIRECTION
    ) {
      pills.push({
        id: 'direction',
        group: 'Direction',
        value: this.selectedDirection() === 'ASC' ? 'Ascending' : 'Descending',
      });
    }
    if (this.selectedFavorites() !== ScenesPageComponent.DEFAULT_FAVORITES) {
      pills.push({
        id: 'favorites',
        group: 'Favorites',
        value:
          ScenesPageComponent.FAVORITES_OPTIONS.find(
            (option) => option.value === this.selectedFavorites(),
          )?.label ?? this.selectedFavorites(),
      });
    }
    if (this.selectedPerformers().length > 0 && this.selectedPerformerMode() !== 'OR') {
      pills.push({
        id: 'performer-mode',
        group: 'Performers',
        value: this.selectedPerformerMode() === 'AND' ? 'All (AND)' : 'Any (OR)',
      });
    }
    for (const performer of this.selectedPerformers()) {
      pills.push({
        id: `performer:${performer.id}`,
        group: 'Performer',
        value: this.filterLabel(performer.id, performer.name),
      });
    }
    if (this.selectedTags().length > 0 && this.selectedTagMode() !== 'OR') {
      pills.push({
        id: 'tag-mode',
        group: 'Tags',
        value: this.selectedTagMode() === 'AND' ? 'All (AND)' : 'Any (OR)',
      });
    }
    for (const tag of this.selectedTags()) {
      pills.push({ id: `tag:${tag.id}`, group: 'Tag', value: this.filterLabel(tag.id, tag.name) });
    }
    for (const studio of this.selectedStudios()) {
      pills.push({
        id: `studio:${studio.id}`,
        group: 'Studio',
        value: this.filterLabel(studio.id, studio.label),
      });
    }
    return pills;
  });
  protected readonly filtersOpen = signal(false);
  protected readonly trendingChooserOpen = signal(false);
  /** Counts only the categories hidden inside the disclosure; Favorites stays visible. */
  protected readonly activeFilterCount = computed(
    () =>
      Number(this.selectedPerformers().length > 0) +
      Number(this.selectedStudios().length > 0) +
      Number(this.selectedTags().length > 0),
  );
  protected readonly hasActiveRefinements = computed(
    () =>
      this.selectedFavorites() !== ScenesPageComponent.DEFAULT_FAVORITES ||
      this.selectedTagMode() !== ScenesPageComponent.DEFAULT_TAG_MODE ||
      this.selectedPerformerMode() !== 'OR' ||
      this.selectedTags().length > 0 ||
      this.selectedStudios().length > 0 ||
      this.selectedPerformers().length > 0,
  );
  protected readonly pageAlert = computed(() =>
    buildReadinessPageAlert(
      'scenes',
      this.setupStatusStore.status(),
      this.runtimeHealthService.status(),
    ),
  );
  protected readonly coverageExceptions = computed(() =>
    this.coverage().filter((entry) => entry.state !== 'OK'),
  );
  protected readonly coverageFaults = computed(() =>
    this.coverage().filter((entry) => entry.state === 'FAILED' || entry.state === 'DEGRADED'),
  );
  protected readonly hasCoverageFaults = computed(() => this.coverageFaults().length > 0);
  protected readonly failedSources = computed(() =>
    this.coverage().filter((entry) => entry.state === 'FAILED'),
  );
  protected readonly canRetryUnavailable = computed(
    () =>
      this.failedSources().length > 0 &&
      this.nextCursor() !== null &&
      !this.retryingUnavailable() &&
      !this.inFlight() &&
      !this.cursorExpired() &&
      this.retryWaitSeconds() === 0 &&
      this.pagination.canRequestExplicitly(),
  );

  ngOnInit(): void {
    this.runtimeHealthService.ensureStarted();
    this.setupCapabilitiesRouteData();
    this.setupStudioSearch();
    this.setupTagSearch();
    this.setupUrlStateSync();
  }

  ngAfterViewInit(): void {
    this.setupIntersectionObserver();
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.feedReset.next();
    this.feedReset.complete();
    if (this.observer && this.sentinelElement) {
      this.observer.unobserve(this.sentinelElement);
    }
    this.observer?.disconnect();
    this.studioSearchSubscription?.unsubscribe();
    this.tagSearchSubscription?.unsubscribe();
    this.queryParamSubscription?.unsubscribe();
    this.capabilitiesSubscription?.unsubscribe();
    this.capabilitiesRetrySubscription?.unsubscribe();
    // Keep the deadline for the Back-state capture; only stop the live timer.
    this.stopRetryCooldownTimer();
  }

  /**
   * Route data carries the validated server rules. Absent data means an older
   * server without the resolver, so the legacy controls and their tests stand.
   */
  private setupCapabilitiesRouteData(): void {
    this.applyCapabilitiesRouteData(this.route.snapshot?.data);
    const data$ = this.route.data;
    if (data$ && typeof data$.subscribe === 'function') {
      this.capabilitiesSubscription = data$.subscribe((data) =>
        this.applyCapabilitiesRouteData(data),
      );
    }
  }

  private applyCapabilitiesRouteData(
    data: import('@angular/router').Data | null | undefined,
  ): void {
    const next = readDiscoveryCapabilitiesRouteState(data);
    if (this.isSameCapabilitiesState(this.capabilitiesRouteState(), next)) {
      return;
    }

    this.capabilitiesRouteState.set(next);
    this.capabilitiesRetryError.set(null);
    if (!this.hasHydratedFromUrl) {
      return;
    }

    const query = this.route.snapshot?.queryParamMap;
    if (query) {
      this.applyUrlState(this.readUrlState(query));
    }
    this.resetFeedAndReload();
  }

  private isSameCapabilitiesState(
    current: DiscoveryCapabilitiesRouteState,
    next: DiscoveryCapabilitiesRouteState,
  ): boolean {
    if (current.status !== next.status) {
      return false;
    }
    if (current.status === 'ready' && next.status === 'ready') {
      return current.capabilities === next.capabilities;
    }
    if (current.status === 'failed' && next.status === 'failed') {
      return (
        current.reason === next.reason &&
        current.message === next.message &&
        current.retryable === next.retryable
      );
    }
    return true;
  }

  protected retryCapabilities(): void {
    const failure = this.capabilitiesFailure();
    if (!failure?.retryable || this.capabilitiesRetrying()) {
      return;
    }

    let service: DiscoveryCapabilitiesService | null = null;
    try {
      service = this.injector.get(DiscoveryCapabilitiesService, null);
    } catch {
      service = null;
    }
    if (!service) {
      this.capabilitiesRetryError.set(
        'Discovery options could not be reloaded. Reload the page to try again.',
      );
      return;
    }

    this.capabilitiesRetrying.set(true);
    this.capabilitiesRetryError.set(null);
    this.capabilitiesRetrySubscription = service
      .getCapabilities()
      .pipe(
        timeout({ first: DISCOVERY_CAPABILITIES_TIMEOUT_MS }),
        map(
          (result): DiscoveryCapabilitiesRouteData =>
            result.ok
              ? { status: 'ready', capabilities: result.capabilities }
              : discoveryCapabilitiesFailure('malformed'),
        ),
        catchError((error: unknown) => of(this.capabilitiesFailureFromError(error))),
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.capabilitiesRetrying.set(false)),
      )
      .subscribe((next) => {
        this.capabilitiesRouteState.set(next);
        this.capabilitiesRetryError.set(null);
        const query = this.route.snapshot?.queryParamMap;
        if (query) {
          this.applyUrlState(this.readUrlState(query));
        }
        this.resetFeedAndReload();
      });
  }

  private capabilitiesFailureFromError(error: unknown): DiscoveryCapabilitiesFailedRouteData {
    if (error instanceof TimeoutError) {
      return discoveryCapabilitiesFailure('timeout');
    }
    if (error instanceof HttpErrorResponse) {
      return discoveryCapabilitiesFailure(error.status === 404 ? 'not-found' : 'http');
    }
    return discoveryCapabilitiesFailure('unexpected');
  }

  private supportedSortsFor(source: DiscoverySourceFilter): SceneFeedSort[] {
    const capabilities = this.capabilities();
    if (!capabilities) {
      return ScenesPageComponent.SORT_OPTIONS.map((option) => option.value);
    }
    return ScenesPageComponent.SORT_OPTIONS.map((option) => option.value).filter(
      (sort) =>
        findDiscoveryChoice(capabilities, SCENES_SURFACE, source, sort as DiscoveryCapabilitySort)
          ?.supported === true,
    );
  }

  /**
   * The sort a scope uses when the URL does not pin one. The server's surface
   * fallback wins for the natural scope; otherwise a ranked or date order is
   * preferred without ever claiming a cross-source rank.
   */
  private defaultSortForSource(source: DiscoverySourceFilter): SceneFeedSort {
    const capabilities = this.capabilities();
    if (!capabilities) {
      return this.legacyDefaultSortForSource(source);
    }

    const surfaceFallback = capabilities.surfaces[SCENES_SURFACE].fallback;
    if (surfaceFallback.source === source && isSceneFeedSort(surfaceFallback.sort)) {
      return surfaceFallback.sort;
    }

    const supported = this.supportedSortsFor(source);
    return SCENES_SORT_ORDER.find((sort) => supported.includes(sort)) ?? supported[0] ?? 'DATE';
  }

  /**
   * Without a server matrix, All Sources and Stash cannot be assumed to own a
   * cross-catalog rank, so Release Date is the safe unqualified default. Other
   * sources keep their historical per-source Trending default.
   */
  private legacyDefaultSortForSource(source: DiscoverySourceFilter): SceneFeedSort {
    if (source === 'ALL' || source === 'STASH') {
      return 'DATE';
    }
    return ScenesPageComponent.DEFAULT_SORT;
  }

  private isSelectionSupported(source: DiscoverySourceFilter, sort: SceneFeedSort): boolean {
    const capabilities = this.capabilities();
    if (!capabilities) {
      return true;
    }
    return (
      findDiscoveryChoice(capabilities, SCENES_SURFACE, source, sort as DiscoveryCapabilitySort)
        ?.supported === true
    );
  }

  /**
   * Ranked sorts are a fixed server ranking, not a sortable column. Their
   * direction is therefore never a preference: highest rank first.
   */
  private usesFixedRank(sort: SceneFeedSort): boolean {
    return sort === 'TRENDING';
  }

  /**
   * Normalizes an incoming or held direction for the selected sort. A legacy
   * or merged `dir=ASC` cannot reverse a fixed rank.
   */
  private normalizeDirection(sort: SceneFeedSort, direction: SortDirection): SortDirection {
    return this.usesFixedRank(sort) ? ScenesPageComponent.DEFAULT_DIRECTION : direction;
  }

  protected sourceLabel(source: DiscoverySourceFilter): string {
    const capabilities = this.capabilities();
    return (
      capabilities?.sources.find((entry) => entry.source === source)?.label ??
      (source === 'ALL' ? 'All Sources' : integrationLabel(source))
    );
  }

  private filterSource(id: string): DiscoveryCapabilitySource | null {
    const capabilities = this.capabilities();
    if (!capabilities) return null;

    const value = id.replace(/^network:/, '');
    const prefix = value.split(':')[0].toUpperCase();
    const qualified =
      value.includes(':') &&
      capabilities.sources.find(({ source }) => source !== 'ALL' && source === prefix);
    return (qualified && qualified.source) || capabilities.primarySource;
  }

  private filterLabel(id: string, label: string): string {
    const source = this.filterSource(id);
    return source ? `${label} · ${this.sourceLabel(source)}` : label;
  }

  protected sortLabel(sort: SceneFeedSort): string {
    return ScenesPageComponent.SORT_OPTIONS.find((option) => option.value === sort)?.label ?? sort;
  }

  protected maxStudiosForScope(): number {
    return this.clampSelectionBound(this.activeFilterBounds()?.maxStudios);
  }

  protected maxTagsForScope(): number {
    return this.clampSelectionBound(this.activeFilterBounds()?.maxTags);
  }

  private clampSelectionBound(bound: number | undefined): number {
    const value = bound ?? 20;
    return Math.max(0, Math.min(20, value));
  }

  private allowsNetworkStudios(bounds = this.activeFilterBounds()): boolean {
    return bounds?.networkStudios !== false;
  }

  private performerModesForScope(): SceneTagMatchMode[] {
    return this.activeFilterBounds()?.performerModes ?? ['OR', 'AND'];
  }

  private tagModesForScope(): SceneTagMatchMode[] {
    return this.activeFilterBounds()?.tagModes ?? ['OR', 'AND'];
  }

  protected hasItems(): boolean {
    return this.items().length > 0;
  }

  protected retryInitialLoad(): void {
    if (
      this.inFlight() ||
      this.retryWaitSeconds() > 0 ||
      this.blockedScopeReason() !== null ||
      !this.pagination.canRequestExplicitly()
    ) {
      return;
    }

    this.pagination.beginExplicitRequest();
    this.error.set(null);
    this.loadNextPage();
  }

  protected reloadPartialFeed(): void {
    if (
      this.inFlight() ||
      this.nextCursor() !== null ||
      this.cursorExpired() ||
      this.failedSources().length === 0 ||
      this.retryWaitSeconds() > 0 ||
      this.blockedScopeReason() !== null ||
      !this.pagination.canRequestExplicitly()
    ) {
      return;
    }

    this.sentinelIntersecting = false;
    this.resetFeedAndReload();
  }

  protected retryLoadMore(): void {
    if (this.inFlight()) {
      return;
    }

    if (this.loadMoreRetrySelective()) {
      this.retrySelectiveAfterFailure();
      return;
    }

    if (!this.hasMore() || !this.pagination.canRequestExplicitly()) {
      return;
    }

    this.pagination.beginExplicitRequest();
    this.loadMoreError.set(null);
    this.loadNextPage();
  }

  protected continueLoadMore(): void {
    if (
      this.inFlight() ||
      this.cursorExpired() ||
      !this.hasMore() ||
      !this.pagination.canRequestExplicitly()
    ) {
      return;
    }

    this.pagination.beginExplicitRequest();
    this.loadMorePaused.set(false);
    this.loadNextPage();
  }

  /**
   * Re-run only the failed sources at the same saved cursor. A failed selective
   * retry keeps this intent so an ordinary page never fetches the healthy
   * providers behind the user's back.
   */
  private retrySelectiveAfterFailure(): void {
    if (
      this.destroyed ||
      this.inFlight() ||
      this.cursorExpired() ||
      this.retryWaitSeconds() > 0 ||
      this.nextCursor() === null ||
      !this.pagination.canRequestExplicitly()
    ) {
      return;
    }

    this.pagination.beginExplicitRequest();
    this.loadMoreError.set(null);
    this.retryingUnavailable.set(true);
    this.loadNextPage({ retryUnavailable: true });
  }

  protected isRequestable(item: SceneExplorerItem): boolean {
    return item.requestable && isSceneStatusRequestable(item.status);
  }

  protected sceneCardBadges(item: SceneExplorerItem): SceneCardBadge[] {
    const sources = item.sources?.length ? item.sources : [item.source];
    const showBadge =
      this.availableSources().length > 1 || item.source !== 'STASHDB' || sources.length > 1;
    if (!showBadge) {
      return [];
    }

    return [{ label: sources.map(integrationLabel).join(' · ') }];
  }

  protected sceneMatchProvenance(item: SceneExplorerItem): CatalogMatchProvenance | null {
    return catalogMatchProvenance(item.matchReasons);
  }

  protected onSourceChanged(nextValue: string): void {
    this.trendingChooserOpen.set(false);
    const normalized = readSourceFilter(nextValue);
    if (this.selectedSource() === normalized) {
      return;
    }

    this.selectedSource.set(normalized);
    this.requestedSourceIssue.set(null);
    this.requestedSortIssue.set(null);
    if (this.usingServerRules()) {
      if (!this.isSelectionSupported(normalized, this.selectedSort())) {
        this.selectedSort.set(this.defaultSortForSource(normalized));
      }
    } else if (
      (this.selectedSort() === 'POPULARITY' && !this.canSortByPopularity(normalized)) ||
      ((normalized === 'STASH' || normalized === 'ALL') && this.selectedSort() === 'TRENDING')
    ) {
      // No server matrix: a combined or Stash rank is unverified, so switch to
      // the supported DATE order before any feed dispatch.
      this.selectedSort.set('DATE');
    }
    this.selectedDirection.set(
      this.normalizeDirection(this.selectedSort(), this.selectedDirection()),
    );
    this.syncUrlWithCurrentFilters(false);
    this.resetFeedAndReload();
  }

  protected openRequestModal(item: SceneRequestContext): void {
    this.requestContext.set(item);
    this.requestModalOpen.set(true);
  }

  protected onSortChanged(nextValue: string): void {
    if (nextValue === TRENDING_CHOOSER_VALUE) {
      this.openTrendingChooser();
      return;
    }

    this.trendingChooserOpen.set(false);
    const sort = this.sortOptions().find((option) => option.value === nextValue)?.value;
    if (!sort || this.selectedSort() === sort) {
      return;
    }

    this.selectedSort.set(sort);
    this.requestedSortIssue.set(null);
    if (sort === 'POPULARITY') {
      this.selectedDirection.set(ScenesPageComponent.DEFAULT_DIRECTION);
    }
    this.selectedDirection.set(this.normalizeDirection(sort, this.selectedDirection()));
    this.syncUrlWithCurrentFilters(false);
    this.resetFeedAndReload();
  }

  /** Opening the source choice is inert: no request and no URL change. */
  protected openTrendingChooser(): void {
    if (this.trendingChooserOpen() || !this.trendingChooserAvailable()) {
      return;
    }

    this.trendingChooserOpen.set(true);
    afterNextRender(
      () => {
        // PrimeNG writes the command value after ngModelChange returns.
        this.sortSelectRef?.writeValue(this.selectedSort());
        if (!this.trendingChooserOpen()) return;
        this.trendingChooserRef?.nativeElement
          .querySelector<HTMLButtonElement>('[data-trending-choice]')
          ?.focus();
      },
      { injector: this.injector },
    );
  }

  /** Escape or Cancel restores the previous value and the Sort control focus. */
  protected cancelTrendingChooser(): void {
    if (!this.trendingChooserOpen()) {
      return;
    }

    this.trendingChooserOpen.set(false);
    this.focusSortControl();
  }

  protected onTrendingChooserEscape(event: Event): void {
    if (!this.trendingChooserOpen()) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    this.cancelTrendingChooser();
  }

  /** One scoped navigation and one first-page request for the chosen source. */
  protected chooseTrendingSource(source: DiscoveryCapabilitySource): void {
    if (!this.trendingChooserOpen()) {
      return;
    }

    const choice = this.eligibleTrendingChoices().find((entry) => entry.source === source);
    this.trendingChooserOpen.set(false);
    if (!choice) {
      this.focusSortControl();
      return;
    }

    this.selectedSource.set(source);
    this.selectedSort.set('TRENDING');
    this.requestedSourceIssue.set(null);
    this.requestedSortIssue.set(null);
    this.selectedDirection.set(this.normalizeDirection('TRENDING', this.selectedDirection()));
    this.syncUrlWithCurrentFilters(false);
    this.resetFeedAndReload();
    this.focusSortControl();
  }

  private focusSortControl(): void {
    this.sortSelectRef?.writeValue(this.selectedSort());
    this.sortSelectRef?.focus();
  }

  private canSortByPopularity(source: DiscoverySourceFilter): boolean {
    return source === 'STASHDB' || source === 'FANSDB';
  }

  protected onDirectionChanged(nextValue: string): void {
    if (nextValue !== 'ASC' && nextValue !== 'DESC') {
      return;
    }

    // Ranked Trending has no user direction; ignore a toggle that a stale
    // control or programmatic call could still issue.
    if (this.usesFixedRank(this.selectedSort())) {
      return;
    }

    if (this.selectedDirection() === nextValue) {
      return;
    }

    this.selectedDirection.set(nextValue);
    this.syncUrlWithCurrentFilters(false);
    this.resetFeedAndReload();
  }

  protected toggleSortDirection(): void {
    this.onDirectionChanged(this.selectedDirection() === 'ASC' ? 'DESC' : 'ASC');
  }

  protected sortDirectionIconClass(): string {
    return this.selectedDirection() === 'ASC'
      ? 'pi pi-sort-amount-up-alt'
      : 'pi pi-sort-amount-down-alt';
  }

  protected sortDirectionToggleLabel(): string {
    return this.selectedDirection() === 'ASC'
      ? 'Sort direction: ascending. Toggle to descending.'
      : 'Sort direction: descending. Toggle to ascending.';
  }

  protected onFavoritesChanged(nextValue: string): void {
    if (
      nextValue === 'NONE' ||
      nextValue === 'ALL' ||
      nextValue === 'PERFORMER' ||
      nextValue === 'STUDIO'
    ) {
      if (this.selectedFavorites() === nextValue) {
        return;
      }
      if (!this.favoritesOptions().some((option) => option.value === nextValue)) {
        return;
      }

      this.selectedFavorites.set(nextValue);
      this.syncUrlWithCurrentFilters(false);
      this.resetFeedAndReload();
    }
  }

  protected toggleFiltersPanel(): void {
    this.filtersOpen.update((open) => !open);
  }

  protected closeFiltersPanel(): void {
    if (!this.filtersOpen()) return;
    this.filtersOpen.set(false);
    this.filtersToggleRef?.nativeElement.focus();
  }

  protected onPickerEscape(event: Event, studio: MultiSelect, tag: MultiSelect): void {
    // A touch selection can leave focus on the body, outside PrimeNG's key handlers.
    if (event.defaultPrevented || event.target !== document.body || !this.filtersOpen()) return;
    const picker = studio.overlayVisible ? studio : tag;
    if (picker.overlayVisible) {
      event.preventDefault();
      picker.hide(true);
    }
  }

  protected hasActiveFilters(): boolean {
    const orderingChanged = this.usingServerRules()
      ? this.selectedSort() !== this.defaultSortForSource(this.selectedSource()) ||
        this.selectedSource() !== this.scopeDefaultSource()
      : this.selectedSort() !== this.defaultSortForSource(this.selectedSource()) ||
        this.selectedSource() !== 'ALL';

    return (
      orderingChanged ||
      this.selectedDirection() !== ScenesPageComponent.DEFAULT_DIRECTION ||
      this.selectedFavorites() !== ScenesPageComponent.DEFAULT_FAVORITES ||
      this.selectedTagMode() !== ScenesPageComponent.DEFAULT_TAG_MODE ||
      this.selectedPerformerMode() !== 'OR' ||
      this.selectedTags().length > 0 ||
      this.selectedStudios().length > 0 ||
      this.selectedPerformers().length > 0
    );
  }

  protected resetFilters(): void {
    this.trendingChooserOpen.set(false);
    if (!this.hasActiveFilters()) {
      return;
    }

    if (this.usingServerRules()) {
      const source = this.scopeDefaultSource();
      this.selectedSource.set(source);
      this.selectedSort.set(this.defaultSortForSource(source));
    } else {
      this.selectedSort.set(this.defaultSortForSource('ALL'));
      this.selectedSource.set('ALL');
    }
    this.requestedSourceIssue.set(null);
    this.requestedSortIssue.set(null);
    this.selectedDirection.set(ScenesPageComponent.DEFAULT_DIRECTION);
    this.resetSecondaryFilters();
    this.syncUrlWithCurrentFilters(false);
    this.resetFeedAndReload();
  }

  /** Clear only the secondary filters; the source, sort and direction stay. */
  protected clearRefinements(): void {
    if (!this.hasActiveRefinements()) {
      return;
    }

    this.resetSecondaryFilters();
    this.syncUrlWithCurrentFilters(false);
    this.resetFeedAndReload();
  }

  private resetSecondaryFilters(): void {
    this.selectedFavorites.set(ScenesPageComponent.DEFAULT_FAVORITES);
    this.selectedTagMode.set(ScenesPageComponent.DEFAULT_TAG_MODE);
    this.selectedPerformers.set([]);
    this.selectedPerformerMode.set('OR');
    this.selectedTags.set([]);
    this.selectedTagIdsModel.set([]);
    this.tagSearchTerm.set('');
    this.tagOptions.set([]);
    this.tagSelectOptions.set([]);
    this.tagSearchError.set(null);
    this.studioSearchTerm.set('');
    this.selectedStudios.set([]);
    this.studioSelectedIdsModel.set([]);
    this.studioOptions.set([]);
    this.studioSelectOptions.set([]);
    this.studioSearchError.set(null);
    this.tagSearchTerms.next('');
    this.studioSearchTerms.next('');
  }

  /**
   * Remove one labelled filter pill. Every pill maps to the same state the
   * controls use, so removal keeps the URL and the feed in agreement.
   */
  protected removeFilterPill(id: string, trigger: HTMLButtonElement): void {
    const index = this.filterPills().findIndex((pill) => pill.id === id);
    if (id === 'source') {
      this.selectedSource.set(this.scopeDefaultSource());
      this.selectedSort.set(this.defaultSortForSource(this.selectedSource()));
      this.requestedSourceIssue.set(null);
      this.requestedSortIssue.set(null);
    } else if (id === 'sort') {
      this.selectedSort.set(this.defaultSortForSource(this.selectedSource()));
      this.requestedSortIssue.set(null);
    } else if (id === 'direction') {
      this.selectedDirection.set(ScenesPageComponent.DEFAULT_DIRECTION);
    } else if (id === 'favorites') {
      this.selectedFavorites.set(ScenesPageComponent.DEFAULT_FAVORITES);
    } else if (id === 'performer-mode') {
      this.selectedPerformerMode.set('OR');
    } else if (id === 'tag-mode') {
      this.selectedTagMode.set(ScenesPageComponent.DEFAULT_TAG_MODE);
    } else if (id.startsWith('performer:')) {
      const performerId = id.slice('performer:'.length);
      this.selectedPerformers.update((current) =>
        current.filter((performer) => performer.id !== performerId),
      );
    } else if (id.startsWith('tag:')) {
      const tagId = id.slice('tag:'.length);
      const nextIds = this.selectedTagIds().filter((value) => value !== tagId);
      this.selectedTags.update((current) => current.filter((tag) => tag.id !== tagId));
      this.selectedTagIdsModel.set(nextIds);
      this.rebuildTagSelectOptions(this.tagOptions());
    } else if (id.startsWith('studio:')) {
      const studioId = id.slice('studio:'.length);
      const nextIds = this.selectedStudioIds().filter((value) => value !== studioId);
      this.selectedStudios.update((current) => current.filter((studio) => studio.id !== studioId));
      this.studioSelectedIdsModel.set(nextIds);
      this.rebuildStudioSelectOptions(this.studioOptions());
    } else {
      return;
    }

    // Removing the sort override can restore a source's ranked default, so the
    // held direction must not survive as ASC.
    this.selectedDirection.set(
      this.normalizeDirection(this.selectedSort(), this.selectedDirection()),
    );
    this.syncUrlWithCurrentFilters(false);
    this.resetFeedAndReload();
    afterNextRender(
      () => {
        const host = this.host.nativeElement;
        if (
          host.ownerDocument.activeElement !== host.ownerDocument.body &&
          host.ownerDocument.activeElement !== trigger
        )
          return;
        const pills = host.querySelectorAll<HTMLButtonElement>('.filter-pill');
        (
          pills[Math.min(index, pills.length - 1)] ??
          host.querySelector<HTMLElement>('#scenes-sort')
        )?.focus();
      },
      { injector: this.injector },
    );
  }

  protected onPerformerModeChanged(mode: SceneTagMatchMode): void {
    if (!['AND', 'OR'].includes(mode) || mode === this.selectedPerformerMode()) return;
    if (!this.performerModesForScope().includes(mode)) return;
    this.selectedPerformerMode.set(mode);
    this.syncUrlWithCurrentFilters(false);
    this.resetFeedAndReload();
  }

  protected onPerformersChanged(selection: PerformerSelection[]): void {
    const next = this.usingServerRules() ? selection : selection.slice(0, 20);
    if (
      this.areStringArraysEqual(
        this.selectedPerformers().map((p) => p.id),
        next.map((p) => p.id),
      )
    )
      return;
    this.selectedPerformers.set(next);
    this.syncUrlWithCurrentFilters(false);
    this.resetFeedAndReload();
  }

  protected scenesTotalLabel(): string {
    const kind = this.totalKind();
    if (kind === 'UNKNOWN') {
      const shown = this.items().length;
      return `Showing ${shown} ${shown === 1 ? 'scene' : 'scenes'} · total unknown`;
    }
    if (kind === 'ESTIMATED') {
      return `About ${this.total()} ${this.total() === 1 ? 'scene' : 'scenes'} · estimated`;
    }
    return `Total scenes: ${this.total()}`;
  }

  protected scenesResultsNote(): string {
    if (this.usingServerRules()) {
      const sort = this.selectedSort();
      const source = this.selectedSource();
      if (sort === 'TRENDING') {
        const trending = this.tpdbTrendingContext();
        if (trending && typeof trending.growthCount === 'number') {
          return this.tpdbTrendingRankingExplanation();
        }
        if (trending && (trending.state === 'READY' || trending.state === 'STALE')) {
          const updated = this.formatTrendingTimestamp(trending.lastUpdatedAt);
          const updatedSuffix = updated ? ` Last updated ${updated}.` : '';
          return `ThePornDB Trending ranks releases from the past 90 days by 7-day PHASH fingerprint growth (${trending.rankedCount} ranked from ${trending.trackedCount} tracked).${updatedSuffix}`;
        }

        return `${this.sourceLabel(source)} Trending shows that source's own ranking. It is not a score shared across catalogs.`;
      }

      if (source === 'ALL') {
        return 'Combined scenes use Release Date or Title across sources. Choose one source to use its own sorts and filters.';
      }

      return `Results come from ${this.sourceLabel(source)}. Sorts and filters reflect what that source supports.`;
    }

    if (this.selectedSource() === 'ALL') {
      return 'Combined scenes use Release Date or Title across sources. Choose one source to use its own sorts and filters.';
    }

    const trending = this.tpdbTrendingContext();
    if (trending && typeof trending.growthCount === 'number') {
      return this.tpdbTrendingRankingExplanation();
    }
    if (trending && (trending.state === 'READY' || trending.state === 'STALE')) {
      const updated = this.formatTrendingTimestamp(trending.lastUpdatedAt);
      const updatedSuffix = updated ? ` Last updated ${updated}.` : '';
      return `ThePornDB Trending ranks releases from the past 90 days by 7-day PHASH fingerprint growth (${trending.rankedCount} ranked from ${trending.trackedCount} tracked).${updatedSuffix}`;
    }

    return 'Discovery filters come from the catalog provider configured for this instance. Lifecycle badges show where each scene sits in the Whisparr to Stash pipeline.';
  }

  private tpdbTrendingRankingExplanation(): string {
    return "ThePornDB Trending ranks the 90-day release pool by growth in PHASH submissions, with seven days as the target window. It is one source's own ranking, not a score shared across catalogs.";
  }

  protected isBuildingTpdbTrending(): boolean {
    return this.tpdbTrendingContext()?.state === 'BUILDING';
  }

  protected staleTpdbTrendingNotice(): string | null {
    const trending = this.tpdbTrendingContext();
    if (!trending || trending.state !== 'STALE') {
      return null;
    }
    // Extended responses render the scoped status panel with age and counts.
    if (typeof trending.growthCount === 'number') {
      return null;
    }

    const updated = this.formatTrendingTimestamp(trending.lastUpdatedAt);
    const updatedPart = updated ? ` Last updated ${updated}.` : '';
    const detailPart = trending.lastError ? ` (${trending.lastError})` : '';
    return `Showing the last successful ThePornDB Trending ranking because the latest refresh failed.${updatedPart}${detailPart}`;
  }

  protected coverageStatusLabel(): string | null {
    const exceptions = this.coverageExceptions();
    const parts = exceptions.map((entry) => this.describeCoverageEntry(entry));
    if (this.limited()) {
      parts.push(
        'Some results are capped per source, so open the native source for the complete range',
      );
    }

    if (parts.length === 0) {
      return null;
    }

    return `${parts.join('. ')}.`;
  }

  private describeCoverageEntry(entry: SceneFeedCoverageEntry): string {
    if (
      entry.source === 'STASH' &&
      entry.reason === 'UNSUPPORTED' &&
      this.selectedSort() === 'TRENDING'
    ) {
      return 'Stash scenes follow the ranked results in release date order';
    }
    const source = integrationLabel(entry.source);
    const stateCopy =
      entry.state === 'FAILED' ? 'failed' : entry.state === 'DEGRADED' ? 'degraded' : 'excluded';
    const reasonCopy = entry.reason
      ? ` (${COVERAGE_REASON_COPY[entry.reason]}${
          entry.reason === 'RATE_LIMITED' && this.retryWaitSeconds() > 0
            ? `, retry in ${this.retryWaitSeconds()}s`
            : ''
        })`
      : '';
    return `${source} ${stateCopy}${reasonCopy}`;
  }

  protected retryUnavailableSources(): void {
    if (!this.canRetryUnavailable() || this.destroyed || this.nextCursor() === null) {
      return;
    }

    this.pagination.beginExplicitRequest();
    this.retryingUnavailable.set(true);
    this.loadNextPage({ retryUnavailable: true });
  }

  protected restartAfterExpiredCursor(): void {
    if (this.destroyed) {
      return;
    }

    this.cursorExpired.set(false);
    this.resetFeedAndReload();
  }

  protected switchToReleaseDate(): void {
    this.onSortChanged('DATE');
  }

  protected emptyStateMessage(): string {
    const trending = this.tpdbTrendingContext();
    if (trending?.state === 'BUILDING') {
      if (typeof trending.growthCount === 'number') {
        const trackedSummary =
          trending.trackedCount > 0
            ? ` Tracking ${trending.trackedCount} recent scenes in the 90-day pool.`
            : '';
        return `ThePornDB ranking starts after at least two daily PHASH samples, so no scene is ranked yet. Seven days is the target window.${trackedSummary} Release Date stays available right away.`;
      }

      const trackedSummary =
        trending.trackedCount > 0
          ? ` Tracking ${trending.trackedCount} recent scenes${
              trending.lastUpdatedAt
                ? ` (baseline captured ${this.formatTrendingTimestamp(trending.lastUpdatedAt) ?? trending.lastUpdatedAt})`
                : ''
            }.`
          : '';
      return `ThePornDB Trending ranks recent releases by 7-day PHASH fingerprint growth and needs at least two daily snapshots before showing results.${trackedSummary} Release Date stays available right away.`;
    }

    if (trending?.state === 'FAILED' && typeof trending.growthCount === 'number') {
      return 'The first ThePornDB ranking failed before any scene was published. Release Date remains available while the next refresh retries.';
    }

    if (this.hasActiveFilters()) {
      return 'No scenes match the current filters.';
    }

    if (this.pageAlert()?.impactedServices.includes('CATALOG')) {
      return 'The catalog feed may be empty because the configured catalog provider needs repair.';
    }

    return firstUseEmptyStateCopy('scenes').message;
  }

  protected emptyStateTitle(): string {
    if (this.isBuildingTpdbTrending()) {
      return 'Building the trending feed';
    }

    const trending = this.tpdbTrendingContext();
    if (trending?.state === 'FAILED' && typeof trending.growthCount === 'number') {
      return 'Trending ranking could not be published';
    }

    return this.hasActiveFilters()
      ? 'No scenes match the current filters'
      : firstUseEmptyStateCopy('scenes').title;
  }

  private tpdbTrendingContext(): ScenesFeedTrendingStatus | null {
    if (this.selectedSource() !== 'TPDB' || this.selectedSort() !== 'TRENDING') {
      return null;
    }

    return this.trendingStatus();
  }

  private formatTrendingTimestamp(value: string | null): string | null {
    if (!value) {
      return null;
    }

    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      return value;
    }

    return date.toLocaleString();
  }

  /** Actual UTC publication time, independent of the reader's time zone. */
  private formatUtcTimestamp(value: string): string {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      return value;
    }

    const iso = date.toISOString();
    return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
  }

  private trendingPublication(status: ScenesFeedTrendingStatus): string {
    if (!status.lastUpdatedAt) {
      return 'No successful publication yet.';
    }

    const published = this.formatUtcTimestamp(status.lastUpdatedAt);
    const age = this.formatTrendingAge(status.lastUpdatedAgeSeconds ?? null, status.lastUpdatedAt);
    return `Last publication ${published} · ${age}`;
  }

  private formatTrendingAge(seconds: number | null, publishedAt: string | null): string {
    let value =
      typeof seconds === 'number' && Number.isFinite(seconds) ? Math.max(0, seconds) : null;
    if (value === null && publishedAt) {
      const parsed = Date.parse(publishedAt);
      if (!Number.isNaN(parsed)) {
        value = Math.max(0, (Date.now() - parsed) / 1000);
      }
    }

    if (value === null) {
      return 'age unknown';
    }
    if (value < 60) {
      return 'just now';
    }

    const minutes = Math.floor(value / 60);
    if (minutes < 60) {
      return `${minutes} min ago`;
    }

    const hours = Math.floor(minutes / 60);
    if (hours < 48) {
      return `${hours} ${hours === 1 ? 'hour' : 'hours'} ago`;
    }

    const days = Math.floor(hours / 24);
    return `${days} ${days === 1 ? 'day' : 'days'} ago`;
  }

  /**
   * Per-row evidence is limited to ThePornDB Trending. It is dropped for other
   * scopes even when a stale payload still carries evidence.
   */
  protected sceneTrendingEvidence(item: SceneExplorerItem): SceneTrendingEvidence | null {
    if (this.selectedSort() !== 'TRENDING' || item.source !== 'TPDB') {
      return null;
    }

    const evidence = item.trendingEvidence;
    if (!evidence) {
      return null;
    }
    if (
      !ISO_DATE_ONLY.test(evidence.baselineDate) ||
      !ISO_DATE_ONLY.test(evidence.latestObservationDate)
    ) {
      return null;
    }
    if (!Number.isFinite(evidence.observedDays) || evidence.observedDays < 0) {
      return null;
    }
    if (!Number.isFinite(evidence.growth)) {
      return null;
    }
    if (!TRENDING_CONFIDENCES.includes(evidence.confidence)) {
      return null;
    }

    return evidence;
  }

  protected trendingEvidenceDays(evidence: SceneTrendingEvidence): string {
    return `${evidence.observedDays} ${evidence.observedDays === 1 ? 'day' : 'days'} observed`;
  }

  /** Only an exactly seven-day sample may claim the full window. */
  protected trendingEvidenceWindow(evidence: SceneTrendingEvidence): string {
    if (evidence.confidence === 'SEVEN_DAY') {
      return 'exactly 7 days';
    }
    if (evidence.confidence === 'EARLY') {
      return 'early window';
    }
    return 'longer sample gap';
  }

  protected trendingEvidenceGrowth(evidence: SceneTrendingEvidence): string {
    return evidence.growth >= 0 ? `+${evidence.growth}` : `${evidence.growth}`;
  }

  protected indexingGuidance(): string {
    return initialIndexingGuidance();
  }

  protected onTagFilterChanged(nextValue: string | null | undefined): void {
    const nextTerm = (nextValue ?? '').trimStart();
    this.tagSearchTerm.set(nextTerm);
    this.tagSearchTerms.next(nextTerm);
  }

  protected onStudioFilterChanged(nextValue: string | null | undefined): void {
    const nextTerm = (nextValue ?? '').trimStart();
    this.studioSearchTerm.set(nextTerm);
    this.studioSearchTerms.next(nextTerm);
  }

  protected onTagFilterPanelHide(): void {
    this.onTagFilterChanged('');
  }

  protected onStudioFilterPanelHide(): void {
    this.onStudioFilterChanged('');
  }

  protected studioSelectEmptyMessage(): string {
    if (this.studioSearchError()) {
      return this.studioSearchError() ?? 'Failed to load studio options.';
    }

    if (this.studioSearchTerm().trim().length === 0) {
      return 'Type to search studio networks.';
    }

    return 'No matching studios.';
  }

  protected tagSelectEmptyMessage(): string {
    if (this.tagSearchError()) {
      return this.tagSearchError() ?? 'Failed to load tag options.';
    }

    if (this.tagSearchTerm().trim().length === 0) {
      return 'Type to search tags.';
    }

    return 'No matching tags.';
  }

  protected onStudioSelectionChanged(nextValue: string[] | null): void {
    const allowed = this.dedupeStrings(nextValue ?? []).slice(
      0,
      this.usingServerRules() ? undefined : 20,
    );
    this.studioSelectedIdsModel.set(allowed);

    const changed = !this.areStringArraysEqual(this.selectedStudioIds(), allowed);
    if (!changed) {
      return;
    }

    const previousLabels = new Map(
      this.selectedStudios().map((studio) => [studio.id, studio.label]),
    );
    const currentLabels = this.studioLabelMap();
    this.selectedStudios.set(
      allowed.map((id) => ({
        id,
        label: currentLabels.get(id) ?? previousLabels.get(id) ?? id,
      })),
    );
    this.rebuildStudioSelectOptions(this.studioOptions());
    this.syncUrlWithCurrentFilters(false);
    this.resetFeedAndReload();
  }

  protected onTagSelectionChanged(nextValue: string[] | null): void {
    const nextIds = this.dedupeStrings(nextValue ?? []).slice(
      0,
      this.usingServerRules() ? undefined : 20,
    );
    this.selectedTagIdsModel.set(nextIds);

    const previousTags = new Map(this.selectedTags().map((tag) => [tag.id, tag]));
    const currentTags = new Map(this.tagOptions().map((tag) => [tag.id, tag]));
    const nextSelected = nextIds
      .map((id) => currentTags.get(id) ?? previousTags.get(id))
      .filter((tag): tag is SceneTagOption => Boolean(tag));
    const current = this.selectedTags();
    const changed =
      nextSelected.length !== current.length ||
      nextSelected.some((tag) => !this.isTagSelected(tag.id));

    this.selectedTags.set(nextSelected);
    this.rebuildTagSelectOptions(this.tagOptions());
    this.syncUrlWithCurrentFilters(false);

    if (!changed) {
      return;
    }

    this.resetFeedAndReload();
  }

  protected onTagMatchModeChanged(nextValue: string): void {
    if (nextValue !== 'OR' && nextValue !== 'AND') {
      return;
    }
    if (this.selectedTagMode() === nextValue) {
      return;
    }
    if (!this.tagModesForScope().includes(nextValue)) {
      return;
    }

    this.selectedTagMode.set(nextValue);
    this.syncUrlWithCurrentFilters(false);
    if (this.selectedTags().length > 0) {
      this.resetFeedAndReload();
    }
  }

  protected isTagSelected(tagId: string): boolean {
    return this.selectedTags().some((tag) => tag.id === tagId);
  }

  protected onRequestModalClosed(): void {
    this.requestModalOpen.set(false);
  }

  protected onRequestSubmitted(stashId: string): void {
    this.items.update((current) =>
      current.map((item) =>
        item.id === stashId
          ? {
              ...item,
              requestable: false,
              status: { state: 'REQUESTED' },
            }
          : item,
      ),
    );
  }

  protected currentRouteUrl(): string {
    return this.router.url;
  }

  private loadNextPage(options: { retryUnavailable?: boolean } = {}): void {
    const retryUnavailable = options.retryUnavailable === true;
    if (
      this.destroyed ||
      this.inFlight() ||
      this.blockedScopeReason() !== null ||
      this.cursorExpired() ||
      (retryUnavailable && this.nextCursor() === null) ||
      (!retryUnavailable && !this.hasMore())
    ) {
      return;
    }

    const nextPage = this.page() + 1;
    const isInitialPage = nextPage === 1;
    const requestVersion = this.feedVersion;
    let pageHandled = false;
    this.inFlight.set(true);

    if (isInitialPage) {
      this.loading.set(true);
      this.error.set(null);
    } else {
      this.loadingMore.set(!retryUnavailable);
      this.loadMoreError.set(null);
    }

    const source = this.selectedSource();
    const performerIds = this.selectedPerformers().map((performer) => performer.id);
    const performerMode = this.selectedPerformerMode();
    const cursor = this.nextCursor();
    const continuation = retryUnavailable
      ? { ...(cursor ? { cursor } : {}), retryFailed: true }
      : cursor
        ? { cursor }
        : undefined;
    const requestArgs = [
      nextPage,
      ScenesPageComponent.PAGE_SIZE,
      this.selectedSort(),
      this.selectedDirection(),
      this.selectedTagIds(),
      this.selectedTagMode(),
      this.selectedFavoritesFilter(),
      this.selectedStudioIds(),
      performerIds,
      performerMode,
      source,
    ] as const;
    // Keep the historic call arity when no continuation exists so callers and
    // spies that predate cursors see the same request shape.
    const request$ = continuation
      ? this.discoverService.getScenesFeed(...requestArgs, undefined, continuation)
      : this.discoverService.getScenesFeed(...requestArgs);
    request$
      .pipe(
        takeUntil(this.feedReset),
        takeUntilDestroyed(this.destroyRef),
        finalize(() => {
          if (this.destroyed) {
            return;
          }

          this.inFlight.set(false);
          this.retryingUnavailable.set(false);

          if (requestVersion !== this.feedVersion) {
            return;
          }

          if (isInitialPage) {
            this.loading.set(false);
          } else {
            this.loadingMore.set(false);
          }

          if (!pageHandled) {
            const failure = {
              message: 'The feed finished without returning a page.',
              retryAfterMs: null,
              kind: 'unknown' as const,
            };
            this.pagination.recordFailure(failure);
            this.loadMorePaused.set(false);
            this.loadMoreRetrySelective.set(retryUnavailable);
            if (isInitialPage) {
              this.error.set(failure.message);
            } else {
              this.loadMoreError.set(failure.message);
            }
            return;
          }

          if (this.sentinelIntersecting && this.hasMore() && this.pagination.canAutoAdvance()) {
            this.loadNextPage();
          }
        }),
      )
      .subscribe({
        next: (response) => {
          if (requestVersion !== this.feedVersion) {
            return;
          }

          pageHandled = true;

          // Ordinary and selective continuations must both answer the exact page
          // requested. Validate before committing any response state so a stray
          // page cannot overwrite the saved cursor, coverage, kind or rows.
          const merged = mergeFeedPage({
            currentItems: this.items(),
            responseItems: response.items,
            currentPage: this.page(),
            requestedPage: nextPage,
            responsePage: response.page,
            responseHasMore: response.hasMore,
          });

          if (!merged.accepted) {
            const message = unexpectedPageMessage(nextPage, response.page);
            this.pagination.recordFailure({
              message,
              retryAfterMs: null,
              kind: 'unknown',
            });
            this.loadMorePaused.set(false);
            this.loadMoreRetrySelective.set(retryUnavailable);
            if (isInitialPage) {
              this.error.set(message);
            } else {
              this.loadMoreError.set(message);
            }
            return;
          }

          this.applyFeedCoverage(response);
          this.nextCursor.set(response.nextCursor ?? null);
          this.totalKind.set(response.totalKind ?? null);
          this.total.set(response.total);
          this.page.set(merged.page);
          this.hasMore.set(merged.hasMore);
          if (isInitialPage) {
            this.trendingStatus.set(response.trendingStatus ?? null);
          }
          this.items.set(merged.items);
          this.pagination.recordPage({
            requestedPage: nextPage,
            page: merged.page,
            newItemCount: merged.newItemCount,
            hasMore: merged.hasMore,
          });
          this.loadMoreRetrySelective.set(false);
          this.loadMoreError.set(null);
          this.loadMorePaused.set(merged.stalled);
        },
        error: (error) => {
          if (requestVersion !== this.feedVersion) {
            return;
          }

          pageHandled = true;
          if (this.isExpiredCursorError(error)) {
            // Keep the rows already on screen. A restart is explicit and uses the
            // current filters, so an expired cursor can never loop.
            this.pagination.recordFailure({
              message: 'The feed continuation expired.',
              retryAfterMs: null,
              kind: 'http',
            });
            this.loadMorePaused.set(false);
            this.loadMoreError.set(null);
            this.loadMoreRetrySelective.set(false);
            this.error.set(null);
            this.cursorExpired.set(true);
            return;
          }

          const failure = readFeedPageFailure(
            error,
            isInitialPage
              ? 'Failed to load scenes feed from the API.'
              : 'Failed to load more scenes.',
          );
          this.pagination.recordFailure(failure);
          this.loadMorePaused.set(false);
          if (failure.retryAfterMs !== null && failure.retryAfterMs > 0) {
            this.startRetryCooldown(failure.retryAfterMs);
          }
          this.applyErrorCoverage(error);
          this.loadMoreRetrySelective.set(retryUnavailable);

          if (isInitialPage) {
            this.error.set(failure.message);
          } else {
            this.loadMoreError.set(failure.message);
          }
        },
      });
  }

  private applyFeedCoverage(response: ScenesFeedResponse): void {
    this.coverage.set(this.normalizeCoverage(response.coverage));
    this.limited.set(response.limited === true);
    this.scheduleCoverageRetryCooldown();
  }

  private applyErrorCoverage(error: unknown): void {
    if (!(error instanceof HttpErrorResponse)) {
      return;
    }

    const coverage = (error.error as { coverage?: unknown } | null)?.coverage;
    if (!Array.isArray(coverage)) {
      return;
    }

    this.coverage.set(this.normalizeCoverage(coverage));
    this.scheduleCoverageRetryCooldown();
  }

  private normalizeCoverage(value: unknown): SceneFeedCoverageEntry[] {
    if (!Array.isArray(value)) {
      return [];
    }

    return value.filter(
      (entry): entry is SceneFeedCoverageEntry =>
        typeof entry === 'object' &&
        entry !== null &&
        typeof (entry as { source?: unknown }).source === 'string' &&
        typeof (entry as { state?: unknown }).state === 'string',
    );
  }

  private scheduleCoverageRetryCooldown(): void {
    const retryAfterMs = this.coverage().reduce(
      (longest, entry) =>
        typeof entry.retryAfterMs === 'number' && entry.retryAfterMs > longest
          ? entry.retryAfterMs
          : longest,
      0,
    );
    this.startRetryCooldown(retryAfterMs);
  }

  private startRetryCooldown(retryAfterMs: number): void {
    this.clearRetryCooldown();
    if (!Number.isFinite(retryAfterMs) || retryAfterMs <= 0) {
      this.retryWaitSeconds.set(0);
      return;
    }

    const retryAt = Date.now() + retryAfterMs;
    this.retryCooldownDeadline = retryAt;
    this.retryWaitSeconds.set(Math.ceil(retryAfterMs / 1000));
    this.retryCooldownTimer = setInterval(() => {
      const remaining = Math.max(0, retryAt - Date.now());
      this.retryWaitSeconds.set(Math.ceil(remaining / 1000));
      if (remaining <= 0) {
        this.clearRetryCooldown();
      }
    }, 1000);
  }

  private stopRetryCooldownTimer(): void {
    if (this.retryCooldownTimer !== null) {
      clearInterval(this.retryCooldownTimer);
      this.retryCooldownTimer = null;
    }
  }

  private clearRetryCooldown(): void {
    this.stopRetryCooldownTimer();
    this.retryCooldownDeadline = null;
  }

  private isExpiredCursorError(error: unknown): boolean {
    return error instanceof HttpErrorResponse && error.status === 410;
  }

  private restoreSavedFeed(): boolean {
    const saved = this.feedMemory.restore();
    if (
      !saved ||
      saved.source !== this.selectedSource() ||
      saved.sort !== this.selectedSort() ||
      saved.direction !== this.selectedDirection()
    ) {
      return false;
    }
    this.feedVersion += 1;
    this.pagination.reset();
    this.items.set([...saved.items]);
    this.page.set(saved.page);
    this.total.set(saved.total);
    this.hasMore.set(saved.hasMore);
    this.trendingStatus.set(saved.trendingStatus ?? null);
    this.nextCursor.set(saved.nextCursor ?? null);
    this.totalKind.set(saved.totalKind ?? null);
    this.coverage.set([...(saved.coverage ?? [])]);
    this.limited.set(saved.limited === true);
    this.cursorExpired.set(saved.cursorExpired === true);
    this.retryingUnavailable.set(false);
    this.loadMoreRetrySelective.set(false);
    this.clearRetryCooldown();
    if (saved.retryCooldownUntil === undefined) {
      // Older saved states only carried relative coverage guidance. Do not
      // restart a full cooldown for an already expired continuation.
      if (!this.cursorExpired()) {
        this.scheduleCoverageRetryCooldown();
      }
    } else {
      this.startRetryCooldown(
        saved.retryCooldownUntil === null ? 0 : saved.retryCooldownUntil - Date.now(),
      );
    }
    this.loadMorePaused.set(false);
    return true;
  }

  private resetFeedAndReload(): void {
    if (this.lookupSource !== this.selectedSource()) {
      this.lookupSource = this.selectedSource();
      this.tagOptions.set([]);
      this.studioOptions.set([]);
      this.rebuildTagSelectOptions([]);
      this.rebuildStudioSelectOptions([]);
      this.tagSearchTerms.next(this.tagSearchTerm());
      this.studioSearchTerms.next(this.studioSearchTerm());
    } else {
      this.rebuildStudioSelectOptions(this.studioOptions());
    }
    this.feedVersion += 1;
    this.pagination.reset();
    this.feedReset.next();
    this.page.set(0);
    this.total.set(0);
    this.hasMore.set(true);
    this.items.set([]);
    this.trendingStatus.set(null);
    this.nextCursor.set(null);
    this.totalKind.set(null);
    this.coverage.set([]);
    this.limited.set(false);
    this.cursorExpired.set(false);
    this.retryingUnavailable.set(false);
    this.clearRetryCooldown();
    this.retryWaitSeconds.set(0);
    this.loading.set(false);
    this.loadingMore.set(false);
    this.error.set(null);
    this.loadMoreError.set(null);
    this.loadMorePaused.set(false);
    this.loadMoreRetrySelective.set(false);
    if (this.destroyed) {
      return;
    }

    if (this.blockedScopeReason() !== null) {
      // An unsupported scope is explained in place; it is never broadened into
      // a different source or sort behind the URL.
      this.loading.set(false);
      this.loadingMore.set(false);
      return;
    }

    this.loadNextPage();
  }

  private selectedTagIds(): string[] {
    return this.selectedTags().map((tag) => tag.id);
  }

  private selectedStudioIds(): string[] {
    return this.selectedStudios().map((studio) => studio.id);
  }

  private selectedFavoritesFilter(): SceneFavoritesFilter | undefined {
    const selectedFavorites = this.selectedFavorites();
    return selectedFavorites === 'NONE' ? undefined : selectedFavorites;
  }

  private setupUrlStateSync(): void {
    this.queryParamSubscription = this.route.queryParamMap.subscribe((queryParamMap) => {
      const urlState = this.readUrlState(queryParamMap);
      const changed = this.applyUrlState(urlState);
      // Fixed-rank directions are not preferences, so a legacy or merged
      // `dir` is removed from the URL without a second feed request.
      const staleFixedRankDirection = this.usesFixedRank(urlState.sort) && queryParamMap.has('dir');
      if (
        queryParamMap.has('lifecycle') ||
        this.hasLegacyLibraryOverlayParams(queryParamMap) ||
        staleFixedRankDirection
      ) {
        this.syncUrlWithCurrentFilters(true);
      }
      if (queryParamMap.has('page') || queryParamMap.has('cursor')) {
        this.stripLegacyContinuationParams(queryParamMap);
      }
      if (!this.hasHydratedFromUrl || changed) {
        const isInitialHydration = !this.hasHydratedFromUrl;
        this.hasHydratedFromUrl = true;
        if (isInitialHydration && !this.blockedScopeReason() && this.restoreSavedFeed()) return;
        this.resetFeedAndReload();
        return;
      }

      this.hasHydratedFromUrl = true;
    });
  }

  private readUrlState(queryParamMap: import('@angular/router').ParamMap): SceneUrlState {
    const requestedSource = this.resolveUrlSource(queryParamMap.get('source'));
    const source = requestedSource.source;
    const requestedSort = queryParamMap.get('sort');
    const sort = this.resolveUrlSort(source, requestedSort);
    // Keep incompatible selections visible under server rules until the user
    // explicitly changes the scope or removes a filter.
    const limit = this.usingServerRules() ? undefined : 20;

    const favoritesParam = queryParamMap.get('fav');
    const favorites: FavoritesFilterOption =
      favoritesParam === 'NONE' ||
      favoritesParam === 'ALL' ||
      favoritesParam === 'PERFORMER' ||
      favoritesParam === 'STUDIO'
        ? favoritesParam
        : ScenesPageComponent.DEFAULT_FAVORITES;
    const directionParam = queryParamMap.get('dir');
    const requestedDirection: SortDirection =
      directionParam === 'ASC' || directionParam === 'DESC'
        ? directionParam
        : ScenesPageComponent.DEFAULT_DIRECTION;
    // A legacy or shortcut `dir=ASC` must not reverse a fixed rank on entry.
    const direction = this.normalizeDirection(sort.sort, requestedDirection);

    const modeParam = queryParamMap.get('mode');
    const mode: SceneTagMatchMode =
      modeParam === 'OR' || modeParam === 'AND' ? modeParam : ScenesPageComponent.DEFAULT_TAG_MODE;

    const rawTagIds = (queryParamMap.get('tags') ?? '')
      .split(',')
      .map((value) => value.trim())
      .filter((value) => value.length > 0);
    const rawTagNames = (queryParamMap.get('tagNames') ?? '')
      .split(',')
      .map((value) => value.trim());

    const tagNamesById = new Map<string, string>();
    rawTagIds.forEach((id, index) => {
      const name = rawTagNames[index];
      if (name) {
        tagNamesById.set(id, name);
      }
    });

    const tagIds = this.dedupeStrings(rawTagIds).slice(0, limit);
    const rawStudioIds = (queryParamMap.get('studios') ?? '')
      .split(',')
      .map((value) => value.trim())
      .filter((value) => value.length > 0);
    const rawStudioNames = (queryParamMap.get('studioNames') ?? '')
      .split(',')
      .map((value) => value.trim());
    const studioNamesById = new Map<string, string>();
    rawStudioIds.forEach((id, index) => {
      const name = rawStudioNames[index];
      if (name) {
        studioNamesById.set(id, name);
      }
    });
    const studioIds = this.dedupeStrings(rawStudioIds).slice(0, limit);
    const rawPerformerIds = (queryParamMap.get('performers') ?? '')
      .split(',')
      .map((id) => id.trim());
    let performerNames: unknown = [];
    try {
      performerNames = JSON.parse(queryParamMap.get('performerNames') ?? '[]');
    } catch {}
    const performersById = new Map<string, PerformerSelection>();
    rawPerformerIds.forEach((id, index) => {
      if (!id || performersById.has(id) || (limit !== undefined && performersById.size >= limit))
        return;
      performersById.set(id, {
        id,
        name:
          Array.isArray(performerNames) && typeof performerNames[index] === 'string'
            ? performerNames[index]
            : id,
      });
    });
    const performers = [...performersById.values()];
    const performerMode = queryParamMap.get('performerMode') === 'AND' ? 'AND' : 'OR';

    return {
      sort: sort.sort,
      direction,
      favorites,
      source,
      mode,
      tagIds,
      tagNamesById,
      studioIds,
      studioNamesById,
      performers,
      performerMode,
      sourceIssue: requestedSource.issue,
      sortIssue: sort.issue,
    };
  }

  /**
   * Resolve a `source` query value against the server. A legacy/missing
   * contract keeps the old ALL fallback; ready rules report an unknown value
   * instead of quietly widening the URL to All Sources.
   */
  private resolveUrlSource(rawValue: string | null | undefined): {
    source: DiscoverySourceFilter;
    issue: string | null;
  } {
    if (!this.usingServerRules()) {
      return { source: readSourceFilter(rawValue), issue: null };
    }

    const trimmed = rawValue?.trim() ?? '';
    if (trimmed.length === 0) {
      return { source: this.scopeDefaultSource(), issue: null };
    }

    const normalized = readSourceFilter(trimmed);
    const known = normalized !== 'ALL' || sourceKey(trimmed) === 'ALL';
    return known
      ? { source: normalized, issue: null }
      : {
          source: this.scopeDefaultSource(),
          issue: `“${trimmed}” is not a scene source on this server. Nothing was broadened automatically.`,
        };
  }

  /**
   * Resolve a `sort` query value. A valid but unsupported sort is kept so the
   * page can name the blocker and offer the server's one fallback; an unknown
   * value is reported instead of being replaced silently.
   */
  private resolveUrlSort(
    source: DiscoverySourceFilter,
    rawValue: string | null | undefined,
  ): { sort: SceneFeedSort; issue: string | null } {
    if (!this.usingServerRules()) {
      const requestedSort = ScenesPageComponent.SORT_OPTIONS.find(
        (option) => option.value === rawValue,
      )?.value;
      if (!requestedSort) {
        return { sort: this.legacyDefaultSortForSource(source), issue: null };
      }
      if (source === 'ALL' && requestedSort === 'TRENDING') {
        // Keep the explicit constraint visible and name why it cannot run.
        return { sort: 'TRENDING', issue: LEGACY_ALL_TRENDING_REASON };
      }
      const sort =
        (requestedSort === 'POPULARITY' && !this.canSortByPopularity(source)) ||
        (source === 'STASH' && requestedSort === 'TRENDING')
          ? 'DATE'
          : requestedSort;
      return { sort, issue: null };
    }

    const trimmed = rawValue?.trim() ?? '';
    if (trimmed.length === 0) {
      return { sort: this.defaultSortForSource(source), issue: null };
    }

    const knownSort = ScenesPageComponent.SORT_OPTIONS.find(
      (option) => option.value === sourceKey(trimmed),
    )?.value;
    if (knownSort) {
      return { sort: knownSort, issue: null };
    }

    return {
      sort: this.defaultSortForSource(source),
      issue: `“${trimmed}” is not a sort this server understands. Nothing was broadened automatically.`,
    };
  }

  private applyUrlState(state: SceneUrlState): boolean {
    const issuesChanged =
      this.requestedSourceIssue() !== state.sourceIssue ||
      this.requestedSortIssue() !== state.sortIssue;
    this.requestedSourceIssue.set(state.sourceIssue);
    this.requestedSortIssue.set(state.sortIssue);
    const currentSelectedIds = this.selectedTagIds();
    const currentSelectedStudioIds = this.selectedStudioIds();
    const tagsChanged = !this.areStringArraysEqual(currentSelectedIds, state.tagIds);
    const studiosChanged = !this.areStringArraysEqual(currentSelectedStudioIds, state.studioIds);
    const changed =
      this.selectedSort() !== state.sort ||
      this.selectedDirection() !== state.direction ||
      this.selectedFavorites() !== state.favorites ||
      this.selectedSource() !== state.source ||
      this.selectedTagMode() !== state.mode ||
      this.selectedPerformerMode() !== state.performerMode ||
      tagsChanged ||
      studiosChanged ||
      JSON.stringify(this.selectedPerformers()) !== JSON.stringify(state.performers);

    if (changed || issuesChanged) this.trendingChooserOpen.set(false);
    if (!changed) return issuesChanged;

    this.selectedPerformers.set(state.performers);
    this.selectedPerformerMode.set(state.performerMode);
    this.selectedSort.set(state.sort);
    this.selectedDirection.set(state.direction);
    this.selectedFavorites.set(state.favorites);
    this.selectedSource.set(state.source);
    this.selectedTagMode.set(state.mode);
    this.selectedTagIdsModel.set(state.tagIds);

    if (tagsChanged) {
      const previousTags = new Map(this.selectedTags().map((tag) => [tag.id, tag]));
      const nextSelectedTags = state.tagIds.map((id) => {
        const existing = previousTags.get(id);
        if (existing) {
          return existing;
        }

        return {
          id,
          name: state.tagNamesById.get(id) ?? id,
          description: null,
          aliases: [],
        } satisfies SceneTagOption;
      });
      this.selectedTags.set(nextSelectedTags);
    }

    if (studiosChanged) {
      const previousStudios = new Map(
        this.selectedStudios().map((studio) => [studio.id, studio.label]),
      );
      this.selectedStudios.set(
        state.studioIds.map((id) => ({
          id,
          label: state.studioNamesById.get(id) ?? previousStudios.get(id) ?? id,
        })),
      );
      this.studioSelectedIdsModel.set(state.studioIds);
    }

    this.rebuildTagSelectOptions(this.tagOptions());
    this.rebuildStudioSelectOptions(this.studioOptions());
    return true;
  }

  private syncUrlWithCurrentFilters(replaceUrl: boolean): void {
    const current = this.route.snapshot.queryParamMap;
    const next = {
      performerMode: this.selectedPerformerMode() === 'AND' ? 'AND' : null,
      performers: this.selectedPerformers().length
        ? this.selectedPerformers()
            .map((p) => p.id)
            .join(',')
        : null,
      performerNames: this.selectedPerformers().length
        ? JSON.stringify(this.selectedPerformers().map((p) => p.name))
        : null,
      sort: this.requestedSortIssue()
        ? current.get('sort')
        : this.selectedSort() === this.defaultSortForSource(this.selectedSource()) &&
            !(this.usingServerRules() && this.selectedSort() === 'TRENDING')
          ? null
          : this.selectedSort(),
      dir:
        this.usesFixedRank(this.selectedSort()) ||
        this.selectedDirection() === ScenesPageComponent.DEFAULT_DIRECTION
          ? null
          : this.selectedDirection(),
      fav:
        this.selectedFavorites() === ScenesPageComponent.DEFAULT_FAVORITES
          ? null
          : this.selectedFavorites(),
      source: this.requestedSourceIssue()
        ? current.get('source')
        : this.selectedSource() === this.scopeDefaultSource()
          ? null
          : this.selectedSource(),
      availability: null,
      lifecycle: null,
      stashFavPerformers: null,
      stashFavStudios: null,
      stashFavTags: null,
      mode:
        this.selectedTagMode() === ScenesPageComponent.DEFAULT_TAG_MODE
          ? null
          : this.selectedTagMode(),
      tags: this.selectedTagIds().length > 0 ? this.selectedTagIds().join(',') : null,
      tagNames:
        this.selectedTags().length > 0
          ? this.selectedTags()
              .map((tag) => tag.name.trim())
              .join(',')
          : null,
      studios: this.selectedStudioIds().length > 0 ? this.selectedStudioIds().join(',') : null,
      studioNames:
        this.selectedStudios().length > 0
          ? this.selectedStudios()
              .map((studio) => studio.label.trim())
              .join(',')
          : null,
    };

    const currentSort = current.get('sort');
    const currentFav = current.get('fav');
    const currentDir = current.get('dir');
    const currentAvailability = current.get('availability');
    const currentMode = current.get('mode');
    const currentLifecycle = current.get('lifecycle');
    const currentStashFavPerformers = current.get('stashFavPerformers');
    const currentStashFavStudios = current.get('stashFavStudios');
    const currentStashFavTags = current.get('stashFavTags');
    const currentTags = current.get('tags');
    const currentTagNames = current.get('tagNames');
    const currentStudios = current.get('studios');
    const currentStudioNames = current.get('studioNames');
    if (
      (current.get('performerMode') ?? null) === next.performerMode &&
      (current.get('performers') ?? null) === next.performers &&
      (current.get('performerNames') ?? null) === next.performerNames &&
      (currentSort ?? null) === next.sort &&
      (currentDir ?? null) === next.dir &&
      (currentFav ?? null) === next.fav &&
      (current.get('source') ?? null) === next.source &&
      (currentAvailability ?? null) === next.availability &&
      (currentLifecycle ?? null) === next.lifecycle &&
      (currentStashFavPerformers ?? null) === next.stashFavPerformers &&
      (currentStashFavStudios ?? null) === next.stashFavStudios &&
      (currentStashFavTags ?? null) === next.stashFavTags &&
      (currentMode ?? null) === next.mode &&
      (currentTags ?? null) === next.tags &&
      (currentTagNames ?? null) === next.tagNames &&
      (currentStudios ?? null) === next.studios &&
      (currentStudioNames ?? null) === next.studioNames
    ) {
      return;
    }

    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: next,
      queryParamsHandling: 'merge',
      replaceUrl,
    });
  }

  /**
   * Cursor continuation lives only in component state. A cold link that still
   * carries `page` or `cursor` query params is migrated once to the first page,
   * keeping every filter, and the obsolete params are removed with replaceUrl.
   */
  private stripLegacyContinuationParams(queryParamMap: import('@angular/router').ParamMap): void {
    if (!queryParamMap.has('page') && !queryParamMap.has('cursor')) {
      return;
    }

    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { page: null, cursor: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  private hasLegacyLibraryOverlayParams(
    queryParamMap: import('@angular/router').ParamMap,
  ): boolean {
    return (
      queryParamMap.has('availability') ||
      queryParamMap.has('stashFavPerformers') ||
      queryParamMap.has('stashFavStudios') ||
      queryParamMap.has('stashFavTags')
    );
  }

  private setupTagSearch(): void {
    this.tagSearchSubscription = this.tagSearchTerms
      .pipe(
        map((value) => ({ query: value.trim(), source: this.selectedSource() })),
        distinctUntilChanged((a, b) => a.query === b.query && a.source === b.source),
        switchMap(({ query, source }) => {
          if (!query) {
            this.tagOptions.set([]);
            this.tagSelectOptions.set(this.selectedTagsToSelectOptions());
            this.tagSearchError.set(null);
            return of<SceneTagOption[]>([]);
          }

          this.tagSearchLoading.set(true);
          this.tagSearchError.set(null);

          return timer(ScenesPageComponent.SEARCH_DEBOUNCE_MS).pipe(
            switchMap(() => this.discoverService.searchSceneTags(query, source)),
            catchError(() => {
              this.tagSearchError.set('Failed to load tag options.');
              return of<SceneTagOption[]>([]);
            }),
            finalize(() => {
              this.tagSearchLoading.set(false);
            }),
          );
        }),
      )
      .subscribe((options) => {
        this.tagOptions.set(options);
        this.rebuildTagSelectOptions(options);
      });
  }

  private setupStudioSearch(): void {
    this.studioSearchSubscription = this.studioSearchTerms
      .pipe(
        map((value) => ({ query: value.trim(), source: this.selectedSource() })),
        distinctUntilChanged((a, b) => a.query === b.query && a.source === b.source),
        switchMap(({ query, source }) => {
          if (!query) {
            this.studioOptions.set([]);
            this.rebuildStudioSelectOptions([]);
            this.studioSearchError.set(null);
            return of<PerformerStudioOption[]>([]);
          }

          this.studioSearchLoading.set(true);
          this.studioSearchError.set(null);

          return timer(ScenesPageComponent.SEARCH_DEBOUNCE_MS).pipe(
            switchMap(() => this.discoverService.searchPerformerStudios(query, source)),
            catchError(() => {
              this.studioSearchError.set('Failed to load studio options.');
              return of<PerformerStudioOption[]>([]);
            }),
            finalize(() => {
              this.studioSearchLoading.set(false);
            }),
          );
        }),
      )
      .subscribe((options) => {
        this.studioOptions.set(options);
        this.rebuildStudioSelectOptions(options);
      });
  }

  private selectedTagsToSelectOptions(): MultiSelectOption[] {
    return this.selectedTags().map((tag) => ({
      label: tag.name,
      value: tag.id,
    }));
  }

  private rebuildTagSelectOptions(searchResults: SceneTagOption[]): void {
    const merged = new Map<string, MultiSelectOption>();

    for (const selected of this.selectedTags()) {
      merged.set(selected.id, {
        label: selected.name,
        value: selected.id,
      });
    }

    for (const tag of searchResults) {
      merged.set(tag.id, {
        label: tag.name,
        value: tag.id,
      });
    }

    this.tagSelectOptions.set([...merged.values()]);
  }

  private rebuildStudioSelectOptions(options: PerformerStudioOption[]): void {
    const selectedLabels = new Map(
      this.selectedStudios().map((studio) => [studio.id, studio.label]),
    );
    const allowNetworks = this.allowsNetworkStudios();
    const grouped = options
      .map((network) => {
        const groupItems = studioOptionsForGroup(network).filter(
          (item) => allowNetworks || !isStudioNetwork(item.value),
        );

        return {
          label: network.name,
          items: groupItems,
        } satisfies MultiSelectGroup;
      })
      .filter((group) => group.items.length > 0);

    const seen = new Set(grouped.flatMap((group) => group.items.map((item) => item.value)));
    const selectedOnlyItems = this.selectedStudioIds()
      .filter((studioId) => !seen.has(studioId))
      .map((studioId) => ({
        label: selectedLabels.get(studioId) ?? studioId,
        value: studioId,
      }));

    if (selectedOnlyItems.length > 0) {
      grouped.unshift({
        label: 'Selected',
        items: selectedOnlyItems,
      });
    }

    this.studioSelectOptions.set(grouped);
  }

  private studioLabelMap(): Map<string, string> {
    const labels = new Map<string, string>();

    for (const option of this.studioOptions().flatMap(studioOptionsForGroup)) {
      labels.set(option.value, option.label);
    }

    return labels;
  }

  private dedupeStrings(values: string[]): string[] {
    const deduped = new Set<string>();
    for (const value of values) {
      deduped.add(value);
    }
    return [...deduped];
  }

  private areStringArraysEqual(left: string[], right: string[]): boolean {
    if (left.length !== right.length) {
      return false;
    }

    for (let i = 0; i < left.length; i += 1) {
      if (left[i] !== right[i]) {
        return false;
      }
    }

    return true;
  }

  private setupIntersectionObserver(): void {
    if (!this.observer) {
      this.observer = new IntersectionObserver(
        (entries) => {
          const [entry] = entries;
          if (!entry) {
            return;
          }

          this.sentinelIntersecting = entry.isIntersecting;
          if (!entry.isIntersecting) {
            return;
          }

          if (
            this.inFlight() ||
            !this.hasMore() ||
            this.cursorExpired() ||
            !this.pagination.canAutoAdvance()
          ) {
            return;
          }

          this.loadNextPage();
        },
        {
          root: null,
          rootMargin: '300px 0px',
          threshold: 0.01,
        },
      );
    }

    if (this.sentinelElement) {
      this.observer.observe(this.sentinelElement);
    }
  }
}
