import { integrationLabel } from '../../core/api/integrations.types';
import {
  DISCOVERY_SOURCES,
  readSourceFilter,
  type DiscoverySourceFilter,
} from '../../core/api/discovery-source';
import { studioOptionsForGroup } from '../../shared/studio-options';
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
  takeUntil,
} from 'rxjs';
import { Message } from 'primeng/message';
import { MultiSelect } from 'primeng/multiselect';
import { ProgressSpinner } from 'primeng/progressspinner';
import { Select } from 'primeng/select';
import { LibraryService } from '../../core/api/library.service';
import { RuntimeHealthService } from '../../core/api/runtime-health.service';
import { SetupStatusStore } from '../../core/api/setup-status.store';
import {
  LibrarySceneItem,
  LibrarySceneSort,
  LibrarySortDirection,
  LibraryStudioOption,
  LibraryTagMatchMode,
  LibraryTagOption,
} from '../../core/api/library.types';
import { SceneCardBadge, SceneCardComponent } from '../../shared/scene-card/scene-card.component';
import { SceneCardShellLink } from '../../shared/scene-card/scene-card-shell.component';
import {
  buildReadinessPageAlert,
  firstUseEmptyStateCopy,
  initialIndexingGuidance,
} from '../../shared/readiness/first-run-readiness.utils';
import { FeedState, injectFeedStateMemory } from '../../core/navigation/feed-state-memory';

interface MultiSelectOption {
  label: string;
  value: string;
}

interface SelectedChip {
  id: string;
  label: string;
}

interface LibraryPageAlert {
  title: string;
  message: string;
}

/** Loaded rows split by one explicit field: the active catalog scene link. */
interface LibraryResultGroup {
  id: 'linked' | 'unlinked';
  heading: string;
  meta: string;
  sources: string;
  note: string;
  items: LibrarySceneItem[];
}

type LibraryPageFeedState = FeedState<LibrarySceneItem> & {
  latestSyncAt: string | null;
};

/** Width below which the secondary library filters collapse behind a toggle. */
const COMPACT_FILTERS_QUERY = '(max-width: 900px)';
const SOURCE_SEPARATOR = ' · ';

@Component({
  selector: 'app-library-page',
  imports: [
    RouterLink,
    FormsModule,
    Message,
    ProgressSpinner,
    Select,
    MultiSelect,
    SceneCardComponent,
  ],
  templateUrl: './library-page.component.html',
  styleUrl: './library-page.component.scss',
})
export class LibraryPageComponent implements OnInit, AfterViewInit, OnDestroy {
  private static readonly PAGE_SIZE = 24;
  private static readonly SEARCH_DEBOUNCE_MS = 250;
  private static readonly DEFAULT_SORT: LibrarySceneSort = 'RELEASE_DATE';
  private static readonly DEFAULT_DIRECTION: LibrarySortDirection = 'DESC';
  private static readonly DEFAULT_TAG_MODE: LibraryTagMatchMode = 'OR';
  private static readonly DATE_TIME_FORMATTER = new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
  protected static readonly SORT_OPTIONS: Array<{
    value: LibrarySceneSort;
    label: string;
  }> = [
    { value: 'RELEASE_DATE', label: 'Release Date' },
    { value: 'UPDATED_AT', label: 'Recently Updated' },
    { value: 'CREATED_AT', label: 'Recently Added' },
    { value: 'TITLE', label: 'Title' },
  ];
  private static readonly COMPACT_SORT_OPTIONS: Array<{
    value: LibrarySceneSort;
    label: string;
  }> = [
    { value: 'RELEASE_DATE', label: 'Release' },
    { value: 'UPDATED_AT', label: 'Updated' },
    { value: 'CREATED_AT', label: 'Added' },
    { value: 'TITLE', label: 'Title' },
  ];
  protected static readonly TAG_MATCH_OPTIONS: Array<{
    value: LibraryTagMatchMode;
    label: string;
  }> = [
    { value: 'OR', label: 'OR (Any)' },
    { value: 'AND', label: 'AND (All)' },
  ];
  private static readonly LOCAL_CARD_BADGES: readonly SceneCardBadge[] = [{ label: 'Local' }];

