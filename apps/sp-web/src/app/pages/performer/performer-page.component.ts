import { DOCUMENT } from '@angular/common';
import {
  discoveryFilterBounds,
  discoveryFilterIssues,
  discoverySelectionNotice,
  discoverySortChoices,
  discoverySourceChoices,
  formatTotal,
  readDiscoverySurface,
  resolveDiscoverySelection,
} from '../performers/discovery-surface';
import {
  discoverySourceOptions,
  readSourceFilter,
  type DiscoverySourceFilter,
} from '../../core/api/discovery-source';
import { studioOptionsForGroup } from '../../shared/studio-options';
import {
  AfterViewInit,
  Component,
  DestroyRef,
  ElementRef,
  OnDestroy,
  OnInit,
  Renderer2,
  ViewChild,
  computed,
  inject,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Params, Router, RouterLink } from '@angular/router';
import {
  combineLatest,
  Subject,
  Subscription,
  catchError,
  debounceTime,
  distinctUntilChanged,
  finalize,
  map,
  of,
  switchMap,
  takeUntil,
} from 'rxjs';
import { Message } from 'primeng/message';
import { MultiSelect } from 'primeng/multiselect';
import { ProgressSpinner } from 'primeng/progressspinner';
import { Select } from 'primeng/select';
import { ToggleSwitch } from 'primeng/toggleswitch';
import { DiscoverService } from '../../core/api/discover.service';
import { integrationLabel } from '../../core/api/integrations.types';
import { SetupStatusStore } from '../../core/api/setup-status.store';
import { AppNotificationsService } from '../../core/notifications/app-notifications.service';
import {
  CatalogMatchProvenance,
  catalogMatchProvenance,
  DiscoverItem,
  PerformerDetails,
  PerformerGender,
  PerformerStudioOption,
  SceneFeedSort,
  SceneFeedTotalKind,
  SceneRequestContext,
  SortDirection,
  SceneTagOption,
  isSceneStatusRequestable,
} from '../../core/api/discover.types';
import {
  type SceneCardBadge,
  SceneCardComponent,
} from '../../shared/scene-card/scene-card.component';
import { SceneRequestModalComponent } from '../../shared/scene-request-modal/scene-request-modal.component';
import {
  FeedState,
  RESTORE_FEED_NAVIGATION_STATE,
  injectFeedStateMemory,
} from '../../core/navigation/feed-state-memory';
import {
  FeedPaginationPolicy,
  mergeFeedPage,
  readFeedPageFailure,
  unexpectedPageMessage,
} from '../../core/navigation/feed-pagination';

interface SelectedStudioChip {
  id: string;
  label: string;
}

interface MultiSelectOption {
  label: string;
  value: string;
}

interface MultiSelectGroup {
  label: string;
  items: MultiSelectOption[];
}

@Component({
  selector: 'app-performer-page',
  imports: [
    RouterLink,
    FormsModule,
    Select,
    ToggleSwitch,
    Message,
    ProgressSpinner,
    MultiSelect,
    SceneCardComponent,
    SceneRequestModalComponent,
  ],
  templateUrl: './performer-page.component.html',
  styleUrl: './performer-page.component.scss',
})
export class PerformerPageComponent implements OnInit, AfterViewInit, OnDestroy {
  private static readonly SCENES_PAGE_SIZE = 24;
  private static readonly SEARCH_DEBOUNCE_MS = 250;
  private static readonly DEFAULT_SORT: SceneFeedSort = 'DATE';
  private static readonly DEFAULT_DIRECTION: SortDirection = 'DESC';

  protected static readonly SCENE_SORT_OPTIONS: Array<{
    value: SceneFeedSort;
    label: string;
  }> = [
    { value: 'DATE', label: 'Date' },
    { value: 'TITLE', label: 'Title' },
    { value: 'TRENDING', label: 'Trending' },
    { value: 'CREATED_AT', label: 'Created At' },
    { value: 'UPDATED_AT', label: 'Updated At' },
  ];

  private readonly discoverService = inject(DiscoverService);
  private readonly setupStatusStore = inject(SetupStatusStore);
  private readonly notifications = inject(AppNotificationsService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);
  private readonly document = inject(DOCUMENT);
  private readonly renderer = inject(Renderer2);
  private unlistenTagEscape?: () => void;
  protected readonly tagPanelStyle = { width: '22rem', maxWidth: 'calc(100vw - 1rem)' };
  protected readonly discovery = signal(readDiscoverySurface(this.route.snapshot?.data));
  private readonly pagination = new FeedPaginationPolicy();
  private readonly scenesFeedReset = new Subject<void>();
  private readonly scenesFeedMemory = injectFeedStateMemory<
    FeedState<DiscoverItem> & { totalKind: SceneFeedTotalKind; limited: boolean; scope: string }
  >(() => ({
    items: this.scenes(),
    page: this.scenesPage(),
    total: this.scenesTotal(),
    totalKind: this.scenesTotalKind(),
    scope: this.sceneFeedScope(),
    limited: this.scenesLimited(),
    hasMore: this.scenesHasMore(),
  }));

  private readonly studioSearchTerms = new Subject<string>();
  private readonly sceneFilterSearchReset = new Subject<void>();
  private sceneFilterSearchSource: DiscoverySourceFilter = 'ALL';
  private readonly tagSearchTerms = new Subject<string>();
  private routeSubscription: Subscription | null = null;
  private studioSearchSubscription: Subscription | null = null;
  private tagSearchSubscription: Subscription | null = null;
  private observer: IntersectionObserver | null = null;
  private sentinelElement: HTMLDivElement | null = null;
  private sentinelIntersecting = false;
  private scenesFeedVersion = 0;
  private hasHydratedFilterState = false;
  private destroyed = false;

  @ViewChild('filtersToggle')
  protected filtersToggleRef?: ElementRef<HTMLButtonElement>;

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

