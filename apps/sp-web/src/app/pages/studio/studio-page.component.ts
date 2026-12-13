import { DOCUMENT } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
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
import { integrationLabel } from '../../core/api/integrations.types';
import { SetupStatusStore } from '../../core/api/setup-status.store';
import {
  discoverySourceOptions,
  readSourceFilter,
  type DiscoverySourceFilter,
} from '../../core/api/discovery-source';
import { studioNetworkValue } from '../../shared/studio-options';
import {
  PerformerPickerComponent,
  PerformerSelection,
} from '../../shared/performer-picker/performer-picker.component';
import {
  AfterViewInit,
  Component,
  computed,
  DestroyRef,
  ElementRef,
  OnDestroy,
  OnInit,
  Renderer2,
  ViewChild,
  inject,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Params, Router, RouterLink } from '@angular/router';
import {
  Subject,
  Subscription,
  catchError,
  combineLatest,
  debounceTime,
  distinctUntilChanged,
  finalize,
  map,
  of,
  switchMap,
  takeUntil,
} from 'rxjs';
import { ButtonDirective } from 'primeng/button';
import { Message } from 'primeng/message';
import { MultiSelect } from 'primeng/multiselect';
import { ProgressSpinner } from 'primeng/progressspinner';
import { Select } from 'primeng/select';
import { DiscoverService } from '../../core/api/discover.service';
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
import {
  DiscoverItem,
  SceneFavoritesFilter,
  SceneFeedSort,
  SceneFeedTotalKind,
  SceneRequestContext,
  SceneTagMatchMode,
  SceneTagOption,
  SortDirection,
  StudioDetails,
  isSceneStatusRequestable,
} from '../../core/api/discover.types';
import { SceneCardComponent } from '../../shared/scene-card/scene-card.component';
import { SceneRequestModalComponent } from '../../shared/scene-request-modal/scene-request-modal.component';
import {
  StudioFavoriteChange,
  StudioFavoriteComponent,
} from '../../shared/studio-favorite/studio-favorite.component';

type FavoritesFilterOption = 'NONE' | SceneFavoritesFilter;

interface MultiSelectOption {
  label: string;
  value: string;
}

