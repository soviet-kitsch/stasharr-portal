import { newOperationKey } from '../../core/api/operation-key';
import {
  Component,
  EventEmitter,
  Input,
  OnChanges,
  OnDestroy,
  OnInit,
  Output,
  ViewChild,
  computed,
  inject,
  signal,
} from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { FormControl, FormGroup, ReactiveFormsModule, Validators } from '@angular/forms';
import { finalize } from 'rxjs';
import { Subscription } from 'rxjs';
import { Dialog } from 'primeng/dialog';
import { Message } from 'primeng/message';
import { MultiSelect } from 'primeng/multiselect';
import { ProgressSpinner } from 'primeng/progressspinner';
import { Select } from 'primeng/select';
import { ToggleSwitch } from 'primeng/toggleswitch';
import { DiscoverService } from '../../core/api/discover.service';
import { AppNotificationsService } from '../../core/notifications/app-notifications.service';
import {
  SceneRequestOptions,
  SubmitSceneRequestPayload,
  ResumeSceneRequestPayload,
} from '../../core/api/discover.types';
import { RequestDiagnosticsComponent } from '../request-diagnostics/request-diagnostics.component';
import {
  SceneRequestConfirmation,
  SceneRequestConfirmationHandoff,
} from './scene-request-confirmation-handoff';

const NEW_REQUEST_OUTCOME = 'REQUEST_CREATED';
const REVIEW_OUTCOMES = new Set(['NEEDS_IDENTIFICATION', 'UPSTREAM_BLOCKED', 'IMPORT_PENDING']);
// Only outcomes whose API path upserts the local request row for the returned
// scene identity are safe to follow with the read-only inspection.
const TRACKED_EXISTING_OUTCOMES = new Set([
  'ALREADY_AVAILABLE',
  'ENTRY_REUSED',
  'ALREADY_QUEUED',
  'ALREADY_SEARCHING',
  'SEARCH_STARTED',
  ...REVIEW_OUTCOMES,
]);

type StringSelectOption = {
  label: string;
  value: string;
  disabled?: boolean;
};

type NumberSelectOption = {
  label: string;
  value: number;
  disabled?: boolean;
};

@Component({
  selector: 'app-scene-request-modal',
  imports: [
    ReactiveFormsModule,
    Dialog,
    Message,
    ProgressSpinner,
    Select,
    ToggleSwitch,
    MultiSelect,
    RequestDiagnosticsComponent,
  ],
  templateUrl: './scene-request-modal.component.html',
  styleUrl: './scene-request-modal.component.scss',
})
export class SceneRequestModalComponent implements OnChanges, OnInit, OnDestroy {
  private readonly discoverService = inject(DiscoverService);
  private readonly notifications = inject(AppNotificationsService);
  private readonly confirmationHandoff = inject(SceneRequestConfirmationHandoff);
  private readonly route = inject(ActivatedRoute, { optional: true });
  private loadedForSceneId: string | null = null;
  private loadedScope: string | null = null;
  private loadingSceneId: string | null = null;
  private optionsLoadSub: Subscription | null = null;
  private inspectionScrollTop: number | null = null;

  @Input() open = false;
  @Input() sceneId: string | null = null;
  @Input() sceneTitle: string | null = null;
  @Input() sceneImageUrl: string | null = null;
  @Input() rerequest = false;
  @Input() settingsOnly = false;
  @Output() settingsSelected = new EventEmitter<SubmitSceneRequestPayload>();
  private submissionKey = '';
  private submissionBody = '';

  @Output() closed = new EventEmitter<void>();
  @Output() submitted = new EventEmitter<string>();
  @ViewChild('viewRequestDiagnostics')
  private viewRequestDiagnostics?: RequestDiagnosticsComponent;

  protected readonly requestOptionsLoading = signal(false);
  protected readonly requestOptionsError = signal<string | null>(null);
  protected readonly requestOptions = signal<SceneRequestOptions | null>(null);
  protected readonly requestSubmitLoading = signal(false);
  protected readonly requestSubmitError = signal<string | null>(null);
  protected readonly confirmation = signal<SceneRequestConfirmation | null>(null);
  protected readonly viewRequestTarget = signal<{ sceneId: string; sceneTitle: string } | null>(
    null,
  );