  protected readonly performerId = signal<string | null>(null);
  protected readonly performer = signal<PerformerDetails | null>(null);
  protected readonly loadingPerformer = signal(false);
  protected readonly performerError = signal<string | null>(null);
  protected readonly activeImageIndex = signal(0);
  protected readonly favoritingPerformer = signal(false);

  protected readonly sceneSort = signal<SceneFeedSort>(PerformerPageComponent.DEFAULT_SORT);
  protected readonly sceneSortDirection = signal<SortDirection>(
    PerformerPageComponent.DEFAULT_DIRECTION,
  );
  protected readonly onlyFavoriteStudios = signal(false);
  protected readonly selectedSource = signal<DiscoverySourceFilter>('ALL');
  protected readonly sourceOptions = computed(
    () =>
      discoverySourceChoices(this.discovery().capabilities, 'PERFORMER_SCENES') ??
      discoverySourceOptions(this.setupStatusStore.status(), this.selectedSource()),
  );
  protected readonly sceneSelection = computed(() =>
    resolveDiscoverySelection(
      this.discovery().capabilities,
      'PERFORMER_SCENES',
      { source: this.selectedSource(), sort: this.sceneSort() },
      { source: 'ALL', sort: PerformerPageComponent.DEFAULT_SORT },
    ),
  );
  protected readonly sceneBounds = computed(() => {
    const { source, sort } = this.sceneSelection();
    return discoveryFilterBounds(this.discovery().capabilities, 'PERFORMER_SCENES', source, sort);
  });
  protected readonly sceneSelectionNotice = computed(() => {
    const selection = this.sceneSelection();
    return discoverySelectionNotice(
      selection,
      (source) => this.sceneSourceLabel(source),
      (sort) =>
        PerformerPageComponent.SCENE_SORT_OPTIONS.find((option) => option.value === sort)?.label ??
        sort,
      { source: selection.source, sort: selection.sort },
    );
  });

  protected clearSceneSource(): void {
    this.selectedSource.set('ALL');
    if (this.sceneSort() === 'TRENDING') this.sceneSort.set('DATE');
    this.syncUrlWithCurrentFilters(false);
    this.resetScenesAndReload();
  }

  protected clearSceneSort(): void {
    this.selectedSource.set(this.sceneSelection().source);
    this.sceneSort.set('DATE');
    this.sceneSortDirection.set('DESC');
    this.syncUrlWithCurrentFilters(false);
    this.resetScenesAndReload();
  }

  protected sceneSortLabel(): string {
    const sort = this.sceneSelection().sort;
    return (
      PerformerPageComponent.SCENE_SORT_OPTIONS.find((option) => option.value === sort)?.label ??
      sort
    );
  }

  protected sceneSourceLabel(source = this.sceneSelection().source): string {
    return (
      this.discovery().capabilities?.sources.find((entry) => entry.source === source)?.label ??
      (source === 'ALL' ? 'All Sources' : integrationLabel(source))
    );
  }

  protected readonly availableSources = computed(() =>
    this.sourceOptions().filter((entry) => entry.value !== 'ALL'),
  );
  protected readonly showSourceFilter = computed(() =>
    this.discovery().capabilities
      ? this.sourceOptions().length > 1
      : this.availableSources().length > 1 || this.selectedSource() !== 'ALL',
  );
  protected readonly studioSearchTerm = signal('');
  protected readonly selectedStudios = signal<SelectedStudioChip[]>([]);
  protected readonly studioOptions = signal<PerformerStudioOption[]>([]);
  protected readonly studioSearchLoading = signal(false);
  protected readonly studioSearchError = signal<string | null>(null);
  protected readonly studioSelectedIds = signal<string[]>([]);
  protected readonly studioSelectOptions = signal<MultiSelectGroup[]>([]);
  protected readonly tagSearchTerm = signal('');
  protected readonly selectedTags = signal<SceneTagOption[]>([]);
  protected readonly tagOptions = signal<SceneTagOption[]>([]);
  protected readonly tagSearchLoading = signal(false);
  protected readonly tagSearchError = signal<string | null>(null);
  protected readonly tagSelectedIds = signal<string[]>([]);
  protected readonly tagSelectOptions = signal<MultiSelectOption[]>([]);
  protected readonly sceneSortOptions = computed(
    () =>
      discoverySortChoices(
        this.discovery().capabilities,
        'PERFORMER_SCENES',
        this.sceneSelection().source,
        PerformerPageComponent.SCENE_SORT_OPTIONS,
      ) ?? PerformerPageComponent.SCENE_SORT_OPTIONS,
  );
  protected readonly filtersOpen = signal(false);
  /** Counts only the categories hidden inside the disclosure; favorite studios stays visible. */
  protected readonly activeFilterCount = computed(
    () => Number(this.selectedStudios().length > 0) + Number(this.selectedTags().length > 0),
  );
  protected readonly hasActiveRefinements = computed(
    () =>
      this.onlyFavoriteStudios() ||
      this.selectedStudios().length > 0 ||
      this.selectedTags().length > 0,
  );
  protected readonly hasActiveChips = computed(
    () =>
      this.sceneSelection().source !== 'ALL' ||
      this.sceneSelection().sort !== PerformerPageComponent.DEFAULT_SORT ||
      this.sceneSortDirection() !== PerformerPageComponent.DEFAULT_DIRECTION ||
      this.onlyFavoriteStudios() ||
      this.selectedStudios().length > 0 ||
      this.selectedTags().length > 0,
  );

  protected readonly favoriteStudioSupported = computed(
    () => this.sceneBounds()?.favorites.includes('STUDIO') ?? true,
  );
  protected readonly sceneFilterIssues = computed(() =>
    discoveryFilterIssues(
      this.sceneBounds(),
      this.sceneSelection().source,
      {
        studios: this.selectedStudiosIds(),
        tags: this.tagSelectedIds(),
        favorites: this.onlyFavoriteStudios() ? 'STUDIO' : undefined,
      },
      this.discovery().capabilities?.primarySource,
    ),
  );