  private readonly libraryService = inject(LibraryService);
  private readonly runtimeHealthService = inject(RuntimeHealthService);
  private readonly setupStatusStore = inject(SetupStatusStore);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly destroyRef = inject(DestroyRef);
  private readonly host = inject(ElementRef) as ElementRef<HTMLElement>;
  private readonly injector = inject(Injector);
  private readonly pagination = new FeedPaginationPolicy();
  private readonly feedReset = new Subject<void>();
  private readonly feedMemory = injectFeedStateMemory<LibraryPageFeedState>(() => ({
    items: this.items(),
    page: this.page(),
    total: this.total(),
    hasMore: this.hasMore(),
    latestSyncAt: this.latestSyncAt(),
  }));
  private readonly queryTerms = new Subject<string>();
  private readonly studioSearchTerms = new Subject<string>();
  private readonly tagSearchTerms = new Subject<string>();
  private querySubscription: Subscription | null = null;
  private studioSearchSubscription: Subscription | null = null;
  private tagSearchSubscription: Subscription | null = null;
  private queryParamSubscription: Subscription | null = null;
  private observer: IntersectionObserver | null = null;
  private sentinelElement: HTMLDivElement | null = null;
  private sentinelIntersecting = false;
  private feedVersion = 0;
  private hasHydratedFromUrl = false;
  /** Last query value that already triggered a feed reload (null = unknown). */
  private lastQueryReload: string | null = null;
  private destroyed = false;
  private filtersQuery: MediaQueryList | null = null;
  private filtersQueryListener: ((event: MediaQueryListEvent) => void) | null = null;

  @ViewChild('favoritesToggle') private favoritesToggleRef?: ElementRef<HTMLButtonElement>;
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
  protected readonly latestSyncAt = signal<string | null>(null);
  protected readonly items = signal<LibrarySceneItem[]>([]);
  protected readonly queryTerm = signal('');
  protected readonly selectedSort = signal<LibrarySceneSort>(LibraryPageComponent.DEFAULT_SORT);
  protected readonly selectedDirection = signal<LibrarySortDirection>(
    LibraryPageComponent.DEFAULT_DIRECTION,
  );
  protected readonly favoritePerformersOnly = signal(false);
  protected readonly favoriteStudiosOnly = signal(false);
  protected readonly favoriteTagsOnly = signal(false);
  protected readonly selectedTagMode = signal<LibraryTagMatchMode>(
    LibraryPageComponent.DEFAULT_TAG_MODE,
  );
  protected readonly tagSearchTerm = signal('');
  protected readonly selectedTags = signal<LibraryTagOption[]>([]);
  protected readonly selectedTagIdsModel = signal<string[]>([]);
  protected readonly tagOptions = signal<LibraryTagOption[]>([]);
  protected readonly tagSelectOptions = signal<MultiSelectOption[]>([]);
  protected readonly tagSearchLoading = signal(false);
  protected readonly tagSearchError = signal<string | null>(null);
  protected readonly studioSearchTerm = signal('');
  protected readonly selectedStudios = signal<SelectedChip[]>([]);
  protected readonly studioSelectedIdsModel = signal<string[]>([]);
  protected readonly studioOptions = signal<LibraryStudioOption[]>([]);
  protected readonly studioSelectOptions = signal<MultiSelectOption[]>([]);
  protected readonly studioSearchLoading = signal(false);
  protected readonly studioSearchError = signal<string | null>(null);
  protected librarySourceBadges(item: LibrarySceneItem): SceneCardBadge[] {
    return (item.sources ?? [])
      .filter((source) => source !== 'STASH')
      .map((source) => ({ label: integrationLabel(source) }));
  }

  private hasCatalogLink(item: LibrarySceneItem): boolean {
    return (item.activeCatalogSceneId?.trim().length ?? 0) > 0;
  }

  private groupCountLabel(count: number): string {
    const noun = count === 1 ? 'scene' : 'scenes';
    return `${count.toLocaleString()} ${noun}${this.hasMore() ? ' loaded' : ''}`;
  }

  private groupLinkCopy(linked: boolean): string {
    const activeCatalog = this.activeCatalogLabel();
    if (!activeCatalog) {
      return linked ? 'Linked to the active catalog' : 'No active catalog link';
    }

    return linked ? `Linked to ${activeCatalog}` : `No ${activeCatalog} link`;
  }

  private groupSourceSummary(items: readonly LibrarySceneItem[]): string {
    const labels: string[] = [];
    for (const item of items) {
      for (const source of item.sources ?? []) {
        if (source === 'STASH') {
          continue;
        }

        const label = integrationLabel(source);
        if (!labels.includes(label)) {
          labels.push(label);
        }
      }
    }

    return labels.length > 0 ? `Sources: ${labels.join(SOURCE_SEPARATOR)}` : '';
  }

