import {
  discoveryFilterBounds,
  discoveryFilterIssues,
  discoverySortChoices,
  discoverySourceChoices,
  discoveryTrendingChoices,
  readDiscoverySurface,
  resolveDiscoverySelection,
  supportsDiscoverySort,
} from '../performers/discovery-surface';
import { Location } from '@angular/common';
import { studioOptionsForGroup } from '../../shared/studio-options';
import {
  Component,
  ElementRef,
  OnDestroy,
  OnInit,
  QueryList,
  ViewChildren,
  computed,
  inject,
  signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, NavigationEnd, Params, Router, RouterLink } from '@angular/router';
import { MultiSelect } from 'primeng/multiselect';
import { ProgressSpinner } from 'primeng/progressspinner';
import { Select } from 'primeng/select';
import {
  Subject,
  Subscription,
  catchError,
  concat,
  debounceTime,
  distinctUntilChanged,
  filter,
  finalize,
  from,
  mergeMap,
  map,
  of,
  switchMap,
  take,
} from 'rxjs';
import { DiscoverService } from '../../core/api/discover.service';
import {
  PerformerStudioOption,
  SceneFavoritesFilter,
  SceneFeedSort,
  SceneFeedTotalKind,
  SceneRequestContext,
  SceneTagMatchMode,
  SceneTagOption,
  SortDirection,
  isSceneStatusRequestable,
} from '../../core/api/discover.types';
import { HomeService } from '../../core/api/home.service';
import {
  HomeRailContentResponse,
  HomeRailConfig,
  HomeRailFormDraft,
  HomeRailItem,
  HomeRailSource,
  HomeStashSceneSort,
  HomeStashSceneRailConfig,
  HomeStashdbSceneRailConfig,
  HomeRailViewSummary,
  SaveHomeRailPayload,
} from '../../core/api/home.types';
import { RuntimeHealthService } from '../../core/api/runtime-health.service';
import { SetupStatusStore } from '../../core/api/setup-status.store';
import { SceneCardComponent } from '../../shared/scene-card/scene-card.component';
import { SceneRequestModalComponent } from '../../shared/scene-request-modal/scene-request-modal.component';
import {
  buildReadinessPageAlert,
  firstUseEmptyStateCopy,
  initialIndexingGuidance,
} from '../../shared/readiness/first-run-readiness.utils';

type HomeRailView = HomeRailConfig & {
  items: HomeRailItem[];
  error: string | null;
  seeAllLink: {
    path: '/library' | '/scenes';
    queryParams: Record<string, string>;
    clearsFilters: boolean;
  } | null;
  summary: HomeRailViewSummary;
  sourceLabel: string | null;
  notice: string | null;
  limited: boolean;
  loading: boolean;
  totalKind?: SceneFeedTotalKind;
};

interface RailLoadResult {
  id: string;
  items: HomeRailItem[];
  error: string | null;
  limited?: boolean;
  totalKind?: SceneFeedTotalKind;
}

type RailCoverage = Pick<RailLoadResult, 'limited' | 'totalKind'>;

interface MultiSelectOption {
  label: string;
  value: string;
}

interface MultiSelectGroup {
  label: string;
  items: MultiSelectOption[];
}

type RailFavoritesOption = SceneFavoritesFilter | 'NONE';

const HOME_RETURN_RAIL_PARAM = 'rail';
const HOME_RETURN_CARD_PARAM = 'card';
const HOME_RETURN_SCROLL_PARAM = 'scroll';
const HOME_RETURN_STATE_KEY = 'stasharr.homeRailReturn';
const HOME_RETURN_RESTORE_DEADLINE_MS = 4000;
const READER_NAVIGATION_KEYS = new Set([
  'Tab',
  'Enter',
  ' ',
  'Spacebar',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
]);
const OVERLAY_SAMPLE_FRACTIONS = [0.2, 0.5, 0.8] as const;

interface HomeRailReturnTarget {
  railId: string;
  cardId: string;
  scrollLeft: number | null;
  scrollTop: number | null;
}

@Component({
  selector: 'app-home-page',
  imports: [
    RouterLink,
    FormsModule,
    MultiSelect,
    ProgressSpinner,
    Select,
    SceneCardComponent,
    SceneRequestModalComponent,
  ],
  templateUrl: './home-page.component.html',
  styleUrl: './home-page.component.scss',
})
export class HomePageComponent implements OnInit, OnDestroy {
  private static readonly SEARCH_DEBOUNCE_MS = 250;
  private static readonly DEFAULT_LIMIT = 16;
  private static readonly MAX_CONCURRENT_RAIL_LOADS = 3;
  private static readonly LIMIT_MIN = 6;
  private static readonly LIMIT_MAX = 30;
  private static readonly DEFAULT_SORT: SceneFeedSort = 'DATE';
  private static readonly DEFAULT_DIRECTION: SortDirection = 'DESC';
  private static readonly DEFAULT_TAG_MODE: SceneTagMatchMode = 'OR';