  protected removeStudioChip(id: string): void {
    this.onStudioSelectionChanged(this.studioSelectedIds().filter((value) => value !== id));
  }

  protected removeTagChip(id: string): void {
    this.onTagSelectionChanged(this.tagSelectedIds().filter((value) => value !== id));
  }

  protected readonly loadingScenes = signal(false);
  protected readonly loadingMoreScenes = signal(false);
  protected readonly scenesError = signal<string | null>(null);
  protected readonly loadMoreScenesError = signal<string | null>(null);
  protected readonly loadMoreScenesPaused = signal(false);
  protected readonly scenesTotal = signal(0);
  protected readonly scenesTotalKind = signal<SceneFeedTotalKind>('EXACT');
  protected readonly scenesLimited = signal(false);
  protected readonly scenesCountText = computed(() =>
    formatTotal(this.scenesTotal(), this.scenesTotalKind()),
  );
  protected readonly scenesPage = signal(0);
  protected readonly scenesHasMore = signal(true);
  protected readonly scenesInFlight = signal(false);
  protected readonly scenes = signal<DiscoverItem[]>([]);

  protected readonly requestModalOpen = signal(false);
  protected readonly requestContext = signal<SceneRequestContext | null>(null);
  protected readonly backLinkPath = signal('/performers');
  protected readonly backLinkQueryParams = signal<Params>({});
  protected readonly backLinkLabel = signal('Back to Performers');
  protected readonly backLinkState = RESTORE_FEED_NAVIGATION_STATE;

  ngOnInit(): void {
    this.setupStudioSearch();
    this.setupTagSearch();
    this.routeSubscription = combineLatest([
      this.route.paramMap,
      this.route.queryParamMap,
    ]).subscribe(([params, queryParamMap]) => {
      const resolvedBackLink = this.parseReturnTo(queryParamMap.get('returnTo'), '/performers');
      this.backLinkPath.set(resolvedBackLink.path);
      this.backLinkQueryParams.set(resolvedBackLink.queryParams);
      this.backLinkLabel.set(this.backLinkText(resolvedBackLink.path, 'Back to Performers'));

      const nextPerformerId = params.get('performerId')?.trim() ?? '';
      if (!nextPerformerId) {
        this.performerId.set(null);
        this.performer.set(null);
        this.performerError.set('Performer id is missing from the route.');
        return;
      }

      const performerChanged = this.performerId() !== nextPerformerId;
      this.performerId.set(nextPerformerId);
      if (performerChanged) {
        this.discovery.set(readDiscoverySurface(this.route.snapshot?.data));
        this.loadPerformer();
      }

      const changedByUrl = this.applyUrlFilterState(this.readUrlFilterState(queryParamMap));
      this.normalizeRankedDirectionUrl(queryParamMap);
      if (!this.hasHydratedFilterState || performerChanged || changedByUrl) {
        const isInitialHydration = !this.hasHydratedFilterState;
        this.hasHydratedFilterState = true;
        if (isInitialHydration && this.restoreSavedScenes()) {
          return;
        }
        this.resetScenesAndReload();
        return;
      }

      this.hasHydratedFilterState = true;
    });
  }

  ngAfterViewInit(): void {
    this.setupIntersectionObserver();
  }

  ngOnDestroy(): void {
    this.unlistenTagEscape?.();
    this.destroyed = true;
    this.scenesFeedReset.next();
    this.scenesFeedReset.complete();
    this.routeSubscription?.unsubscribe();
    this.studioSearchSubscription?.unsubscribe();
    this.tagSearchSubscription?.unsubscribe();
    if (this.observer && this.sentinelElement) {
      this.observer.unobserve(this.sentinelElement);
    }
    this.observer?.disconnect();
  }

  protected hasPerformer(): boolean {
    return this.performer() !== null;
  }

  protected retryPerformerLoad(): void {
    this.loadPerformer();
  }

  protected canToggleFavoritePerformer(performer: PerformerDetails): boolean {
    return performer.id.length > 0 && !this.favoritingPerformer();
  }

  protected toggleFavoritePerformer(performer: PerformerDetails): void {
    if (this.favoritingPerformer()) {
      return;
    }

    const nextFavorite = !performer.isFavorite;

    this.favoritingPerformer.set(true);
    this.discoverService
      .favoritePerformer(performer.id, nextFavorite)
      .pipe(
        finalize(() => {
          this.favoritingPerformer.set(false);
        }),
      )
      .subscribe({
        next: (result) => {
          this.performer.update((current) =>
            current ? { ...current, isFavorite: nextFavorite } : current,
          );

          if (nextFavorite && result.alreadyFavorited) {
            this.notifications.info('Performer already favorited');
            return;
          }

          this.notifications.success(
            nextFavorite ? 'Performer favorited' : 'Performer unfavorited',
          );
        },
        error: () => {
          this.notifications.error(
            nextFavorite ? 'Failed to favorite performer' : 'Failed to unfavorite performer',
          );
        },
      });
  }

  protected hasScenes(): boolean {
    return this.scenes().length > 0;
  }

  protected retryInitialScenesLoad(): void {
    if (this.scenesInFlight() || !this.pagination.canRequestExplicitly()) {
      return;
    }

    this.pagination.beginExplicitRequest();
    this.scenesError.set(null);
    this.loadNextScenesPage();
  }

  protected retryLoadMoreScenes(): void {
    if (this.scenesInFlight() || !this.scenesHasMore() || !this.pagination.canRequestExplicitly()) {
      return;
    }

    this.pagination.beginExplicitRequest();
    this.loadMoreScenesError.set(null);
    this.loadNextScenesPage();
  }

  protected continueLoadMoreScenes(): void {
    if (this.scenesInFlight() || !this.scenesHasMore() || !this.pagination.canRequestExplicitly()) {
      return;
    }

    this.pagination.beginExplicitRequest();
    this.loadMoreScenesPaused.set(false);
    this.loadNextScenesPage();
  }

