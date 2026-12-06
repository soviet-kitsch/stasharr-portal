import {
  discoverySourceOptions,
  readSourceFilter,
  type DiscoverySourceFilter,
} from '../../core/api/discovery-source';
import { studioOptionsForGroup } from '../../shared/studio-options';
import {
  FeedState,
  FeedStateCache,
  injectFeedStateMemory,
} from '../../core/navigation/feed-state-memory';
import { HttpErrorResponse } from '@angular/common/http';
import {
  AfterViewInit,
  Component,
  ElementRef,
  OnDestroy,
  OnInit,
  ViewChild,
  computed,
  inject,
  signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import {
  Subject,
  Subscription,
  catchError,
  debounceTime,
  distinctUntilChanged,
  finalize,
  map,
  of,
  switchMap,
} from 'rxjs';
import { Message } from 'primeng/message';
import { MultiSelect } from 'primeng/multiselect';
import { ProgressSpinner } from 'primeng/progressspinner';
import { Select } from 'primeng/select';
import { DiscoverService } from '../../core/api/discover.service';
import {
  integrationLabel,
} from '../../core/api/integrations.types';
import {
  PerformerStudioOption,
  SceneFavoritesFilter,
  SceneFeedSort,
  ScenesFeedTrendingStatus,
  SceneExplorerItem,
  SceneRequestContext,
  SortDirection,
  SceneTagMatchMode,
  SceneTagOption,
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
  readonly trendingStatus: ScenesFeedTrendingStatus | null;
}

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
  private readonly feedStateCache = inject(FeedStateCache);
  private readonly feedMemory = injectFeedStateMemory<ScenesPageFeedState>(() => ({
    items: this.items(),
    page: this.page(),
    total: this.total(),
    hasMore: this.hasMore(),
    trendingStatus: this.trendingStatus(),
  }));
  private readonly studioSearchTerms = new Subject<string>();
  private readonly tagSearchTerms = new Subject<string>();
  private studioSearchSubscription: Subscription | null = null;
  private tagSearchSubscription: Subscription | null = null;
  private queryParamSubscription: Subscription | null = null;
  private observer: IntersectionObserver | null = null;
  private sentinelElement: HTMLDivElement | null = null;
  private sentinelIntersecting = false;
  private feedVersion = 0;
  private pendingReload = false;
  private hasHydratedFromUrl = false;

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

  protected readonly loading = signal(false);
  protected readonly loadingMore = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly loadMoreError = signal<string | null>(null);
  protected readonly total = signal(0);
  protected readonly page = signal(0);
  protected readonly hasMore = signal(true);
  protected readonly inFlight = signal(false);
  protected readonly items = signal<SceneExplorerItem[]>([]);
  protected readonly trendingStatus = signal<ScenesFeedTrendingStatus | null>(null);
  protected readonly requestModalOpen = signal(false);
  protected readonly requestContext = signal<SceneRequestContext | null>(null);
  protected readonly selectedSort = signal<SceneFeedSort>(ScenesPageComponent.DEFAULT_SORT);
  protected readonly selectedDirection = signal<SortDirection>(
    ScenesPageComponent.DEFAULT_DIRECTION,
  );
  protected readonly selectedFavorites = signal<FavoritesFilterOption>(
    ScenesPageComponent.DEFAULT_FAVORITES,
  );
  protected readonly selectedSource = signal<DiscoverySourceFilter>('ALL');
  protected readonly sourceOptions = computed(() =>
    discoverySourceOptions(this.setupStatusStore.status(), this.selectedSource()),
  );
  protected readonly availableSources = computed(() => this.sourceOptions().slice(1));
  protected readonly showSourceFilter = computed(
    () => this.availableSources().length > 1 || this.selectedSource() !== 'ALL',
  );
  protected readonly selectedPerformerMode = signal<SceneTagMatchMode>('OR');
  protected readonly performerMatchOptions = [
    { label: 'Any performer (OR)', value: 'OR' },
    { label: 'All performers (AND)', value: 'AND' },
  ];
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
  protected readonly sortOptions = computed(() =>
    ScenesPageComponent.SORT_OPTIONS.filter(
      (option) =>
        (option.value !== 'POPULARITY' || this.canSortByPopularity(this.selectedSource())) &&
        (option.value !== 'TRENDING' || this.selectedSource() !== 'STASH'),
    ),
  );
  protected readonly favoritesOptions = ScenesPageComponent.FAVORITES_OPTIONS;
  protected readonly tagMatchOptions = ScenesPageComponent.TAG_MATCH_OPTIONS;
  protected readonly pageAlert = computed(() =>
    buildReadinessPageAlert(
      'scenes',
      this.setupStatusStore.status(),
      this.runtimeHealthService.status(),
    ),
  );

  ngOnInit(): void {
    this.runtimeHealthService.ensureStarted();
    this.setupStudioSearch();
    this.setupTagSearch();
    this.setupUrlStateSync();
  }

  ngAfterViewInit(): void {
    this.setupIntersectionObserver();
  }

  ngOnDestroy(): void {
    if (this.observer && this.sentinelElement) {
      this.observer.unobserve(this.sentinelElement);
    }
    this.observer?.disconnect();
    this.studioSearchSubscription?.unsubscribe();
    this.tagSearchSubscription?.unsubscribe();
    this.queryParamSubscription?.unsubscribe();
  }

  protected hasItems(): boolean {
    return this.items().length > 0;
  }

  protected retryInitialLoad(): void {
    if (this.inFlight()) {
      return;
    }

    this.error.set(null);
    this.loadNextPage();
  }

  protected retryLoadMore(): void {
    if (this.inFlight() || !this.hasMore()) {
      return;
    }

    this.loadMoreError.set(null);
    this.loadNextPage();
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

    return [{ label: sources.map(integrationLabel).join(' ? ') }];
  }

  protected onSourceChanged(nextValue: string): void {
    const normalized = readSourceFilter(nextValue);
    if (this.selectedSource() === normalized) {
      return;
    }

    this.selectedSource.set(normalized);
    if (
      (this.selectedSort() === 'POPULARITY' && !this.canSortByPopularity(normalized)) ||
      (normalized === 'STASH' && this.selectedSort() === 'TRENDING')
    ) {
      this.selectedSort.set('DATE');
    }
    this.syncUrlWithCurrentFilters(false);
    this.resetFeedAndReload();
  }

  protected openRequestModal(item: SceneRequestContext): void {
    this.requestContext.set(item);
    this.requestModalOpen.set(true);
  }

  protected onSortChanged(nextValue: string): void {
    const sort = this.sortOptions().find((option) => option.value === nextValue)?.value;
    if (!sort || this.selectedSort() === sort) {
      return;
    }

    this.selectedSort.set(sort);
    if (sort === 'POPULARITY') {
      this.selectedDirection.set('DESC');
    }
    this.syncUrlWithCurrentFilters(false);
    this.resetFeedAndReload();
  }

  private canSortByPopularity(source: DiscoverySourceFilter): boolean {
    return source === 'STASHDB' || source === 'FANSDB';
  }

  protected onDirectionChanged(nextValue: string): void {
    if (nextValue !== 'ASC' && nextValue !== 'DESC') {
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

      this.selectedFavorites.set(nextValue);
      this.syncUrlWithCurrentFilters(false);
      this.resetFeedAndReload();
    }
  }

  protected hasActiveFilters(): boolean {
    return (
      this.selectedSort() !== ScenesPageComponent.DEFAULT_SORT ||
      this.selectedDirection() !== ScenesPageComponent.DEFAULT_DIRECTION ||
      this.selectedFavorites() !== ScenesPageComponent.DEFAULT_FAVORITES ||
      this.selectedSource() !== 'ALL' ||
      this.selectedTagMode() !== ScenesPageComponent.DEFAULT_TAG_MODE ||
      this.selectedPerformerMode() !== 'OR' ||
      this.selectedTags().length > 0 ||
      this.selectedStudios().length > 0 ||
      this.selectedPerformers().length > 0
    );
  }

  protected resetFilters(): void {
    if (!this.hasActiveFilters()) {
      return;
    }

    this.selectedSort.set(ScenesPageComponent.DEFAULT_SORT);
    this.selectedDirection.set(ScenesPageComponent.DEFAULT_DIRECTION);
    this.selectedFavorites.set(ScenesPageComponent.DEFAULT_FAVORITES);
    this.selectedSource.set('ALL');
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
    this.syncUrlWithCurrentFilters(false);
    this.resetFeedAndReload();
  }

  protected onPerformerModeChanged(mode: SceneTagMatchMode): void {
    if (!['AND', 'OR'].includes(mode) || mode === this.selectedPerformerMode()) return;
    this.selectedPerformerMode.set(mode);
    this.syncUrlWithCurrentFilters(false);
    this.resetFeedAndReload();
  }

  protected onPerformersChanged(selection: PerformerSelection[]): void {
    const next = selection.slice(0, 20);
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
    return `Total scenes: ${this.total()}`;
  }

  protected scenesResultsNote(): string {
    const trending = this.tpdbTrendingContext();
    if (trending && (trending.state === 'READY' || trending.state === 'STALE')) {
      const updated = this.formatTrendingTimestamp(trending.lastUpdatedAt);
      const updatedSuffix = updated ? ` Last updated ${updated}.` : '';
      return `ThePornDB Trending ranks releases from the past 90 days by 7-day PHASH fingerprint growth (${trending.rankedCount} ranked from ${trending.trackedCount} tracked).${updatedSuffix}`;
    }

    return 'Discovery filters come from the catalog provider configured for this instance. Lifecycle badges show where each scene sits in the Whisparr to Stash pipeline.';
  }

  protected isBuildingTpdbTrending(): boolean {
    return this.tpdbTrendingContext()?.state === 'BUILDING';
  }

  protected staleTpdbTrendingNotice(): string | null {
    const trending = this.tpdbTrendingContext();
    if (!trending || trending.state !== 'STALE') {
      return null;
    }

    const updated = this.formatTrendingTimestamp(trending.lastUpdatedAt);
    const updatedPart = updated ? ` Last updated ${updated}.` : '';
    const detailPart = trending.lastError ? ` (${trending.lastError})` : '';
    return `Showing the last successful ThePornDB Trending ranking because the latest refresh failed.${updatedPart}${detailPart}`;
  }

  protected switchToReleaseDate(): void {
    this.onSortChanged('DATE');
  }

  protected emptyStateMessage(): string {
    const trending = this.tpdbTrendingContext();
    if (trending?.state === 'BUILDING') {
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
    const nextIds = this.dedupeStrings(nextValue ?? []);
    this.studioSelectedIdsModel.set(nextIds);

    const changed = !this.areStringArraysEqual(this.selectedStudioIds(), nextIds);
    if (!changed) {
      return;
    }

    const previousLabels = new Map(
      this.selectedStudios().map((studio) => [studio.id, studio.label]),
    );
    const currentLabels = this.studioLabelMap();
    this.selectedStudios.set(
      nextIds.map((id) => ({
        id,
        label: currentLabels.get(id) ?? previousLabels.get(id) ?? id,
      })),
    );
    this.rebuildStudioSelectOptions(this.studioOptions());
    this.syncUrlWithCurrentFilters(false);
    this.resetFeedAndReload();
  }

  protected onTagSelectionChanged(nextValue: string[] | null): void {
    const nextIds = this.dedupeStrings(nextValue ?? []);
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

  private loadNextPage(): void {
    if (this.inFlight() || !this.hasMore()) {
      return;
    }

    const nextPage = this.page() + 1;
    const isInitialPage = nextPage === 1;
    const requestVersion = this.feedVersion;
    this.inFlight.set(true);

    if (isInitialPage) {
      this.loading.set(true);
      this.error.set(null);
    } else {
      this.loadingMore.set(true);
      this.loadMoreError.set(null);
    }

    const source = this.selectedSource();
    const performerIds = this.selectedPerformers().map((performer) => performer.id);
    const performerMode = this.selectedPerformerMode();
    const request$ = this.discoverService.getScenesFeed(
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
    );
    request$
      .pipe(
        finalize(() => {
          this.inFlight.set(false);

          if (requestVersion !== this.feedVersion) {
            if (this.pendingReload) {
              this.pendingReload = false;
              this.loadNextPage();
            }
            return;
          }

          if (isInitialPage) {
            this.loading.set(false);
          } else {
            this.loadingMore.set(false);
          }

          if (this.sentinelIntersecting && this.hasMore()) {
            this.loadNextPage();
          }
        }),
      )
      .subscribe({
        next: (response) => {
          if (requestVersion !== this.feedVersion) {
            return;
          }

          this.total.set(response.total);
          this.page.set(response.page);
          this.hasMore.set(response.hasMore);
          if (isInitialPage) {
            this.trendingStatus.set(response.trendingStatus ?? null);
          }
          this.items.update((current) =>
            isInitialPage ? response.items : [...current, ...response.items],
          );
        },
        error: (error) => {
          if (requestVersion !== this.feedVersion) {
            return;
          }

          if (isInitialPage) {
            this.error.set(
              this.describeFeedError(error, 'Failed to load scenes feed from the API.'),
            );
          } else {
            this.loadMoreError.set(this.describeFeedError(error, 'Failed to load more scenes.'));
          }
        },
      });
  }

  private restoreSavedFeed(): boolean {
    const saved = this.feedMemory.restore();
    if (!saved) return false;
    this.feedVersion += 1;
    this.items.set([...saved.items]);
    this.page.set(saved.page);
    this.total.set(saved.total);
    this.hasMore.set(saved.hasMore);
    this.trendingStatus.set(saved.trendingStatus ?? null);
    return true;
  }

  private resetFeedAndReload(): void {
    this.feedVersion += 1;
    this.pendingReload = false;
    this.page.set(0);
    this.total.set(0);
    this.hasMore.set(true);
    this.items.set([]);
    this.trendingStatus.set(null);
    this.loading.set(false);
    this.loadingMore.set(false);
    this.error.set(null);
    this.loadMoreError.set(null);
    if (this.inFlight()) {
      this.pendingReload = true;
      return;
    }

    this.loadNextPage();
  }

  private describeFeedError(error: unknown, fallback: string): string {
    if (error instanceof HttpErrorResponse) {
      const message = error.error?.message;
      if (typeof message === 'string' && message.trim().length > 0) {
        return message;
      }

      if (Array.isArray(message) && message.length > 0) {
        return message.join(' ');
      }
    }

    return fallback;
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
      if (queryParamMap.has('lifecycle') || this.hasLegacyLibraryOverlayParams(queryParamMap)) {
        this.syncUrlWithCurrentFilters(true);
      }
      if (!this.hasHydratedFromUrl || changed) {
        const isInitialHydration = !this.hasHydratedFromUrl;
        this.hasHydratedFromUrl = true;
        if (isInitialHydration && this.restoreSavedFeed()) return;
        this.resetFeedAndReload();
        return;
      }

      this.hasHydratedFromUrl = true;
    });
  }

  private readUrlState(queryParamMap: import('@angular/router').ParamMap): {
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
  } {
    const source = readSourceFilter(queryParamMap.get('source'));
    const sortParam = queryParamMap.get('sort');
    const requestedSort =
      ScenesPageComponent.SORT_OPTIONS.find((option) => option.value === sortParam)?.value ??
      ScenesPageComponent.DEFAULT_SORT;
    const sort =
      (requestedSort === 'POPULARITY' && !this.canSortByPopularity(source)) ||
      (source === 'STASH' && requestedSort === 'TRENDING')
        ? 'DATE'
        : requestedSort;

    const favoritesParam = queryParamMap.get('fav');
    const favorites: FavoritesFilterOption =
      favoritesParam === 'NONE' ||
      favoritesParam === 'ALL' ||
      favoritesParam === 'PERFORMER' ||
      favoritesParam === 'STUDIO'
        ? favoritesParam
        : ScenesPageComponent.DEFAULT_FAVORITES;
    const directionParam = queryParamMap.get('dir');
    const direction: SortDirection =
      directionParam === 'ASC' || directionParam === 'DESC'
        ? directionParam
        : ScenesPageComponent.DEFAULT_DIRECTION;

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

    const tagIds = this.dedupeStrings(rawTagIds);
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
    const studioIds = this.dedupeStrings(rawStudioIds);
    const rawPerformerIds = (queryParamMap.get('performers') ?? '')
      .split(',')
      .map((id) => id.trim());
    let performerNames: unknown = [];
    try {
      performerNames = JSON.parse(queryParamMap.get('performerNames') ?? '[]');
    } catch {}
    const performersById = new Map<string, PerformerSelection>();
    rawPerformerIds.forEach((id, index) => {
      if (!id || performersById.has(id) || performersById.size >= 20) return;
      performersById.set(id, {
        id,
        name:
          Array.isArray(performerNames) && typeof performerNames[index] === 'string'
            ? performerNames[index]
            : id,
      });
    });
    const performers = [...performersById.values()];

    return {
      sort,
      direction,
      favorites,
      source,
      mode,
      tagIds,
      tagNamesById,
      studioIds,
      studioNamesById,
      performers,
      performerMode: queryParamMap.get('performerMode') === 'AND' ? 'AND' : 'OR',
    };
  }

  private applyUrlState(state: {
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
  }): boolean {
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

    if (!changed) {
      return false;
    }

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
      sort: this.selectedSort() === ScenesPageComponent.DEFAULT_SORT ? null : this.selectedSort(),
      dir:
        this.selectedDirection() === ScenesPageComponent.DEFAULT_DIRECTION
          ? null
          : this.selectedDirection(),
      fav:
        this.selectedFavorites() === ScenesPageComponent.DEFAULT_FAVORITES
          ? null
          : this.selectedFavorites(),
      source: this.selectedSource() === 'ALL' ? null : this.selectedSource(),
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

    const current = this.route.snapshot.queryParamMap;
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
        map((value) => value.trim()),
        debounceTime(250),
        distinctUntilChanged(),
        switchMap((query) => {
          if (!query) {
            this.tagOptions.set([]);
            this.tagSelectOptions.set(this.selectedTagsToSelectOptions());
            this.tagSearchError.set(null);
            return of<SceneTagOption[]>([]);
          }

          this.tagSearchLoading.set(true);
          this.tagSearchError.set(null);

          return this.discoverService.searchSceneTags(query, this.selectedSource()).pipe(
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
        map((value) => value.trim()),
        debounceTime(ScenesPageComponent.SEARCH_DEBOUNCE_MS),
        distinctUntilChanged(),
        switchMap((query) => {
          if (!query) {
            this.studioOptions.set([]);
            this.rebuildStudioSelectOptions([]);
            this.studioSearchError.set(null);
            return of<PerformerStudioOption[]>([]);
          }

          this.studioSearchLoading.set(true);
          this.studioSearchError.set(null);

          return this.discoverService.searchPerformerStudios(query, this.selectedSource()).pipe(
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
    const grouped = options.map((network) => {
      const groupItems = studioOptionsForGroup(network);

      return {
        label: network.name,
        items: groupItems,
      } satisfies MultiSelectGroup;
    });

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

          if (this.inFlight() || !this.hasMore()) {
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