  protected readonly dialogBreakpoints = {
    '960px': '94vw',
    '640px': '98vw',
  };

  protected readonly rootFolderOptions = computed<StringSelectOption[]>(() => {
    const options = this.requestOptions();
    if (!options) {
      return [];
    }

    return options.rootFolders.map((folder) => ({
      label: folder.accessible ? folder.path : `${folder.path} (Unavailable)`,
      value: folder.path,
      disabled: !folder.accessible,
    }));
  });

  protected readonly qualityProfileOptions = computed<NumberSelectOption[]>(() => {
    const options = this.requestOptions();
    if (!options) {
      return [];
    }

    return options.qualityProfiles.map((profile) => ({
      label: profile.name,
      value: profile.id,
    }));
  });

  protected readonly tagOptions = computed<NumberSelectOption[]>(() => {
    const options = this.requestOptions();
    if (!options) {
      return [];
    }

    return options.tags.map((tag) => ({
      label: tag.label,
      value: tag.id,
    }));
  });

  protected readonly requestForm = new FormGroup({
    monitored: new FormControl(true, { nonNullable: true }),
    rootFolderPath: new FormControl('', {
      nonNullable: true,
      validators: [Validators.required],
    }),
    searchForMovie: new FormControl(true, { nonNullable: true }),
    qualityProfileId: new FormControl<number | null>(null, {
      validators: [Validators.required, Validators.min(1)],
    }),
    tags: new FormControl<number[]>([], { nonNullable: true }),
  });

  ngOnInit(): void {
    this.consumeHandedOffConfirmation();
  }

  ngOnChanges(): void {
    if (!this.open) {
      this.loadedForSceneId = null;
      this.cancelOptionsLoad();
      this.requestOptionsLoading.set(false);
      this.requestSubmitLoading.set(false);
      this.consumeHandedOffConfirmation();
      this.clearConfirmationForCurrentContext();
      return;
    }

    // A fresh request flow replaces any feedback from an earlier submission and
    // discards a handoff that was never consumed by a same-view remount.
    this.confirmationHandoff.clear();
    this.confirmation.set(null);
    this.requestSubmitError.set(null);

    const nextSceneId = this.sceneId?.trim() ?? '';
    if (!nextSceneId) {
      this.requestOptionsError.set('Scene id is required to request this scene.');
      return;
    }

    if (
      this.loadedForSceneId === nextSceneId &&
      this.loadedScope === this.optionsScope() &&
      this.requestOptions()
    ) {
      return;
    }

    this.loadOptionsForScene(nextSceneId);
  }

  ngOnDestroy(): void {
    this.cancelOptionsLoad();
    const current = this.confirmation();
    if (current && current.sceneId === (this.sceneId?.trim() ?? '')) {
      this.confirmationHandoff.handOff(this.routeSnapshot(), current);
    }
  }

  protected defaultSourceLabel(source: string | undefined): string {
    return (
      (
        {
          SAVED: 'Saved request preference',
          CONFIGURED: 'Configured default',
          ONLY_OPTION: 'Only available option',
          REQUIRED: 'Choose a value',
        } as Record<string, string>
      )[source ?? ''] ?? ''
    );
  }

  protected requiresCreationSettings(): boolean {
    return (
      !this.rerequest || this.settingsOnly || this.requestOptions()?.requiresSettings !== false
    );
  }

  protected closeModal(): void {
    if (this.requestSubmitLoading()) {
      return;
    }

    this.closed.emit();
  }

  protected onDialogVisibleChange(visible: boolean): void {
    if (visible || !this.open) {
      return;
    }

    this.closeModal();
  }