  protected selectedStudiosIds(): string[] {
    return this.selectedStudios().map((studio) => studio.id);
  }

  protected isRequestable(item: DiscoverItem): boolean {
    return item.source === 'STASHDB' && isSceneStatusRequestable(item.status);
  }

  protected performerSourceLabels(performer: PerformerDetails): string[] {
    const sources = performer.sources?.length
      ? performer.sources
      : performer.source
        ? [performer.source]
        : [];
    const showBadge =
      this.availableSources().length > 1 || sources.some((source) => source !== 'STASHDB');
    return showBadge ? sources.map(integrationLabel) : [];
  }

  protected sceneCardBadges(item: DiscoverItem): SceneCardBadge[] {
    const sources = item.sources?.length ? item.sources : [item.source];
    const showBadge =
      this.availableSources().length > 1 || item.source !== 'STASHDB' || sources.length > 1;
    if (!showBadge) {
      return [];
    }
    return [{ label: sources.map(integrationLabel).join(' · ') }];
  }

  protected sceneMatchProvenance(item: DiscoverItem): CatalogMatchProvenance | null {
    return catalogMatchProvenance(item.matchReasons);
  }

  protected onSceneSourceChanged(nextValue: string): void {
    const normalized = readSourceFilter(nextValue);
    if (this.selectedSource() === normalized) {
      return;
    }

    this.sceneSort.set(this.sceneSelection().sort);
    this.selectedSource.set(normalized);
    this.rebuildStudioSelectOptions();
    this.syncUrlWithCurrentFilters(false);
    this.resetScenesAndReload();
  }

  protected openRequestModal(item: SceneRequestContext): void {
    this.requestContext.set(item);
    this.requestModalOpen.set(true);
  }

  protected onRequestModalClosed(): void {
    this.requestModalOpen.set(false);
  }

  protected onRequestSubmitted(stashId: string): void {
    this.scenes.update((current) =>
      current.map((item) =>
        item.id === stashId ? { ...item, status: { state: 'REQUESTED' } } : item,
      ),
    );
  }

  protected onSceneSortChanged(nextValue: string): void {
    if (
      nextValue === 'DATE' ||
      nextValue === 'TITLE' ||
      nextValue === 'TRENDING' ||
      nextValue === 'CREATED_AT' ||
      nextValue === 'UPDATED_AT'
    ) {
      if (this.sceneSort() === nextValue) {
        return;
      }

      this.selectedSource.set(this.sceneSelection().source);
      this.sceneSort.set(nextValue);
      if (nextValue === 'TRENDING') {
        this.sceneSortDirection.set('DESC');
      }
      this.syncUrlWithCurrentFilters(false);
      this.resetScenesAndReload();
    }
  }

  protected onSceneSortDirectionChanged(nextValue: string): void {
    if (nextValue !== 'ASC' && nextValue !== 'DESC') {
      return;
    }

    if (this.sceneSelection().sort === 'TRENDING' || this.sceneSortDirection() === nextValue) {
      return;
    }

    this.sceneSortDirection.set(nextValue);
    this.syncUrlWithCurrentFilters(false);
    this.resetScenesAndReload();
  }

  protected toggleSceneSortDirection(): void {
    this.onSceneSortDirectionChanged(this.sceneSortDirection() === 'ASC' ? 'DESC' : 'ASC');
  }

  protected sceneSortDirectionIconClass(): string {
    return this.sceneSortDirection() === 'ASC'
      ? 'pi pi-sort-amount-up-alt'
      : 'pi pi-sort-amount-down-alt';
  }

  protected sceneSortDirectionToggleLabel(): string {
    return this.sceneSortDirection() === 'ASC'
      ? 'Sort direction: ascending. Toggle to descending.'
      : 'Sort direction: descending. Toggle to ascending.';
  }

  protected onOnlyFavoriteStudiosChanged(nextValue: boolean): void {
    if (this.onlyFavoriteStudios() === nextValue) {
      return;
    }

    this.onlyFavoriteStudios.set(nextValue);
    this.syncUrlWithCurrentFilters(false);
    this.resetScenesAndReload();
  }

  protected toggleFiltersPanel(): void {
    this.filtersOpen.update((open) => !open);
  }

  protected closeFiltersPanel(): void {
    if (!this.filtersOpen()) {
      return;
    }
    this.filtersOpen.set(false);
    this.filtersToggleRef?.nativeElement.focus();
  }

  protected hasActiveFilters(): boolean {
    return (
      this.selectedSource() !== 'ALL' ||
      this.sceneSort() !== PerformerPageComponent.DEFAULT_SORT ||
      this.sceneSortDirection() !== PerformerPageComponent.DEFAULT_DIRECTION ||
      this.hasActiveRefinements()
    );
  }

  protected resetView(): void {
    if (!this.hasActiveFilters()) {
      return;
    }

    this.selectedSource.set('ALL');
    this.sceneSort.set(PerformerPageComponent.DEFAULT_SORT);
    this.sceneSortDirection.set(PerformerPageComponent.DEFAULT_DIRECTION);
    this.resetSecondaryFilters();
    this.syncUrlWithCurrentFilters(false);
    this.resetScenesAndReload();
  }

  /** Clear only the secondary criteria; the source, order and direction stay. */
  protected clearRefinements(): void {
    if (!this.hasActiveRefinements()) {
      return;
    }

    this.resetSecondaryFilters();
    this.syncUrlWithCurrentFilters(false);
    this.resetScenesAndReload();
  }

  private resetSecondaryFilters(): void {
    this.onlyFavoriteStudios.set(false);
    this.selectedStudios.set([]);
    this.studioSelectedIds.set([]);
    this.studioSearchTerm.set('');
    this.studioOptions.set([]);
    this.studioSearchError.set(null);
    this.rebuildStudioSelectOptions();
    this.selectedTags.set([]);
    this.tagSelectedIds.set([]);
    this.tagSearchTerm.set('');
    this.tagOptions.set([]);
    this.tagSelectOptions.set([]);
    this.tagSearchError.set(null);
    this.studioSearchTerms.next('');
    this.tagSearchTerms.next('');
  }

