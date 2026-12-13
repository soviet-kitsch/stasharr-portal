import {
  discoverySourceOptions,
  readSourceFilter,
  type DiscoverySourceFilter,
} from '../../core/api/discovery-source';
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
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import {
  Subject,
  Subscription,
  debounceTime,
  distinctUntilChanged,
  finalize,
  map,
  catchError,
  of,
  switchMap,
  takeUntil,
  timer,
} from 'rxjs';
import { ButtonDirective } from 'primeng/button';
import { Message } from 'primeng/message';
import { ProgressSpinner } from 'primeng/progressspinner';
import { Select } from 'primeng/select';
import { ToggleSwitch } from 'primeng/toggleswitch';
import { ActivatedRoute, Router } from '@angular/router';
import { DiscoverService } from '../../core/api/discover.service';
import { integrationLabel } from '../../core/api/integrations.types';
import { SetupStatusStore } from '../../core/api/setup-status.store';
import { AppNotificationsService } from '../../core/notifications/app-notifications.service';
import {
  CatalogMatchProvenance,
  catalogMatchProvenance,
  PerformerFeedItem,
  PerformerGender,
  PerformerSort,
  PerformerStudioOption,
  SceneFeedTotalKind,
  SortDirection,
} from '../../core/api/discover.types';
import {
  discoveryFilterBounds,
  discoverySelectionNotice,
  discoverySortChoices,
  discoverySourceChoices,
  formatTotal,
  readDiscoverySurface,
  resolveDiscoverySelection,
  supportsDiscoverySort,
  type DiscoveryNotice,
  type DiscoverySourceOption,
} from './discovery-surface';
import type { DiscoveryCapabilitySource } from '../../core/discovery/discovery-capabilities.types';

type GenderOption = PerformerGender | 'NONE';
interface StudioChip {
  id: string;
  label: string;
}
interface StudioGroup {
  label: string;
  items: Array<{ label: string; value: string }>;
}
interface PerformersUrlState {
  name: string;
  gender: GenderOption;
  sort: PerformerSort;
  direction: SortDirection;
  favoritesOnly: boolean;
  studio: StudioChip | null;
  source: DiscoverySourceFilter;
}

@Component({
  selector: 'app-performers-page',
  imports: [
    RouterLink,
    FormsModule,
    Message,
    ProgressSpinner,
    Select,
    ToggleSwitch,
    ButtonDirective,
  ],
  templateUrl: './performers-page.component.html',
  styleUrl: './performers-page.component.scss',
})
export class PerformersPageComponent implements OnInit, AfterViewInit, OnDestroy {
  private static readonly PAGE_SIZE = 24;
  private static readonly NAME_FILTER_DEBOUNCE_MS = 300;
  private static readonly DEFAULT_SORT: PerformerSort = 'NAME';
  private static readonly DEFAULT_DIRECTION: SortDirection = 'ASC';
  private static readonly DEFAULT_GENDER: GenderOption = 'NONE';

  protected static readonly SORT_OPTIONS: Array<{
    value: PerformerSort;
    label: string;
  }> = [
    { value: 'NAME', label: 'Name' },
    { value: 'POPULARITY', label: 'Popularity (StashDB)' },
    { value: 'BIRTHDATE', label: 'Birthdate' },
    { value: 'SCENE_COUNT', label: 'Scene Count' },
    { value: 'CAREER_START_YEAR', label: 'Career Start Year' },
    { value: 'DEBUT', label: 'Debut' },
    { value: 'LAST_SCENE', label: 'Last Scene' },
    { value: 'CREATED_AT', label: 'Created At' },
    { value: 'UPDATED_AT', label: 'Updated At' },
  ];

  protected static readonly GENDER_OPTIONS: Array<{
    value: GenderOption;
    label: string;
  }> = [
    { value: 'NONE', label: 'Any Gender' },
    { value: 'FEMALE', label: 'Female' },
    { value: 'MALE', label: 'Male' },
    { value: 'NON_BINARY', label: 'Non-Binary' },
    { value: 'TRANSGENDER_FEMALE', label: 'Transgender Female' },
    { value: 'TRANSGENDER_MALE', label: 'Transgender Male' },
    { value: 'INTERSEX', label: 'Intersex' },
    { value: 'UNKNOWN', label: 'Unknown' },
  ];