  protected submitRequest(): void {
    if (this.requestSubmitLoading()) {
      return;
    }

    const currentSceneId = this.sceneId?.trim() ?? '';
    if (!currentSceneId) {
      this.requestSubmitError.set('Scene id is required to submit a request.');
      return;
    }

    const needsSettings =
      !this.rerequest || this.settingsOnly || this.requestOptions()?.requiresSettings !== false;
    if (needsSettings && this.requestForm.invalid) {
      this.requestForm.markAllAsTouched();
      return;
    }

    const qualityProfileId = this.requestForm.controls.qualityProfileId.value;
    if (needsSettings && !qualityProfileId) {
      this.requestForm.controls.qualityProfileId.markAsTouched();
      return;
    }

    const settings: SubmitSceneRequestPayload = {
      monitored: this.requestForm.controls.monitored.value,
      rootFolderPath: this.requestForm.controls.rootFolderPath.value,
      searchForMovie: this.requestForm.controls.searchForMovie.value,
      qualityProfileId: qualityProfileId ?? 0,
      tags: this.requestForm.controls.tags.value,
    };
    if (this.settingsOnly) {
      this.settingsSelected.emit(settings);
      this.closed.emit();
      return;
    }
    const payload: ResumeSceneRequestPayload = needsSettings
      ? settings
      : { monitored: settings.monitored, searchForMovie: settings.searchForMovie, tags: [] };
    const body = JSON.stringify({ currentSceneId, settings: payload, rerequest: this.rerequest });
    if (body !== this.submissionBody) {
      this.submissionBody = body;
      this.submissionKey = newOperationKey();
    }
    const submittedTitle = this.sceneTitle?.trim() ?? '';
    this.requestSubmitLoading.set(true);
    this.requestSubmitError.set(null);

    this.discoverService
      .submitSceneRequest(
        currentSceneId,
        { ...payload, operationKey: this.submissionKey },
        this.rerequest,
      )
      .pipe(
        finalize(() => {
          this.requestSubmitLoading.set(false);
        }),
      )
      .subscribe({
        next: (response) => {
          this.submissionBody = '';
          const outcome = response.outcome ?? '';
          const reviewOutcome = REVIEW_OUTCOMES.has(outcome);
          const summary =
            response.message ??
            (response.alreadyExists
              ? 'Scene already present; no duplicate request sent'
              : 'Scene request submitted to Whisparr');
          const reviewDetail = 'Review the existing file or queue entry on Acquisition.';
          const progressDetail = 'Track progress on Acquisition.';
          // The response identity must be stable and match what was submitted.
          // Both a newly created entry and the API-guaranteed tracked existing
          // outcomes (upserted local request row) can be followed read-only.
          const responseStashId =
            typeof response.stashId === 'string' ? response.stashId.trim() : '';
          const identityMatches =
            responseStashId !== '' &&
            responseStashId === currentSceneId &&
            this.sceneId?.trim() === currentSceneId;
          const trackedNewRequest =
            response.accepted === true &&
            response.alreadyExists === false &&
            outcome === NEW_REQUEST_OUTCOME &&
            identityMatches;
          // The Acquisition re-request flow keeps its established feedback; only
          // the regular request flow follows an existing tracked identity.
          const trackedExistingRequest =
            !this.rerequest &&
            response.accepted === true &&
            response.alreadyExists === true &&
            TRACKED_EXISTING_OUTCOMES.has(outcome) &&
            identityMatches;

          if (trackedNewRequest || trackedExistingRequest) {
            this.viewRequestTarget.set({ sceneId: currentSceneId, sceneTitle: submittedTitle });
            this.confirmation.set({
              sceneId: currentSceneId,
              sceneTitle: submittedTitle,
              message: summary,
              detail: reviewOutcome ? reviewDetail : progressDetail,
            });
          } else if (reviewOutcome) {
            // Untracked or mismatched review outcome: keep the informational toast.
            this.notifications.info(summary, reviewDetail);
          } else {
            // Informational fallback: no reliable tracked identity to open.
            this.notifications.success(summary, progressDetail);
          }
          if (this.sceneId?.trim() === currentSceneId) {
            this.submitted.emit(currentSceneId);
            this.closed.emit();
          }
        },
        error: (error) => {
          if (error.error?.actionState === 'FAILED' || (error.status && error.status !== 409))
            this.submissionBody = '';
          const messages = error.error?.message;
          const detail =
            typeof messages === 'string'
              ? messages
              : Array.isArray(messages)
                ? messages
                    .filter((message): message is string => typeof message === 'string')
                    .join(' ')
                : '';
          this.requestSubmitError.set(
            detail || 'The result could not be confirmed. Check request history before retrying.',
          );
        },
      });
  }