  protected onStudioFilterChanged(nextValue: string | null | undefined): void {
    const nextTerm = (nextValue ?? '').trimStart();
    this.studioSearchTerm.set(nextTerm);
    this.studioSearchTerms.next(nextTerm);
  }

  protected onStudioSelectionChanged(nextValue: string[] | null): void {
    const nextIds = this.dedupeStrings(nextValue ?? []);
    this.studioSelectedIds.set(nextIds);

    const changed =
      nextIds.length !== this.selectedStudios().length ||
      nextIds.some((id) => !this.isStudioSelected(id));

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
    this.rebuildStudioSelectOptions();
    this.syncUrlWithCurrentFilters(false);
    this.resetScenesAndReload();
  }

  protected onTagSelectionChanged(nextValue: string[] | null): void {
    const nextIds = this.dedupeStrings(nextValue ?? []);
    this.tagSelectedIds.set(nextIds);

    const previousTags = new Map(this.selectedTags().map((tag) => [tag.id, tag]));
    const currentTags = new Map(this.tagOptions().map((tag) => [tag.id, tag]));
    const next = nextIds
      .map((id) => currentTags.get(id) ?? previousTags.get(id))
      .filter((tag): tag is SceneTagOption => Boolean(tag));
    const current = this.selectedTags();
    const changed =
      next.length !== current.length || next.some((tag) => !this.isTagSelected(tag.id));

    this.selectedTags.set(next);
    this.rebuildTagSelectOptions(this.tagOptions());
    this.syncUrlWithCurrentFilters(false);

    if (!changed) {
      return;
    }

    this.resetScenesAndReload();
  }

  protected onTagFilterChanged(nextValue: string | null | undefined): void {
    const nextTerm = (nextValue ?? '').trimStart();
    this.tagSearchTerm.set(nextTerm);
    this.tagSearchTerms.next(nextTerm);
  }

  protected onStudioFilterPanelHide(): void {
    this.onStudioFilterChanged('');
  }

  protected onTagFilterPanelShow(picker: MultiSelect, motionEvent: object): void {
    // PrimeNG emits a motion event here, while its declared output uses AnimationEvent.
    const panel =
      'element' in motionEvent && motionEvent.element instanceof HTMLElement
        ? motionEvent.element
        : null;
    this.unlistenTagEscape?.();
    this.unlistenTagEscape = this.renderer.listen(
      this.document,
      'keydown',
      (event: KeyboardEvent) => {
        // Touch option clicks can leave focus on the body while PrimeNG keeps the panel open.
        const target = event.target;
        if (
          event.key === 'Escape' &&
          !event.defaultPrevented &&
          picker.overlayVisible &&
          (target === this.document.body || (target instanceof Node && panel?.contains(target)))
        ) {
          event.preventDefault();
          event.stopPropagation();
          picker.hide(true);
        }
      },
    );
  }

  protected onTagFilterPanelHide(): void {
    this.unlistenTagEscape?.();
    this.unlistenTagEscape = undefined;
    this.onTagFilterChanged('');
  }

  protected studioSelectEmptyMessage(): string {
    if (this.studioSearchError()) {
      return this.studioSearchError() ?? 'Failed to load studio options.';
    }

    if (this.studioSearchTerm().trim().length === 0) {
      return 'Type to search studio networks.';
    }

    return 'No studios found for this query.';
  }

  protected tagSelectEmptyMessage(): string {
    if (this.tagSearchError()) {
      return this.tagSearchError() ?? 'Failed to load tag options.';
    }

    if (this.tagSearchTerm().trim().length === 0) {
      return 'Type to search scene tags.';
    }

    return 'No tags found for this query.';
  }

  protected isStudioSelected(studioId: string): boolean {
    return this.selectedStudios().some((studio) => studio.id === studioId);
  }

  protected isTagSelected(tagId: string): boolean {
    return this.selectedTags().some((tag) => tag.id === tagId);
  }

  protected hasCarouselImages(): boolean {
    return (this.performer()?.images.length ?? 0) > 0;
  }

  protected activeCarouselImageUrl(): string | null {
    const images = this.performer()?.images ?? [];
    if (images.length === 0) {
      return this.performer()?.imageUrl ?? null;
    }

    const index = this.activeImageIndex();
    if (index < 0 || index >= images.length) {
      return images[0]?.url ?? null;
    }

    return images[index]?.url ?? null;
  }

  protected setActiveImage(index: number): void {
    const imageCount = this.performer()?.images.length ?? 0;
    if (imageCount === 0) {
      return;
    }

    const nextIndex = Math.min(Math.max(index, 0), imageCount - 1);
    this.activeImageIndex.set(nextIndex);
  }

  protected nextImage(): void {
    const imageCount = this.performer()?.images.length ?? 0;
    if (imageCount === 0) {
      return;
    }

    this.activeImageIndex.set((this.activeImageIndex() + 1) % imageCount);
  }

  protected previousImage(): void {
    const imageCount = this.performer()?.images.length ?? 0;
    if (imageCount === 0) {
      return;
    }

    this.activeImageIndex.set((this.activeImageIndex() - 1 + imageCount) % imageCount);
  }

  protected performerInitial(name: string): string {
    return name.trim().charAt(0).toUpperCase();
  }

  protected formattedGender(gender: PerformerGender | null): string | null {
    if (!gender) {
      return null;
    }

    return gender
      .split('_')
      .map((token) => token.charAt(0) + token.slice(1).toLowerCase())
      .join(' ');
  }

