import { Component, ElementRef, OnDestroy, OnInit, ViewChild, inject, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Params, Router, RouterLink } from '@angular/router';
import { Subscription, combineLatest, finalize } from 'rxjs';
import { ButtonDirective } from 'primeng/button';
import { Message } from 'primeng/message';
import { ProgressSpinner } from 'primeng/progressspinner';
import { Select } from 'primeng/select';
import { Tooltip } from 'primeng/tooltip';
import { DiscoverService } from '../../core/api/discover.service';
import { type CatalogProviderType, integrationLabel } from '../../core/api/integrations.types';
import {
  FeedStateCache,
  RESTORE_FEED_NAVIGATION_STATE,
} from '../../core/navigation/feed-state-memory';
import { AppNotificationsService } from '../../core/notifications/app-notifications.service';
import {
  SceneDetails,
  ScenePerformer,
  SceneRequestContext,
  SceneStashCheckState,
  isSceneStatusRequestable,
} from '../../core/api/discover.types';
import { SceneRequestModalComponent } from '../../shared/scene-request-modal/scene-request-modal.component';
import { SceneStatusBadgeComponent } from '../../shared/scene-status-badge/scene-status-badge.component';
import { RequestActionsComponent } from '../../shared/request-actions/request-actions.component';
import { HydraSearchComponent } from '../../shared/request-diagnostics/hydra-search.component';
import { ImportMatchReviewComponent } from '../../shared/import-match-review/import-match-review.component';
import {
  StudioFavoriteChange,
  StudioFavoriteComponent,
} from '../../shared/studio-favorite/studio-favorite.component';

interface SceneLifecycleStep {
  system: string;
  title: string;
  detail: string;
  tone: 'complete' | 'active' | 'pending';
}

interface NormalizedStashCheck {
  state: SceneStashCheckState;
  lastVerifiedAt: string | null;
  lastVerifiedAvailable: boolean | null;
}

const STASH_CHECK_STATES: readonly SceneStashCheckState[] = [
  'AVAILABLE',
  'NOT_FOUND',
  'NOT_CONFIGURED',
  'INCOMPLETE',
  'UNAVAILABLE',
];

@Component({
  selector: 'app-scene-page',
  imports: [
    RouterLink,
    DatePipe,
    FormsModule,
    Message,
    ProgressSpinner,
    Select,
    Tooltip,
    ButtonDirective,
    StudioFavoriteComponent,
    SceneStatusBadgeComponent,
    SceneRequestModalComponent,
    RequestActionsComponent,
    HydraSearchComponent,
    ImportMatchReviewComponent,
  ],
  templateUrl: './scene-page.component.html',
  styleUrl: './scene-page.component.scss',
})
export class ScenePageComponent implements OnInit, OnDestroy {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly discoverService = inject(DiscoverService);
  private readonly notifications = inject(AppNotificationsService);
  private readonly feedStateCache = inject(FeedStateCache);
  private previousFocusedElement: HTMLElement | null = null;
  private routeSubscription: Subscription | null = null;
  private loadGeneration = 0;

  @ViewChild('requestTriggerButton')
  private requestTriggerButton?: ElementRef<HTMLButtonElement>;

  protected readonly loading = signal(true);
  protected readonly error = signal<string | null>(null);
  protected readonly scene = signal<SceneDetails | null>(null);
  protected readonly descriptionExpanded = signal(false);
  protected readonly selectedStashCopyUrl = signal<string | null>(null);
  protected readonly requestModalOpen = signal(false);
  protected readonly requestContext = signal<SceneRequestContext | null>(null);
  protected readonly performerFavoriteInFlightById = signal<Record<string, boolean>>({});
  protected readonly backLinkPath = signal('/scenes');
  protected readonly backLinkQueryParams = signal<Params>({});
  protected readonly backLinkLabel = signal('Back to Scenes');
  protected readonly backLinkState = RESTORE_FEED_NAVIGATION_STATE;