  protected readonly sortOptions = LibraryPageComponent.SORT_OPTIONS;
  protected readonly tagMatchOptions = LibraryPageComponent.TAG_MATCH_OPTIONS;
  protected readonly localCardBadges = LibraryPageComponent.LOCAL_CARD_BADGES;
  protected readonly pageAlert = computed<LibraryPageAlert | null>(() => {
    const alert = buildReadinessPageAlert(
      'library',
      this.setupStatusStore.status(),
      this.runtimeHealthService.status(),
    );
    if (!alert) {
      return null;
    }

    const freshnessHint =
      alert.eyebrow === 'Runtime Outage'
        ? this.latestSyncAt()
          ? ` Currently showing projected library data synced through ${this.formatDateTime(this.latestSyncAt())}.`
          : ' Current library sync freshness is unknown.'
        : '';

    return {
      title: alert.title,
      message: `${alert.message}${freshnessHint}`,
    };
  });

  protected readonly selectedSource = signal<DiscoverySourceFilter>('ALL');
  protected readonly sourceOptions = [
    { label: 'All Sources', value: 'ALL' },
    ...DISCOVERY_SOURCES.map((value) => ({ label: integrationLabel(value), value })),
  ];

  protected readonly compactViewport = signal(false);
  protected readonly filtersOpen = signal(false);
  protected readonly favoritesOpen = signal(false);
  protected readonly favoriteCategoryCount = computed(
    () =>
      Number(this.favoritePerformersOnly()) +
      Number(this.favoriteStudiosOnly()) +
      Number(this.favoriteTagsOnly()),
  );
  /**
   * PrimeNG appends the studio/tag multiselect overlays to <body>. A bounded
   * width keeps a long option name inside the viewport at 320px, while the
   * unique panel class lets the Library scope the wrapping option label.
   */
  protected readonly libraryOverlayPanelStyle = {
    width: '22rem',
    maxWidth: 'calc(100vw - 2rem)',
  };
  private readonly activeCatalogProvider = computed(
    () => this.setupStatusStore.status()?.catalogProvider ?? null,
  );
  private readonly activeCatalogLabel = computed(() => {
    const provider = this.activeCatalogProvider();
    return provider ? integrationLabel(provider) : null;
  });
  protected readonly linkedItems = computed(() =>
    this.items().filter((item) => this.hasCatalogLink(item)),
  );
  protected readonly unlinkedItems = computed(() =>
    this.items().filter((item) => !this.hasCatalogLink(item)),
  );
  /**
   * Groups render in a fixed Linked-then-Unlinked order while the rows inside
   * each group keep the feed's order. Membership only reads the explicit
   * `activeCatalogSceneId` link: no title, studio or performer matching.
   */
  protected readonly resultGroups = computed<LibraryResultGroup[]>(() => {
    const groups: LibraryResultGroup[] = [];
    const linked = this.linkedItems();
    if (linked.length > 0) {
      groups.push({
        id: 'linked',
        heading: 'Linked catalog',
        meta: `${this.groupCountLabel(linked.length)} · ${this.groupLinkCopy(true)}`,
        sources: this.groupSourceSummary(linked),
        note: 'Catalog scenes open in Portal. Each card keeps a separate Stash link.',
        items: linked,
      });
    }

    const unlinked = this.unlinkedItems();
    if (unlinked.length > 0) {
      groups.push({
        id: 'unlinked',
        heading: 'Unlinked',
        meta: `${this.groupCountLabel(unlinked.length)} · ${this.groupLinkCopy(false)}`,
        sources: this.groupSourceSummary(unlinked),
        note: 'Local Stash scenes without an active catalog link. They open in Stash and are never linked from metadata.',
        items: unlinked,
      });
    }

    return groups;
  });

  protected toggleSecondaryFilters(): void {
    this.filtersOpen.update((open) => !open);
  }

  protected closeSecondaryFilters(): void {
    if (!this.filtersOpen()) {
      return;
    }

    this.filtersOpen.set(false);
    this.filtersToggleRef?.nativeElement.focus();
  }

  protected secondaryFiltersHidden(): boolean {
    return !this.filtersOpen();
  }

  protected toggleFavoritesPanel(): void {
    this.favoritesOpen.update((open) => !open);
  }

  protected closeFavoritesPanel(): void {
    if (!this.favoritesOpen()) {
      return;
    }

    this.favoritesOpen.set(false);
    this.favoritesToggleRef?.nativeElement.focus();
  }

  protected favoritesSummary(): string {
    const count = this.favoriteCategoryCount();
    return count === 0 ? 'Any favorites' : `${count} selected`;
  }