  protected metadataRows(performer: PerformerDetails): Array<{ label: string; value: string }> {
    const rows: Array<{ label: string; value: string }> = [];
    const pushIfValue = (label: string, value: string | number | null) => {
      if (value === null || value === undefined || value === '') {
        return;
      }
      rows.push({ label, value: String(value) });
    };

    pushIfValue('Gender', this.formattedGender(performer.gender));
    pushIfValue('Age', performer.age);
    pushIfValue('Birth Date', performer.birthDate);
    pushIfValue('Country', performer.country);
    pushIfValue('Ethnicity', performer.ethnicity);
    pushIfValue('Eye Color', performer.eyeColor);
    pushIfValue('Hair Color', performer.hairColor);
    pushIfValue('Height', performer.height);
    pushIfValue('Cup Size', performer.cupSize);
    pushIfValue('Band Size', performer.bandSize);
    pushIfValue('Waist Size', performer.waistSize);
    pushIfValue('Hip Size', performer.hipSize);
    pushIfValue('Breast Type', performer.breastType);
    pushIfValue('Career Start Year', performer.careerStartYear);
    pushIfValue('Career End Year', performer.careerEndYear);
    pushIfValue('Created', performer.createdAt);
    pushIfValue('Updated', performer.updatedAt);

    return rows;
  }

  protected currentRouteUrl(): string {
    return this.router.url;
  }

  private loadPerformer(): void {
    const currentPerformerId = this.performerId();
    if (!currentPerformerId) {
      return;
    }

    this.loadingPerformer.set(true);
    this.performerError.set(null);

    this.discoverService
      .getPerformerDetails(currentPerformerId)
      .pipe(
        finalize(() => {
          this.loadingPerformer.set(false);
        }),
      )
      .subscribe({
        next: (details) => {
          this.performer.set(details);
          this.activeImageIndex.set(0);
        },
        error: () => {
          this.performerError.set('Failed to load performer details.');
        },
      });
  }

  private loadNextScenesPage(): void {
    const currentPerformerId = this.performerId();
    if (
      this.destroyed ||
      this.sceneSelection().unavailable ||
      this.sceneFilterIssues().length > 0 ||
      !currentPerformerId ||
      this.scenesInFlight() ||
      !this.scenesHasMore()
    ) {
      return;
    }

    const nextPage = this.scenesPage() + 1;
    const isInitialPage = nextPage === 1;
    const requestVersion = this.scenesFeedVersion;
    let pageHandled = false;
    this.scenesInFlight.set(true);

    if (isInitialPage) {
      this.loadingScenes.set(true);
      this.scenesError.set(null);
    } else {
      this.loadingMoreScenes.set(true);
      this.loadMoreScenesError.set(null);
    }

    this.discoverService
      .getPerformerScenesFeed(
        currentPerformerId,
        nextPage,
        PerformerPageComponent.SCENES_PAGE_SIZE,
        {
          sort: this.sceneSelection().sort,
          direction: this.sceneSortDirection(),
          studioIds: this.selectedStudiosIds(),
          tagIds: this.selectedTags().map((tag) => tag.id),
          onlyFavoriteStudios: this.onlyFavoriteStudios(),
          source: this.sceneSelection().source,
        },
      )
      .pipe(
        takeUntil(this.scenesFeedReset),
        takeUntilDestroyed(this.destroyRef),
        finalize(() => {
          if (this.destroyed) {
            return;
          }

          this.scenesInFlight.set(false);

          if (requestVersion !== this.scenesFeedVersion) {
            return;
          }

          if (isInitialPage) {
            this.loadingScenes.set(false);
          } else {
            this.loadingMoreScenes.set(false);
          }

          if (!pageHandled) {
            const failure = {
              message: 'The feed finished without returning a page.',
              retryAfterMs: null,
              kind: 'unknown' as const,
            };
            this.pagination.recordFailure(failure);
            this.loadMoreScenesPaused.set(false);
            if (isInitialPage) {
              this.scenesError.set(failure.message);
            } else {
              this.loadMoreScenesError.set(failure.message);
            }
            return;
          }

          if (
            this.sentinelIntersecting &&
            this.scenesHasMore() &&
            this.pagination.canAutoAdvance()
          ) {
            this.loadNextScenesPage();
          }
        }),
      )
      .subscribe({
        next: (response) => {
          if (requestVersion !== this.scenesFeedVersion) {
            return;
          }

          pageHandled = true;
          const merged = mergeFeedPage({
            currentItems: this.scenes(),
            responseItems: response.items,
            currentPage: this.scenesPage(),
            requestedPage: nextPage,
            responsePage: response.page,
            responseHasMore: response.hasMore,
          });

          this.pagination.recordPage({
            requestedPage: nextPage,
            page: merged.page,
            newItemCount: merged.newItemCount,
            hasMore: merged.hasMore,
          });

          if (!merged.accepted) {
            this.loadMoreScenesPaused.set(false);
            const message = unexpectedPageMessage(nextPage, response.page);
            if (isInitialPage) {
              this.scenesError.set(message);
            } else {
              this.loadMoreScenesError.set(message);
            }
            return;
          }

          this.scenesTotal.set(response.total);
          this.scenesTotalKind.set(response.totalKind ?? 'EXACT');
          this.scenesLimited.update((limited) => limited || response.limited === true);
          this.scenesPage.set(merged.page);
          this.scenesHasMore.set(merged.hasMore);
          this.scenes.set(merged.items);
          this.loadMoreScenesPaused.set(merged.stalled);
        },
        error: (error) => {
          if (requestVersion !== this.scenesFeedVersion) {
            return;
          }

          pageHandled = true;
          const failure = readFeedPageFailure(
            error,
            isInitialPage
              ? 'Failed to load performer scenes.'
              : 'Failed to load more performer scenes.',
          );
          this.pagination.recordFailure(failure);
          this.loadMoreScenesPaused.set(false);

          if (isInitialPage) {
            this.scenesError.set(failure.message);
          } else {
            this.loadMoreScenesError.set(failure.message);
          }
        },
      });
  }