  ngOnInit(): void {
    this.routeSubscription = combineLatest([
      this.route.paramMap,
      this.route.queryParamMap,
    ]).subscribe(([paramMap, queryParamMap]) => {
      const resolvedBackLink = this.parseReturnTo(queryParamMap.get('returnTo'), '/scenes');
      this.backLinkPath.set(resolvedBackLink.path);
      this.backLinkQueryParams.set(resolvedBackLink.queryParams);
      this.backLinkLabel.set(this.backLinkText(resolvedBackLink.path, 'Back to Scenes'));

      const stashIdParam = paramMap.get('stashId')?.trim();
      if (!stashIdParam) {
        this.error.set('Scene id is missing from the route.');
        this.loading.set(false);
        return;
      }

      this.loadScene(stashIdParam);
    });
  }

  ngOnDestroy(): void {
    this.loadGeneration++;
    this.routeSubscription?.unsubscribe();
  }

  protected retry(): void {
    this.loadSceneByRoute();
  }

  protected toggleDescription(): void {
    this.descriptionExpanded.update((value) => !value);
  }

  protected hasStashCopy(scene: SceneDetails): boolean {
    const check = this.normalizedStashCheck(scene);
    if (check && check.state !== 'AVAILABLE') {
      return false;
    }

    return scene.stash?.exists === true && scene.stash.copies.length > 0;
  }

  protected stashCheckLabel(scene: SceneDetails): string | null {
    const check = this.normalizedStashCheck(scene);
    if (!check) {
      return null;
    }

    switch (check.state) {
      case 'AVAILABLE':
        return 'Available in Stash';
      case 'NOT_FOUND':
        return 'Not in Stash';
      case 'NOT_CONFIGURED':
        return 'Stash setup needed';
      case 'UNAVAILABLE':
        return 'Stash unavailable';
      case 'INCOMPLETE':
      default:
        return 'Stash check incomplete';
    }
  }

  protected stashCheckTone(scene: SceneDetails): string {
    const check = this.normalizedStashCheck(scene);
    switch (check?.state) {
      case 'AVAILABLE':
        return 'available';
      case 'NOT_FOUND':
        return 'absent';
      case 'NOT_CONFIGURED':
        return 'setup';
      default:
        return 'unknown';
    }
  }

  protected stashCheckHistory(
    scene: SceneDetails,
  ): { observation: 'PRESENT' | 'ABSENT'; at: string } | null {
    const check = this.normalizedStashCheck(scene);
    if (
      !check ||
      !check.lastVerifiedAt ||
      check.lastVerifiedAvailable === null ||
      check.state === 'AVAILABLE' ||
      check.state === 'NOT_FOUND'
    ) {
      return null;
    }

    return {
      observation: check.lastVerifiedAvailable ? 'PRESENT' : 'ABSENT',
      at: check.lastVerifiedAt,
    };
  }

  protected stashCheckNeedsRetry(scene: SceneDetails): boolean {
    const check = this.normalizedStashCheck(scene);
    return check?.state === 'INCOMPLETE' || check?.state === 'UNAVAILABLE';
  }

  /**
   * An explicit Stash check permits acquisition only when it confirms absence.
   * An absent check keeps the legacy status-only eligibility.
   */
  protected stashCheckBlocksRequest(scene: SceneDetails): boolean {
    const check = this.normalizedStashCheck(scene);
    return check !== null && check.state !== 'NOT_FOUND';
  }

  /**
   * The cached AVAILABLE status renders "In Library", which is only truthful
   * without a newer Stash check. Checked scenes show the dedicated Stash state.
   * A live match also supersedes a stale IMPORT_PENDING badge so the page never
   * presents confirmed availability and "Awaiting Import" at the same time.
   */
  protected showsSceneStatusBadge(scene: SceneDetails): boolean {
    const check = this.normalizedStashCheck(scene);
    const pendingImportIsUnverified =
      scene.status.state === 'IMPORT_PENDING' && check !== null && check.state !== 'NOT_FOUND';
    return !(check !== null && (scene.status.state === 'AVAILABLE' || pendingImportIsUnverified));
  }

  protected importMatchReviewVisible(scene: SceneDetails): boolean {
    if (!this.isWhisparrRequestableScene(scene)) {
      return false;
    }

    const check = this.normalizedStashCheck(scene);
    if (check && check.state !== 'NOT_FOUND') {
      return false;
    }

    return (
      scene.status.state === 'IMPORT_PENDING' ||
      (scene.whisparr?.exists === true && scene.stash?.exists !== true)
    );
  }