  /** Compact labels keep the sort select readable beside the direction toggle. */
  protected sortOptionsForViewport(): Array<{ value: LibrarySceneSort; label: string }> {
    return this.compactViewport() ? LibraryPageComponent.COMPACT_SORT_OPTIONS : this.sortOptions;
  }

  protected onSourceChanged(value: string): void {
    const source = readSourceFilter(value);
    if (source === this.selectedSource()) return;
    this.selectedSource.set(source);
    this.syncUrlWithCurrentFilters(false);
    this.resetFeedAndReload();
  }

  ngOnInit(): void {
    this.runtimeHealthService.ensureStarted();
    this.setupViewportTracking();
    this.setupQuerySearch();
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
    if (this.filtersQuery && this.filtersQueryListener) {
      this.filtersQuery.removeEventListener?.('change', this.filtersQueryListener);
    }
    this.filtersQuery = null;
    this.filtersQueryListener = null;
    if (this.observer && this.sentinelElement) {
      this.observer.unobserve(this.sentinelElement);
    }
    this.observer?.disconnect();
    this.querySubscription?.unsubscribe();
    this.studioSearchSubscription?.unsubscribe();
    this.tagSearchSubscription?.unsubscribe();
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

  protected onQueryChanged(nextValue: string): void {
    const normalized = nextValue.trimStart();
    if (this.queryTerm() === normalized) {
      return;
    }

    this.queryTerm.set(normalized);
    this.syncUrlWithCurrentFilters(false);
    this.queryTerms.next(normalized);
  }

  protected onSortChanged(nextValue: string): void {
    if (
      nextValue !== 'UPDATED_AT' &&
      nextValue !== 'CREATED_AT' &&
      nextValue !== 'RELEASE_DATE' &&
      nextValue !== 'TITLE'
    ) {
      return;
    }

    if (this.selectedSort() === nextValue) {
      return;
    }

    this.selectedSort.set(nextValue);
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

  protected hasActiveFilters(): boolean {
    return (
      this.queryTerm().trim().length > 0 ||
      this.selectedSort() !== LibraryPageComponent.DEFAULT_SORT ||
      this.selectedDirection() !== LibraryPageComponent.DEFAULT_DIRECTION ||
      this.favoritePerformersOnly() ||
      this.favoriteStudiosOnly() ||
      this.favoriteTagsOnly() ||
      this.selectedSource() !== 'ALL' ||
      this.selectedTagMode() !== LibraryPageComponent.DEFAULT_TAG_MODE ||
      this.selectedTags().length > 0 ||
      this.selectedStudios().length > 0
    );
  }

  protected hasNarrowingFilters(): boolean {
    return this.activeFilterCount() > 0;
  }

  protected hasActiveRefinements(): boolean {
    return (
      this.favoritePerformersOnly() ||
      this.favoriteStudiosOnly() ||
      this.favoriteTagsOnly() ||
      this.selectedTagMode() !== LibraryPageComponent.DEFAULT_TAG_MODE ||
      this.selectedTags().length > 0 ||
      this.selectedStudios().length > 0
    );
  }

  protected resetFilters(): void {
    if (!this.hasActiveFilters()) {
      return;
    }

    this.queryTerm.set('');
    this.selectedSort.set(LibraryPageComponent.DEFAULT_SORT);
    this.selectedDirection.set(LibraryPageComponent.DEFAULT_DIRECTION);
    this.selectedSource.set('ALL');
    this.resetSecondaryFilters();
    this.queryTerms.next('');
    this.syncUrlWithCurrentFilters(false);
    this.resetFeedAndReload();
  }

  /** Clear only the secondary filters; the query, source and order stay. */
  protected clearRefinements(): void {
    if (!this.hasActiveRefinements()) {
      return;
    }

    this.resetSecondaryFilters();
    this.syncUrlWithCurrentFilters(false);
    this.resetFeedAndReload();
  }

  private resetSecondaryFilters(): void {
    this.favoritePerformersOnly.set(false);
    this.favoriteStudiosOnly.set(false);
    this.favoriteTagsOnly.set(false);
    this.selectedTagMode.set(LibraryPageComponent.DEFAULT_TAG_MODE);
    this.selectedTags.set([]);
    this.selectedTagIdsModel.set([]);
    this.tagSearchTerm.set('');
    this.tagOptions.set([]);
    this.tagSelectOptions.set([]);
    this.tagSearchError.set(null);
    this.selectedStudios.set([]);
    this.studioSelectedIdsModel.set([]);
    this.studioSearchTerm.set('');
    this.studioOptions.set([]);
    this.studioSelectOptions.set([]);
    this.studioSearchError.set(null);
    this.tagSearchTerms.next('');
    this.studioSearchTerms.next('');
  }

  protected activeFilterCount(): number {
    return (
      (this.queryTerm().trim().length > 0 ? 1 : 0) +
      this.selectedStudios().length +
      this.selectedTags().length +
      (this.favoritePerformersOnly() ? 1 : 0) +
      (this.favoriteStudiosOnly() ? 1 : 0) +
      (this.favoriteTagsOnly() ? 1 : 0)
    );
  }

  /** Counts active hidden categories: studios and tags count once each. */
  protected secondaryFilterCount(): number {
    return Number(this.selectedStudios().length > 0) + Number(this.selectedTags().length > 0);
  }

  protected libraryStateLabel(): string {
    const total = this.total();
    const countLabel = this.hasNarrowingFilters()
      ? `${total.toLocaleString()} ${total === 1 ? 'match' : 'matches'}`
      : `${total.toLocaleString()} local scene${total === 1 ? '' : 's'}`;

    return `${countLabel} / ${this.sortSummaryShort()}`;
  }

  protected libraryControlsNote(): string {
    return 'Filters apply to indexed local scenes. Clear refinements keeps the query, source and order.';
  }

  protected emptyStateTitle(): string {
    return this.hasNarrowingFilters()
      ? 'Nothing matches the current library view'
      : firstUseEmptyStateCopy('library').title;
  }

  protected emptyStateMessage(): string {
    if (this.hasNarrowingFilters()) {
      return 'Clear or adjust the current filters to bring local scenes back into view. If you just imported something, Stash or indexing may still be catching up.';
    }

    if (this.pageAlert()) {
      return 'Library may be empty because Stash is degraded. Repair the integration, then run Sync All from Indexing & Sync if the local library still has not appeared.';
    }

    if (this.latestSyncAt()) {
      return 'Indexing has run, but Stasharr did not find local scenes for this view. Check Stash for imported scenes, then run Sync All after new imports.';
    }

    return firstUseEmptyStateCopy('library').message;
  }

  protected indexingGuidance(): string {
    return initialIndexingGuidance();
  }

  protected sortSummaryShort(): string {
    switch (this.selectedSort()) {
      case 'TITLE':
        return this.selectedDirection() === 'ASC' ? 'Title A-Z' : 'Title Z-A';
      case 'CREATED_AT':
        return this.selectedDirection() === 'ASC' ? 'Added oldest' : 'Added newest';
      case 'UPDATED_AT':
        return this.selectedDirection() === 'ASC' ? 'Updated oldest' : 'Updated newest';
      case 'RELEASE_DATE':
      default:
        return this.selectedDirection() === 'ASC' ? 'Release oldest' : 'Release newest';
    }
  }

  protected queryFilterLabel(): string {
    return `Query: ${this.queryTerm().trim()}`;
  }

  protected clearQueryFilter(trigger?: HTMLButtonElement): void {
    this.focusAfterChipRemoval(trigger);
    this.onQueryChanged('');
  }

  protected clearStudioFilter(studioId: string, trigger?: HTMLButtonElement): void {
    this.focusAfterChipRemoval(trigger);
    this.onStudioSelectionChanged(this.selectedStudioIds().filter((id) => id !== studioId));
  }

  protected clearTagFilter(tagId: string, trigger?: HTMLButtonElement): void {
    this.focusAfterChipRemoval(trigger);
    this.onTagSelectionChanged(this.selectedTagIds().filter((id) => id !== tagId));
  }

  protected clearFavoritePerformersFilter(trigger?: HTMLButtonElement): void {
    this.focusAfterChipRemoval(trigger);
    this.onFavoritePerformersOnlyChanged(false);
  }

  protected clearFavoriteStudiosFilter(trigger?: HTMLButtonElement): void {
    this.focusAfterChipRemoval(trigger);
    this.onFavoriteStudiosOnlyChanged(false);
  }

  protected clearFavoriteTagsFilter(trigger?: HTMLButtonElement): void {
    this.focusAfterChipRemoval(trigger);
    this.onFavoriteTagsOnlyChanged(false);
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

  protected onFavoritePerformersOnlyChanged(nextValue: boolean): void {
    if (this.favoritePerformersOnly() === nextValue) {
      return;
    }

    this.favoritePerformersOnly.set(nextValue);
    this.syncUrlWithCurrentFilters(false);
    this.resetFeedAndReload();
  }

  protected onFavoriteStudiosOnlyChanged(nextValue: boolean): void {
    if (this.favoriteStudiosOnly() === nextValue) {
      return;
    }

    this.favoriteStudiosOnly.set(nextValue);
    this.syncUrlWithCurrentFilters(false);
    this.resetFeedAndReload();
  }

  protected onFavoriteTagsOnlyChanged(nextValue: boolean): void {
    if (this.favoriteTagsOnly() === nextValue) {
      return;
    }

    this.favoriteTagsOnly.set(nextValue);
    this.syncUrlWithCurrentFilters(false);
    this.resetFeedAndReload();
  }

  protected studioSelectEmptyMessage(): string {
    if (this.studioSearchError()) {
      return this.studioSearchError() ?? 'Failed to load studio options.';
    }

    if (this.studioSearchTerm().trim().length === 0) {
      return 'Type to search local studios.';
    }

    return 'No matching studios.';
  }

  protected tagSelectEmptyMessage(): string {
    if (this.tagSearchError()) {
      return this.tagSearchError() ?? 'Failed to load tag options.';
    }

    if (this.tagSearchTerm().trim().length === 0) {
      return 'Type to search local tags.';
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
    const currentLabels = new Map(
      this.studioOptions()
        .flatMap(studioOptionsForGroup)
        .map((option) => [option.value, option.label]),
    );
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
      .filter((tag): tag is LibraryTagOption => Boolean(tag));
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

  protected currentRouteUrl(): string {
    return this.router.url;
  }

  protected libraryFooterLink(item: LibrarySceneItem): SceneCardShellLink | null {
    if (!this.hasCatalogLink(item)) {
      return null;
    }

    return {
      kind: 'external',
      href: item.viewUrl,
      ariaLabel: `View ${item.title} in Stash`,
    };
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
          this.host.nativeElement.querySelector<HTMLElement>('#library-query')
        )?.focus();
      },
      { injector: this.injector },
    );
  }

  private formatDateTime(value: string | null): string {
    if (!value) {
      return 'Unknown';
    }

    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) {
      return value;
    }

    return LibraryPageComponent.DATE_TIME_FORMATTER.format(parsed);
  }

  private loadNextPage(): void {
    if (this.destroyed || this.inFlight() || !this.hasMore()) {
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

    this.libraryService
      .getScenesFeed(nextPage, LibraryPageComponent.PAGE_SIZE, {
        query: this.queryTerm().trim() || undefined,
        sort: this.selectedSort(),
        direction: this.selectedDirection(),
        tagIds: this.selectedTagIds(),
        tagMode: this.selectedTagMode(),
        studioIds: this.selectedStudioIds(),
        favoritePerformersOnly: this.favoritePerformersOnly(),
        favoriteStudiosOnly: this.favoriteStudiosOnly(),
        favoriteTagsOnly: this.favoriteTagsOnly(),
        ...(this.selectedSource() !== 'ALL' ? { source: this.selectedSource() } : {}),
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
          this.page.set(merged.page);
          this.hasMore.set(merged.hasMore);
          this.latestSyncAt.set(response.latestSyncAt);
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
              ? 'Failed to load the local library feed from the API.'
              : 'Failed to load more local library scenes.',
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

  private restoreSavedFeed(): boolean {
    const saved = this.feedMemory.restore();
    if (!saved) {
      return false;
    }

    this.feedVersion += 1;
    this.pagination.reset();
    this.items.set([...saved.items]);
    this.page.set(saved.page);
    this.total.set(saved.total);
    this.hasMore.set(saved.hasMore);
    this.latestSyncAt.set(saved.latestSyncAt);
    this.loadMorePaused.set(false);
    return true;
  }

  private resetFeedAndReload(): void {
    this.lastQueryReload = this.queryTerm().trim();
    this.feedVersion += 1;
    this.pagination.reset();
    this.feedReset.next();
    this.page.set(0);
    this.total.set(0);
    this.hasMore.set(true);
    this.latestSyncAt.set(null);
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

  private selectedTagIds(): string[] {
    return this.selectedTags().map((tag) => tag.id);
  }

  private selectedStudioIds(): string[] {
    return this.selectedStudios().map((studio) => studio.id);
  }

  private setupUrlStateSync(): void {
    this.queryParamSubscription = this.route.queryParamMap.subscribe((queryParamMap) => {
      const urlState = this.readUrlState(queryParamMap);
      const changed = this.applyUrlState(urlState);
      if (!this.hasHydratedFromUrl || changed) {
        const isInitialHydration = !this.hasHydratedFromUrl;
        this.hasHydratedFromUrl = true;
        if (isInitialHydration && this.restoreSavedFeed()) {
          this.lastQueryReload = this.queryTerm().trim();
          return;
        }
        this.resetFeedAndReload();
        return;
      }

      this.hasHydratedFromUrl = true;
    });
  }

  private readUrlState(queryParamMap: import('@angular/router').ParamMap): {
    query: string;
    source: DiscoverySourceFilter;
    sort: LibrarySceneSort;
    direction: LibrarySortDirection;
    favoritePerformersOnly: boolean;
    favoriteStudiosOnly: boolean;
    favoriteTagsOnly: boolean;
    mode: LibraryTagMatchMode;
    tagIds: string[];
    tagNamesById: Map<string, string>;
    studioIds: string[];
    studioNamesById: Map<string, string>;
  } {
    const query = queryParamMap.get('query')?.trim() ?? '';
    const sortParam = queryParamMap.get('sort');
    const sort: LibrarySceneSort =
      sortParam === 'UPDATED_AT' ||
      sortParam === 'CREATED_AT' ||
      sortParam === 'RELEASE_DATE' ||
      sortParam === 'TITLE'
        ? sortParam
        : LibraryPageComponent.DEFAULT_SORT;
    const directionParam = queryParamMap.get('dir');
    const direction: LibrarySortDirection =
      directionParam === 'ASC' || directionParam === 'DESC'
        ? directionParam
        : LibraryPageComponent.DEFAULT_DIRECTION;
    const favoritePerformersOnly = ['1', 'true'].includes(
      queryParamMap.get('favoritePerformersOnly') ?? '',
    );
    const favoriteStudiosOnly = ['1', 'true'].includes(
      queryParamMap.get('favoriteStudiosOnly') ?? '',
    );
    const favoriteTagsOnly = ['1', 'true'].includes(queryParamMap.get('favoriteTagsOnly') ?? '');
    const modeParam = queryParamMap.get('mode');
    const mode: LibraryTagMatchMode =
      modeParam === 'OR' || modeParam === 'AND' ? modeParam : LibraryPageComponent.DEFAULT_TAG_MODE;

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

    return {
      query,
      source: readSourceFilter(queryParamMap.get('source')),
      sort,
      direction,
      favoritePerformersOnly,
      favoriteStudiosOnly,
      favoriteTagsOnly,
      mode,
      tagIds: this.dedupeStrings(rawTagIds),
      tagNamesById,
      studioIds: this.dedupeStrings(rawStudioIds),
      studioNamesById,
    };
  }

  private applyUrlState(state: {
    query: string;
    source: DiscoverySourceFilter;
    sort: LibrarySceneSort;
    direction: LibrarySortDirection;
    favoritePerformersOnly: boolean;
    favoriteStudiosOnly: boolean;
    favoriteTagsOnly: boolean;
    mode: LibraryTagMatchMode;
    tagIds: string[];
    tagNamesById: Map<string, string>;
    studioIds: string[];
    studioNamesById: Map<string, string>;
  }): boolean {
    const currentSelectedIds = this.selectedTagIds();
    const currentSelectedStudioIds = this.selectedStudioIds();
    const tagsChanged = !this.areStringArraysEqual(currentSelectedIds, state.tagIds);
    const studiosChanged = !this.areStringArraysEqual(currentSelectedStudioIds, state.studioIds);
    const changed =
      this.selectedSource() !== state.source ||
      this.queryTerm() !== state.query ||
      this.selectedSort() !== state.sort ||
      this.selectedDirection() !== state.direction ||
      this.favoritePerformersOnly() !== state.favoritePerformersOnly ||
      this.favoriteStudiosOnly() !== state.favoriteStudiosOnly ||
      this.favoriteTagsOnly() !== state.favoriteTagsOnly ||
      this.selectedTagMode() !== state.mode ||
      tagsChanged ||
      studiosChanged;

    if (!changed) {
      return false;
    }

    this.queryTerm.set(state.query);
    this.selectedSource.set(state.source);
    this.selectedSort.set(state.sort);
    this.selectedDirection.set(state.direction);
    this.favoritePerformersOnly.set(state.favoritePerformersOnly);
    this.favoriteStudiosOnly.set(state.favoriteStudiosOnly);
    this.favoriteTagsOnly.set(state.favoriteTagsOnly);
    this.selectedTagMode.set(state.mode);
    this.selectedTagIdsModel.set(state.tagIds);

    if (tagsChanged) {
      const previousTags = new Map(this.selectedTags().map((tag) => [tag.id, tag]));
      this.selectedTags.set(
        state.tagIds.map((id) => ({
          id,
          name: state.tagNamesById.get(id) ?? previousTags.get(id)?.name ?? id,
        })),
      );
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
      source: this.selectedSource() === 'ALL' ? null : this.selectedSource(),
      query: this.queryTerm().trim().length > 0 ? this.queryTerm().trim() : null,
      sort: this.selectedSort() === LibraryPageComponent.DEFAULT_SORT ? null : this.selectedSort(),
      dir:
        this.selectedDirection() === LibraryPageComponent.DEFAULT_DIRECTION
          ? null
          : this.selectedDirection(),
      favoritePerformersOnly: this.favoritePerformersOnly() ? '1' : null,
      favoriteStudiosOnly: this.favoriteStudiosOnly() ? '1' : null,
      favoriteTagsOnly: this.favoriteTagsOnly() ? '1' : null,
      mode:
        this.selectedTagMode() === LibraryPageComponent.DEFAULT_TAG_MODE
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
    if (
      (current.get('source') ?? null) === next.source &&
      (current.get('query') ?? null) === next.query &&
      (current.get('sort') ?? null) === next.sort &&
      (current.get('dir') ?? null) === next.dir &&
      (current.get('favoritePerformersOnly') ?? null) === next.favoritePerformersOnly &&
      (current.get('favoriteStudiosOnly') ?? null) === next.favoriteStudiosOnly &&
      (current.get('favoriteTagsOnly') ?? null) === next.favoriteTagsOnly &&
      (current.get('mode') ?? null) === next.mode &&
      (current.get('tags') ?? null) === next.tags &&
      (current.get('tagNames') ?? null) === next.tagNames &&
      (current.get('studios') ?? null) === next.studios &&
      (current.get('studioNames') ?? null) === next.studioNames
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

  private setupQuerySearch(): void {
    this.querySubscription = this.queryTerms
      .pipe(
        map((value) => value.trim()),
        debounceTime(LibraryPageComponent.SEARCH_DEBOUNCE_MS),
      )
      .subscribe((query) => {
        // Clear or Back can replace the feed between debounced keystrokes.
        if (query !== this.queryTerm().trim() || query === this.lastQueryReload) {
          return;
        }

        this.resetFeedAndReload();
      });
  }

  private setupTagSearch(): void {
    this.tagSearchSubscription = this.tagSearchTerms
      .pipe(
        map((value) => value.trim()),
        debounceTime(LibraryPageComponent.SEARCH_DEBOUNCE_MS),
        distinctUntilChanged(),
        switchMap((query) => {
          if (!query) {
            this.tagOptions.set([]);
            this.tagSelectOptions.set(this.selectedTagsToSelectOptions());
            this.tagSearchError.set(null);
            return of<LibraryTagOption[]>([]);
          }

          this.tagSearchLoading.set(true);
          this.tagSearchError.set(null);

          return this.libraryService.searchTags(query).pipe(
            catchError(() => {
              this.tagSearchError.set('Failed to load tag options.');
              return of<LibraryTagOption[]>([]);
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
        debounceTime(LibraryPageComponent.SEARCH_DEBOUNCE_MS),
        distinctUntilChanged(),
        switchMap((query) => {
          if (!query) {
            this.studioOptions.set([]);
            this.rebuildStudioSelectOptions([]);
            this.studioSearchError.set(null);
            return of<LibraryStudioOption[]>([]);
          }

          this.studioSearchLoading.set(true);
          this.studioSearchError.set(null);

          return this.libraryService.searchStudios(query).pipe(
            catchError(() => {
              this.studioSearchError.set('Failed to load studio options.');
              return of<LibraryStudioOption[]>([]);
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

  private rebuildTagSelectOptions(searchResults: LibraryTagOption[]): void {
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

  private rebuildStudioSelectOptions(options: LibraryStudioOption[]): void {
    const merged = new Map<string, MultiSelectOption>();

    for (const selected of this.selectedStudios()) {
      merged.set(selected.id, {
        label: selected.label,
        value: selected.id,
      });
    }

    for (const option of options.flatMap(studioOptionsForGroup)) {
      merged.set(option.value, option);
    }

    this.studioSelectOptions.set([...merged.values()]);
  }

  private isTagSelected(tagId: string): boolean {
    return this.selectedTags().some((tag) => tag.id === tagId);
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

  private setupViewportTracking(): void {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }

    this.filtersQuery = window.matchMedia(COMPACT_FILTERS_QUERY);
    this.compactViewport.set(this.filtersQuery.matches);
    this.filtersQueryListener = (event) => {
      this.compactViewport.set(event.matches);
    };
    this.filtersQuery.addEventListener?.('change', this.filtersQueryListener);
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