  private sceneFeedScope(): string {
    const { source, sort } = this.sceneSelection();
    return source + ':' + sort;
  }

  private restoreSavedScenes(): boolean {
    if (this.sceneSelection().unavailable || this.sceneFilterIssues().length > 0) return false;
    const saved = this.scenesFeedMemory.restore();
    if (!saved || saved.scope !== this.sceneFeedScope()) {
      return false;
    }

    this.scenesFeedVersion += 1;
    this.pagination.reset();
    this.scenes.set([...saved.items]);
    this.scenesPage.set(saved.page);
    this.scenesTotal.set(saved.total);
    this.scenesTotalKind.set(saved.totalKind ?? 'EXACT');
    this.scenesLimited.set(saved.limited ?? false);
    this.scenesHasMore.set(saved.hasMore);
    this.loadMoreScenesPaused.set(false);
    return true;
  }

  private resetScenesAndReload(): void {
    const source = this.sceneSelection().source;
    if (source !== this.sceneFilterSearchSource) {
      this.sceneFilterSearchSource = source;
      this.sceneFilterSearchReset.next();
      this.tagSearchTerm.set('');
      this.tagSearchTerms.next('');
      this.tagSearchError.set(null);
      this.tagOptions.set([]);
      this.rebuildTagSelectOptions([]);
      this.studioSearchTerm.set('');
      this.studioSearchTerms.next('');
      this.studioSearchError.set(null);
      this.studioOptions.set([]);
      this.rebuildStudioSelectOptions();
    }
    this.scenesFeedVersion += 1;
    this.pagination.reset();
    this.scenesFeedReset.next();
    this.scenesPage.set(0);
    this.scenesTotal.set(0);
    this.scenesTotalKind.set('EXACT');
    this.scenesLimited.set(false);
    this.scenesHasMore.set(true);
    this.scenes.set([]);
    this.loadingScenes.set(false);
    this.loadingMoreScenes.set(false);
    this.scenesError.set(null);
    this.loadMoreScenesError.set(null);
    this.loadMoreScenesPaused.set(false);

    if (this.destroyed) {
      return;
    }

    this.loadNextScenesPage();
  }