  private normalizedStashCheck(scene: SceneDetails): NormalizedStashCheck | null {
    const raw: unknown = scene.stashCheck;
    if (raw === undefined || raw === null) {
      return null;
    }
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      return { state: 'INCOMPLETE', lastVerifiedAt: null, lastVerifiedAvailable: null };
    }

    const value = raw as {
      state?: unknown;
      lastVerifiedAt?: unknown;
      lastVerifiedAvailable?: unknown;
    };
    if (!STASH_CHECK_STATES.includes(value.state as SceneStashCheckState)) {
      return { state: 'INCOMPLETE', lastVerifiedAt: null, lastVerifiedAvailable: null };
    }

    const lastVerifiedAt =
      typeof value.lastVerifiedAt === 'string' &&
      value.lastVerifiedAt.trim().length > 0 &&
      !Number.isNaN(Date.parse(value.lastVerifiedAt))
        ? value.lastVerifiedAt
        : null;
    const lastVerifiedAvailable =
      typeof value.lastVerifiedAvailable === 'boolean' ? value.lastVerifiedAvailable : null;

    return {
      state: value.state as SceneStashCheckState,
      lastVerifiedAt,
      lastVerifiedAvailable,
    };
  }

  protected hasMultipleStashCopies(scene: SceneDetails): boolean {
    return scene.stash?.hasMultipleCopies === true;
  }

  protected hasWhisparrLink(scene: SceneDetails): boolean {
    return scene.whisparr?.exists === true && scene.whisparr.viewUrl.length > 0;
  }

  protected selectedStashViewUrl(scene: SceneDetails): string | null {
    const selected = this.selectedStashCopyUrl();
    if (selected) {
      return selected;
    }

    return scene.stash?.copies[0]?.viewUrl ?? null;
  }

  protected selectedStashLabel(scene: SceneDetails): string {
    const selected = this.selectedStashViewUrl(scene);
    if (!selected) {
      return 'View in Stash';
    }

    return scene.stash?.copies.find((copy) => copy.viewUrl === selected)?.label ?? 'View in Stash';
  }

  protected onStashCopySelected(viewUrl: string | null | undefined): void {
    this.selectedStashCopyUrl.set(viewUrl ?? null);
  }

  protected studioLogoAriaLabel(scene: SceneDetails): string {
    const studioName = scene.studio?.trim();
    if (studioName) {
      return `View ${studioName} in Portal`;
    }

    return 'View studio in Portal';
  }

  protected formattedDuration(durationSeconds: number | null): string | null {
    if (!durationSeconds || durationSeconds <= 0) {
      return null;
    }

    const minutes = Math.floor(durationSeconds / 60)
      .toString()
      .padStart(2, '0');
    const seconds = Math.floor(durationSeconds % 60)
      .toString()
      .padStart(2, '0');
    return `${minutes}:${seconds}`;
  }

  protected hasLongDescription(description: string | null): boolean {
    if (!description) {
      return false;
    }

    return this.normalizeDescription(description).length > 360;
  }

  protected displayedDescription(description: string | null): string | null {
    if (!description) {
      return null;
    }

    const normalized = this.normalizeDescription(description);
    if (this.descriptionExpanded() || normalized.length <= 360) {
      return normalized;
    }

    return `${normalized.slice(0, 357)}...`;
  }

  protected performerInitial(name: string): string {
    const trimmed = name.trim();
    return trimmed.length > 0 ? trimmed[0]!.toUpperCase() : '?';
  }

  protected formattedGender(gender: string | null): string | null {
    if (!gender || gender.trim().length === 0) {
      return null;
    }

    return gender;
  }

  protected lifecycleSummary(scene: SceneDetails): string {
    const providerLabel = integrationLabel(scene.source);
    const check = this.normalizedStashCheck(scene);

    if (check?.state === 'INCOMPLETE' || check?.state === 'UNAVAILABLE') {
      return 'Current Stash presence is unknown because the last Stash check could not be completed. Whisparr status is separate and shown below.';
    }
    if (check?.state === 'NOT_CONFIGURED') {
      return 'Stash is not configured, so current local availability cannot be verified. Connect Stash in Settings to check for this scene.';
    }
    if (check?.state === 'AVAILABLE') {
      return 'Stash confirmed a local copy is available in your library. Whisparr status is shown separately below.';
    }

    switch (scene.status.state) {
      case 'REQUESTED':
        return 'Requested in Whisparr and waiting for acquisition to begin.';
      case 'DOWNLOADING':
        return 'Whisparr is actively acquiring this scene.';
      case 'IMPORT_PENDING':
        return check?.state === 'NOT_FOUND'
          ? 'Whisparr has the file, but a complete Stash check found no matching local file yet.'
          : 'Whisparr has the file, but Stash has not imported it yet.';
      case 'AVAILABLE':
        return check?.state === 'NOT_FOUND'
          ? 'The library status says this scene was handed off, but the last complete Stash check found no matching file.'
          : 'Imported into Stash and available in your local library.';
      case 'FAILED':
        return 'The last known acquisition attempt failed in Whisparr. Resolve or retry this download in Whisparr.';
      case 'NOT_REQUESTED':
      default:
        return check?.state === 'NOT_FOUND'
          ? `Discovered in ${providerLabel}. A complete Stash check found no matching local file.`
          : `Discovered in ${providerLabel} and not yet sent into your local acquisition pipeline.`;
    }
  }

  protected lifecycleSteps(scene: SceneDetails): SceneLifecycleStep[] {
    const providerLabel = integrationLabel(scene.source);

    return [
      {
        system: providerLabel,
        title: 'Discovered',
        detail: `Metadata, credits, and source links on this page come from ${providerLabel}.`,
        tone: 'complete',
      },
      this.whisparrLifecycleStep(scene),
      this.stashLifecycleStep(scene),
    ];
  }

  protected sceneSources(scene: SceneDetails): CatalogProviderType[] {
    return scene.sources?.length ? scene.sources : [scene.source];
  }

  protected sourceBadgeLabel(source: CatalogProviderType): string {
    return integrationLabel(source);
  }

  protected isWhisparrRequestableScene(scene: SceneDetails): boolean {
    return scene.whisparrRequestable ?? scene.source === 'STASHDB';
  }

  protected isWhisparrBlockedBySource(scene: SceneDetails): boolean {
    return !this.isWhisparrRequestableScene(scene);
  }

  protected whisparrUnavailableTooltip(scene: SceneDetails): string {
    return (
      scene.whisparrUnavailableReason?.trim() ||
      'Whisparr v3 only supports StashDB scenes. Use Search Hydra to search indexers directly.'
    );
  }

  protected canRequestScene(scene: SceneDetails): boolean {
    return (
      this.isWhisparrRequestableScene(scene) &&
      isSceneStatusRequestable(scene.status) &&
      !this.stashCheckBlocksRequest(scene)
    );
  }

  protected failedRemediationVisible(scene: SceneDetails): boolean {
    return scene.status.state === 'FAILED';
  }

  protected onStudioFavoriteChange(change: StudioFavoriteChange): void {
    const { studioId, isFavorite, isNetworkFavorite } = change;
    this.scene.update((current) =>
      current?.studioId === studioId
        ? { ...current, studioIsFavorite: isFavorite, studioIsNetworkFavorite: isNetworkFavorite }
        : current,
    );
  }

  protected performerFavoriteToggleBusy(performerId: string): boolean {
    return this.performerFavoriteInFlightById()[performerId] === true;
  }

  protected performerFavoriteToggleLabel(isFavorite: boolean): string {
    return isFavorite ? 'Unfavorite performer' : 'Favorite performer';
  }

  protected toggleScenePerformerFavorite(event: Event, performer: ScenePerformer): void {
    event.preventDefault();
    event.stopPropagation();

    if (this.performerFavoriteToggleBusy(performer.id)) {
      return;
    }

    const nextFavorite = !performer.isFavorite;
    this.setPerformerFavoriteBusy(performer.id, true);
    this.discoverService
      .favoritePerformer(performer.id, nextFavorite)
      .pipe(
        finalize(() => {
          this.setPerformerFavoriteBusy(performer.id, false);
        }),
      )
      .subscribe({
        next: (result) => {
          this.scene.update((current) =>
            current
              ? {
                  ...current,
                  performers: current.performers.map((currentPerformer) =>
                    currentPerformer.id === performer.id
                      ? { ...currentPerformer, isFavorite: nextFavorite }
                      : currentPerformer,
                  ),
                }
              : current,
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

  protected openRequestPanel(scene: SceneDetails): void {
    if (!this.canRequestScene(scene)) {
      return;
    }

    this.previousFocusedElement = document.activeElement as HTMLElement | null;
    this.requestContext.set({
      id: scene.id,
      title: scene.title,
      imageUrl: scene.imageUrl,
    });
    this.requestModalOpen.set(true);
  }

  protected onRequestModalClosed(): void {
    this.requestModalOpen.set(false);

    setTimeout(() => {
      const focusTarget = this.requestTriggerButton?.nativeElement ?? this.previousFocusedElement;
      focusTarget?.focus();
      this.previousFocusedElement = null;
    }, 0);
  }

  protected onRequestSubmitted(stashId: string): void {
    // This handler also receives removals, restores and resume outcomes. Invalidate
    // every remembered observation so a Back navigation cannot resurrect a tombstone.
    this.feedStateCache.invalidateAll();
    this.loadScene(stashId);
  }

  protected currentRouteUrl(): string {
    return this.router.url;
  }

  private loadSceneByRoute(): void {
    const stashIdParam = this.route.snapshot.paramMap.get('stashId')?.trim();
    if (!stashIdParam) {
      this.error.set('Scene id is missing from the route.');
      this.loading.set(false);
      return;
    }

    this.loadScene(stashIdParam);
  }

  private loadScene(stashIdParam: string): void {
    const generation = ++this.loadGeneration;
    this.loading.set(true);
    this.error.set(null);
    this.descriptionExpanded.set(false);
    this.selectedStashCopyUrl.set(null);
    this.requestModalOpen.set(false);
    this.performerFavoriteInFlightById.set({});

    this.discoverService
      .getSceneDetails(stashIdParam)
      .pipe(
        finalize(() => {
          if (generation === this.loadGeneration) {
            this.loading.set(false);
          }
        }),
      )
      .subscribe({
        next: (scene) => {
          if (generation !== this.loadGeneration) {
            return;
          }
          this.scene.set(scene);
          this.selectedStashCopyUrl.set(scene.stash?.copies[0]?.viewUrl ?? null);
          this.requestContext.set({
            id: scene.id,
            title: scene.title,
            imageUrl: scene.imageUrl,
          });
        },
        error: () => {
          if (generation !== this.loadGeneration) {
            return;
          }
          this.error.set('Failed to load scene details from the API.');
        },
      });
  }

  private normalizeDescription(description: string): string {
    return description.replaceAll(/\s+/g, ' ').trim();
  }

  private whisparrLifecycleStep(scene: SceneDetails): SceneLifecycleStep {
    switch (scene.status.state) {
      case 'REQUESTED':
        return {
          system: 'Whisparr',
          title: 'Requested',
          detail: 'Whisparr knows about this scene, but acquisition has not started.',
          tone: 'active',
        };
      case 'DOWNLOADING':
        return {
          system: 'Whisparr',
          title: 'Downloading',
          detail: 'Whisparr is actively pulling the asset into your pipeline.',
          tone: 'active',
        };
      case 'IMPORT_PENDING': {
        const check = this.normalizedStashCheck(scene);
        if (check?.state === 'AVAILABLE') {
          return {
            system: 'Whisparr',
            title: 'Handled',
            detail: scene.whisparr?.exists
              ? 'Whisparr has a linked record for this scene.'
              : 'The request pipeline has already handed this scene off to your library.',
            tone: 'complete',
          };
        }
        if (check && check.state !== 'NOT_FOUND') {
          return {
            system: 'Whisparr',
            title: 'Import unverified',
            detail:
              'Whisparr reports acquisition is complete, but the last Stash check could not confirm a local copy.',
            tone: 'pending',
          };
        }
        return {
          system: 'Whisparr',
          title: 'Ready for import',
          detail: 'Whisparr has finished acquisition and is waiting for Stash to pick it up.',
          tone: 'complete',
        };
      }
      case 'AVAILABLE': {
        const check = this.normalizedStashCheck(scene);
        if (check && check.state !== 'AVAILABLE') {
          return {
            system: 'Whisparr',
            title: 'Handoff not confirmed',
            detail:
              'The cached library status says this scene is available, but Stash did not confirm a local file.',
            tone: 'pending',
          };
        }

        return {
          system: 'Whisparr',
          title: 'Handled',
          detail: scene.whisparr?.exists
            ? 'Whisparr has a linked record for this scene.'
            : 'The request pipeline has already handed this scene off to your library.',
          tone: 'complete',
        };
      }
      case 'FAILED':
        return {
          system: 'Whisparr',
          title: 'Failed',
          detail:
            'The last known acquisition attempt failed. Resolve or retry this download in Whisparr because Stasharr does not remediate failed Whisparr jobs.',
          tone: 'active',
        };
      case 'NOT_REQUESTED':
      default:
        return {
          system: 'Whisparr',
          title: 'Not requested',
          detail: 'No Whisparr request or tracked acquisition is linked yet.',
          tone: 'pending',
        };
    }
  }

  private stashLifecycleStep(scene: SceneDetails): SceneLifecycleStep {
    const check = this.normalizedStashCheck(scene);
    if (check) {
      switch (check.state) {
        case 'AVAILABLE':
          return {
            system: 'Stash',
            title: 'In library',
            detail: 'A linked local scene is available in Stash.',
            tone: 'complete',
          };
        case 'NOT_FOUND':
          return {
            system: 'Stash',
            title: 'Not in Stash',
            detail: 'A complete Stash check found no matching local file.',
            tone: 'pending',
          };
        case 'NOT_CONFIGURED':
          return {
            system: 'Stash',
            title: 'Stash setup needed',
            detail:
              'Connect Stash in Settings to verify whether this scene is in your local library.',
            tone: 'pending',
          };
        case 'UNAVAILABLE':
          return {
            system: 'Stash',
            title: 'Stash unavailable',
            detail:
              'Stash could not be reached, so current presence is unknown. Retry to re-check.',
            tone: 'pending',
          };
        case 'INCOMPLETE':
        default:
          return {
            system: 'Stash',
            title: 'Stash check incomplete',
            detail:
              'The last Stash check returned incomplete data, so current presence is unknown. This is not a no-match result.',
            tone: 'pending',
          };
      }
    }

    if (scene.status.state === 'AVAILABLE') {
      return {
        system: 'Stash',
        title: 'In library',
        detail: 'A linked local scene is available in Stash.',
        tone: 'complete',
      };
    }

    if (scene.status.state === 'IMPORT_PENDING') {
      return {
        system: 'Stash',
        title: 'Awaiting import',
        detail: 'Stash has not linked a local copy yet.',
        tone: 'active',
      };
    }

    return {
      system: 'Stash',
      title: 'Not in library',
      detail: 'No linked Stash scene is available yet.',
      tone: 'pending',
    };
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
    if (returnTo.startsWith('/home')) {
      return 'Back to Home';
    }
    if (returnTo.startsWith('/scenes')) {
      return 'Back to Scenes';
    }
    if (returnTo.startsWith('/acquisition')) {
      return 'Back to Acquisition';
    }
    if (returnTo.startsWith('/library')) {
      return 'Back to Library';
    }
    if (returnTo.startsWith('/performers')) {
      return 'Back to Performers';
    }
    if (returnTo.startsWith('/performer/')) {
      return 'Back to Performer';
    }
    if (returnTo.startsWith('/studios')) {
      return 'Back to Studios';
    }
    if (returnTo.startsWith('/studio/')) {
      return 'Back to Studio';
    }
    if (returnTo.startsWith('/scene/')) {
      return 'Back to Scene';
    }

    return fallbackLabel;
  }

  private setPerformerFavoriteBusy(performerId: string, busy: boolean): void {
    this.performerFavoriteInFlightById.update((current) => {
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
