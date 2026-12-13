import { SetupStatusStore } from '../../core/api/setup-status.store';
import { integrationLabel } from '../../core/api/integrations.types';
import {
  discoverySourceOptions,
  readSourceFilter,
  type DiscoverySourceFilter,
} from '../../core/api/discovery-source';
import {
  FeedPaginationPolicy,
  mergeFeedPage,
  readFeedPageFailure,
  unexpectedPageMessage,
} from '../../core/navigation/feed-pagination';
import {
  AfterViewInit,
  Component,
  computed,
  DestroyRef,
  ElementRef,
  Injector,
  OnDestroy,
  OnInit,
  ViewChild,
  afterNextRender,
  inject,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { Subject, Subscription, debounceTime, finalize, map, takeUntil } from 'rxjs';
import { ButtonDirective } from 'primeng/button';
import { Message } from 'primeng/message';
import { ProgressSpinner } from 'primeng/progressspinner';
import { Select } from 'primeng/select';
import { ToggleSwitch } from 'primeng/toggleswitch';
import { DiscoverService } from '../../core/api/discover.service';
import {
  SceneFeedTotalKind,
  SortDirection,
  StudioFeedItem,
  StudioFeedSort,
} from '../../core/api/discover.types';
import { FeedState, injectFeedStateMemory } from '../../core/navigation/feed-state-memory';
import {
  StudioFavoriteChange,
  StudioFavoriteComponent,
} from '../../shared/studio-favorite/studio-favorite.component';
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
} from '../performers/discovery-surface';
import type { DiscoveryCapabilitySource } from '../../core/discovery/discovery-capabilities.types';

@Component({
  selector: 'app-studios-page',
  imports: [
    RouterLink,
    FormsModule,
    Message,
    ProgressSpinner,
    Select,
    ToggleSwitch,
    ButtonDirective,
    StudioFavoriteComponent,
  ],
  templateUrl: './studios-page.component.html',
  styleUrl: './studios-page.component.scss',
})
export class StudiosPageComponent implements OnInit, AfterViewInit, OnDestroy {
  private static readonly PAGE_SIZE = 24;
  private static readonly NAME_FILTER_DEBOUNCE_MS = 300;
  private static readonly DEFAULT_SORT: StudioFeedSort = 'NAME';
  private static readonly DEFAULT_DIRECTION: SortDirection = 'ASC';

  protected static readonly SORT_OPTIONS: Array<{
    value: StudioFeedSort;
    label: string;
  }> = [
    { value: 'NAME', label: 'Name' },
    { value: 'CREATED_AT', label: 'Created At' },
    { value: 'UPDATED_AT', label: 'Updated At' },
  ];