  protected static readonly SORT_OPTIONS: Array<{ value: SceneFeedSort; label: string }> = [
    { value: 'DATE', label: 'Release Date' },
    { value: 'TITLE', label: 'Title' },
    { value: 'TRENDING', label: 'Trending' },
    { value: 'CREATED_AT', label: 'Created At' },
    { value: 'UPDATED_AT', label: 'Updated At' },
  ];
  protected static readonly STASH_SORT_OPTIONS: Array<{
    value: HomeStashSceneSort;
    label: string;
  }> = [
    { value: 'CREATED_AT', label: 'Recently Added' },
    { value: 'UPDATED_AT', label: 'Recently Updated' },
    { value: 'TITLE', label: 'Title' },
  ];
  protected static readonly SOURCE_OPTIONS: Array<{ value: HomeRailSource; label: string }> = [
    { value: 'STASHDB', label: 'Catalog' },
    { value: 'STASH', label: 'Stash' },
  ];
  protected static readonly DIRECTION_OPTIONS: Array<{
    value: SortDirection;
    label: string;
  }> = [
    { value: 'DESC', label: 'Newest First' },
    { value: 'ASC', label: 'Oldest First' },
  ];
  protected static readonly FAVORITES_OPTIONS: Array<{
    value: RailFavoritesOption;
    label: string;
  }> = [
    { value: 'NONE', label: 'No Favorites Filter' },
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
  private readonly homeService = inject(HomeService);
  private readonly runtimeHealthService = inject(RuntimeHealthService);
  private readonly setupStatusStore = inject(SetupStatusStore);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  protected readonly discovery = readDiscoverySurface(this.route.snapshot?.data);
  protected readonly trendingChoices = discoveryTrendingChoices(
    this.discovery.capabilities,
    'HOME',
  );
  private readonly location = inject(Location);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly tagSearchTerms = new Subject<string>();
  private readonly studioSearchTerms = new Subject<string>();
  private loadSubscription: Subscription | null = null;
  private saveSubscription: Subscription | null = null;
  private railLoadGeneration = 0;
  private tagSearchSubscription: Subscription | null = null;
  private studioSearchSubscription: Subscription | null = null;
  private railFormMutationSubscription: Subscription | null = null;
  private railDeleteSubscription: Subscription | null = null;
  private pendingRailReturn: HomeRailReturnTarget | null = null;
  private railReturnRestoreTimer: number | null = null;
  private railReturnDeadlineTimer: number | null = null;
  private railReturnRestoreDeadlineMs = HOME_RETURN_RESTORE_DEADLINE_MS;
  private railReturnRestoreAttempts = 0;
  private railReturnVerificationTimer: number | null = null;
  private railReturnIntentTracking = false;
  private restoringRailReturn = false;
  private cardActivationCaptureAttached = false;
  private returnUrlCleanupScheduled = false;
  private destroyed = false;

  @ViewChildren('railViewport')
  private railViewports?: QueryList<ElementRef<HTMLDivElement>>;

  protected readonly loading = signal(false);
  protected readonly configError = signal<string | null>(null);
  protected readonly savingRails = signal(false);
  protected readonly saveError = signal<string | null>(null);
  protected readonly railConfigs = signal<HomeRailConfig[]>([]);
  protected readonly draftRails = signal<HomeRailConfig[]>([]);
  protected readonly editorOpen = signal(false);

  protected readonly railFormOpen = signal(false);
  protected readonly editingRailId = signal<string | null>(null);
  protected readonly railFormSaving = signal(false);
  protected readonly railFormError = signal<string | null>(null);
  protected readonly deletingRailId = signal<string | null>(null);
  protected readonly deleteError = signal<string | null>(null);
  protected readonly railForm = signal<HomeRailFormDraft | null>(null);

  protected readonly tagSearchTerm = signal('');
  protected readonly tagSearchLoading = signal(false);
  protected readonly tagSearchError = signal<string | null>(null);
  protected readonly tagOptions = signal<SceneTagOption[]>([]);
  protected readonly tagSelectOptions = signal<MultiSelectOption[]>([]);
  protected readonly formTagSelectedIdsModel = signal<string[]>([]);

  protected readonly studioSearchTerm = signal('');
  protected readonly studioSearchLoading = signal(false);
  protected readonly studioSearchError = signal<string | null>(null);
  protected readonly studioOptions = signal<PerformerStudioOption[]>([]);
  protected readonly studioSelectOptions = signal<MultiSelectGroup[]>([]);
  protected readonly formStudioSelectedIdsModel = signal<string[]>([]);

  protected readonly railItemsById = signal<Record<string, HomeRailItem[]>>({});
  private readonly railCoverageById = signal<Record<string, RailCoverage>>({});
  protected readonly railErrorsById = signal<Record<string, string>>({});
  protected readonly railLoadingById = signal<Record<string, boolean>>({});
  protected readonly railScrollLeftById = signal<Record<string, number>>({});
  protected readonly requestModalOpen = signal(false);
  protected readonly requestContext = signal<SceneRequestContext | null>(null);
  protected readonly pageAlert = computed(() =>
    buildReadinessPageAlert(
      'home',
      this.setupStatusStore.status(),
      this.runtimeHealthService.status(),
    ),
  );

  protected readonly sortOptions = HomePageComponent.SORT_OPTIONS;
  protected readonly stashSortOptions = HomePageComponent.STASH_SORT_OPTIONS;
  protected readonly directionOptions = HomePageComponent.DIRECTION_OPTIONS;
  protected readonly sourceOptions = HomePageComponent.SOURCE_OPTIONS.filter((entry) =>
    this.discovery.capabilities ? this.railSource(entry.value) !== null : true,
  );
  protected readonly favoritesOptions = HomePageComponent.FAVORITES_OPTIONS;
  protected readonly tagMatchOptions = HomePageComponent.TAG_MATCH_OPTIONS;

  ngOnInit(): void {
    this.attachCardActivationCapture();
    this.consumeHomeReturnState();
    this.runtimeHealthService.ensureStarted();
    this.setupTagSearch();
    this.setupStudioSearch();
    this.loadHome();
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.detachCardActivationCapture();
    this.cancelPendingRailReturn();
    this.loadSubscription?.unsubscribe();
    this.saveSubscription?.unsubscribe();
    this.tagSearchSubscription?.unsubscribe();
    this.studioSearchSubscription?.unsubscribe();
    this.railFormMutationSubscription?.unsubscribe();
    this.railDeleteSubscription?.unsubscribe();
  }

  protected loadHome(): void {
    this.loadSubscription?.unsubscribe();
    this.saveSubscription?.unsubscribe();
    this.loading.set(true);
    this.configError.set(null);
    this.saveError.set(null);

    this.loadSubscription = this.homeService
      .getRails()
      .pipe(
        map((rails) => this.sortRails(rails)),
        switchMap((rails) => {
          this.railConfigs.set(rails);
          this.draftRails.set(this.cloneRails(rails));
          const generation = this.beginRailContent(rails);
          this.loading.set(false);
          return this.loadRailContent(rails).pipe(map((result) => ({ result, generation })));
        }),
        finalize(() => this.loading.set(false)),
      )
      .subscribe({
        next: ({ result, generation }) => this.applyRailResult(result, generation),
        complete: () => {
          // Defensive: never leave a rail spinning if an inner completed without a result.
          this.railLoadingById.set({});
          this.scheduleRailReturnRestore();
        },
        error: () => {
          this.configError.set('Unable to load Home rail configuration right now.');
          this.railConfigs.set([]);
          this.draftRails.set([]);
          this.clearRailContent();
          this.cancelPendingRailReturn();
        },
      });
  }

  protected rails(): HomeRailView[] {
    return this.railConfigs()
      .filter((rail) => rail.enabled)
      .map((rail) => {
        const scope = this.railSelection(rail.source, rail.config.sort);
        const issues = this.railFilterIssues(rail);
        const coverage = this.railCoverageById()[rail.id];
        const sourceLabel =
          scope && this.discovery.capabilities
            ? (this.discovery.capabilities.sources.find((entry) => entry.source === scope.source)
                ?.label ?? scope.source)
            : null;
        return {
          ...rail,
          items: this.railItemsById()[rail.id] ?? [],
          error: this.railErrorsById()[rail.id] ?? null,
          seeAllLink: this.buildSeeAllLink(rail, scope, issues.length > 0),
          summary: {
            ...this.summarizeRail(rail),
            sortLabel: this.sortLabelForRail(rail, scope?.sort),
          },
          sourceLabel,
          notice: scope?.adjusted
            ? (scope.reason ?? 'The configured sort is unavailable. Showing the supported sort.')
            : null,
          limited: coverage?.limited === true,
          loading: this.railLoadingById()[rail.id] === true,
          totalKind: coverage?.totalKind,
        };
      });
  }

  protected showRail(rail: HomeRailView): boolean {
    return (
      rail.loading ||
      rail.items.length > 0 ||
      rail.error !== null ||
      rail.notice !== null ||
      rail.limited
    );
  }

  protected totalLoadedScenes(): number {
    return Object.values(this.railItemsById()).reduce(
      (total, items) => total + (items?.length ?? 0),
      0,
    );
  }

  protected activeRailCount(): number {
    return this.railConfigs().filter((rail) => rail.enabled).length;
  }

  protected customRailCount(): number {
    return this.railConfigs().filter((rail) => rail.kind === 'CUSTOM').length;
  }

  protected isNoRailsEnabledState(): boolean {
    return (
      !this.loading() &&
      !this.configError() &&
      this.railConfigs().length > 0 &&
      this.railConfigs().every((rail) => !rail.enabled)
    );
  }

  protected isPageEmptyState(): boolean {
    const enabledRails = this.rails();
    if (this.loading() || this.configError() || enabledRails.length === 0) {
      return false;
    }

    return enabledRails.every((rail) => !this.showRail(rail));
  }

  protected emptyStateTitle(): string {
    return firstUseEmptyStateCopy('home').title;
  }

  protected emptyStateMessage(): string {
    if (this.pageAlert()) {
      return 'Home rails may be empty because required integrations are degraded. Repair integrations, then refresh Home to reload rail data.';
    }

    return firstUseEmptyStateCopy('home').message;
  }

  protected indexingGuidance(): string {
    return initialIndexingGuidance();
  }

  protected openEditor(): void {
    this.draftRails.set(this.cloneRails(this.railConfigs()));
    this.saveError.set(null);
    this.closeRailForm();
    this.editorOpen.set(true);
  }

  protected cancelEditor(): void {
    this.draftRails.set(this.cloneRails(this.railConfigs()));
    this.saveError.set(null);
    this.deleteError.set(null);
    this.closeRailForm();
    this.editorOpen.set(false);
  }

  protected setDraftRailEnabled(railId: string, enabled: boolean): void {
    this.draftRails.update((rails) =>
      rails.map((rail) => (rail.id === railId ? { ...rail, enabled } : rail)),
    );
  }

  protected moveDraftRail(index: number, direction: 'up' | 'down'): void {
    this.draftRails.update((rails) => {
      const targetIndex = direction === 'up' ? index - 1 : index + 1;
      if (targetIndex < 0 || targetIndex >= rails.length) {
        return rails;
      }

      const next = [...rails];
      const [movedRail] = next.splice(index, 1);
      next.splice(targetIndex, 0, movedRail);
      return next.map((rail, currentIndex) => ({
        ...rail,
        sortOrder: currentIndex,
      }));
    });
  }

  protected canMoveDraftRail(index: number, direction: 'up' | 'down'): boolean {
    return direction === 'up' ? index > 0 : index < this.draftRails().length - 1;
  }

  protected hasDraftChanges(): boolean {
    const persisted = this.railConfigs();
    const draft = this.draftRails();
    if (persisted.length !== draft.length) {
      return true;
    }

    return draft.some((rail, index) => {
      const persistedRail = persisted[index];
      if (!persistedRail) {
        return true;
      }

      return (
        rail.id !== persistedRail.id ||
        rail.enabled !== persistedRail.enabled ||
        rail.sortOrder !== persistedRail.sortOrder
      );
    });
  }

  protected canMutateCustomRails(): boolean {
    return !this.hasDraftChanges() && !this.savingRails() && !this.railFormSaving();
  }

  protected openCreateRailForm(): void {
    if (!this.canMutateCustomRails()) {
      return;
    }

    this.editingRailId.set(null);
    this.deleteError.set(null);
    this.railFormError.set(null);
    this.railForm.set(this.createEmptyRailForm());
    this.formTagSelectedIdsModel.set([]);
    this.formStudioSelectedIdsModel.set([]);
    this.tagSearchTerm.set('');
    this.studioSearchTerm.set('');
    this.rebuildRailFormTagSelectOptions([]);
    this.rebuildRailFormStudioSelectOptions([]);
    this.railFormOpen.set(true);
  }

  protected openEditRailForm(rail: HomeRailConfig): void {
    if (!rail.editable || !this.canMutateCustomRails()) {
      return;
    }

    this.editingRailId.set(rail.id);
    this.deleteError.set(null);
    this.railFormError.set(null);
    const form = this.buildFormFromRail(rail);
    this.railForm.set(form);
    this.formTagSelectedIdsModel.set(form.selectedTags.map((tag) => tag.id));
    this.formStudioSelectedIdsModel.set(form.selectedStudios.map((studio) => studio.id));
    this.tagSearchTerm.set('');
    this.studioSearchTerm.set('');
    this.rebuildRailFormTagSelectOptions([]);
    this.rebuildRailFormStudioSelectOptions([]);
    this.railFormOpen.set(true);
  }

  protected closeRailForm(): void {
    this.railFormOpen.set(false);
    this.editingRailId.set(null);
    this.railFormError.set(null);
    this.railForm.set(null);
    this.formTagSelectedIdsModel.set([]);
    this.formStudioSelectedIdsModel.set([]);
    this.tagSearchTerm.set('');
    this.studioSearchTerm.set('');
    this.tagOptions.set([]);
    this.tagSelectOptions.set([]);
    this.studioOptions.set([]);
    this.studioSelectOptions.set([]);
    this.tagSearchError.set(null);
    this.studioSearchError.set(null);
  }

  protected saveRails(): void {
    if (this.savingRails() || !this.hasDraftChanges()) {
      return;
    }

    this.saveSubscription?.unsubscribe();
    this.loadSubscription?.unsubscribe();
    this.savingRails.set(true);
    this.saveError.set(null);

    const orderedRails = this.draftRails().map((rail, index) => ({
      ...rail,
      sortOrder: index,
    }));

    this.saveSubscription = this.homeService
      .updateRails({
        rails: orderedRails.map((rail) => ({
          id: rail.id,
          enabled: rail.enabled,
        })),
      })
      .pipe(
        map((rails) => this.sortRails(rails)),
        switchMap((rails) => {
          this.railConfigs.set(rails);
          this.draftRails.set(this.cloneRails(rails));
          const generation = this.beginRailContent(rails);
          return this.loadRailContent(rails).pipe(map((result) => ({ result, generation })));
        }),
        finalize(() => this.savingRails.set(false)),
      )
      .subscribe({
        next: ({ result, generation }) => this.applyRailResult(result, generation),
        complete: () => {
          this.railLoadingById.set({});
          this.scheduleRailReturnRestore();
          this.editorOpen.set(false);
        },
        error: () => {
          this.pauseRailContentAfterFailedSave();
          this.railLoadingById.set({});
          this.saveError.set('Unable to save Home rails right now.');
        },
      });
  }

  protected saveRailForm(): void {
    const form = this.railForm();
    if (!form || this.railFormSaving()) {
      return;
    }

    const payload = this.buildRailPayload(form);
    if (!payload.title.trim()) {
      this.railFormError.set('A title is required for custom Home rails.');
      return;
    }

    this.railFormMutationSubscription?.unsubscribe();
    if (this.discovery.capabilities) {
      const source = this.railSource(form.source);
      if (
        !source ||
        !supportsDiscoverySort(this.discovery.capabilities, 'HOME', source, form.sort)
      ) {
        this.railFormError.set('Choose a supported source and sort for this rail.');
        return;
      }

      const issues = discoveryFilterIssues(
        this.railFormBounds(),
        source,
        {
          tags: form.selectedTags.map((tag) => tag.id),
          studios: form.selectedStudios.map((studio) => studio.id),
          tagMode: form.tagMode,
          favorites:
            form.source === 'STASHDB' && form.favorites !== 'NONE' ? form.favorites : undefined,
        },
        this.discovery.capabilities.primarySource,
      );
      if (issues.length) {
        this.railFormError.set(issues.join(' '));
        return;
      }
    }

    this.railFormSaving.set(true);
    this.railFormError.set(null);

    const request$ = this.editingRailId()
      ? this.homeService.updateRail(this.editingRailId() as string, payload)
      : this.homeService.createRail(payload);

    this.railFormMutationSubscription = request$
      .pipe(finalize(() => this.railFormSaving.set(false)))
      .subscribe({
        next: () => {
          this.closeRailForm();
          this.editorOpen.set(true);
          this.loadHome();
        },
        error: () => {
          this.railFormError.set('Unable to save this Home rail right now.');
        },
      });
  }

  protected deleteCustomRail(rail: HomeRailConfig): void {
    if (!rail.deletable || !this.canMutateCustomRails()) {
      return;
    }

    if (!window.confirm(`Delete the Home rail "${rail.title}"?`)) {
      return;
    }

    this.railDeleteSubscription?.unsubscribe();
    this.deletingRailId.set(rail.id);
    this.deleteError.set(null);

    this.railDeleteSubscription = this.homeService
      .deleteRail(rail.id)
      .pipe(finalize(() => this.deletingRailId.set(null)))
      .subscribe({
        next: () => {
          if (this.editingRailId() === rail.id) {
            this.closeRailForm();
          }
          this.editorOpen.set(true);
          this.loadHome();
        },
        error: () => {
          this.deleteError.set('Unable to delete this Home rail right now.');
        },
      });
  }

  protected isDeletingRail(railId: string): boolean {
    return this.deletingRailId() === railId;
  }

  protected updateRailForm<
    K extends keyof Pick<
      HomeRailFormDraft,
      | 'source'
      | 'title'
      | 'subtitle'
      | 'enabled'
      | 'sort'
      | 'direction'
      | 'titleQuery'
      | 'favorites'
      | 'tagMode'
      | 'favoritePerformersOnly'
      | 'favoriteStudiosOnly'
      | 'favoriteTagsOnly'
      | 'limit'
    >,
  >(field: K, value: HomeRailFormDraft[K]): void {
    this.railForm.update((current) => (current ? { ...current, [field]: value } : current));
  }

  protected updateRailSource(nextSource: HomeRailSource): void {
    this.railForm.update((current) => {
      if (!current) {
        return current;
      }

      if (current.source === nextSource) {
        return current;
      }

      if (nextSource === 'STASH') {
        return {
          ...current,
          source: 'STASH',
          sort: 'CREATED_AT',
          titleQuery: '',
          favorites: 'NONE',
          tagMode: HomePageComponent.DEFAULT_TAG_MODE,
          favoritePerformersOnly: false,
          favoriteStudiosOnly: false,
          favoriteTagsOnly: false,
          selectedTags: [],
          selectedStudios: [],
        };
      }

      return {
        ...current,
        source: 'STASHDB',
        sort: 'DATE',
        titleQuery: '',
        favorites: current.favorites,
        favoritePerformersOnly: false,
        favoriteStudiosOnly: false,
        favoriteTagsOnly: false,
        selectedTags: [],
        selectedStudios: [],
      };
    });
    const updatedForm = this.railForm();
    this.formTagSelectedIdsModel.set(updatedForm?.selectedTags.map((tag) => tag.id) ?? []);
    this.formStudioSelectedIdsModel.set(
      updatedForm?.selectedStudios.map((studio) => studio.id) ?? [],
    );
    this.rebuildRailFormTagSelectOptions(this.tagOptions());
    this.rebuildRailFormStudioSelectOptions(this.studioOptions());
  }

  protected onRailFormTagSelectionChanged(nextValue: string[] | null): void {
    const nextIds = this.dedupeStrings(nextValue ?? []);
    this.formTagSelectedIdsModel.set(nextIds);

    const previousTags = new Map((this.railForm()?.selectedTags ?? []).map((tag) => [tag.id, tag]));
    const currentTags = new Map(this.tagOptions().map((tag) => [tag.id, tag]));
    const nextSelected = nextIds
      .map((id) => currentTags.get(id) ?? previousTags.get(id))
      .filter((tag): tag is SceneTagOption => Boolean(tag));

    this.railForm.update((current) =>
      current
        ? {
            ...current,
            selectedTags: nextSelected,
          }
        : current,
    );
    this.rebuildRailFormTagSelectOptions(this.tagOptions());
  }

  protected onRailFormStudioSelectionChanged(nextValue: string[] | null): void {
    const nextIds = this.dedupeStrings(nextValue ?? []);
    this.formStudioSelectedIdsModel.set(nextIds);

    const previousLabels = new Map(
      (this.railForm()?.selectedStudios ?? []).map((studio) => [studio.id, studio.label]),
    );
    const currentLabels = this.studioLabelMap();
    const nextSelected = nextIds.map((id) => ({
      id,
      label: currentLabels.get(id) ?? previousLabels.get(id) ?? id,
    }));

    this.railForm.update((current) =>
      current
        ? {
            ...current,
            selectedStudios: nextSelected,
          }
        : current,
    );
    this.rebuildRailFormStudioSelectOptions(this.studioOptions());
  }

  protected onRailFormTagFilterChanged(nextValue: string | null | undefined): void {
    const nextTerm = (nextValue ?? '').trimStart();
    this.tagSearchTerm.set(nextTerm);
    this.tagSearchTerms.next(nextTerm);
  }

  protected onRailFormStudioFilterChanged(nextValue: string | null | undefined): void {
    const nextTerm = (nextValue ?? '').trimStart();
    this.studioSearchTerm.set(nextTerm);
    this.studioSearchTerms.next(nextTerm);
  }

  protected onRailFormTagPanelHide(): void {
    this.onRailFormTagFilterChanged('');
  }

  protected onRailFormStudioPanelHide(): void {
    this.onRailFormStudioFilterChanged('');
  }

  protected tagSelectEmptyMessage(): string {
    if (this.tagSearchError()) {
      return this.tagSearchError() ?? 'Failed to load tag options.';
    }

    if (this.tagSearchTerm().trim().length === 0) {
      return this.isStashForm() ? 'Type to search local tags.' : 'Type to search tags.';
    }

    return 'No matching tags.';
  }

  protected studioSelectEmptyMessage(): string {
    if (this.studioSearchError()) {
      return this.studioSearchError() ?? 'Failed to load studio options.';
    }

    if (this.studioSearchTerm().trim().length === 0) {
      return this.isStashForm()
        ? 'Type to search local studios.'
        : 'Type to search studio networks.';
    }

    return 'No matching studios.';
  }

  protected isRequestable(item: HomeRailItem): boolean {
    if (item.source === 'TPDB') {
      return false;
    }

    return item.requestable && isSceneStatusRequestable(item.status);
  }

  protected isInternalSceneRoute(item: HomeRailItem): boolean {
    return item.source === 'STASHDB' || item.source === 'FANSDB' || item.source === 'TPDB';
  }

  protected sceneRouteId(item: HomeRailItem): string | null {
    if (!this.isInternalSceneRoute(item)) {
      return null;
    }

    const id = item.id.trim();
    if (id.length === 0) {
      return null;
    }

    return item.source === 'TPDB' ? this.qualifyTpdbRouteId(id) : id;
  }

  protected sceneQueryParams(railId: string, item: HomeRailItem): Params | null {
    if (!this.isInternalSceneRoute(item)) {
      return null;
    }

    return { returnTo: this.buildHomeReturnUrl(railId, item.id) };
  }

  protected externalHref(item: HomeRailItem): string | null {
    if (this.isInternalSceneRoute(item)) {
      return null;
    }

    const href = item.viewUrl?.trim() ?? '';
    return href.length > 0 ? href : null;
  }

  protected onRailScrolled(railId: string, event: Event): void {
    const viewport = event.target as HTMLElement | null;
    const scrollLeft = Math.max(0, Math.round(viewport?.scrollLeft ?? 0));
    this.railScrollLeftById.update((current) =>
      current[railId] === scrollLeft ? current : { ...current, [railId]: scrollLeft },
    );
  }

  /**
   * One-shot departure marker for browser Back. The card query keeps the Back
   * link safe and shareable; this covers the browser history route.
   */
  protected rememberRailCardActivation(
    railId: string,
    item: HomeRailItem,
    event: MouseEvent,
  ): void {
    if (!this.isInternalSceneRoute(item)) {
      return;
    }

    if (
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey ||
      !(event.target instanceof Element) ||
      !event.target.closest('.media-link-stretch')
    ) {
      return;
    }

    const viewport = this.findRailViewport(railId);
    this.writeHomeRailHistoryState({
      railId,
      cardId: item.id,
      scrollLeft: Math.max(0, Math.round(viewport?.scrollLeft ?? 0)),
      // The public return link only carries the rail offset; this internal marker also
      // keeps the departure document offset so browser Back can restore it exactly.
      scrollTop: Math.max(0, Math.round(window.scrollY || 0)),
    });
  }

  /**
   * Reveals a focused card completely. Native focus scrolling stops as soon as any
   * part of the card is visible, which can leave the title or the focus ring cut off.
   */
  protected onRailCardFocusIn(event: FocusEvent): void {
    if (this.restoringRailReturn) {
      return;
    }

    const target = event.target;
    if (!(target instanceof Element) || !target.closest('.media-link-stretch')) {
      return;
    }

    const card = target.closest<HTMLElement>('[data-home-rail-card]');
    const viewport = card?.closest<HTMLDivElement>('.rail-viewport') ?? null;
    if (!card || !viewport) {
      return;
    }

    this.revealRailCard(viewport, card, null);
  }

  protected openRequestModal(item: SceneRequestContext): void {
    this.requestContext.set(item);
    this.requestModalOpen.set(true);
  }

  protected onRequestModalClosed(): void {
    this.requestModalOpen.set(false);
  }

  protected onRequestSubmitted(stashId: string): void {
    this.railItemsById.update((current) => {
      const next: Record<string, HomeRailItem[]> = { ...current };
      for (const [railId, items] of Object.entries(current)) {
        next[railId] = items.map((item) =>
          item.id === stashId
            ? {
                ...item,
                requestable: false,
                status: { state: 'REQUESTED' },
              }
            : item,
        );
      }
      return next;
    });
  }

  protected scrollRail(railId: string, direction: 'prev' | 'next'): void {
    const viewport = this.findRailViewport(railId);
    if (!viewport) {
      return;
    }

    const delta = Math.max(viewport.clientWidth * 0.82, 320);
    viewport.scrollBy({
      left: direction === 'next' ? delta : -delta,
      behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
        ? 'instant'
        : 'smooth',
    });
  }

  protected kindLabel(rail: HomeRailConfig): string {
    return rail.kind === 'BUILTIN' ? 'Built-in' : 'Custom';
  }

  protected sourceLabel(source: HomeRailSource): string {
    return source === 'STASH' ? 'Stash' : 'Catalog';
  }

  protected isStashRail(
    rail: HomeRailConfig,
  ): rail is Extract<HomeRailConfig, { source: 'STASH' }> {
    return rail.source === 'STASH';
  }

  protected isStashForm(): boolean {
    return this.railForm()?.source === 'STASH';
  }

  protected railFormSortOptions() {
    const options = this.isStashForm() ? this.stashSortOptions : this.sortOptions;
    const source = this.railSource(this.railForm()?.source ?? 'STASHDB');
    return source
      ? (discoverySortChoices(this.discovery.capabilities, 'HOME', source, options) ?? options)
      : [];
  }

  protected railFormBounds() {
    const form = this.railForm();
    const source = form ? this.railSource(form.source) : null;
    return form && source
      ? discoveryFilterBounds(this.discovery.capabilities, 'HOME', source, form.sort)
      : null;
  }

  protected railFormFavoritesOptions() {
    const bounds = this.railFormBounds();
    return this.favoritesOptions.filter(
      (option) => option.value === 'NONE' || (bounds?.favorites.includes(option.value) ?? true),
    );
  }

  protected railFormTagModes() {
    const bounds = this.railFormBounds();
    return this.tagMatchOptions.filter((option) => bounds?.tagModes.includes(option.value) ?? true);
  }

  private railSource(source: HomeRailSource) {
    const capabilities = this.discovery.capabilities;
    if (!capabilities) return source;
    const sources = discoverySourceChoices(capabilities, 'HOME') ?? [];
    if (source === 'STASH') {
      return sources.some((entry) => entry.value === 'STASH') ? 'STASH' : null;
    }

    return (
      capabilities.primarySource ??
      sources.find((entry) => entry.value !== 'STASH' && entry.value !== 'ALL')?.value ??
      null
    );
  }

  private railSelection(storedSource: HomeRailSource, sort: SceneFeedSort) {
    const source = this.railSource(storedSource);
    if (!source) return null;
    const scope = resolveDiscoverySelection(
      this.discovery.capabilities,
      'HOME',
      { source, sort },
      { source, sort: storedSource === 'STASH' ? 'CREATED_AT' : 'DATE' },
    );
    return scope.unavailable || scope.source !== source ? null : scope;
  }

  private railFilterIssues(rail: HomeRailConfig) {
    const scope = this.railSelection(rail.source, rail.config.sort);
    if (!scope) return [];
    return discoveryFilterIssues(
      discoveryFilterBounds(this.discovery.capabilities, 'HOME', scope.source, scope.sort),
      scope.source,
      {
        tags: rail.config.tagIds,
        studios: rail.config.studioIds,
        tagMode: rail.config.tagMode ?? 'OR',
        favorites: rail.source === 'STASHDB' ? (rail.config.favorites ?? undefined) : undefined,
      },
      this.discovery.capabilities?.primarySource,
    );
  }

  protected railFavoritesValue(rail: HomeRailConfig): string | null {
    return this.favoritesLabelForRail(rail);
  }

  protected railLocalFavoritesValue(rail: HomeRailConfig): string | null {
    return this.stashLocalFavoritesLabelForRail(rail);
  }

  protected railTagCount(rail: HomeRailConfig): number {
    return rail.config.tagIds.length;
  }

  protected railStudioCount(rail: HomeRailConfig): number {
    return rail.config.studioIds.length;
  }

  /**
   * Emits each enabled rail as soon as it settles so healthy rails paint without
   * waiting for the slowest sibling. Preflight (local validation) results are
   * emitted first without consuming a network slot; network rails stay capped.
   */
  private loadRailContent(rails: HomeRailConfig[]) {
    const localResults: RailLoadResult[] = [];
    const networkRails: HomeRailConfig[] = [];

    for (const rail of rails) {
      if (!rail.enabled) continue;
      const localResult = this.railPreflightResult(rail);
      if (localResult) {
        localResults.push(localResult);
      } else {
        networkRails.push(rail);
      }
    }

    return concat(
      from(localResults),
      from(networkRails).pipe(
        mergeMap(
          (rail) =>
            this.loadSingleRail(rail).pipe(
              catchError(() =>
                of<RailLoadResult>({
                  id: rail.id,
                  items: [],
                  error: this.railLoadErrorMessage(rail),
                }),
              ),
            ),
          HomePageComponent.MAX_CONCURRENT_RAIL_LOADS,
        ),
      ),
    );
  }

  private beginRailContent(rails: HomeRailConfig[]): number {
    this.railLoadGeneration += 1;
    const loadingById: Record<string, boolean> = {};
    for (const rail of rails) {
      if (rail.enabled) {
        loadingById[rail.id] = true;
      }
    }
    this.railItemsById.set({});
    this.railErrorsById.set({});
    this.railCoverageById.set({});
    this.railLoadingById.set(loadingById);
    return this.railLoadGeneration;
  }

  private clearRailContent(): void {
    this.railItemsById.set({});
    this.railErrorsById.set({});
    this.railCoverageById.set({});
    this.railLoadingById.set({});
  }

  /**
   * A rejected save keeps the persisted configuration, but the canceled load left
   * empty rails behind. Leave each affected rail visibly in place with an honest
   * recovery message instead of silently dropping its content or spinning forever.
   */
  private pauseRailContentAfterFailedSave(): void {
    const items = this.railItemsById();
    const next: Record<string, string> = { ...this.railErrorsById() };
    for (const rail of this.railConfigs()) {
      if (!rail.enabled || (items[rail.id]?.length ?? 0) > 0 || next[rail.id]) {
        continue;
      }
      next[rail.id] = 'Rail content paused by the failed save. Reload Home to refresh.';
    }
    this.railErrorsById.set(next);
  }

  private applyRailResult(result: RailLoadResult, generation: number): void {
    if (generation !== this.railLoadGeneration) {
      return;
    }
    this.railItemsById.update((items) => ({ ...items, [result.id]: result.items }));
    this.railErrorsById.update((errors) => {
      const next = { ...errors };
      if (result.error) {
        next[result.id] = result.error;
      } else {
        delete next[result.id];
      }
      return next;
    });
    this.railCoverageById.update((coverage) => ({
      ...coverage,
      [result.id]: { limited: result.limited, totalKind: result.totalKind },
    }));
    this.railLoadingById.update((loading) => {
      const next = { ...loading };
      delete next[result.id];
      return next;
    });
    this.scheduleRailReturnDeadline();
  }

  private railLoadErrorMessage(rail: HomeRailConfig): string {
    return `Unable to load ${rail.title.toLowerCase()} right now.`;
  }

  private railPreflightResult(rail: HomeRailConfig): RailLoadResult | null {
    const scope = this.railSelection(rail.source, rail.config.sort);
    const issues = this.railFilterIssues(rail);
    if (!scope || issues.length || (rail.source === 'STASH' && scope.adjusted)) {
      return {
        id: rail.id,
        items: [],
        error: !scope
          ? 'No configured source can load this rail.'
          : issues.length
            ? issues.join(' ')
            : 'Open the library to browse using the supported sort.',
      };
    }
    return null;
  }

  private loadSingleRail(rail: HomeRailConfig) {
    const localResult = this.railPreflightResult(rail);
    if (localResult) {
      return of(localResult);
    }
    const scope = this.railSelection(rail.source, rail.config.sort);
    if (!scope) {
      return of<RailLoadResult>({
        id: rail.id,
        items: [],
        error: 'No configured source can load this rail.',
      });
    }
    if (rail.source === 'STASH') {
      return this.homeService.getRailItems(rail.id).pipe(
        map(
          (response: HomeRailContentResponse): RailLoadResult => ({
            id: rail.id,
            items: response.items,
            error: response.message,
            limited: 'limited' in response && response.limited === true,
          }),
        ),
      );
    }

    const catalogArgs = [
      1,
      rail.config.limit,
      scope.sort,
      rail.config.direction,
      rail.config.tagIds,
      rail.config.tagIds.length ? (rail.config.tagMode ?? 'OR') : undefined,
      rail.config.favorites ?? undefined,
      rail.config.studioIds,
    ] as const;
    const feed = this.discovery.capabilities
      ? this.discoverService.getScenesFeed(...catalogArgs, undefined, undefined, scope.source)
      : this.discoverService.getScenesFeed(...catalogArgs);

    return feed.pipe(
      map(
        (response): RailLoadResult => ({
          id: rail.id,
          items: response.items.map((item) => ({ ...item, viewUrl: null })),
          error: null,
          totalKind: response.totalKind,
          limited:
            response.limited === true ||
            response.coverage?.some(
              (entry) => entry.state === 'FAILED' || entry.state === 'DEGRADED',
            ) === true,
        }),
      ),
    );
  }

  private buildSeeAllLink(
    rail: HomeRailConfig,
    scope: ReturnType<HomePageComponent['railSelection']>,
    clearFilters: boolean,
  ): HomeRailView['seeAllLink'] {
    if (!scope) return null;

    if (rail.source === 'STASHDB') {
      return {
        path: '/scenes',
        clearsFilters: clearFilters,
        queryParams: {
          ...(clearFilters
            ? { sort: scope.sort, dir: rail.config.direction }
            : this.buildDiscoverySeeAllQueryParams({ ...rail.config, sort: scope.sort })),
          ...(this.discovery.capabilities ? { source: scope.source } : {}),
        },
      };
    }

    const sort = this.stashSortOptions.find((option) => option.value === scope.sort)?.value;
    if (!sort) return null;
    return {
      path: '/library',
      clearsFilters: clearFilters,
      queryParams: clearFilters
        ? { sort, dir: rail.config.direction }
        : this.buildLibrarySeeAllQueryParams({ ...rail.config, sort }),
    };
  }

  private buildDiscoverySeeAllQueryParams(
    config: HomeStashdbSceneRailConfig,
  ): Record<string, string> {
    const params: Record<string, string> = {
      sort: config.sort,
      dir: config.direction,
    };

    if (config.favorites) {
      params['fav'] = config.favorites;
    }
    if (config.tagIds.length > 0) {
      params['tags'] = config.tagIds.join(',');
      params['tagNames'] = config.tagNames.join(',');
      params['mode'] = config.tagMode ?? 'OR';
    }
    if (config.studioIds.length > 0) {
      params['studios'] = config.studioIds.join(',');
      params['studioNames'] = config.studioNames.join(',');
    }

    return params;
  }

  private buildLibrarySeeAllQueryParams(config: HomeStashSceneRailConfig): Record<string, string> {
    const params: Record<string, string> = {
      sort: config.sort,
      dir: config.direction,
    };

    if (config.titleQuery) {
      params['query'] = config.titleQuery;
    }
    if (config.tagIds.length > 0) {
      params['tags'] = config.tagIds.join(',');
      params['tagNames'] = config.tagNames.join(',');
      params['mode'] = config.tagMode ?? 'OR';
    }
    if (config.studioIds.length > 0) {
      params['studios'] = config.studioIds.join(',');
      params['studioNames'] = config.studioNames.join(',');
    }
    if (config.favoritePerformersOnly) {
      params['favoritePerformersOnly'] = '1';
    }
    if (config.favoriteStudiosOnly) {
      params['favoriteStudiosOnly'] = '1';
    }
    if (config.favoriteTagsOnly) {
      params['favoriteTagsOnly'] = '1';
    }

    return params;
  }

  private summarizeRail(rail: HomeRailConfig): HomeRailViewSummary {
    return {
      sortLabel: this.sortLabelForRail(rail),
      favoritesLabel: this.favoritesLabelForRail(rail),
      stashLocalFavoritesLabel: this.stashLocalFavoritesLabelForRail(rail),
      titleQueryLabel: this.titleQueryLabelForRail(rail),
      tagCount: rail.config.tagIds.length,
      studioCount: rail.config.studioIds.length,
      limit: rail.config.limit,
    };
  }

  private sortRails(rails: HomeRailConfig[]): HomeRailConfig[] {
    return [...rails].sort((left, right) => left.sortOrder - right.sortOrder);
  }

  private cloneRails(rails: HomeRailConfig[]): HomeRailConfig[] {
    return rails.map((rail): HomeRailConfig => {
      switch (rail.source) {
        case 'STASHDB':
          return {
            ...rail,
            config: {
              ...rail.config,
              tagIds: [...rail.config.tagIds],
              tagNames: [...rail.config.tagNames],
              studioIds: [...rail.config.studioIds],
              studioNames: [...rail.config.studioNames],
            },
          };
        case 'STASH':
          return {
            ...rail,
            config: {
              ...rail.config,
              tagIds: [...rail.config.tagIds],
              tagNames: [...rail.config.tagNames],
              studioIds: [...rail.config.studioIds],
              studioNames: [...rail.config.studioNames],
            },
          };
      }
    });
  }

  private buildFormFromRail(rail: HomeRailConfig): HomeRailFormDraft {
    const config = rail.config;
    return {
      title: rail.title,
      subtitle: rail.subtitle ?? '',
      enabled: rail.enabled,
      source: rail.source,
      sort: config.sort,
      direction: config.direction,
      titleQuery: this.isStashConfig(config) ? (config.titleQuery ?? '') : '',
      favorites: this.isStashdbConfig(config) ? (config.favorites ?? 'NONE') : 'NONE',
      tagMode: config.tagMode ?? HomePageComponent.DEFAULT_TAG_MODE,
      favoritePerformersOnly: this.isStashConfig(config) ? config.favoritePerformersOnly : false,
      favoriteStudiosOnly: this.isStashConfig(config) ? config.favoriteStudiosOnly : false,
      favoriteTagsOnly: this.isStashConfig(config) ? config.favoriteTagsOnly : false,
      limit: config.limit,
      selectedTags: config.tagIds
        ? config.tagIds.map((id, index) => ({
            id,
            name: config.tagNames[index] ?? id,
            description: null,
            aliases: [],
          }))
        : [],
      selectedStudios: config.studioIds
        ? config.studioIds.map((id, index) => ({
            id,
            label: config.studioNames[index] ?? id,
          }))
        : [],
    };
  }

  private createEmptyRailForm(): HomeRailFormDraft {
    const source = this.sourceOptions[0]?.value ?? 'STASHDB';
    return {
      title: '',
      subtitle: '',
      enabled: true,
      source,
      sort: source === 'STASH' ? 'CREATED_AT' : HomePageComponent.DEFAULT_SORT,
      direction: HomePageComponent.DEFAULT_DIRECTION,
      titleQuery: '',
      favorites: 'NONE',
      tagMode: HomePageComponent.DEFAULT_TAG_MODE,
      favoritePerformersOnly: false,
      favoriteStudiosOnly: false,
      favoriteTagsOnly: false,
      limit: HomePageComponent.DEFAULT_LIMIT,
      selectedTags: [],
      selectedStudios: [],
    };
  }

  private buildRailPayload(form: HomeRailFormDraft): SaveHomeRailPayload {
    if (form.source === 'STASH') {
      return {
        source: 'STASH',
        title: form.title.trim(),
        subtitle: form.subtitle.trim() || null,
        enabled: form.enabled,
        config: {
          sort: form.sort as HomeStashSceneSort,
          direction: form.direction,
          titleQuery: form.titleQuery.trim() || null,
          tagIds: form.selectedTags.map((tag) => tag.id),
          tagNames: form.selectedTags.map((tag) => tag.name),
          tagMode: form.selectedTags.length > 0 ? form.tagMode : null,
          studioIds: form.selectedStudios.map((studio) => studio.id),
          studioNames: form.selectedStudios.map((studio) => studio.label),
          favoritePerformersOnly: form.favoritePerformersOnly,
          favoriteStudiosOnly: form.favoriteStudiosOnly,
          favoriteTagsOnly: form.favoriteTagsOnly,
          limit: Math.min(
            Math.max(
              Math.round(Number(form.limit) || HomePageComponent.DEFAULT_LIMIT),
              HomePageComponent.LIMIT_MIN,
            ),
            HomePageComponent.LIMIT_MAX,
          ),
        },
      };
    }

    return {
      source: 'STASHDB',
      title: form.title.trim(),
      subtitle: form.subtitle.trim() || null,
      enabled: form.enabled,
      config: {
        sort: form.sort,
        direction: form.direction,
        favorites: form.favorites === 'NONE' ? null : form.favorites,
        tagIds: form.selectedTags.map((tag) => tag.id),
        tagNames: form.selectedTags.map((tag) => tag.name),
        tagMode: form.selectedTags.length > 0 ? form.tagMode : null,
        studioIds: form.selectedStudios.map((studio) => studio.id),
        studioNames: form.selectedStudios.map((studio) => studio.label),
        limit: Math.min(
          Math.max(
            Math.round(Number(form.limit) || HomePageComponent.DEFAULT_LIMIT),
            HomePageComponent.LIMIT_MIN,
          ),
          HomePageComponent.LIMIT_MAX,
        ),
      },
    };
  }

  private setupTagSearch(): void {
    this.tagSearchSubscription = this.tagSearchTerms
      .pipe(
        map((value) => value.trim()),
        debounceTime(HomePageComponent.SEARCH_DEBOUNCE_MS),
        distinctUntilChanged(),
        switchMap((query) => {
          if (!query) {
            this.tagOptions.set([]);
            this.tagSearchError.set(null);
            this.rebuildRailFormTagSelectOptions([]);
            return of<SceneTagOption[]>([]);
          }

          this.tagSearchLoading.set(true);
          this.tagSearchError.set(null);

          return this.searchRailTags(query).pipe(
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
        this.rebuildRailFormTagSelectOptions(options);
      });
  }

  private setupStudioSearch(): void {
    this.studioSearchSubscription = this.studioSearchTerms
      .pipe(
        map((value) => value.trim()),
        debounceTime(HomePageComponent.SEARCH_DEBOUNCE_MS),
        distinctUntilChanged(),
        switchMap((query) => {
          if (!query) {
            this.studioOptions.set([]);
            this.studioSearchError.set(null);
            this.rebuildRailFormStudioSelectOptions([]);
            return of<PerformerStudioOption[]>([]);
          }

          this.studioSearchLoading.set(true);
          this.studioSearchError.set(null);

          return this.searchRailStudios(query).pipe(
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
        this.rebuildRailFormStudioSelectOptions(options);
      });
  }

  private rebuildRailFormTagSelectOptions(searchResults: SceneTagOption[]): void {
    const merged = new Map<string, MultiSelectOption>();

    for (const selected of this.railForm()?.selectedTags ?? []) {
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

  private rebuildRailFormStudioSelectOptions(options: PerformerStudioOption[]): void {
    const selectedLabels = new Map(
      (this.railForm()?.selectedStudios ?? []).map((studio) => [studio.id, studio.label]),
    );
    const grouped = options.map((network) => {
      const groupItems = studioOptionsForGroup(network).filter(
        (entry) =>
          this.railFormBounds()?.networkStudios !== false || !entry.value.startsWith('network:'),
      );

      return {
        label: network.name,
        items: groupItems,
      } satisfies MultiSelectGroup;
    });

    const seen = new Set(grouped.flatMap((group) => group.items.map((item) => item.value)));
    const selectedOnlyItems = (this.railForm()?.selectedStudios ?? [])
      .filter((studio) => !seen.has(studio.id))
      .map((studio) => ({
        label: studio.label,
        value: studio.id,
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

  private qualifyTpdbRouteId(id: string): string {
    return id.toLowerCase().startsWith('tpdb:') ? id : `tpdb:${id}`;
  }

  private buildHomeReturnUrl(railId: string, cardId: string): string {
    const queryParams: Record<string, string> = {
      [HOME_RETURN_RAIL_PARAM]: railId,
      [HOME_RETURN_CARD_PARAM]: cardId,
    };
    const scrollLeft = this.railScrollLeftById()[railId];
    if (scrollLeft !== undefined && scrollLeft > 0) {
      queryParams[HOME_RETURN_SCROLL_PARAM] = String(Math.round(scrollLeft));
    }

    return this.router.serializeUrl(this.router.createUrlTree(['/home'], { queryParams }));
  }

  /**
   * Reads the return state a Home card left behind, then makes it one-shot so a
   * later unrelated Home visit never scrolls or focuses on its own. The query
   * copy is cleaned after navigation settles; the history copy is only present
   * on the Home entry that the browser restores.
   */
  private consumeHomeReturnState(): void {
    const query = this.route.snapshot.queryParamMap;
    const railId = query.get(HOME_RETURN_RAIL_PARAM)?.trim() ?? '';
    const cardId = query.get(HOME_RETURN_CARD_PARAM)?.trim() ?? '';
    const rawScroll = query.get(HOME_RETURN_SCROLL_PARAM);
    const queryTarget: HomeRailReturnTarget | null =
      railId.length > 0 && cardId.length > 0
        ? { railId, cardId, scrollLeft: this.parseScrollOffset(rawScroll), scrollTop: null }
        : null;

    if (
      queryTarget ||
      rawScroll !== null ||
      query.has(HOME_RETURN_RAIL_PARAM) ||
      query.has(HOME_RETURN_CARD_PARAM)
    ) {
      this.scheduleReturnUrlCleanup();
    }

    const historyTarget = queryTarget ? null : this.readHomeRailHistoryState();
    this.pendingRailReturn = queryTarget ?? historyTarget;
    this.railReturnRestoreAttempts = 0;

    if (this.pendingRailReturn) {
      this.startRailReturnIntentTracking();
    } else {
      this.stopRailReturnIntentTracking();
    }

    if (queryTarget || historyTarget) {
      this.clearHomeRailHistoryState();
    }
  }

  private parseScrollOffset(rawValue: string | null): number | null {
    if (rawValue === null || rawValue.trim().length === 0) {
      return null;
    }

    const value = Number(rawValue);
    if (!Number.isFinite(value) || value < 0) {
      return null;
    }

    return Math.round(value);
  }

  private scheduleReturnUrlCleanup(): void {
    if (this.returnUrlCleanupScheduled) {
      return;
    }

    this.returnUrlCleanupScheduled = true;
    const cleanup = (): void => {
      if (this.destroyed) {
        return;
      }
      this.clearReturnQueryParams();
    };
    // The router writes its deferred URL after activation, so clean up again once
    // this navigation settles. The timeout covers environments without router events.
    this.router.events
      .pipe(
        filter((event): event is NavigationEnd => event instanceof NavigationEnd),
        take(1),
      )
      .subscribe(cleanup);
    window.setTimeout(cleanup, 0);
  }

  private clearReturnQueryParams(): void {
    const snapshot = this.route.snapshot.queryParamMap;
    const returnKeys = [HOME_RETURN_RAIL_PARAM, HOME_RETURN_CARD_PARAM, HOME_RETURN_SCROLL_PARAM];
    if (!returnKeys.some((key) => snapshot.has(key))) {
      return;
    }

    const remaining: Params = {};
    for (const key of snapshot.keys) {
      if (returnKeys.includes(key)) {
        continue;
      }
      const values = snapshot.getAll(key) ?? [];
      if (values.length === 1) {
        remaining[key] = values[0];
      } else if (values.length > 1) {
        remaining[key] = values;
      }
    }

    this.location.replaceState(
      this.router.serializeUrl(this.router.createUrlTree(['/home'], { queryParams: remaining })),
      '',
      this.historyStateWithoutReturnMarker(),
    );
  }

  private writeHomeRailHistoryState(target: HomeRailReturnTarget): void {
    const current = window.history.state;
    const next: Record<string, unknown> =
      current && typeof current === 'object' ? { ...current } : {};
    next[HOME_RETURN_STATE_KEY] = target;
    window.history.replaceState(next, '');
  }

  private readHomeRailHistoryState(): HomeRailReturnTarget | null {
    const state = window.history.state;
    if (!state || typeof state !== 'object') {
      return null;
    }

    const candidate = (state as Record<string, unknown>)[HOME_RETURN_STATE_KEY];
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
      return null;
    }

    const value = candidate as Record<string, unknown>;
    const railId = typeof value['railId'] === 'string' ? value['railId'].trim() : '';
    const cardId = typeof value['cardId'] === 'string' ? value['cardId'].trim() : '';
    if (railId.length === 0 || cardId.length === 0) {
      return null;
    }

    const rawScroll = value['scrollLeft'];
    const scrollLeft =
      typeof rawScroll === 'number' && Number.isFinite(rawScroll) && rawScroll >= 0
        ? Math.round(rawScroll)
        : null;

    const rawScrollTop = value['scrollTop'];
    const scrollTop =
      typeof rawScrollTop === 'number' && Number.isFinite(rawScrollTop) && rawScrollTop >= 0
        ? Math.round(rawScrollTop)
        : null;

    return { railId, cardId, scrollLeft, scrollTop };
  }

  private clearHomeRailHistoryState(): void {
    const current = window.history.state;
    if (
      !current ||
      typeof current !== 'object' ||
      !Object.prototype.hasOwnProperty.call(current, HOME_RETURN_STATE_KEY)
    ) {
      return;
    }

    window.history.replaceState(this.historyStateWithoutReturnMarker(), '');
  }

  private historyStateWithoutReturnMarker(): unknown {
    const current = window.history.state;
    if (!current || typeof current !== 'object') {
      return current;
    }

    const next: Record<string, unknown> = { ...(current as Record<string, unknown>) };
    delete next[HOME_RETURN_STATE_KEY];
    return next;
  }

  private scheduleRailReturnRestore(): void {
    if (!this.pendingRailReturn || this.railReturnRestoreTimer !== null) {
      return;
    }

    this.clearRailReturnDeadline();
    this.railReturnRestoreTimer = window.setTimeout(() => {
      this.railReturnRestoreTimer = null;
      if (this.destroyed) {
        return;
      }
      this.restoreRailReturn();
    }, 0);
  }

  /**
   * A return can be ready while unrelated rails are still outstanding. Never let that
   * wait run forever: restore after a bounded delay once the target card exists.
   */
  private scheduleRailReturnDeadline(): void {
    const pending = this.pendingRailReturn;
    if (this.destroyed || !pending) {
      return;
    }

    const items = this.railItemsById()[pending.railId];
    if (!items?.some((item) => item.id === pending.cardId)) {
      return;
    }

    this.armRailReturnDeadline();
  }

  private armRailReturnDeadline(): void {
    if (
      this.destroyed ||
      !this.pendingRailReturn ||
      this.railReturnRestoreTimer !== null ||
      this.railReturnDeadlineTimer !== null
    ) {
      return;
    }

    this.railReturnDeadlineTimer = window.setTimeout(() => {
      this.railReturnDeadlineTimer = null;
      if (this.destroyed) {
        return;
      }
      this.restoreRailReturn();
    }, this.railReturnRestoreDeadlineMs);
  }

  private clearRailReturnTimers(): void {
    if (this.railReturnRestoreTimer !== null) {
      window.clearTimeout(this.railReturnRestoreTimer);
      this.railReturnRestoreTimer = null;
    }
    this.clearRailReturnDeadline();
  }

  private clearRailReturnDeadline(): void {
    if (this.railReturnDeadlineTimer === null) {
      return;
    }

    window.clearTimeout(this.railReturnDeadlineTimer);
    this.railReturnDeadlineTimer = null;
  }

  /**
   * Any explicit reader intent while a return is still pending retires the restore and
   * its queued correction, so a late success or failure never steals focus or scroll.
   */
  private cancelPendingRailReturn(): void {
    this.pendingRailReturn = null;
    this.railReturnRestoreAttempts = 0;
    this.clearRailReturnTimers();
    this.cancelRailReturnVerification();
    this.stopRailReturnIntentTracking();
  }

  private startRailReturnIntentTracking(): void {
    if (this.railReturnIntentTracking || typeof document === 'undefined') {
      return;
    }

    document.addEventListener('keydown', this.onRailReturnIntentKeydown, true);
    document.addEventListener('pointerdown', this.onRailReturnIntentPointer, true);
    document.addEventListener('wheel', this.onRailReturnIntentScroll, {
      capture: true,
      passive: true,
    });
    document.addEventListener('touchstart', this.onRailReturnIntentScroll, {
      capture: true,
      passive: true,
    });
    document.addEventListener('focusin', this.onRailReturnIntentFocusIn, true);
    this.railReturnIntentTracking = true;
  }

  private stopRailReturnIntentTracking(): void {
    if (!this.railReturnIntentTracking || typeof document === 'undefined') {
      return;
    }

    document.removeEventListener('keydown', this.onRailReturnIntentKeydown, true);
    document.removeEventListener('pointerdown', this.onRailReturnIntentPointer, true);
    document.removeEventListener('wheel', this.onRailReturnIntentScroll, true);
    document.removeEventListener('touchstart', this.onRailReturnIntentScroll, true);
    document.removeEventListener('focusin', this.onRailReturnIntentFocusIn, true);
    this.railReturnIntentTracking = false;
  }

  private hasPendingRailReturnWork(): boolean {
    // The target clears before the final layout check runs.
    const checkingLayout = this.railReturnVerificationTimer !== null;
    return !this.destroyed && (this.pendingRailReturn !== null || checkingLayout);
  }

  private readonly onRailReturnIntentKeydown = (event: KeyboardEvent): void => {
    if (this.hasPendingRailReturnWork() && READER_NAVIGATION_KEYS.has(event.key)) {
      this.cancelPendingRailReturn();
    }
  };

  private readonly onRailReturnIntentPointer = (): void => {
    if (!this.hasPendingRailReturnWork()) {
      return;
    }

    this.cancelPendingRailReturn();
  };

  private readonly onRailReturnIntentScroll = (): void => {
    if (!this.hasPendingRailReturnWork()) {
      return;
    }

    this.cancelPendingRailReturn();
  };

  private readonly onRailReturnIntentFocusIn = (event: FocusEvent): void => {
    if (!this.hasPendingRailReturnWork() || this.restoringRailReturn) {
      return;
    }

    const target = event.target;
    if (!(target instanceof Element)) {
      return;
    }

    // Focus landing on the pending card means the reader already navigated there.
    this.cancelPendingRailReturn();
  };

  private restoreRailReturn(): void {
    const pending = this.pendingRailReturn;
    if (!pending) {
      return;
    }

    this.clearRailReturnDeadline();

    const rail = this.rails().find((candidate) => candidate.id === pending.railId);
    const cardIsLoaded = rail?.items.some((item) => item.id === pending.cardId) ?? false;
    if (!rail || !cardIsLoaded) {
      if (this.loading() || this.railLoadingById()[pending.railId] === true) {
        // Content is still loading for this rail, so the pending return is not obsolete.
        // Keep the wait bounded instead of dropping the restore on a reload race.
        this.armRailReturnDeadline();
        return;
      }
      this.cancelPendingRailReturn();
      return;
    }

    const viewport = this.findRailViewport(pending.railId);
    const card = viewport
      ? Array.from(viewport.querySelectorAll<HTMLElement>('[data-home-rail-card]')).find(
          (candidate) => candidate.dataset['homeRailCard'] === pending.cardId,
        )
      : null;
    if (!viewport || !card) {
      // The data is ready but the rail DOM is not. Wait for the next render rather
      // than dropping the restore on a scheduler race.
      if (!this.loading() && this.railReturnRestoreAttempts < 30) {
        this.railReturnRestoreAttempts++;
        this.scheduleRailReturnRestore();
      } else if (!this.loading()) {
        this.cancelPendingRailReturn();
      }
      return;
    }

    // Let the browser place the card the same way it does for keyboard focus, then
    // keep only the correction fixed chrome needs.
    this.alignRailCard(viewport, card, pending.scrollLeft);

    const focusTarget = card.querySelector<HTMLElement>('.media-link-stretch');
    this.restoringRailReturn = true;
    try {
      if (pending.scrollTop === null) {
        focusTarget?.focus();
      } else {
        // The marker kept the departure document offset; use it verbatim instead of
        // letting native focus centring pick a different one (mobile +99px drift).
        focusTarget?.focus({ preventScroll: true });
        this.restoreDocumentScrollTop(pending.scrollTop);
      }
    } finally {
      this.restoringRailReturn = false;
    }

    this.revealRailCard(viewport, card, null);
    this.pendingRailReturn = null;
    this.railReturnRestoreAttempts = 0;
    this.scheduleRailReturnVerification(pending.railId, card);
  }

  private restoreDocumentScrollTop(scrollTop: number): void {
    const maxScrollY = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    const nextScrollY = Math.round(Math.min(Math.max(0, scrollTop), maxScrollY));
    if (Math.abs(nextScrollY - window.scrollY) < 1) {
      return;
    }

    window.scrollTo({ top: nextScrollY, behavior: 'instant' });
  }

  /**
   * Corrects one late layout or scroll-snap pass after the restore, then stops. It
   * only acts while the card is still not fully visible, so it never steals a later
   * scroll or focus from the reader.
   */
  private scheduleRailReturnVerification(railId: string, card: HTMLElement): void {
    this.cancelRailReturnVerification();
    this.startRailReturnIntentTracking();
    this.railReturnVerificationTimer = window.setTimeout(() => {
      this.railReturnVerificationTimer = null;
      const viewport = this.findRailViewport(railId);
      if (!this.destroyed && viewport && card.isConnected) {
        this.revealRailCard(viewport, card, null);
      }
      this.stopRailReturnIntentTracking();
    }, 0);
  }

  private cancelRailReturnVerification(): void {
    if (this.railReturnVerificationTimer === null) {
      return;
    }

    window.clearTimeout(this.railReturnVerificationTimer);
    this.railReturnVerificationTimer = null;
  }

  /**
   * Puts a card fully inside its rail and inside the part of the viewport that fixed
   * chrome such as the phone bottom navigation does not cover. The saved offset is
   * kept only when the whole card is already visible.
   */
  private revealRailCard(
    viewport: HTMLDivElement,
    card: HTMLElement,
    preferredScrollLeft: number | null,
  ): void {
    this.alignRailCard(viewport, card, preferredScrollLeft);
    this.revealCardVertically(card);
  }

  private alignRailCard(
    viewport: HTMLDivElement,
    card: HTMLElement,
    preferredScrollLeft: number | null,
  ): void {
    const maxScroll = Math.max(0, viewport.scrollWidth - viewport.clientWidth);
    if (preferredScrollLeft !== null) {
      const saved = Math.max(0, preferredScrollLeft);
      viewport.scrollLeft = maxScroll > 0 ? Math.min(saved, maxScroll) : saved;
    }

    if (!this.isRailCardFullyVisible(viewport, card)) {
      viewport.scrollLeft = this.centeredRailCardScrollLeft(viewport, card, maxScroll);
    }
  }

  private isRailCardFullyVisible(viewport: HTMLElement, card: HTMLElement): boolean {
    const rail = viewport.getBoundingClientRect();
    const target = card.getBoundingClientRect();
    if (rail.width <= 0 || target.width <= 0) {
      return true;
    }

    return target.left >= rail.left - 1 && target.right <= rail.right + 1;
  }

  private centeredRailCardScrollLeft(
    viewport: HTMLElement,
    card: HTMLElement,
    maxScroll: number,
  ): number {
    const rail = viewport.getBoundingClientRect();
    const target = card.getBoundingClientRect();
    const cardStart = target.left - rail.left + viewport.scrollLeft;
    const centered =
      target.width >= viewport.clientWidth
        ? cardStart
        : cardStart - (viewport.clientWidth - target.width) / 2;
    return Math.round(Math.min(Math.max(0, centered), maxScroll));
  }

  private revealCardVertically(card: HTMLElement): void {
    const insets = this.fixedViewportInsets();
    const bandTop = insets.top;
    const bandBottom = window.innerHeight - insets.bottom;
    const target = card.getBoundingClientRect();
    if (target.height <= 0 || bandBottom <= bandTop) {
      return;
    }

    let delta = 0;
    if (target.top < bandTop) {
      delta = target.top - bandTop;
    } else if (target.bottom > bandBottom) {
      delta = target.bottom - bandBottom;
    }
    if (delta === 0) {
      return;
    }

    const maxScrollY = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    const nextScrollY = Math.round(Math.min(Math.max(0, window.scrollY + delta), maxScrollY));
    if (Math.abs(nextScrollY - window.scrollY) < 1) {
      return;
    }

    window.scrollTo({ top: nextScrollY, behavior: 'instant' });
  }

  /**
   * Space that fixed overlays take at the viewport edges, sampled from hit testing so
   * Home stays independent of the shell's navigation markup.
   */
  private fixedViewportInsets(): { top: number; bottom: number } {
    if (typeof document.elementsFromPoint !== 'function' || window.innerHeight <= 0) {
      return { top: 0, bottom: 0 };
    }

    let top = 0;
    let bottom = 0;
    for (const fraction of OVERLAY_SAMPLE_FRACTIONS) {
      const x = Math.max(0, Math.round(window.innerWidth * fraction));
      top = Math.max(top, this.fixedOverlayInset(x, 1, 'top'));
      bottom = Math.max(bottom, this.fixedOverlayInset(x, window.innerHeight - 1, 'bottom'));
    }

    return { top, bottom };
  }

  private fixedOverlayInset(x: number, y: number, edge: 'top' | 'bottom'): number {
    const stack = document.elementsFromPoint(x, y);
    for (const element of stack) {
      const view = element.ownerDocument.defaultView;
      if (!view || view.getComputedStyle(element).position !== 'fixed') {
        continue;
      }

      const rect = element.getBoundingClientRect();
      if (edge === 'bottom') {
        return rect.bottom >= view.innerHeight - 1
          ? Math.max(0, Math.round(view.innerHeight - rect.top))
          : 0;
      }

      return rect.top <= 1 ? Math.max(0, Math.round(rect.bottom)) : 0;
    }

    return 0;
  }

  private attachCardActivationCapture(): void {
    if (this.cardActivationCaptureAttached) {
      return;
    }

    this.host.nativeElement.addEventListener('click', this.onCardActivationCapture, true);
    this.cardActivationCaptureAttached = true;
  }

  private detachCardActivationCapture(): void {
    if (!this.cardActivationCaptureAttached) {
      return;
    }

    this.host.nativeElement.removeEventListener('click', this.onCardActivationCapture, true);
    this.cardActivationCaptureAttached = false;
  }

  /**
   * RouterLink's anchor handler can finish a same-document navigation synchronously,
   * which destroys Home and with it any bubbling listener before it runs. Capturing on
   * the page first guarantees the departing history entry receives the marker.
   */
  private readonly onCardActivationCapture = (event: MouseEvent): void => {
    const target = event.target;
    if (!(target instanceof Element) || !target.closest('.media-link-stretch')) {
      return;
    }

    const card = target.closest<HTMLElement>('[data-home-rail-card]');
    const railId = card?.closest<HTMLElement>('[data-rail-id]')?.dataset['railId'] ?? '';
    const cardId = card?.dataset['homeRailCard'] ?? '';
    if (!card || railId.length === 0 || cardId.length === 0) {
      return;
    }

    const item = this.railItemsById()[railId]?.find((candidate) => candidate.id === cardId);
    if (!item) {
      return;
    }

    this.rememberRailCardActivation(railId, item, event);
  };

  private findRailViewport(railId: string): HTMLDivElement | null {
    return (
      this.railViewports?.find(
        (elementRef) => elementRef.nativeElement.dataset['railId'] === railId,
      )?.nativeElement ?? null
    );
  }

  private isStashdbConfig(config: HomeRailConfig['config']): config is HomeStashdbSceneRailConfig {
    return 'favorites' in config;
  }

  private isStashConfig(config: HomeRailConfig['config']): config is HomeStashSceneRailConfig {
    return !this.isStashdbConfig(config);
  }

  private favoritesLabelForRail(rail: HomeRailConfig): string {
    const config = rail.config;
    if (this.isStashConfig(config)) {
      return 'Local Library';
    }

    return (
      HomePageComponent.FAVORITES_OPTIONS.find(
        (option) => option.value === (config.favorites ?? 'NONE'),
      )?.label ?? 'No Favorites Filter'
    );
  }

  private sortLabelForRail(rail: HomeRailConfig, sort: SceneFeedSort = rail.config.sort): string {
    const options = rail.source === 'STASH' ? this.stashSortOptions : this.sortOptions;
    return options.find((option) => option.value === sort)?.label ?? sort;
  }

  private titleQueryLabelForRail(rail: HomeRailConfig): string | null {
    if (this.isStashConfig(rail.config) && rail.config.titleQuery) {
      return `Title contains "${rail.config.titleQuery}"`;
    }

    return null;
  }

  private stashLocalFavoritesLabelForRail(rail: HomeRailConfig): string | null {
    if (this.isStashConfig(rail.config)) {
      return this.stashLocalFavoritesSummary(
        rail.config.favoritePerformersOnly,
        rail.config.favoriteStudiosOnly,
        rail.config.favoriteTagsOnly,
      );
    }

    return null;
  }

  private stashLocalFavoritesSummary(
    favoritePerformersOnly: boolean,
    favoriteStudiosOnly: boolean,
    favoriteTagsOnly: boolean,
  ): string | null {
    const labels: string[] = [];
    if (favoritePerformersOnly) {
      labels.push('Favorite Performers');
    }
    if (favoriteStudiosOnly) {
      labels.push('Favorite Studios');
    }
    if (favoriteTagsOnly) {
      labels.push('Favorite Tags');
    }

    return labels.length > 0 ? `Stash Local ${labels.join(' + ')}` : null;
  }

  private searchRailTags(query: string) {
    return this.isStashForm()
      ? this.homeService.searchStashTags(query)
      : this.discovery.capabilities
        ? this.discoverService.searchSceneTags(query, this.railSource('STASHDB') ?? undefined)
        : this.discoverService.searchSceneTags(query);
  }

  private searchRailStudios(query: string) {
    return this.isStashForm()
      ? this.homeService.searchStashStudios(query)
      : this.discovery.capabilities
        ? this.discoverService.searchPerformerStudios(
            query,
            this.railSource('STASHDB') ?? undefined,
          )
        : this.discoverService.searchPerformerStudios(query);
  }
}