  private readonly discoverService = inject(DiscoverService);
  private readonly setupStatusStore = inject(SetupStatusStore);
  private readonly notifications = inject(AppNotificationsService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly feedStateCache = inject(FeedStateCache);
  private readonly destroyRef = inject(DestroyRef);
  private readonly host = inject(ElementRef) as ElementRef<HTMLElement>;
  private readonly injector = inject(Injector);
  private readonly pagination = new FeedPaginationPolicy();
  private readonly discovery = readDiscoverySurface(this.route.snapshot?.data);
  private readonly feedReset = new Subject<void>();
  private readonly feedMemory = injectFeedStateMemory<
    FeedState<PerformerFeedItem> & { totalKind: SceneFeedTotalKind; limited: boolean }
  >(() => ({
    items: this.items(),
    page: this.page(),
    total: this.total(),
    totalKind: this.totalKind(),
    limited: this.limited(),
    hasMore: this.hasMore(),
  }));
  private readonly nameFilterTerms = new Subject<string>();
  private readonly studioSearchTerms = new Subject<string>();
  private studioSearchSubscription: Subscription | null = null;
  private nameFilterSubscription: Subscription | null = null;
  private queryParamSubscription: Subscription | null = null;
  private observer: IntersectionObserver | null = null;
  private sentinelElement: HTMLDivElement | null = null;
  private sentinelIntersecting = false;
  private feedVersion = 0;
  private hasHydratedFromUrl = false;
  /** Last name term that already triggered a feed reload (null = unknown). */
  private lastQueryReload: string | null = null;
  private destroyed = false;

  @ViewChild('filtersToggle') private filtersToggleRef?: ElementRef<HTMLButtonElement>;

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
  protected readonly loadMorePaused = signal(false);
  protected readonly total = signal(0);
  protected readonly page = signal(0);
  protected readonly hasMore = signal(true);
  protected readonly inFlight = signal(false);
  protected readonly items = signal<PerformerFeedItem[]>([]);
  protected readonly nameFilter = signal('');
  protected readonly selectedGender = signal<GenderOption>(PerformersPageComponent.DEFAULT_GENDER);
  protected readonly selectedSort = signal<PerformerSort>(PerformersPageComponent.DEFAULT_SORT);
  protected readonly selectedDirection = signal<SortDirection>(
    PerformersPageComponent.DEFAULT_DIRECTION,
  );
  protected readonly favoritesOnly = signal(false);
  protected readonly selectedSource = signal<DiscoverySourceFilter>('ALL');
  protected readonly capabilities = this.discovery.capabilities;
  protected readonly capabilityNotice = signal<string | null>(this.discovery.notice);
  protected readonly selectionNotice = signal<DiscoveryNotice | null>(null);
  protected readonly feedUnavailable = computed(
    () =>
      this.capabilities !== null &&
      !supportsDiscoverySort(
        this.capabilities,
        'PERFORMERS',
        this.selectedSource(),
        this.selectedSort(),
      ),
  );
  protected readonly totalKind = signal<SceneFeedTotalKind>('EXACT');
  protected readonly limited = signal(false);
  protected readonly sourceOptions = computed<
    Array<DiscoverySourceOption | { label: string; value: DiscoverySourceFilter }>
  >(() => {
    const capabilityOptions = discoverySourceChoices(this.capabilities, 'PERFORMERS');
    if (capabilityOptions) {
      return capabilityOptions;
    }
    return discoverySourceOptions(this.setupStatusStore.status(), this.selectedSource());
  });
  protected readonly availableSources = computed(() =>
    this.sourceOptions().filter((option) => option.value !== 'ALL'),
  );
  protected readonly showSourceFilter = computed(
    () =>
      this.availableSources().length > 1 ||
      (this.selectedSource() !== 'ALL' && this.capabilityAllowsSource(this.selectedSource())),
  );
  private readonly filterBounds = computed(() =>
    discoveryFilterBounds(
      this.capabilities,
      'PERFORMERS',
      this.selectedSource() as DiscoveryCapabilitySource,
      this.selectedSort(),
    ),
  );
  protected readonly studioFilterAvailable = computed(() => this.filterBounds()?.studio !== false);
  protected readonly genderFilterAvailable = computed(() => this.filterBounds()?.gender !== false);
  protected readonly favoritesFilterAvailable = computed(
    () => this.filterBounds()?.favorites.includes('PERFORMER') !== false,
  );
  protected readonly scopeNotice = computed((): DiscoveryNotice | null => {
    if (!this.capabilities) {
      return null;
    }
    if (!this.studioFilterAvailable() && this.selectedStudioId()) {
      return {
        message: `${this.sourceLabel()} performer lists have no studio filter. Clear the studio filter or choose another source.`,
        actionLabel: 'Clear the studio filter',
        actionQueryParams: { studio: null, studioName: null },
      };
    }
    if (!this.genderFilterAvailable() && this.selectedGenderFilter()) {
      return {
        message: `${this.sourceLabel()} performer lists have no gender filter.`,
        actionLabel: 'Clear the gender filter',
        actionQueryParams: { gender: null },
      };
    }
    if (!this.favoritesFilterAvailable() && this.favoritesOnly()) {
      return {
        message: `${this.sourceLabel()} performer lists have no favourites filter. Turn off favourites only or choose another source.`,
        actionLabel: 'Turn off favourites only',
        actionQueryParams: { fav: null },
      };
    }
    return null;
  });
  protected readonly selectedStudio = signal<StudioChip | null>(null);
  protected readonly selectedStudioId = signal<string | null>(null);
  protected readonly studioSearchTerm = signal('');
  protected readonly studioSearchLoading = signal(false);
  protected readonly studioSearchError = signal<string | null>(null);
  protected readonly studioOptions = signal<PerformerStudioOption[]>([]);
  protected readonly studioSelectOptions = signal<StudioGroup[]>([]);
  protected readonly favoriteInFlightById = signal<Record<string, boolean>>({});
  protected readonly sortOptions = PerformersPageComponent.SORT_OPTIONS;
  protected readonly genderOptions = PerformersPageComponent.GENDER_OPTIONS;
  protected readonly filtersOpen = signal(false);
  /** Studio and gender only stay inside the disclosure while at least one is usable. */
  protected readonly secondaryFiltersAvailable = computed(
    () => this.studioFilterAvailable() || this.genderFilterAvailable(),
  );
  /** Counts the folded categories that hold a value; favourites stays a visible control. */
  protected readonly activeHiddenFilterCount = computed(
    () =>
      Number(this.studioFilterAvailable() && this.selectedStudioId() !== null) +
      Number(
        this.genderFilterAvailable() &&
          this.selectedGender() !== PerformersPageComponent.DEFAULT_GENDER,
      ),
  );
  protected readonly hasActiveRefinements = computed(
    () =>
      this.favoritesOnly() ||
      this.selectedStudioId() !== null ||
      this.selectedGender() !== PerformersPageComponent.DEFAULT_GENDER,
  );
  /** One supported order needs a static label, not a one-option picker. */
  protected readonly sortPickerAvailable = computed(() => this.sourceSortOptions().length > 1);

  ngOnInit(): void {
    this.setupNameFilterDebounce();
    this.setupStudioSearch();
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
    this.nameFilterSubscription?.unsubscribe();
    this.studioSearchSubscription?.unsubscribe();
    this.queryParamSubscription?.unsubscribe();
  }

  protected hasItems(): boolean {
    return this.items().length > 0;
  }

  /** True when the server publishes at least one supported sort for the source. */
  private capabilityAllowsSource(source: DiscoverySourceFilter): boolean {
    const options = discoverySourceChoices(this.capabilities, 'PERFORMERS');
    if (!options) {
      return true;
    }
    return options.some((option) => option.value === source);
  }

  protected sourceLabel(source: DiscoverySourceFilter = this.selectedSource()): string {
    const entry = this.capabilities?.sources.find((candidate) => candidate.source === source);
    if (entry) {
      return entry.label;
    }
    return source === 'ALL' ? 'All Sources' : integrationLabel(source);
  }

  protected sortLabel(sort: PerformerSort = this.selectedSort()): string {
    return (
      this.sortOptions.find((option) => option.value === sort)?.label ??
      this.sourceSortOptions()[0]?.label ??
      'Name'
    );
  }

  protected totalLabel(): string {
    return formatTotal(this.total(), this.totalKind());
  }

  protected sceneCountLabel(item: PerformerFeedItem): string {
    return item.sceneCountKnown === false ? 'Scenes: unknown' : `Scenes: ${item.sceneCount}`;
  }

  /**
   * Resolve a requested source/sort pair against the server rules, then apply
   * the supported pair and expose one explanation when it differs from the URL.
   */
  private resolveFilters(
    source: DiscoverySourceFilter,
    sort: PerformerSort,
  ): { source: DiscoverySourceFilter; sort: PerformerSort } {
    const resolution = resolveDiscoverySelection(
      this.capabilities,
      'PERFORMERS',
      { source: source as DiscoveryCapabilitySource, sort },
      { source: 'ALL', sort: PerformersPageComponent.DEFAULT_SORT },
      this.sortOptions,
    );

    const effective = {
      source: resolution.source as DiscoverySourceFilter,
      sort: resolution.sort as PerformerSort,
    };
    this.selectionNotice.set(
      resolution.unavailable
        ? {
            message:
              resolution.reason ??
              'No configured source supports this performer list. Enable a source in Settings.',
            actionLabel: null,
            actionQueryParams: null,
          }
        : discoverySelectionNotice(
            resolution,
            (entry) => this.sourceLabel(entry as DiscoverySourceFilter),
            (entry) => this.sortLabel(entry as PerformerSort),
            {
              source: effective.source === 'ALL' ? null : effective.source,
              sort: effective.sort === PerformersPageComponent.DEFAULT_SORT ? null : effective.sort,
              dir: null,
            },
          ),
    );

    return effective;
  }

  protected removeSourceFilter(): void {
    this.onSourceChanged('ALL');
  }

  protected removeSortFilter(): void {
    if (
      this.selectedSort() === PerformersPageComponent.DEFAULT_SORT &&
      this.selectedDirection() !== PerformersPageComponent.DEFAULT_DIRECTION
    ) {
      this.onDirectionChanged(PerformersPageComponent.DEFAULT_DIRECTION);
      return;
    }
    this.onSortChanged(PerformersPageComponent.DEFAULT_SORT);
  }

  protected removeGenderFilter(): void {
    this.onGenderChanged(PerformersPageComponent.DEFAULT_GENDER);
  }

  protected removeStudioFilter(): void {
    this.onStudioSelectionChanged(null);
  }

  protected removeFavoritesFilter(): void {
    this.onFavoritesOnlyChanged(false);
  }

  protected removeNameFilter(): void {
    this.onNameFilterChanged('');
  }

  protected clearSourceFilter(trigger?: HTMLButtonElement): void {
    this.focusAfterChipRemoval(trigger);
    this.removeSourceFilter();
  }

  protected clearNameFilter(trigger?: HTMLButtonElement): void {
    this.focusAfterChipRemoval(trigger);
    this.removeNameFilter();
  }

  protected clearGenderFilter(trigger?: HTMLButtonElement): void {
    this.focusAfterChipRemoval(trigger);
    this.removeGenderFilter();
  }

  protected clearStudioFilter(trigger?: HTMLButtonElement): void {
    this.focusAfterChipRemoval(trigger);
    this.removeStudioFilter();
  }

  protected clearSortFilter(trigger?: HTMLButtonElement): void {
    this.focusAfterChipRemoval(trigger);
    this.removeSortFilter();
  }

  protected clearFavoritesFilter(trigger?: HTMLButtonElement): void {
    this.focusAfterChipRemoval(trigger);
    this.removeFavoritesFilter();
  }

  protected retryInitialLoad(): void {
    if (this.inFlight() || !this.pagination.canRequestExplicitly()) {
      return;
    }

    this.pagination.beginExplicitRequest();
    this.error.set(null);
    this.loadNextPage();
  }

  protected retryLoadMore(): void {
    if (this.inFlight() || !this.hasMore() || !this.pagination.canRequestExplicitly()) {
      return;
    }

    this.pagination.beginExplicitRequest();
    this.loadMoreError.set(null);
    this.loadNextPage();
  }

  protected continueLoadMore(): void {
    if (this.inFlight() || !this.hasMore() || !this.pagination.canRequestExplicitly()) {
      return;
    }

    this.pagination.beginExplicitRequest();
    this.loadMorePaused.set(false);
    this.loadNextPage();
  }

  protected onNameFilterChanged(nextValue: string): void {
    this.nameFilter.set(nextValue);
    this.syncUrlWithCurrentFilters(true);
    this.nameFilterTerms.next(nextValue);
  }

  protected onGenderChanged(nextValue: string): void {
    if (
      nextValue === 'NONE' ||
      nextValue === 'MALE' ||
      nextValue === 'FEMALE' ||
      nextValue === 'UNKNOWN' ||
      nextValue === 'TRANSGENDER_MALE' ||
      nextValue === 'TRANSGENDER_FEMALE' ||
      nextValue === 'INTERSEX' ||
      nextValue === 'NON_BINARY'
    ) {
      if (this.selectedGender() === nextValue) {
        return;
      }

      this.selectedGender.set(nextValue);
      this.syncUrlWithCurrentFilters(false);
      this.resetFeedAndReload();
    }
  }

  protected onSortChanged(nextValue: string): void {
    if (!PerformersPageComponent.SORT_OPTIONS.some((option) => option.value === nextValue)) {
      return;
    }

    const sort = nextValue as PerformerSort;
    const effective = this.resolveFilters(this.selectedSource(), sort);
    if (this.selectedSource() === effective.source && this.selectedSort() === effective.sort) {
      return;
    }

    this.selectedSource.set(effective.source);
    this.selectedSort.set(effective.sort);
    if (effective.sort === 'POPULARITY') this.selectedDirection.set('DESC');
    this.syncUrlWithCurrentFilters(false);
    this.resetFeedAndReload();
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

  protected onFavoritesOnlyChanged(nextValue: boolean): void {
    if (this.favoritesOnly() === nextValue) {
      return;
    }

    this.favoritesOnly.set(nextValue);
    this.syncUrlWithCurrentFilters(false);
    this.resetFeedAndReload();
  }

  protected onSourceChanged(nextValue: string): void {
    const normalized = readSourceFilter(nextValue);
    const requested = { source: normalized, sort: this.selectedSort() };
    const effective = this.resolveFilters(requested.source, requested.sort);
    if (
      this.selectedSource() === effective.source &&
      this.selectedSort() === effective.sort &&
      this.selectedSource() === normalized
    ) {
      return;
    }

    this.selectedSource.set(effective.source);
    this.selectedSort.set(effective.sort);
    this.syncUrlWithCurrentFilters(false, this.capabilities ? requested : effective);
    this.resetFeedAndReload();
  }

  protected sourceSortOptions() {
    const capabilityOptions = discoverySortChoices(
      this.capabilities,
      'PERFORMERS',
      this.selectedSource() as DiscoveryCapabilitySource,
      this.sortOptions,
    );
    if (capabilityOptions) {
      return capabilityOptions;
    }

    return this.sortOptions.filter(
      ({ value }) => this.sortForSource(value, this.selectedSource()) === value,
    );
  }

  private sortForSource(sort: PerformerSort, source: DiscoverySourceFilter): PerformerSort {
    return source === 'STASH' && (sort === 'POPULARITY' || sort === 'DEBUT')
      ? PerformersPageComponent.DEFAULT_SORT
      : sort;
  }

  protected performerSourceLabel(item: PerformerFeedItem): string | null {
    const sources = item.sources?.length ? item.sources : item.source ? [item.source] : [];
    const primary = item.source ?? sources[0];
    if (!primary) {
      return null;
    }
    const showBadge =
      this.availableSources().length > 1 || primary !== 'STASHDB' || sources.length > 1;
    if (!showBadge) {
      return null;
    }
    return sources.map(integrationLabel).join(' · ');
  }

  protected performerMatchProvenance(item: PerformerFeedItem): CatalogMatchProvenance | null {
    return catalogMatchProvenance(item.matchReasons);
  }

  protected hasActiveFilters(): boolean {
    return (
      this.nameFilter().trim().length > 0 ||
      this.selectedGender() !== PerformersPageComponent.DEFAULT_GENDER ||
      this.selectedSort() !== PerformersPageComponent.DEFAULT_SORT ||
      this.selectedDirection() !== PerformersPageComponent.DEFAULT_DIRECTION ||
      this.favoritesOnly() ||
      this.selectedStudioId() !== null ||
      this.selectedSource() !== this.defaultSourceValue()
    );
  }

  protected defaultSourceValue(): DiscoverySourceFilter {
    return (this.capabilities?.surfaces.PERFORMERS.fallback.source ??
      'ALL') as DiscoverySourceFilter;
  }

  protected resetFilters(): void {
    if (!this.hasActiveFilters()) return;
    const effective = this.resolveFilters('ALL', PerformersPageComponent.DEFAULT_SORT);
    this.nameFilter.set('');
    this.selectedSource.set(effective.source);
    this.selectedSort.set(effective.sort);
    this.selectedDirection.set(PerformersPageComponent.DEFAULT_DIRECTION);
    this.resetSecondaryFilters();
    this.syncUrlWithCurrentFilters(false);
    this.resetFeedAndReload();
  }

  /** Clear only the folded filters and favourites; the name, source and order stay. */
  protected clearRefinements(): void {
    if (!this.hasActiveRefinements()) return;
    this.resetSecondaryFilters();
    this.syncUrlWithCurrentFilters(false);
    this.resetFeedAndReload();
  }

  private resetSecondaryFilters(): void {
    this.selectedGender.set(PerformersPageComponent.DEFAULT_GENDER);
    this.favoritesOnly.set(false);
    this.selectedStudio.set(null);
    this.selectedStudioId.set(null);
    this.onStudioFilterChanged('');
  }

  protected toggleFiltersPanel(): void {
    this.filtersOpen.update((open) => !open);
  }

  protected closeFiltersPanel(): void {
    if (!this.filtersOpen()) return;
    this.filtersOpen.set(false);
    this.filtersToggleRef?.nativeElement.focus();
  }

  protected onStudioFilterChanged(value: string | null | undefined): void {
    const term = (value ?? '').trimStart();
    this.studioSearchTerm.set(term);
    this.studioSearchTerms.next(term.trim());
  }

  protected studioSelectEmptyMessage(): string {
    return (
      this.studioSearchError() ??
      (this.studioSearchTerm().trim() ? 'No matching studios.' : 'Type to search studio networks.')
    );
  }

  protected onStudioSelectionChanged(value: string | null): void {
    const id = value?.trim() || null;
    if (id === this.selectedStudioId()) return;
    let label = this.selectedStudio()?.id === id ? this.selectedStudio()!.label : (id ?? '');
    for (const studio of this.studioOptions()) {
      if (studio.id === id) label = studio.name;
      for (const child of studio.childStudios) if (child.id === id) label = child.name;
    }
    this.selectedStudioId.set(id);
    this.selectedStudio.set(id ? { id, label } : null);
    this.rebuildStudioOptions();
    this.syncUrlWithCurrentFilters(false);
    this.resetFeedAndReload();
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

  protected favoriteToggleLabel(isFavorite: boolean): string {
    return isFavorite ? 'Unfavorite performer' : 'Favorite performer';
  }

  protected favoriteToggleBusy(performerId: string): boolean {
    return this.favoriteInFlightById()[performerId] === true;
  }

  protected togglePerformerFavorite(event: Event, performer: PerformerFeedItem): void {
    event.preventDefault();
    event.stopPropagation();

    if (this.favoriteToggleBusy(performer.id)) {
      return;
    }

    const nextFavorite = !performer.isFavorite;
    this.setFavoriteToggleBusy(performer.id, true);

    this.discoverService
      .favoritePerformer(performer.id, nextFavorite)
      .pipe(
        finalize(() => {
          this.setFavoriteToggleBusy(performer.id, false);
        }),
      )
      .subscribe({
        next: (result) => {
          if (this.favoritesOnly() && !nextFavorite) {
            this.resetFeedAndReload();
          } else {
            this.items.update((current) =>
              current.map((item) =>
                item.id === performer.id ? { ...item, isFavorite: nextFavorite } : item,
              ),
            );
          }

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

  protected currentRouteUrl(): string {
    return this.router.url;
  }

  private loadNextPage(): void {
    if (
      this.destroyed ||
      this.feedUnavailable() ||
      this.scopeNotice() !== null ||
      this.inFlight() ||
      !this.hasMore()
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
      this.loadingMore.set(true);
      this.loadMoreError.set(null);
    }

    this.discoverService
      .getPerformersFeed(nextPage, PerformersPageComponent.PAGE_SIZE, {
        name: this.normalizedNameFilter(),
        gender: this.genderFilterAvailable() ? this.selectedGenderFilter() : undefined,
        sort: this.selectedSort(),
        direction: this.selectedDirection(),
        favoritesOnly: this.favoritesFilterAvailable() ? this.favoritesOnly() : false,
        studioId: this.studioFilterAvailable() ? (this.selectedStudioId() ?? undefined) : undefined,
        source: this.selectedSource(),
      })
      .pipe(
        takeUntil(this.feedReset),
        takeUntilDestroyed(this.destroyRef),
        finalize(() => {
          if (this.destroyed) {
            return;
          }

          this.inFlight.set(false);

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
          const merged = mergeFeedPage({
            currentItems: this.items(),
            responseItems: response.items,
            currentPage: this.page(),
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
            this.loadMorePaused.set(false);
            const message = unexpectedPageMessage(nextPage, response.page);
            if (isInitialPage) {
              this.error.set(message);
            } else {
              this.loadMoreError.set(message);
            }
            return;
          }

          this.total.set(response.total);
          this.totalKind.set(response.totalKind ?? 'EXACT');
          this.limited.update((previous) => previous || response.limited === true);
          this.page.set(merged.page);
          this.hasMore.set(merged.hasMore);
          this.items.set(merged.items);
          this.loadMorePaused.set(merged.stalled);
        },
        error: (error) => {
          if (requestVersion !== this.feedVersion) {
            return;
          }

          pageHandled = true;
          const failure = readFeedPageFailure(
            error,
            isInitialPage
              ? 'Failed to load performers feed from the API.'
              : 'Failed to load more performers.',
          );
          this.pagination.recordFailure(failure);
          this.loadMorePaused.set(false);

          if (isInitialPage) {
            this.error.set(failure.message);
          } else {
            this.loadMoreError.set(failure.message);
          }
        },
      });
  }

  private normalizedNameFilter(): string | undefined {
    const normalizedName = this.nameFilter().trim();
    return normalizedName.length > 0 ? normalizedName : undefined;
  }

  private selectedGenderFilter(): PerformerGender | undefined {
    const gender = this.selectedGender();
    return gender === 'NONE' ? undefined : gender;
  }

  private setupUrlStateSync(): void {
    this.queryParamSubscription = this.route.queryParamMap.subscribe((queryParamMap) => {
      const urlState = this.readUrlState(queryParamMap);
      const changed = this.applyUrlState(urlState);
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

  private readUrlState(queryParamMap: import('@angular/router').ParamMap): PerformersUrlState {
    const name = (queryParamMap.get('q') ?? '').trim();

    const genderParam = queryParamMap.get('gender');
    const gender: GenderOption =
      genderParam === 'NONE' ||
      genderParam === 'MALE' ||
      genderParam === 'FEMALE' ||
      genderParam === 'UNKNOWN' ||
      genderParam === 'TRANSGENDER_MALE' ||
      genderParam === 'TRANSGENDER_FEMALE' ||
      genderParam === 'INTERSEX' ||
      genderParam === 'NON_BINARY'
        ? genderParam
        : PerformersPageComponent.DEFAULT_GENDER;

    const sortParam = queryParamMap.get('sort');
    const sort: PerformerSort =
      sortParam === 'POPULARITY' ||
      sortParam === 'NAME' ||
      sortParam === 'BIRTHDATE' ||
      sortParam === 'SCENE_COUNT' ||
      sortParam === 'CAREER_START_YEAR' ||
      sortParam === 'DEBUT' ||
      sortParam === 'LAST_SCENE' ||
      sortParam === 'CREATED_AT' ||
      sortParam === 'UPDATED_AT'
        ? sortParam
        : PerformersPageComponent.DEFAULT_SORT;

    const favoritesOnlyParam = queryParamMap.get('fav');
    const favoritesOnly = favoritesOnlyParam === '1' || favoritesOnlyParam === 'true';
    const directionParam = queryParamMap.get('dir');
    const direction: SortDirection =
      directionParam === 'ASC' || directionParam === 'DESC'
        ? directionParam
        : PerformersPageComponent.DEFAULT_DIRECTION;

    const source = readSourceFilter(queryParamMap.get('source'));

    return {
      name,
      gender,
      sort: this.capabilities ? sort : this.sortForSource(sort, source),
      direction,
      favoritesOnly,
      studio: this.readStudioState(queryParamMap),
      source,
    };
  }

  private applyUrlState(state: PerformersUrlState): boolean {
    const effective = this.resolveFilters(state.source, state.sort);
    const changed =
      this.nameFilter() !== state.name ||
      this.selectedGender() !== state.gender ||
      this.selectedSort() !== effective.sort ||
      this.selectedDirection() !== state.direction ||
      this.favoritesOnly() !== state.favoritesOnly ||
      this.selectedSource() !== effective.source ||
      JSON.stringify(this.selectedStudio()) !== JSON.stringify(state.studio);

    if (!changed) {
      return false;
    }

    this.nameFilter.set(state.name);
    this.selectedGender.set(state.gender);
    this.selectedSort.set(effective.sort);
    this.selectedDirection.set(state.direction);
    this.favoritesOnly.set(state.favoritesOnly);
    this.selectedSource.set(effective.source);
    this.selectedStudio.set(state.studio);
    this.selectedStudioId.set(state.studio?.id ?? null);
    this.rebuildStudioOptions();
    return true;
  }

  private syncUrlWithCurrentFilters(
    replaceUrl: boolean,
    selection: { source: DiscoverySourceFilter; sort: PerformerSort } = {
      source: this.selectedSource(),
      sort: this.selectedSort(),
    },
  ): void {
    const normalizedName = this.nameFilter().trim();
    const next = {
      q: normalizedName.length > 0 ? normalizedName : null,
      gender:
        this.selectedGender() === PerformersPageComponent.DEFAULT_GENDER
          ? null
          : this.selectedGender(),
      sort: selection.sort === PerformersPageComponent.DEFAULT_SORT ? null : selection.sort,
      dir:
        this.selectedDirection() === PerformersPageComponent.DEFAULT_DIRECTION
          ? null
          : this.selectedDirection(),
      fav: this.favoritesOnly() ? '1' : null,
      studio: this.selectedStudioId(),
      studioName: this.selectedStudio()?.label ?? null,
      source: selection.source === 'ALL' ? null : selection.source,
    };

    const current = this.route.snapshot.queryParamMap;
    if (
      (current.get('q') ?? null) === next.q &&
      (current.get('gender') ?? null) === next.gender &&
      (current.get('sort') ?? null) === next.sort &&
      (current.get('dir') ?? null) === next.dir &&
      (current.get('fav') ?? null) === next.fav &&
      (current.get('studio') ?? null) === next.studio &&
      (current.get('studioName') ?? null) === next.studioName &&
      (current.get('source') ?? null) === next.source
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

  private restoreSavedFeed(): boolean {
    if (this.feedUnavailable() || this.scopeNotice() !== null) return false;
    const saved = this.feedMemory.restore();
    if (!saved) return false;
    this.feedVersion += 1;
    this.pagination.reset();
    this.items.set([...saved.items]);
    this.page.set(saved.page);
    this.total.set(saved.total);
    this.totalKind.set(saved.totalKind ?? 'EXACT');
    this.limited.set(saved.limited ?? false);
    this.hasMore.set(saved.hasMore);
    this.loadMorePaused.set(false);
    this.lastQueryReload = this.nameFilter().trim();
    return true;
  }

  private resetFeedAndReload(): void {
    this.lastQueryReload = this.nameFilter().trim();
    this.feedVersion += 1;
    this.pagination.reset();
    this.feedReset.next();
    this.page.set(0);
    this.total.set(0);
    this.totalKind.set('EXACT');
    this.limited.set(false);
    this.hasMore.set(true);
    this.items.set([]);
    this.loading.set(false);
    this.loadingMore.set(false);
    this.error.set(null);
    this.loadMoreError.set(null);
    this.loadMorePaused.set(false);

    if (this.destroyed) {
      return;
    }

    this.loadNextPage();
  }

  private setupNameFilterDebounce(): void {
    this.nameFilterSubscription = this.nameFilterTerms
      .pipe(
        map((value) => value.trim()),
        debounceTime(PerformersPageComponent.NAME_FILTER_DEBOUNCE_MS),
      )
      .subscribe((normalized) => {
        // A reset or Back can replace the feed while a debounce is pending.
        if (normalized !== this.nameFilter().trim() || normalized === this.lastQueryReload) {
          return;
        }
        this.resetFeedAndReload();
      });
  }

  private focusAfterChipRemoval(trigger: HTMLButtonElement | undefined): void {
    if (!trigger) {
      return;
    }

    const chips = Array.from(
      this.host.nativeElement.querySelectorAll<HTMLButtonElement>('.filter-chip'),
    );
    const index = chips.indexOf(trigger);

    afterNextRender(
      () => {
        const ownerDocument = trigger.ownerDocument;
        const active = ownerDocument.activeElement;
        if (active !== ownerDocument.body && active !== trigger) {
          return;
        }

        const remaining =
          this.host.nativeElement.querySelectorAll<HTMLButtonElement>('.filter-chip');
        (
          remaining[Math.min(Math.max(index, 0), remaining.length - 1)] ??
          this.host.nativeElement.querySelector<HTMLElement>('#performers-query')
        )?.focus();
      },
      { injector: this.injector },
    );
  }

  private readStudioState(params: import('@angular/router').ParamMap): StudioChip | null {
    const id = params.get('studio')?.trim();
    return id ? { id, label: params.get('studioName')?.trim() || id } : null;
  }

  private setupStudioSearch(): void {
    this.studioSearchSubscription = this.studioSearchTerms
      .pipe(
        distinctUntilChanged(),
        switchMap((query) => {
          this.studioSearchError.set(null);
          this.studioOptions.set([]);
          this.rebuildStudioOptions();
          if (!query) {
            this.studioSearchLoading.set(false);
            return of<PerformerStudioOption[]>([]);
          }
          this.studioSearchLoading.set(true);
          return timer(250).pipe(
            switchMap(() =>
              this.discoverService.searchPerformerStudios(query, this.selectedSource()),
            ),
            catchError(() => {
              this.studioSearchError.set('Failed to load studio options. Try searching again.');
              return of<PerformerStudioOption[]>([]);
            }),
            finalize(() => this.studioSearchLoading.set(false)),
          );
        }),
      )
      .subscribe((options) => {
        this.studioOptions.set(options);
        this.rebuildStudioOptions();
      });
  }

  private rebuildStudioOptions(): void {
    const groups = this.studioOptions().map((studio) => ({
      label: studio.name,
      items: [
        { label: studio.name, value: studio.id },
        ...studio.childStudios.map((child) => ({ label: child.name, value: child.id })),
      ],
    }));
    const seen = new Set(groups.flatMap((group) => group.items.map((item) => item.value)));
    const selected = this.selectedStudio();
    if (selected && !seen.has(selected.id)) {
      groups.unshift({ label: 'Selected', items: [{ label: selected.label, value: selected.id }] });
    }
    this.studioSelectOptions.set(groups);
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

          if (this.inFlight() || !this.hasMore() || !this.pagination.canAutoAdvance()) {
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

  private setFavoriteToggleBusy(performerId: string, busy: boolean): void {
    this.favoriteInFlightById.update((current) => {
      if (busy) {
        return {
          ...current,
          [performerId]: true,
        };
      }

      const next = { ...current };
      delete next[performerId];
      return next;
    });
  }
}