  private readonly setupStatusStore = inject(SetupStatusStore);
  private readonly discoverService = inject(DiscoverService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly destroyRef = inject(DestroyRef);
  private readonly host = inject(ElementRef) as ElementRef<HTMLElement>;
  private readonly injector = inject(Injector);
  private readonly pagination = new FeedPaginationPolicy();
  private readonly discovery = readDiscoverySurface(this.route.snapshot?.data);
  private readonly feedReset = new Subject<void>();
  private readonly feedMemory = injectFeedStateMemory<
    FeedState<StudioFeedItem> & { totalKind: SceneFeedTotalKind; limited: boolean }
  >(() => ({
    items: this.items(),
    page: this.page(),
    total: this.total(),
    totalKind: this.totalKind(),
    limited: this.limited(),
    hasMore: this.hasMore(),
  }));
  private readonly nameFilterTerms = new Subject<string>();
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
  protected readonly items = signal<StudioFeedItem[]>([]);
  protected readonly nameFilter = signal('');
  protected readonly selectedSort = signal<StudioFeedSort>(StudiosPageComponent.DEFAULT_SORT);
  protected readonly selectedDirection = signal<SortDirection>(
    StudiosPageComponent.DEFAULT_DIRECTION,
  );
  protected readonly favoritesOnly = signal(false);
  protected studioSourceLabel(item: StudioFeedItem): string {
    return (item.sources ?? []).map(integrationLabel).join(' · ');
  }

  protected readonly sortOptions = StudiosPageComponent.SORT_OPTIONS;

  protected readonly selectedSource = signal<DiscoverySourceFilter>('ALL');
  protected readonly capabilities = this.discovery.capabilities;
  protected readonly capabilityNotice = signal<string | null>(this.discovery.notice);
  protected readonly selectionNotice = signal<DiscoveryNotice | null>(null);
  protected readonly feedUnavailable = computed(
    () =>
      this.capabilities !== null &&
      !supportsDiscoverySort(
        this.capabilities,
        'STUDIOS',
        this.selectedSource(),
        this.selectedSort(),
      ),
  );
  protected readonly totalKind = signal<SceneFeedTotalKind>('EXACT');
  protected readonly limited = signal(false);
  protected readonly sourceOptions = computed<
    Array<DiscoverySourceOption | { label: string; value: DiscoverySourceFilter }>
  >(() => {
    const capabilityOptions = discoverySourceChoices(this.capabilities, 'STUDIOS');
    if (capabilityOptions) {
      return capabilityOptions;
    }
    return discoverySourceOptions(this.setupStatusStore.status(), this.selectedSource());
  });
  private readonly filterBounds = computed(() =>
    discoveryFilterBounds(
      this.capabilities,
      'STUDIOS',
      this.selectedSource() as DiscoveryCapabilitySource,
      this.selectedSort(),
    ),
  );
  protected readonly favoritesFilterAvailable = computed(
    () => this.filterBounds()?.favorites.includes('STUDIO') !== false,
  );
  protected readonly scopeNotice = computed((): DiscoveryNotice | null => {
    if (!this.capabilities) {
      return null;
    }
    if (!this.favoritesFilterAvailable() && this.favoritesOnly()) {
      return {
        message: `${this.sourceLabel()} studio lists have no favourites filter. Turn off favourites only or choose another source.`,
        actionLabel: 'Turn off favourites only',
        actionQueryParams: { fav: null },
      };
    }
    return null;
  });
  protected readonly hasActiveRefinements = computed(() => this.favoritesOnly());
  /** One supported order needs a static label, not a one-option picker. */
  protected readonly sortPickerAvailable = computed(() => this.studioSortOptions().length > 1);

  protected studioSortOptions() {
    const capabilityOptions = discoverySortChoices(
      this.capabilities,
      'STUDIOS',
      this.selectedSource() as DiscoveryCapabilitySource,
      this.sortOptions,
    );
    return capabilityOptions ?? this.sortOptions;
  }

  protected sourceLabel(source: DiscoverySourceFilter = this.selectedSource()): string {
    const entry = this.capabilities?.sources.find((candidate) => candidate.source === source);
    if (entry) {
      return entry.label;
    }
    return source === 'ALL' ? 'All Sources' : integrationLabel(source);
  }

  protected sortLabel(sort: StudioFeedSort = this.selectedSort()): string {
    return this.studioSortOptions().find((option) => option.value === sort)?.label ?? 'Name';
  }

  protected totalLabel(): string {
    return formatTotal(this.total(), this.totalKind());
  }

  protected defaultSourceValue(): DiscoverySourceFilter {
    return (this.capabilities?.surfaces.STUDIOS.fallback.source ?? 'ALL') as DiscoverySourceFilter;
  }

  private resolveFilters(
    source: DiscoverySourceFilter,
    sort: StudioFeedSort,
  ): { source: DiscoverySourceFilter; sort: StudioFeedSort } {
    const resolution = resolveDiscoverySelection(
      this.capabilities,
      'STUDIOS',
      { source: source as DiscoveryCapabilitySource, sort },
      { source: 'ALL', sort: StudiosPageComponent.DEFAULT_SORT },
      this.sortOptions,
    );
    const effective = {
      source: resolution.source as DiscoverySourceFilter,
      sort: resolution.sort as StudioFeedSort,
    };
    this.selectionNotice.set(
      resolution.unavailable
        ? {
            message:
              resolution.reason ??
              'No configured source supports this studio list. Enable a source in Settings.',
            actionLabel: null,
            actionQueryParams: null,
          }
        : discoverySelectionNotice(
            resolution,
            (entry) => this.sourceLabel(entry as DiscoverySourceFilter),
            (entry) => this.sortLabel(entry as StudioFeedSort),
            {
              source: effective.source === 'ALL' ? null : effective.source,
              sort: effective.sort === StudiosPageComponent.DEFAULT_SORT ? null : effective.sort,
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
      this.selectedSort() === StudiosPageComponent.DEFAULT_SORT &&
      this.selectedDirection() !== StudiosPageComponent.DEFAULT_DIRECTION
    ) {
      this.onDirectionChanged(StudiosPageComponent.DEFAULT_DIRECTION);
      return;
    }
    this.onSortChanged(StudiosPageComponent.DEFAULT_SORT);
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

  protected clearSortFilter(trigger?: HTMLButtonElement): void {
    this.focusAfterChipRemoval(trigger);
    this.removeSortFilter();
  }

  protected clearFavoritesFilter(trigger?: HTMLButtonElement): void {
    this.focusAfterChipRemoval(trigger);
    this.removeFavoritesFilter();
  }

  protected onSourceChanged(value: string): void {
    const source = readSourceFilter(value);
    const requested = { source: source, sort: this.selectedSort() };
    const effective = this.resolveFilters(requested.source, requested.sort);
    if (
      source === this.selectedSource() &&
      effective.source === this.selectedSource() &&
      effective.sort === this.selectedSort()
    ) {
      return;
    }
    this.selectedSource.set(effective.source);
    this.selectedSort.set(effective.sort);
    this.syncUrlWithCurrentFilters(false, this.capabilities ? requested : effective);
    this.resetFeedAndReload();
  }

  ngOnInit(): void {
    this.setupNameFilterDebounce();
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
    this.queryParamSubscription?.unsubscribe();
  }

  protected hasItems(): boolean {
    return this.items().length > 0;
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

  protected onSortChanged(nextValue: string): void {
    if (!StudiosPageComponent.SORT_OPTIONS.some((option) => option.value === nextValue)) {
      return;
    }
    const sort = nextValue as StudioFeedSort;
    const effective = this.resolveFilters(this.selectedSource(), sort);
    if (effective.source === this.selectedSource() && effective.sort === this.selectedSort()) {
      return;
    }

    this.selectedSource.set(effective.source);
    this.selectedSort.set(effective.sort);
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

  protected hasActiveFilters(): boolean {
    return (
      this.nameFilter().trim().length > 0 ||
      this.selectedSort() !== StudiosPageComponent.DEFAULT_SORT ||
      this.selectedDirection() !== StudiosPageComponent.DEFAULT_DIRECTION ||
      this.favoritesOnly() ||
      this.selectedSource() !== this.defaultSourceValue()
    );
  }

  protected resetFilters(): void {
    if (!this.hasActiveFilters()) return;
    const effective = this.resolveFilters('ALL', StudiosPageComponent.DEFAULT_SORT);
    this.nameFilter.set('');
    this.selectedSource.set(effective.source);
    this.selectedSort.set(effective.sort);
    this.selectedDirection.set(StudiosPageComponent.DEFAULT_DIRECTION);
    this.resetSecondaryFilters();
    this.syncUrlWithCurrentFilters(false);
    this.resetFeedAndReload();
  }

  /** Clear the favourites refinement; the name, source and order stay. */
  protected clearRefinements(): void {
    if (!this.hasActiveRefinements()) return;
    this.resetSecondaryFilters();
    this.syncUrlWithCurrentFilters(false);
    this.resetFeedAndReload();
  }

  private resetSecondaryFilters(): void {
    this.favoritesOnly.set(false);
  }

  protected studioInitial(name: string): string {
    const trimmed = name.trim();
    return trimmed.length > 0 ? trimmed[0]!.toUpperCase() : '?';
  }

  protected onStudioFavoriteChange(change: StudioFavoriteChange): void {
    const { studioId, isFavorite, isNetworkFavorite } = change;
    const previous = this.items().find((item) => item.id === studioId);
    if (this.favoritesOnly() && previous?.isFavorite && !isFavorite) {
      this.resetFeedAndReload();
      return;
    }
    this.items.update((current) =>
      current.map((item) =>
        item.id === studioId ? { ...item, isFavorite, isNetworkFavorite } : item,
      ),
    );
  }

  protected childStudiosPreview(item: StudioFeedItem): string[] {
    return item.childStudios.slice(0, 3).map((child) => child.name);
  }

  protected childStudiosOverflowCount(item: StudioFeedItem): number {
    const overflow = item.childStudios.length - 3;
    return overflow > 0 ? overflow : 0;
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
      .getStudiosFeed(nextPage, StudiosPageComponent.PAGE_SIZE, {
        name: this.normalizedNameFilter(),
        sort: this.selectedSort(),
        direction: this.selectedDirection(),
        favoritesOnly: this.favoritesFilterAvailable() ? this.favoritesOnly() : false,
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
              ? 'Failed to load studios feed from the API.'
              : 'Failed to load more studios.',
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

  private setupUrlStateSync(): void {
    this.queryParamSubscription = this.route.queryParamMap.subscribe((queryParamMap) => {
      const urlState = this.readUrlState(queryParamMap);
      const changed = this.applyUrlState(urlState);
      if (!this.hasHydratedFromUrl || changed) {
        const isInitialHydration = !this.hasHydratedFromUrl;
        this.hasHydratedFromUrl = true;
        if (isInitialHydration && this.restoreSavedFeed()) {
          return;
        }
        this.resetFeedAndReload();
        return;
      }

      this.hasHydratedFromUrl = true;
    });
  }

  private readUrlState(queryParamMap: import('@angular/router').ParamMap): {
    name: string;
    source: DiscoverySourceFilter;
    sort: StudioFeedSort;
    direction: SortDirection;
    favoritesOnly: boolean;
  } {
    const name = (queryParamMap.get('q') ?? '').trim();

    const sortParam = queryParamMap.get('sort');
    const sort: StudioFeedSort =
      sortParam === 'NAME' || sortParam === 'CREATED_AT' || sortParam === 'UPDATED_AT'
        ? sortParam
        : StudiosPageComponent.DEFAULT_SORT;
    const directionParam = queryParamMap.get('dir');
    const direction: SortDirection =
      directionParam === 'ASC' || directionParam === 'DESC'
        ? directionParam
        : StudiosPageComponent.DEFAULT_DIRECTION;

    const favoritesOnlyParam = queryParamMap.get('fav');
    const favoritesOnly = favoritesOnlyParam === '1' || favoritesOnlyParam === 'true';

    return {
      name,
      source: readSourceFilter(queryParamMap.get('source')),
      sort,
      direction,
      favoritesOnly,
    };
  }

  private applyUrlState(state: {
    name: string;
    source: DiscoverySourceFilter;
    sort: StudioFeedSort;
    direction: SortDirection;
    favoritesOnly: boolean;
  }): boolean {
    const effective = this.resolveFilters(state.source, state.sort);
    const changed =
      this.selectedSource() !== effective.source ||
      this.nameFilter() !== state.name ||
      this.selectedSort() !== effective.sort ||
      this.selectedDirection() !== state.direction ||
      this.favoritesOnly() !== state.favoritesOnly;

    if (!changed) {
      return false;
    }

    this.nameFilter.set(state.name);
    this.selectedSource.set(effective.source);
    this.selectedSort.set(effective.sort);
    this.selectedDirection.set(state.direction);
    this.favoritesOnly.set(state.favoritesOnly);
    return true;
  }

  private syncUrlWithCurrentFilters(
    replaceUrl: boolean,
    selection: { source: DiscoverySourceFilter; sort: StudioFeedSort } = {
      source: this.selectedSource(),
      sort: this.selectedSort(),
    },
  ): void {
    const normalizedName = this.nameFilter().trim();
    const next = {
      source: selection.source === 'ALL' ? null : selection.source,
      q: normalizedName.length > 0 ? normalizedName : null,
      sort: selection.sort === StudiosPageComponent.DEFAULT_SORT ? null : selection.sort,
      dir:
        this.selectedDirection() === StudiosPageComponent.DEFAULT_DIRECTION
          ? null
          : this.selectedDirection(),
      fav: this.favoritesOnly() ? '1' : null,
    };

    const current = this.route.snapshot.queryParamMap;
    if (
      (current.get('source') ?? null) === next.source &&
      (current.get('q') ?? null) === next.q &&
      (current.get('sort') ?? null) === next.sort &&
      (current.get('dir') ?? null) === next.dir &&
      (current.get('fav') ?? null) === next.fav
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
    if (!saved) {
      return false;
    }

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
        debounceTime(StudiosPageComponent.NAME_FILTER_DEBOUNCE_MS),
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
          this.host.nativeElement.querySelector<HTMLElement>('#studios-query')
        )?.focus();
      },
      { injector: this.injector },
    );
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
}