@Component({
  selector: 'app-studio-page',
  imports: [
    RouterLink,
    FormsModule,
    Message,
    ProgressSpinner,
    Select,
    MultiSelect,
    ButtonDirective,
    StudioFavoriteComponent,
    SceneCardComponent,
    PerformerPickerComponent,
    SceneRequestModalComponent,
  ],
  templateUrl: './studio-page.component.html',
  styleUrl: './studio-page.component.scss',
})
export class StudioPageComponent implements OnInit, AfterViewInit, OnDestroy {
  private static readonly SCENES_PAGE_SIZE = 24;
  private static readonly SEARCH_DEBOUNCE_MS = 250;
  private static readonly DEFAULT_SCENE_SORT: SceneFeedSort = 'DATE';
  private static readonly DEFAULT_SCENE_DIRECTION: SortDirection = 'DESC';
  private static readonly DEFAULT_FAVORITES: FavoritesFilterOption = 'NONE';
  private static readonly DEFAULT_TAG_MODE: SceneTagMatchMode = 'OR';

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

  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly setupStatusStore = inject(SetupStatusStore);
  private readonly discoverService = inject(DiscoverService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly document = inject(DOCUMENT);
  private readonly renderer = inject(Renderer2);
  private unlistenTagEscape?: () => void;
  protected readonly tagPanelStyle = { width: '22rem', maxWidth: 'calc(100vw - 1rem)' };
  protected readonly discovery = signal(readDiscoverySurface(this.route.snapshot?.data));
  private readonly pagination = new FeedPaginationPolicy();
  private readonly scenesFeedReset = new Subject<void>();
  private readonly scenesFeedMemory = injectFeedStateMemory<
    FeedState<DiscoverItem> & {
      totalKind: SceneFeedTotalKind;
      limited: boolean;
      scope: string;
      cursor: string | null;
    }
  >(() => ({
    items: this.scenes(),
    page: this.scenesPage(),
    total: this.scenesTotal(),
    totalKind: this.scenesTotalKind(),
    scope: this.sceneFeedScope(),
    limited: this.scenesLimited(),
    cursor: this.scenesCursor(),
    hasMore: this.scenesHasMore(),
  }));
  private readonly sceneFilterSearchReset = new Subject<void>();
  private sceneFilterSearchSource: DiscoverySourceFilter = 'ALL';
  private readonly tagSearchTerms = new Subject<string>();
  private routeSubscription: Subscription | null = null;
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

  protected readonly studioId = signal<string | null>(null);
  protected readonly selectedSource = signal<DiscoverySourceFilter>('ALL');
  protected readonly sourceOptions = computed(
    () =>
      discoverySourceChoices(this.discovery().capabilities, 'STUDIO_SCENES') ??
      discoverySourceOptions(this.setupStatusStore.status(), this.selectedSource()),
  );
  protected readonly sceneSelection = computed(() =>
    resolveDiscoverySelection(
      this.discovery().capabilities,
      'STUDIO_SCENES',
      { source: this.selectedSource(), sort: this.sceneSort() },
      { source: 'ALL', sort: StudioPageComponent.DEFAULT_SCENE_SORT },
    ),
  );
  protected readonly sceneBounds = computed(() => {
    const { source, sort } = this.sceneSelection();
    return discoveryFilterBounds(this.discovery().capabilities, 'STUDIO_SCENES', source, sort);
  });
  protected readonly sceneSelectionNotice = computed(() => {
    const selection = this.sceneSelection();
    return discoverySelectionNotice(
      selection,
      (source) => this.sceneSourceLabel(source),
      (sort) =>
        StudioPageComponent.SCENE_SORT_OPTIONS.find((option) => option.value === sort)?.label ??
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
      StudioPageComponent.SCENE_SORT_OPTIONS.find((option) => option.value === sort)?.label ?? sort
    );
  }

  protected sceneSourceLabel(source = this.sceneSelection().source): string {
    return (
      this.discovery().capabilities?.sources.find((entry) => entry.source === source)?.label ??
      (source === 'ALL' ? 'All Sources' : integrationLabel(source))
    );
  }

  protected onSceneSourceChanged(value: string): void {
    const source = readSourceFilter(value);
    if (source === this.selectedSource()) return;
    this.sceneSort.set(this.sceneSelection().sort);
    this.selectedSource.set(source);
    this.syncUrlWithCurrentFilters(false);
    this.resetScenesAndReload();
  }

  protected readonly studio = signal<StudioDetails | null>(null);
  protected readonly loadingStudio = signal(false);
  protected readonly studioError = signal<string | null>(null);
  protected readonly activeImageIndex = signal(0);
  protected readonly sceneSort = signal<SceneFeedSort>(StudioPageComponent.DEFAULT_SCENE_SORT);
  protected readonly sceneSortDirection = signal<SortDirection>(
    StudioPageComponent.DEFAULT_SCENE_DIRECTION,
  );
  protected readonly selectedFavorites = signal<FavoritesFilterOption>(
    StudioPageComponent.DEFAULT_FAVORITES,
  );
  protected readonly selectedTagMode = signal<SceneTagMatchMode>(
    StudioPageComponent.DEFAULT_TAG_MODE,
  );
  protected readonly includeChildStudios = signal(false);
  protected readonly selectedPerformers = signal<PerformerSelection[]>([]);
  protected readonly selectedPerformerMode = signal<SceneTagMatchMode>('OR');
  private readonly legacyPerformerMatchOptions = [
    { label: 'Any performer (OR)', value: 'OR' as const },
    { label: 'All performers (AND)', value: 'AND' as const },
  ];
  protected readonly tagSearchTerm = signal('');
  protected readonly selectedTags = signal<SceneTagOption[]>([]);
  protected readonly tagSelectedIdsModel = signal<string[]>([]);
  protected readonly tagOptions = signal<SceneTagOption[]>([]);
  protected readonly tagSelectOptions = signal<MultiSelectOption[]>([]);
  protected readonly tagSearchLoading = signal(false);
  protected readonly tagSearchError = signal<string | null>(null);

  protected readonly performerMatchOptions = computed(() =>
    this.legacyPerformerMatchOptions.filter(
      (option) => this.sceneBounds()?.performerModes.includes(option.value) ?? true,
    ),
  );
  protected readonly sceneFilterIssues = computed(() =>
    discoveryFilterIssues(
      this.sceneBounds(),
      this.sceneSelection().source,
      {
        performers: this.selectedPerformers().map((entry) => entry.id),
        performerMode: this.selectedPerformerMode(),
        tags: this.selectedTagIds(),
        tagMode: this.selectedTagMode(),
        favorites: this.selectedFavoritesFilter(),
        network: this.includeChildStudios(),
      },
      this.discovery().capabilities?.primarySource,
    ),
  );

  protected removePerformerChip(id: string): void {
    this.onPerformersChanged(this.selectedPerformers().filter((entry) => entry.id !== id));
  }

  protected removeTagChip(id: string): void {
    this.onTagSelectionChanged(this.selectedTagIds().filter((value) => value !== id));
  }

  protected readonly loadingScenes = signal(false);
  protected readonly loadingMoreScenes = signal(false);
  protected readonly scenesError = signal<string | null>(null);
  protected readonly scenesCursorExpired = signal(false);
  protected readonly loadMoreScenesError = signal<string | null>(null);
  protected readonly loadMoreScenesPaused = signal(false);
  protected readonly scenesTotal = signal(0);
  protected readonly scenesTotalKind = signal<SceneFeedTotalKind>('EXACT');
  protected readonly scenesLimited = signal(false);
  protected readonly scenesCountText = computed(() =>
    formatTotal(this.scenesTotal(), this.scenesTotalKind()),
  );
  private readonly scenesCursor = signal<string | null>(null);
  protected readonly scenesPage = signal(0);
  protected readonly scenesHasMore = signal(true);
  protected readonly scenesInFlight = signal(false);
  protected readonly scenes = signal<DiscoverItem[]>([]);

  protected readonly requestModalOpen = signal(false);
  protected readonly requestContext = signal<SceneRequestContext | null>(null);

  protected readonly backLinkPath = signal('/studios');
  protected readonly backLinkQueryParams = signal<Params>({});
  protected readonly backLinkLabel = signal('Back to Studios');
  protected readonly backLinkState = RESTORE_FEED_NAVIGATION_STATE;

  protected readonly sceneSortOptions = computed(
    () =>
      discoverySortChoices(
        this.discovery().capabilities,
        'STUDIO_SCENES',
        this.sceneSelection().source,
        StudioPageComponent.SCENE_SORT_OPTIONS,
      ) ?? StudioPageComponent.SCENE_SORT_OPTIONS,
  );
  protected readonly favoritesOptions = computed(() =>
    StudioPageComponent.FAVORITES_OPTIONS.filter(
      (entry) =>
        entry.value === 'NONE' || (this.sceneBounds()?.favorites.includes(entry.value) ?? true),
    ),
  );
  protected readonly tagMatchOptions = computed(() =>
    StudioPageComponent.TAG_MATCH_OPTIONS.filter(
      (entry) => this.sceneBounds()?.tagModes.includes(entry.value) ?? true,
    ),
  );
  protected readonly showSourceFilter = computed(() =>
    this.discovery().capabilities
      ? this.sourceOptions().length > 1
      : this.sourceOptions().length > 1 || this.selectedSource() !== 'ALL',
  );
  protected readonly showFavoritesFilter = computed(() => this.favoritesOptions().length > 1);
  protected readonly showPerformerMode = computed(
    () => this.performerMatchOptions().length > 1 && this.selectedPerformers().length >= 2,
  );
  protected readonly showTagMode = computed(
    () => this.tagMatchOptions().length > 1 && this.selectedTags().length >= 2,
  );
  protected readonly filtersOpen = signal(false);
  /** Counts only the categories hidden inside the disclosure; source, order and favorites stay visible. */
  protected readonly activeFilterCount = computed(
    () =>
      Number(this.selectedPerformers().length > 0) +
      Number(this.selectedTags().length > 0) +
      Number(this.includeChildStudios()),
  );
  protected readonly hasActiveRefinements = computed(
    () =>
      this.selectedFavorites() !== StudioPageComponent.DEFAULT_FAVORITES ||
      this.selectedPerformers().length > 0 ||
      this.selectedTags().length > 0 ||
      this.selectedPerformerMode() !== 'OR' ||
      this.selectedTagMode() !== StudioPageComponent.DEFAULT_TAG_MODE ||
      this.includeChildStudios(),
  );
  protected readonly hasActiveChips = computed(
    () =>
      this.sceneSelection().source !== 'ALL' ||
      this.sceneSelection().sort !== StudioPageComponent.DEFAULT_SCENE_SORT ||
      this.sceneSortDirection() !== StudioPageComponent.DEFAULT_SCENE_DIRECTION ||
      this.selectedPerformers().length > 0 ||
      (this.selectedPerformers().length >= 2 && this.selectedPerformerMode() !== 'OR') ||
      this.selectedFavorites() !== StudioPageComponent.DEFAULT_FAVORITES ||
      this.includeChildStudios() ||
      this.selectedTags().length > 0 ||
      (this.selectedTags().length >= 2 && this.selectedTagMode() !== 'OR'),
  );

  ngOnInit(): void {
    this.setupTagSearch();
    this.routeSubscription = combineLatest([
      this.route.paramMap,
      this.route.queryParamMap,
    ]).subscribe(([paramMap, queryParamMap]) => {
      const resolvedBackLink = this.parseReturnTo(queryParamMap.get('returnTo'), '/studios');
      this.backLinkPath.set(resolvedBackLink.path);
      this.backLinkQueryParams.set(resolvedBackLink.queryParams);
      this.backLinkLabel.set(this.backLinkText(resolvedBackLink.path, 'Back to Studios'));

      const nextStudioId = paramMap.get('studioId')?.trim() ?? '';
      if (!nextStudioId) {
        this.studioId.set(null);
        this.studio.set(null);
        this.studioError.set('Studio id is missing from the route.');
        return;
      }

      const studioChanged = this.studioId() !== nextStudioId;
      this.studioId.set(nextStudioId);
      if (studioChanged) {
        this.discovery.set(readDiscoverySurface(this.route.snapshot?.data));
        this.studio.set(null);
        this.loadStudio();
      }

      const changedByUrl = this.applyUrlFilterState(this.readUrlFilterState(queryParamMap));
      this.normalizeRankedDirectionUrl(queryParamMap);
      if (!this.hasHydratedFilterState || studioChanged || changedByUrl) {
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
    this.tagSearchSubscription?.unsubscribe();
    if (this.observer && this.sentinelElement) {
      this.observer.unobserve(this.sentinelElement);
    }
    this.observer?.disconnect();
  }

  protected retryStudioLoad(): void {
    this.loadStudio();
  }

  protected hasStudio(): boolean {
    return this.studio() !== null;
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
    if (this.scenesCursorExpired()) {
      this.resetScenesAndReload();
      return;
    }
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

  protected activeStudioImageUrl(): string | null {
    const images = this.studio()?.images ?? [];
    if (images.length === 0) {
      return this.studio()?.imageUrl ?? null;
    }

    const index = this.activeImageIndex();
    if (index < 0 || index >= images.length) {
      return images[0]?.url ?? null;
    }

    return images[index]?.url ?? null;
  }

  protected setActiveImage(index: number): void {
    const imageCount = this.studio()?.images.length ?? 0;
    if (imageCount === 0) {
      return;
    }

    const nextIndex = Math.min(Math.max(index, 0), imageCount - 1);
    this.activeImageIndex.set(nextIndex);
  }

  protected nextImage(): void {
    const imageCount = this.studio()?.images.length ?? 0;
    if (imageCount === 0) {
      return;
    }

    this.activeImageIndex.set((this.activeImageIndex() + 1) % imageCount);
  }

  protected previousImage(): void {
    const imageCount = this.studio()?.images.length ?? 0;
    if (imageCount === 0) {
      return;
    }

    this.activeImageIndex.set((this.activeImageIndex() - 1 + imageCount) % imageCount);
  }

  protected metadataRows(studio: StudioDetails): Array<{ label: string; value: string }> {
    const rows: Array<{ label: string; value: string }> = [];
    const pushIfValue = (label: string, value: string | number | null) => {
      if (value === null || value === undefined || value === '') {
        return;
      }
      rows.push({ label, value: String(value) });
    };

    pushIfValue('Created', studio.createdAt);
    pushIfValue('Updated', studio.updatedAt);

    return rows;
  }

  protected childInitial(name: string): string {
    const trimmed = name.trim();
    return trimmed.length > 0 ? trimmed[0]!.toUpperCase() : '?';
  }

  protected hasActiveChildStudios(studio: StudioDetails): boolean {
    return studio.childStudios.some((child) => !child.deleted);
  }

  protected onStudioFavoriteChange(change: StudioFavoriteChange): void {
    const { studioId, isFavorite, isNetworkFavorite } = change;
    this.studio.update((current) =>
      current?.id === studioId ? { ...current, isFavorite, isNetworkFavorite } : current,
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
      this.resetScenesAndReload();
    }
  }

  protected favoritesLabel(): string {
    return (
      StudioPageComponent.FAVORITES_OPTIONS.find(
        (entry) => entry.value === this.selectedFavorites(),
      )?.label ?? this.selectedFavorites()
    );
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
      this.sceneSort() !== StudioPageComponent.DEFAULT_SCENE_SORT ||
      this.sceneSortDirection() !== StudioPageComponent.DEFAULT_SCENE_DIRECTION ||
      this.hasActiveRefinements()
    );
  }

  protected resetView(): void {
    if (!this.hasActiveFilters()) {
      return;
    }

    this.selectedSource.set('ALL');
    this.sceneSort.set(StudioPageComponent.DEFAULT_SCENE_SORT);
    this.sceneSortDirection.set(StudioPageComponent.DEFAULT_SCENE_DIRECTION);
    this.resetSecondaryFilters();
    this.syncUrlWithCurrentFilters(false);
    this.resetScenesAndReload();
  }

  /** Clear only the secondary criteria; the fixed studio and source/order/direction stay. */
  protected clearRefinements(): void {
    if (!this.hasActiveRefinements()) {
      return;
    }

    this.resetSecondaryFilters();
    this.syncUrlWithCurrentFilters(false);
    this.resetScenesAndReload();
  }

  private resetSecondaryFilters(): void {
    this.selectedFavorites.set(StudioPageComponent.DEFAULT_FAVORITES);
    this.selectedPerformers.set([]);
    this.selectedPerformerMode.set('OR');
    this.selectedTags.set([]);
    this.tagSelectedIdsModel.set([]);
    this.selectedTagMode.set(StudioPageComponent.DEFAULT_TAG_MODE);
    this.tagSearchTerm.set('');
    this.tagOptions.set([]);
    this.tagSelectOptions.set([]);
    this.tagSearchError.set(null);
    this.includeChildStudios.set(false);
    this.tagSearchTerms.next('');
  }

  protected onTagFilterChanged(nextValue: string | null | undefined): void {
    const nextTerm = (nextValue ?? '').trimStart();
    this.tagSearchTerm.set(nextTerm);
    this.tagSearchTerms.next(nextTerm);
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

  protected onTagSelectionChanged(nextValue: string[] | null): void {
    const nextIds = this.dedupeStrings(nextValue ?? []);
    this.tagSelectedIdsModel.set(nextIds);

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

    this.resetScenesAndReload();
  }

  protected setIncludeChildStudios(include: boolean): void {
    if (include === this.includeChildStudios()) return;
    this.includeChildStudios.set(include);
    this.syncUrlWithCurrentFilters(false);
    this.resetScenesAndReload();
  }

  protected studioSelection(): string | null {
    const id = this.studioId();
    return id && this.includeChildStudios() ? studioNetworkValue(id) : id;
  }

  protected onPerformersChanged(selection: PerformerSelection[]): void {
    // Picker results can carry fields that the URL intentionally serializes as just ID and name.
    const next = selection.map(({ id, name }) => ({ id, name }));
    if (JSON.stringify(next) === JSON.stringify(this.selectedPerformers())) return;
    this.selectedPerformers.set(next);
    this.syncUrlWithCurrentFilters(false);
    this.resetScenesAndReload();
  }
  protected onPerformerModeChanged(mode: SceneTagMatchMode): void {
    if (!['AND', 'OR'].includes(mode) || mode === this.selectedPerformerMode()) return;
    this.selectedPerformerMode.set(mode);
    this.syncUrlWithCurrentFilters(false);
    this.resetScenesAndReload();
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
      this.resetScenesAndReload();
    }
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

  protected isTagSelected(tagId: string): boolean {
    return this.selectedTags().some((tag) => tag.id === tagId);
  }

  protected sceneSourceBadges(item: DiscoverItem) {
    return [{ label: (item.sources ?? [item.source]).map(integrationLabel).join(' · ') }];
  }

  protected isRequestable(item: DiscoverItem): boolean {
    return item.source === 'STASHDB' && isSceneStatusRequestable(item.status);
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

  protected currentRouteUrl(): string {
    return this.router.url;
  }

  private loadStudio(): void {
    const currentStudioId = this.studioId();
    if (!currentStudioId) {
      return;
    }

    this.loadingStudio.set(true);
    this.studioError.set(null);
    this.activeImageIndex.set(0);

    this.discoverService
      .getStudioDetails(currentStudioId)
      .pipe(
        finalize(() => {
          this.loadingStudio.set(false);
        }),
      )
      .subscribe({
        next: (details) => {
          if (currentStudioId !== this.studioId()) return;
          this.studio.set(details);
          this.activeImageIndex.set(0);
          if (this.hasHydratedFilterState && this.scenesPage() === 0) this.loadNextScenesPage();
        },
        error: () => {
          this.studioError.set('Failed to load studio details.');
        },
      });
  }

  private studioSceneContinuation(): [] | [{ cursor: string }] {
    const cursor = this.scenesCursor();
    return cursor ? [{ cursor }] : [];
  }

  private loadNextScenesPage(): void {
    const currentStudioId = this.studioSelection();
    const studio = this.studio();
    if (
      this.destroyed ||
      this.sceneSelection().unavailable ||
      this.sceneFilterIssues().length > 0 ||
      !currentStudioId ||
      !studio ||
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
      .getScenesFeed(
        nextPage,
        StudioPageComponent.SCENES_PAGE_SIZE,
        this.sceneSelection().sort,
        this.sceneSortDirection(),
        this.selectedTagIds(),
        !this.discovery().capabilities || this.selectedTagIds().length
          ? this.selectedTagMode()
          : undefined,
        this.selectedFavoritesFilter(),
        [currentStudioId],
        this.selectedPerformers().map((p) => p.id),
        this.selectedPerformerMode(),
        this.sceneSelection().source,
        { name: studio.name, parentName: studio.parentStudio?.name },
        ...this.studioSceneContinuation(),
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

          this.scenesCursor.set(response.nextCursor ?? null);
          this.scenesTotal.set(response.total ?? 0);
          this.scenesTotalKind.set(response.totalKind ?? 'EXACT');
          this.scenesLimited.update(
            (limited) =>
              limited ||
              response.limited === true ||
              response.coverage?.some(
                (entry) => entry.state === 'FAILED' || entry.state === 'DEGRADED',
              ) === true,
          );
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
          if (
            !isInitialPage &&
            this.scenesCursor() &&
            error instanceof HttpErrorResponse &&
            error.status === 410
          ) {
            this.pagination.recordFailure({
              kind: 'http',
              message: 'The scene feed expired.',
              retryAfterMs: null,
            });
            this.scenesCursorExpired.set(true);
            this.loadMoreScenesError.set(
              'The scene feed expired. Reload to continue with the same filters.',
            );
            return;
          }
          const failure = readFeedPageFailure(
            error,
            isInitialPage ? 'Failed to load studio scenes.' : 'Failed to load more studio scenes.',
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
    this.scenesCursor.set(saved.cursor ?? null);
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
    }
    this.scenesFeedVersion += 1;
    this.pagination.reset();
    this.scenesFeedReset.next();
    this.scenesPage.set(0);
    this.scenesCursor.set(null);
    this.scenesCursorExpired.set(false);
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

  private setupTagSearch(): void {
    this.tagSearchSubscription = this.tagSearchTerms
      .pipe(
        map((value) => value.trim()),
        debounceTime(StudioPageComponent.SEARCH_DEBOUNCE_MS),
        distinctUntilChanged(),
        switchMap((query) => {
          if (!query) {
            this.tagOptions.set([]);
            this.rebuildTagSelectOptions([]);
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

  private selectedTagIds(): string[] {
    return this.selectedTags().map((tag) => tag.id);
  }

  private selectedFavoritesFilter(): SceneFavoritesFilter | undefined {
    const favorites = this.selectedFavorites();
    return favorites === 'NONE' ? undefined : favorites;
  }

  private readUrlFilterState(queryParamMap: import('@angular/router').ParamMap): {
    sort: SceneFeedSort;
    source: DiscoverySourceFilter;
    direction: SortDirection;
    favorites: FavoritesFilterOption;
    mode: SceneTagMatchMode;
    tagIds: string[];
    tagNamesById: Map<string, string>;
    performers: PerformerSelection[];
    performerMode: SceneTagMatchMode;
    includeChildStudios: boolean;
  } {
    const sortParam = queryParamMap.get('sort');
    const sort: SceneFeedSort =
      sortParam === 'DATE' ||
      sortParam === 'TITLE' ||
      sortParam === 'TRENDING' ||
      sortParam === 'CREATED_AT' ||
      sortParam === 'UPDATED_AT'
        ? sortParam
        : StudioPageComponent.DEFAULT_SCENE_SORT;

    const directionParam = queryParamMap.get('dir');
    const direction: SortDirection =
      sort === 'TRENDING'
        ? 'DESC'
        : directionParam === 'ASC' || directionParam === 'DESC'
          ? directionParam
          : StudioPageComponent.DEFAULT_SCENE_DIRECTION;

    const favoritesParam = queryParamMap.get('fav');
    const favorites: FavoritesFilterOption =
      favoritesParam === 'NONE' ||
      favoritesParam === 'ALL' ||
      favoritesParam === 'PERFORMER' ||
      favoritesParam === 'STUDIO'
        ? favoritesParam
        : StudioPageComponent.DEFAULT_FAVORITES;

    const modeParam = queryParamMap.get('mode');
    const mode: SceneTagMatchMode =
      modeParam === 'OR' || modeParam === 'AND' ? modeParam : StudioPageComponent.DEFAULT_TAG_MODE;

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

    const rawPerformerIds = (queryParamMap.get('performers') ?? '')
      .split(',')
      .map((id) => id.trim());
    let performerNames: unknown = [];
    try {
      performerNames = JSON.parse(queryParamMap.get('performerNames') ?? '[]');
    } catch {}
    const performersById = new Map<string, PerformerSelection>();
    rawPerformerIds.forEach((id, index) => {
      if (
        !id ||
        performersById.has(id) ||
        (!this.discovery().capabilities && performersById.size >= 20)
      )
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

    return {
      sort,
      source: readSourceFilter(queryParamMap.get('source')),
      direction,
      favorites,
      mode,
      tagIds: this.dedupeStrings(rawTagIds),
      tagNamesById,
      performers,
      performerMode: queryParamMap.get('performerMode') === 'AND' ? 'AND' : 'OR',
      includeChildStudios: queryParamMap.get('includeChildStudios') === 'true',
    };
  }

  private applyUrlFilterState(state: {
    sort: SceneFeedSort;
    source: DiscoverySourceFilter;
    direction: SortDirection;
    favorites: FavoritesFilterOption;
    mode: SceneTagMatchMode;
    tagIds: string[];
    tagNamesById: Map<string, string>;
    performers: PerformerSelection[];
    performerMode: SceneTagMatchMode;
    includeChildStudios: boolean;
  }): boolean {
    const currentTagIds = this.selectedTagIds();
    const tagsChanged = !this.areStringArraysEqual(currentTagIds, state.tagIds);
    const changed =
      this.selectedSource() !== state.source ||
      this.sceneSort() !== state.sort ||
      this.sceneSortDirection() !== state.direction ||
      this.selectedFavorites() !== state.favorites ||
      this.selectedTagMode() !== state.mode ||
      this.selectedPerformerMode() !== state.performerMode ||
      this.includeChildStudios() !== state.includeChildStudios ||
      JSON.stringify(this.selectedPerformers()) !== JSON.stringify(state.performers) ||
      tagsChanged;

    if (!changed) {
      return false;
    }

    this.selectedPerformers.set(state.performers);
    this.selectedPerformerMode.set(state.performerMode);
    this.includeChildStudios.set(state.includeChildStudios);
    this.sceneSort.set(state.sort);
    this.selectedSource.set(state.source);
    this.sceneSortDirection.set(state.direction);
    this.selectedFavorites.set(state.favorites);
    this.selectedTagMode.set(state.mode);
    this.tagSelectedIdsModel.set(state.tagIds);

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
      source: this.selectedSource() === 'ALL' ? null : this.selectedSource(),
      includeChildStudios: this.includeChildStudios() ? 'true' : null,
      performers: this.selectedPerformers().length
        ? this.selectedPerformers()
            .map((p) => p.id)
            .join(',')
        : null,
      performerNames: this.selectedPerformers().length
        ? JSON.stringify(this.selectedPerformers().map((p) => p.name))
        : null,
      performerMode: this.selectedPerformerMode() === 'AND' ? 'AND' : null,
      sort: this.sceneSort() === StudioPageComponent.DEFAULT_SCENE_SORT ? null : this.sceneSort(),
      dir:
        this.sceneSortDirection() === StudioPageComponent.DEFAULT_SCENE_DIRECTION
          ? null
          : this.sceneSortDirection(),
      fav:
        this.selectedFavorites() === StudioPageComponent.DEFAULT_FAVORITES
          ? null
          : this.selectedFavorites(),
      mode:
        this.selectedTagMode() === StudioPageComponent.DEFAULT_TAG_MODE
          ? null
          : this.selectedTagMode(),
      tags: this.selectedTagIds().length > 0 ? this.selectedTagIds().join(',') : null,
      tagNames:
        this.selectedTags().length > 0
          ? this.selectedTags()
              .map((tag) => tag.name.trim())
              .join(',')
          : null,
    };

    const current = this.route.snapshot.queryParamMap;
    if (
      (current.get('source') ?? null) === next.source &&
      (current.get('includeChildStudios') ?? null) === next.includeChildStudios &&
      (current.get('performers') ?? null) === next.performers &&
      (current.get('performerNames') ?? null) === next.performerNames &&
      (current.get('performerMode') ?? null) === next.performerMode &&
      (current.get('sort') ?? null) === next.sort &&
      (current.get('dir') ?? null) === next.dir &&
      (current.get('fav') ?? null) === next.fav &&
      (current.get('mode') ?? null) === next.mode &&
      (current.get('tags') ?? null) === next.tags &&
      (current.get('tagNames') ?? null) === next.tagNames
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
    if (returnTo.startsWith('/studios')) {
      return 'Back to Studios';
    }
    if (returnTo.startsWith('/studio/')) {
      return 'Back to Studio';
    }
    if (returnTo.startsWith('/scenes')) {
      return 'Back to Scenes';
    }
    if (returnTo.startsWith('/acquisition')) {
      return 'Back to Acquisition';
    }
    if (returnTo.startsWith('/performer/')) {
      return 'Back to Performer';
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