  protected openConfirmationDetails(trigger?: HTMLElement): void {
    this.inspectionScrollTop = this.currentScrollTop();
    this.viewRequestDiagnostics?.show(trigger);
    if (trigger) {
      trigger.addEventListener('focus', this.restoreInspectionScroll, { once: true });
    }
  }

  protected dismissConfirmation(): void {
    this.confirmation.set(null);
  }

  private restoreInspectionScroll = (): void => {
    const saved = this.inspectionScrollTop;
    this.inspectionScrollTop = null;
    if (saved === null || typeof window === 'undefined' || this.currentScrollTop() === saved) {
      return;
    }
    // The read-only dialog returns focus here after it closes. Only correct a
    // close that moved the document, so later reader scrolling is untouched.
    window.scrollTo(0, saved);
  };

  private currentScrollTop(): number | null {
    if (typeof window === 'undefined') {
      return null;
    }
    const scroller = document.scrollingElement ?? document.documentElement;
    return Math.round(scroller?.scrollTop ?? 0);
  }

  private consumeHandedOffConfirmation(): void {
    if (this.confirmation() || this.rerequest) {
      return;
    }
    const currentSceneId = this.sceneId?.trim() ?? '';
    if (!currentSceneId) {
      return;
    }
    const handedOff = this.confirmationHandoff.take(this.routeSnapshot(), currentSceneId);
    if (!handedOff) {
      return;
    }
    this.confirmation.set(handedOff);
    this.viewRequestTarget.set({ sceneId: handedOff.sceneId, sceneTitle: handedOff.sceneTitle });
  }

  private routeSnapshot(): unknown {
    return this.route?.snapshot ?? null;
  }

  private clearConfirmationForCurrentContext(): void {
    const current = this.confirmation();
    if (current && current.sceneId !== (this.sceneId?.trim() ?? '')) {
      this.confirmation.set(null);
    }
  }

  private optionsScope(): 'single' | 'batch' | 'resume' {
    return this.settingsOnly ? 'batch' : this.rerequest ? 'resume' : 'single';
  }

  private loadOptionsForScene(sceneId: string): void {
    if (this.requestOptionsLoading() && this.loadingSceneId === sceneId) {
      return;
    }

    this.cancelOptionsLoad();
    this.loadingSceneId = sceneId;
    this.requestOptions.set(null);
    this.requestOptionsError.set(null);
    this.requestOptionsLoading.set(true);

    const subscription = this.discoverService
      .getSceneRequestOptions(sceneId, this.optionsScope())
      .pipe(
        finalize(() => {
          this.requestOptionsLoading.set(false);
          this.loadingSceneId = null;
          if (this.optionsLoadSub === subscription) {
            this.optionsLoadSub = null;
          }
        }),
      )
      .subscribe({
        next: (options) => {
          this.loadedForSceneId = sceneId;
          this.loadedScope = this.optionsScope();
          this.requestOptions.set(options);
          this.requestForm.patchValue({
            monitored: options.defaults.monitored,
            searchForMovie: options.defaults.searchForMovie,
            rootFolderPath: options.defaults.rootFolderPath ?? '',
            qualityProfileId: options.defaults.qualityProfileId ?? null,
            tags: options.defaults.tags ?? [],
          });
        },
        error: () => {
          this.requestOptionsError.set('Failed to load request options from the API.');
        },
      });

    this.optionsLoadSub = subscription;
  }

  private cancelOptionsLoad(): void {
    this.optionsLoadSub?.unsubscribe();
    this.optionsLoadSub = null;
    this.loadingSceneId = null;
  }
}