  private setupStudioSearch(): void {
    this.studioSearchSubscription = this.studioSearchTerms
      .pipe(
        map((value) => value.trim()),
        debounceTime(PerformerPageComponent.SEARCH_DEBOUNCE_MS),
        distinctUntilChanged(),
        switchMap((query) => {
          if (!query) {
            this.studioOptions.set([]);
            this.rebuildStudioSelectOptions();
            this.studioSearchError.set(null);
            return of<PerformerStudioOption[]>([]);
          }

          this.studioSearchLoading.set(true);
          this.studioSearchError.set(null);

          return this.discoverService
            .searchPerformerStudios(query, this.sceneSelection().source)
            .pipe(
              takeUntil(this.sceneFilterSearchReset),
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
        this.rebuildStudioSelectOptions();
      });
  }

  private readUrlFilterState(queryParamMap: import('@angular/router').ParamMap): {
    sort: SceneFeedSort;
    direction: SortDirection;
    onlyFavoriteStudios: boolean;
    studioIds: string[];
    tagIds: string[];
    source: DiscoverySourceFilter;
  } {
    const source = readSourceFilter(queryParamMap.get('source'));
    const sortParam = queryParamMap.get('sort');
    const sort: SceneFeedSort =
      sortParam === 'DATE' ||
      sortParam === 'TITLE' ||
      sortParam === 'TRENDING' ||
      sortParam === 'CREATED_AT' ||
      sortParam === 'UPDATED_AT'
        ? sortParam
        : PerformerPageComponent.DEFAULT_SORT;
    const directionParam = queryParamMap.get('dir');
    const direction: SortDirection =
      sort === 'TRENDING'
        ? 'DESC'
        : directionParam === 'ASC' || directionParam === 'DESC'
          ? directionParam
          : PerformerPageComponent.DEFAULT_DIRECTION;

    const onlyFavoriteStudiosParam = queryParamMap.get('favStudios');
    const onlyFavoriteStudios =
      onlyFavoriteStudiosParam === '1' || onlyFavoriteStudiosParam === 'true';

    const studioIds = this.dedupeStrings(
      (queryParamMap.get('studios') ?? '')
        .split(',')
        .map((value) => value.trim())
        .filter((value) => value.length > 0),
    );

    const tagIds = this.dedupeStrings(
      (queryParamMap.get('tags') ?? '')
        .split(',')
        .map((value) => value.trim())
        .filter((value) => value.length > 0),
    );

    return {
      sort,
      direction,
      onlyFavoriteStudios,
      studioIds,
      tagIds,
      source,
    };
  }

  private applyUrlFilterState(state: {
    sort: SceneFeedSort;
    direction: SortDirection;
    onlyFavoriteStudios: boolean;
    studioIds: string[];
    tagIds: string[];
    source: DiscoverySourceFilter;
  }): boolean {
    const currentStudioIds = this.selectedStudiosIds();
    const currentTagIds = this.selectedTags().map((tag) => tag.id);
    const studiosChanged = !this.areStringArraysEqual(currentStudioIds, state.studioIds);
    const tagsChanged = !this.areStringArraysEqual(currentTagIds, state.tagIds);
    const changed =
      this.sceneSort() !== state.sort ||
      this.sceneSortDirection() !== state.direction ||
      this.onlyFavoriteStudios() !== state.onlyFavoriteStudios ||
      this.selectedSource() !== state.source ||
      studiosChanged ||
      tagsChanged;

    if (!changed) {
      return false;
    }

    this.sceneSort.set(state.sort);
    this.sceneSortDirection.set(state.direction);
    this.onlyFavoriteStudios.set(state.onlyFavoriteStudios);
    this.selectedSource.set(state.source);

    if (studiosChanged) {
      const previousLabels = new Map(
        this.selectedStudios().map((studio) => [studio.id, studio.label]),
      );
      this.selectedStudios.set(
        state.studioIds.map((id) => ({
          id,
          label: previousLabels.get(id) ?? id,
        })),
      );
      this.studioSelectedIds.set(state.studioIds);
      this.rebuildStudioSelectOptions();
    }

    if (tagsChanged) {
      const previousTags = new Map(this.selectedTags().map((tag) => [tag.id, tag]));
      this.selectedTags.set(
        state.tagIds.map((id) => {
          const existing = previousTags.get(id);
          if (existing) {
            return existing;
          }

          return {
            id,
            name: id,
            description: null,
            aliases: [],
          } satisfies SceneTagOption;
        }),
      );
      this.tagSelectedIds.set(state.tagIds);
    }

    this.rebuildTagSelectOptions(this.tagOptions());
    return true;
  }

  /**
   * Ranked feeds only support one direction, so an incoming `dir` is misleading.
   * Replace the entry without adding history or touching any other query key.
   */
  private normalizeRankedDirectionUrl(queryParamMap: import('@angular/router').ParamMap): void {
    if (this.sceneSelection().sort !== 'TRENDING' || !queryParamMap.has('dir')) {
      return;
    }

    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { dir: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
      scroll: 'manual',
    });
  }

  private syncUrlWithCurrentFilters(replaceUrl: boolean): void {
    const next = {
      sort: this.sceneSort() === PerformerPageComponent.DEFAULT_SORT ? null : this.sceneSort(),
      dir:
        this.sceneSortDirection() === PerformerPageComponent.DEFAULT_DIRECTION
          ? null
          : this.sceneSortDirection(),
      favStudios: this.onlyFavoriteStudios() ? '1' : null,
      studios: this.selectedStudiosIds().length > 0 ? this.selectedStudiosIds().join(',') : null,
      tags:
        this.selectedTags().length > 0
          ? this.selectedTags()
              .map((tag) => tag.id)
              .join(',')
          : null,
      source: this.selectedSource() === 'ALL' ? null : this.selectedSource(),
    };

    const current = this.route.snapshot.queryParamMap;
    if (
      (current.get('sort') ?? null) === next.sort &&
      (current.get('dir') ?? null) === next.dir &&
      (current.get('favStudios') ?? null) === next.favStudios &&
      (current.get('studios') ?? null) === next.studios &&
      (current.get('tags') ?? null) === next.tags &&
      (current.get('source') ?? null) === next.source
    ) {
      return;
    }

    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: next,
      queryParamsHandling: 'merge',
      replaceUrl,
      // Keep the active filter control in view when the URL reflects local changes.
      scroll: 'manual',
    });
  }

  private setupTagSearch(): void {
    this.tagSearchSubscription = this.tagSearchTerms
      .pipe(
        map((value) => value.trim()),
        debounceTime(PerformerPageComponent.SEARCH_DEBOUNCE_MS),
        distinctUntilChanged(),
        switchMap((query) => {
          if (!query) {
            this.tagOptions.set([]);
            this.tagSearchError.set(null);
            return of<SceneTagOption[]>([]);
          }

          this.tagSearchLoading.set(true);
          this.tagSearchError.set(null);

          return this.discoverService.searchSceneTags(query, this.sceneSelection().source).pipe(
            takeUntil(this.sceneFilterSearchReset),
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

  private rebuildStudioSelectOptions(): void {
    const groups = this.studioOptions().map((studio) => ({
      label: studio.name,
      items: studioOptionsForGroup(studio).filter(
        (entry) =>
          this.sceneBounds()?.networkStudios !== false || !entry.value.startsWith('network:'),
      ),
    }));
    const visible = new Set(groups.flatMap((group) => group.items.map((item) => item.value)));
    const selected = this.selectedStudios()
      .filter((studio) => !visible.has(studio.id))
      .map((studio) => ({ label: studio.label, value: studio.id }));
    if (selected.length > 0) groups.unshift({ label: 'Selected', items: selected });
    this.studioSelectOptions.set(groups);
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

  private parseReturnTo(
    rawReturnTo: string | null,
    fallback: string,
  ): { path: string; queryParams: Params } {
    const trimmed = rawReturnTo?.trim();
    if (!trimmed) {
      return { path: fallback, queryParams: {} };
    }

    if (!trimmed.startsWith('/') || trimmed.startsWith('//')) {
      return { path: fallback, queryParams: {} };
    }

    if (/^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(trimmed)) {
      return { path: fallback, queryParams: {} };
    }

    try {
      const parsed = this.router.parseUrl(trimmed);
      const primarySegments = parsed.root.children['primary']?.segments ?? [];
      const path = `/${primarySegments.map((segment) => segment.path).join('/')}`;
      const canonicalPath = path === '/discover' ? '/scenes' : path;
      return {
        path: canonicalPath === '/' ? fallback : canonicalPath,
        queryParams: parsed.queryParams,
      };
    } catch {
      return { path: fallback, queryParams: {} };
    }
  }

  private backLinkText(returnTo: string, fallbackLabel: string): string {
    if (returnTo.startsWith('/scenes')) {
      return 'Back to Scenes';
    }
    if (returnTo.startsWith('/acquisition')) {
      return 'Back to Acquisition';
    }
    if (returnTo.startsWith('/performers')) {
      return 'Back to Performers';
    }
    if (returnTo.startsWith('/performer/')) {
      return 'Back to Performer';
    }
    if (returnTo.startsWith('/scene/')) {
      return 'Back to Scene';
    }

    return fallbackLabel;
  }

  private rebuildTagSelectOptions(searchResults: SceneTagOption[]): void {
    const merged = new Map<string, MultiSelectOption>();

    for (const tag of this.selectedTags()) {
      merged.set(tag.id, {
        label: tag.name,
        value: tag.id,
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

          if (this.scenesInFlight() || !this.scenesHasMore() || !this.pagination.canAutoAdvance()) {
            return;
          }

          this.loadNextScenesPage();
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
