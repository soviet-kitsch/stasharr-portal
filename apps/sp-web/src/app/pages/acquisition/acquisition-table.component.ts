import { Component, ElementRef, OnDestroy, OnInit, ViewChild, inject, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { HttpClient, HttpParams } from '@angular/common/http';
import { ActivatedRoute, ParamMap, Router, RouterLink } from '@angular/router';
import { firstValueFrom, Subscription } from 'rxjs';
import {
  AcquisitionSceneItem,
  AcquisitionCountsByLifecycle,
} from '../../core/api/acquisition.types';
import { StashSearchAllComponent } from '../../shared/request-actions/stash-search-all.component';
import { RequestActionsComponent } from '../../shared/request-actions/request-actions.component';
import {
  RequestBatchActionsComponent,
  SelectionCheckResult,
  SelectionCheckPhase,
  SelectionVerifier,
} from '../../shared/request-actions/request-batch-actions.component';

interface Row extends AcquisitionSceneItem {
  diagnostics: { code: string; label: string; detail: string };
  requestedAt: string;
  activityAt: string;
  checkedAt: string | null;
  performers: string[];
}
interface Table {
  items: Row[];
  total: number;
  trackedCount: number;
  page: number;
  perPage: number;
  hasMore: boolean;
  countsByLifecycle: AcquisitionCountsByLifecycle;
  blockerCounts: Record<string, number>;
  hydraConfigured: boolean;
  selectionVersion: string;
}
/** The filter set that has actually been committed through Apply or the URL. */
interface Scope {
  stage: string;
  q: string;
  blocker: string;
  sort: string;
}

const SORTS = ['ATTENTION', 'OLDEST', 'ACTIVITY'];
const PAGE_SIZE = 24;
const SELECTION_PAGE_SIZE = 50;
const MAX_SELECTION_PAGES = 200;

@Component({
  selector: 'app-acquisition-table',
  imports: [
    DatePipe,
    StashSearchAllComponent,
    FormsModule,
    RouterLink,
    RequestActionsComponent,
    RequestBatchActionsComponent,
  ],
  templateUrl: './acquisition-table.component.html',
  styleUrl: './acquisition-table.component.scss',
})
export class AcquisitionTableComponent implements OnInit, OnDestroy {
  private readonly http = inject(HttpClient);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  protected readonly data = signal<Table | null>(null);
  protected readonly loading = signal(false);
  protected readonly selecting = signal(false);
  protected readonly message = signal('');
  /** Load-only failures stay separate from action and selection messages. */
  protected readonly loadError = signal<string | null>(null);
  protected readonly selectionChanged = signal(false);
  private readonly failedThumbnails = signal(new Set<string>());
  protected thumbnail(row: Row): string | null {
    const image = row.cardImageUrl || row.imageUrl;
    return image && !this.failedThumbnails().has(image) ? image : null;
  }
  protected thumbnailFailed(image: string): void {
    this.failedThumbnails.update((failed) => new Set([...failed, image]));
  }
  protected readonly selected = signal<Row[]>([]);
  /** Bulk selection chrome stays hidden until the user opens this affordance. */
  protected readonly selectionMode = signal(false);
  protected readonly stages = [
    { id: 'ANY', label: 'All tracked' },
    { id: 'REQUESTED', label: 'Requested' },
    { id: 'DOWNLOADING', label: 'Downloading' },
    { id: 'IMPORT_PENDING', label: 'Awaiting Import' },
    { id: 'FAILED', label: 'Failed' },
  ];
  protected readonly blockers = [
    { id: 'NEEDS_ATTENTION', label: 'Needs attention' },
    { id: 'UNKNOWN', label: 'No search history' },
    { id: 'NO_CANDIDATES', label: 'No candidates' },
    { id: 'ALL_REJECTED', label: 'Rejected' },
    { id: 'INCOMPLETE', label: 'Search incomplete' },
    { id: 'STATUS_UNAVAILABLE', label: 'Status needs refresh' },
    { id: 'WAITING_FOR_STASH_MATCH', label: 'Stash match' },
    { id: 'ORPHANED_REQUEST', label: 'Missing in Whisparr' },
  ];
  /** Draft controls. They never reach a request until Apply commits them. */
  protected draftStage = 'ANY';
  protected draftQ = '';
  protected draftBlocker = '';
  protected draftSort = 'ATTENTION';
  private committed: Scope | null = null;
  /** Query-string key of the rows currently on screen, or null while they are invalid. */
  private loadedTarget: string | null = null;
  protected page = 1;
  private generation = 0;
  private selectionGeneration = 0;
  private verificationGeneration = 0;
  private selectionRevision = 0;
  /** Increments on every draft edit so in-flight work can reject a superseded draft. */
  private draftRevision = 0;
  @ViewChild('applyButton') private applyButton?: ElementRef<HTMLButtonElement>;
  private selectionSnapshot: string | null = null;
  private verifiedVersion: string | null = null;
  private verifiedTotal: number | null = null;
  private timer?: ReturnType<typeof setInterval>;
  private sub?: Subscription;
  ngOnInit() {
    this.sub = this.route.queryParamMap.subscribe((params) => {
      const scope = this.readScope(params);
      const page = this.readPage(params);
      if (!this.committed) {
        this.committed = scope;
        this.page = page;
        this.syncDraft(scope);
        this.clear();
        this.invalidateRows();
        this.load();
        return;
      }
      if (!this.sameScope(this.committed, scope)) {
        // A real scope change replaces the committed identity and retires the old rows.
        this.committed = scope;
        this.page = page;
        this.syncDraft(scope);
        this.clear();
        this.invalidateRows();
        this.load();
        return;
      }
      // The router echoes the values Apply or Next just committed. Keep the same committed
      // object so the matching in-flight response is still accepted and only one load runs.
      if (page !== this.page) {
        this.page = page;
        this.invalidateRows();
        this.load();
      }
    });
    this.timer = setInterval(() => {
      if (!this.loading() && !this.selecting()) this.load();
    }, 15_000);
  }
  private readScope(params: ParamMap): Scope {
    const stage = params.get('lifecycle') ?? 'ANY';
    const sort = params.get('sort') ?? 'ATTENTION';
    const blocker = params.get('blocker') ?? '';
    return {
      stage: this.stages.some((s) => s.id === stage) ? stage : 'ANY',
      q: (params.get('q') ?? '').slice(0, 160),
      blocker: this.blockers.some((b) => b.id === blocker) ? blocker : '',
      sort: SORTS.includes(sort) ? sort : 'ATTENTION',
    };
  }
  private readPage(params: ParamMap): number {
    return Math.max(1, Math.floor(Number(params.get('page')) || 1));
  }
  private sameScope(left: Scope, right: Scope): boolean {
    return (
      left.stage === right.stage &&
      left.q === right.q &&
      left.blocker === right.blocker &&
      left.sort === right.sort
    );
  }
  private targetKey(scope: Scope, page: number): string {
    return JSON.stringify([scope.stage, scope.q, scope.blocker, scope.sort, page]);
  }
  /** Old rows never stand in for a scope or page that has not loaded yet. */
  private invalidateRows(): void {
    this.loadedTarget = null;
    this.data.set(null);
    this.loadError.set(null);
  }
  private selectionIds(): string[] {
    return this.selected().map((row) => row.id);
  }
  private uniqueIds(ids: string[]): boolean {
    return (
      ids.length > 0 &&
      ids.every((id) => typeof id === 'string' && id.length > 0) &&
      new Set(ids).size === ids.length
    );
  }
  private sameSelection(left: string[], right: string[]): boolean {
    if (left.length !== right.length) return false;
    const expected = new Set(left);
    return expected.size === left.length && right.every((id) => expected.has(id));
  }
  private syncDraft(scope: Scope): void {
    this.draftStage = scope.stage;
    this.draftQ = scope.q;
    this.draftBlocker = scope.blocker;
    this.draftSort = scope.sort;
  }
  private draftScope(): Scope {
    const q = this.draftQ.slice(0, 160);
    return {
      stage: this.stages.some((s) => s.id === this.draftStage) ? this.draftStage : 'ANY',
      q,
      blocker: this.blockers.some((b) => b.id === this.draftBlocker) ? this.draftBlocker : '',
      sort: SORTS.includes(this.draftSort) ? this.draftSort : 'ATTENTION',
    };
  }
  /** True when the controls no longer describe the scope that produced the rows. */
  protected isDirty(): boolean {
    return !!this.committed && !this.sameScope(this.committed, this.draftScope());
  }
  /** The applied filters, so pending edits never look like the active selection. */
  protected appliedScopeLabel(): string {
    const scope = this.committed;
    if (!scope) return 'the current filters';
    const parts = [this.label(scope.stage)];
    if (scope.blocker) parts.push(this.blockerLabel(scope.blocker));
    if (scope.q) parts.push(`search “${scope.q}”`);
    if (scope.sort !== 'ATTENTION') parts.push(this.sortLabel(scope.sort));
    return parts.join(' · ');
  }
  /** Compact applied-scope chips that never include unapplied draft values. */
  protected appliedSummaries(): string[] {
    const scope = this.committed;
    if (!scope) return [];
    const parts = [this.label(scope.stage)];
    if (scope.blocker) parts.push(this.blockerLabel(scope.blocker));
    if (scope.q) parts.push(`Search “${scope.q}”`);
    if (scope.sort !== 'ATTENTION') parts.push(this.sortLabel(scope.sort));
    return parts;
  }
  /** Secondary controls still show their pending values, even while collapsed. */
  protected secondaryFilterCount(): number {
    return (this.draftBlocker ? 1 : 0) + (this.draftSort !== 'ATTENTION' ? 1 : 0);
  }
  protected toggleAttentionFilter(): void {
    this.setDraftBlocker(this.draftBlocker === 'NEEDS_ATTENTION' ? '' : 'NEEDS_ATTENTION');
  }
  /** Honest note when current diagnostics are unavailable for part of the scope. */
  protected statusGapNote(): string | null {
    const gap = this.blockerCount('STATUS_UNAVAILABLE');
    if (!gap) return null;
    return `${gap} ${gap === 1 ? 'request has' : 'requests have'} no current status. Attention and status counts may be incomplete.`;
  }
  protected toggleSelectionMode(): void {
    this.selectionMode.update((open) => !open);
  }
  /** Native disclosures close on Escape and hand focus back to their summary. */
  protected closeDisclosure(event: Event): void {
    const details = event.currentTarget as HTMLDetailsElement | null;
    if (!details?.open) return;
    details.open = false;
    details.querySelector('summary')?.focus();
    event.preventDefault();
    event.stopPropagation();
  }
  /** Long mobile metadata is clamped visually; the disclosure keeps every value reachable. */
  protected hasLongSceneMetadata(row: Row): boolean {
    return (
      row.title.length > 70 ||
      (row.studio?.length ?? 0) > 32 ||
      row.performers.join(', ').length > 48 ||
      (row.diagnostics?.detail?.length ?? 0) > 110
    );
  }
  private blockerLabel(id: string): string {
    return this.blockers.find((blocker) => blocker.id === id)?.label ?? id;
  }
  private sortLabel(sort: string): string {
    return sort === 'OLDEST'
      ? 'Oldest request'
      : sort === 'ACTIVITY'
        ? 'Latest activity'
        : 'Needs attention first';
  }
  protected setDraftStage(value: string): void {
    if (value === this.draftStage) return;
    this.draftStage = value;
    this.draftRevision++;
  }
  protected setDraftQ(value: string): void {
    const next = value ?? '';
    if (next === this.draftQ) return;
    this.draftQ = next;
    this.draftRevision++;
  }
  protected setDraftBlocker(value: string): void {
    const next = value ?? '';
    if (next === this.draftBlocker) return;
    this.draftBlocker = next;
    this.draftRevision++;
  }
  protected setDraftSort(value: string): void {
    if (value === this.draftSort) return;
    this.draftSort = value;
    this.draftRevision++;
  }
  /** Revert the controls to the applied scope. Never requests, navigates or drops selection. */
  protected discardDraft(event?: Event): void {
    if (!this.committed || !this.isDirty()) return;
    this.draftRevision++;
    this.syncDraft(this.committed);
    if (!event || (event instanceof MouseEvent && event.detail === 0)) {
      this.applyButton?.nativeElement.focus();
    }
  }
  private params(scope: Scope, page: number, perPage: number) {
    const params = new HttpParams()
      .set('page', page)
      .set('perPage', perPage)
      .set('lifecycle', scope.stage)
      .set('sort', scope.sort)
      .set('q', scope.q);
    return scope.blocker ? params.set('blocker', scope.blocker) : params;
  }
  protected load() {
    const scope = this.committed;
    if (!scope) return;
    const page = this.page;
    const target = this.targetKey(scope, page);
    const generation = ++this.generation;
    this.loading.set(true);
    this.http
      .get<Table>('/api/acquisition/table', { params: this.params(scope, page, PAGE_SIZE) })
      .subscribe({
        next: (data) => {
          if (generation !== this.generation || this.committed !== scope || this.page !== page)
            return;
          this.data.set(data);
          this.loadedTarget = target;
          this.loading.set(false);
          this.loadError.set(null);
          if (
            this.selected().length &&
            this.selectionSnapshot &&
            data.selectionVersion !== this.selectionSnapshot
          )
            this.selectionChanged.set(true);
          if (!data.items.length && data.total && page > 1)
            this.navigate(Math.ceil(data.total / data.perPage));
        },
        error: () => {
          if (generation !== this.generation || this.committed !== scope || this.page !== page)
            return;
          this.loading.set(false);
          this.loadError.set(
            this.loadedTarget === target
              ? 'The acquisition overview could not be refreshed. Previous observations are retained.'
              : 'The acquisition overview could not be loaded for this scope. Check the service and retry.',
          );
        },
      });
  }
  /** Commit the draft filters exactly once, reset to page one and drop the old scope. */
  protected apply() {
    const next = this.draftScope();
    if (!this.committed || !this.sameScope(this.committed, next)) {
      this.clear();
      this.committed = next;
      this.invalidateRows();
    }
    this.navigate(1);
  }
  protected navigate(page: number) {
    const scope = this.committed;
    if (!scope) return;
    const target = Math.max(1, Math.floor(page));
    const pageChanged = target !== this.page;
    this.page = target;
    if (pageChanged) this.invalidateRows();
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: {
        lifecycle: scope.stage === 'ANY' ? null : scope.stage,
        q: scope.q || null,
        blocker: scope.blocker || null,
        sort: scope.sort === 'ATTENTION' ? null : scope.sort,
        page: this.page === 1 ? null : this.page,
      },
    });
    this.load();
  }
  protected label(stage: string) {
    return this.stages.find((s) => s.id === stage)?.label ?? stage;
  }
  protected routerUrl() {
    return this.router.url;
  }
  protected count(stage: string): number | null {
    const data = this.data();
    return !data
      ? null
      : stage === 'ANY'
        ? data.trackedCount
        : data.countsByLifecycle[stage as keyof AcquisitionCountsByLifecycle];
  }
  protected blockerCount(id: string): number | null {
    const data = this.data();
    return data ? (data.blockerCounts?.[id] ?? 0) : null;
  }
  protected selectAllLabel(): string {
    if (this.selecting()) return 'Selecting…';
    const data = this.data();
    return data ? `Select all matching (${data.total})` : 'Select all matching';
  }
  protected matchingLabel(): string {
    const data = this.data();
    return data ? `${data.total} matching` : 'total unknown';
  }
  /** Honest freshness for the last completed check; no record is stated, never guessed. */
  protected checkedLabel(row: Row): string {
    const checked = this.checkedDate(row);
    if (!checked) return 'No check recorded yet';
    const minutes = Math.floor((Date.now() - checked.getTime()) / 60_000);
    if (minutes < 0) return 'No valid check time';
    if (minutes < 1) return 'Last checked just now';
    if (minutes < 60) return `Last checked ${minutes} min ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 48) return `Last checked ${hours} h ago`;
    const days = Math.floor(hours / 24);
    return `Last checked ${days} ${days === 1 ? 'day' : 'days'} ago`;
  }
  protected isCheckMissing(row: Row): boolean {
    return !this.checkedDate(row);
  }
  private checkedDate(row: Row): Date | null {
    if (!row.checkedAt) return null;
    const checked = new Date(row.checkedAt);
    return Number.isNaN(checked.getTime()) ? null : checked;
  }
  /** One GET for the same committed page and filters; no Apply, Refresh or POST. */
  protected retryLoad(): void {
    if (this.loading()) return;
    this.load();
  }
  protected selectedRow(id: string) {
    return this.selected().some((r) => r.id === id);
  }
  /** How many selected rows are not on the page currently shown. */
  protected offPageCount() {
    const visible = new Set((this.data()?.items ?? []).map((row) => row.id));
    return this.selected().filter((row) => !visible.has(row.id)).length;
  }
  protected toggle(row: Row) {
    if (this.isDirty()) return;
    this.selected.update((rows) =>
      rows.some((r) => r.id === row.id) ? rows.filter((r) => r.id !== row.id) : [...rows, row],
    );
    this.captureSelectionSnapshot();
  }
  protected clear() {
    this.selectionGeneration++;
    this.selecting.set(false);
    this.selected.set([]);
    this.selectionSnapshot = null;
    this.verifiedVersion = null;
    this.verifiedTotal = null;
    this.selectionChanged.set(false);
    this.selectionRevision++;
    this.verificationGeneration++;
  }
  protected pageSelected() {
    return (
      !!this.data()?.items.length && this.data()!.items.every((row) => this.selectedRow(row.id))
    );
  }
  protected togglePage() {
    if (this.isDirty()) return;
    const rows = this.data()?.items ?? [];
    const remove = this.pageSelected();
    const ids = new Set(rows.map((r) => r.id));
    this.selected.update((current) =>
      remove
        ? current.filter((r) => !ids.has(r.id))
        : [...new Map([...current, ...rows].map((r) => [r.id, r])).values()],
    );
    this.captureSelectionSnapshot();
  }
  private captureSelectionSnapshot() {
    this.selectionRevision++;
    this.verificationGeneration++;
    this.selectionSnapshot = this.selected().length
      ? (this.data()?.selectionVersion ?? null)
      : null;
    this.selectionChanged.set(false);
    this.verifiedVersion = null;
    this.verifiedTotal = null;
  }
  protected async selectAll() {
    if (this.selecting() || this.isDirty()) return;
    const scope = this.committed;
    if (!scope) return;
    const draftRevision = this.draftRevision;
    const draftUnchanged = () => draftRevision === this.draftRevision && !this.isDirty();
    const version = ++this.selectionGeneration;
    this.selecting.set(true);
    const rows = new Map<string, Row>();
    let snapshot: string | undefined;
    try {
      for (let page = 1; page <= MAX_SELECTION_PAGES; page++) {
        const response = await firstValueFrom(
          this.http.get<Table>('/api/acquisition/table', {
            params: this.params(scope, page, SELECTION_PAGE_SIZE),
          }),
        );
        if (version !== this.selectionGeneration || this.committed !== scope || !draftUnchanged())
          return;
        if (snapshot && snapshot !== response.selectionVersion) throw new Error('Queue changed');
        snapshot = response.selectionVersion;
        if (response.page !== page || (response.hasMore && !response.items.length))
          throw new Error('Incomplete selection');
        for (const row of response.items) {
          if (rows.has(row.id)) throw new Error('Queue changed');
          rows.set(row.id, row);
        }
        if (!response.hasMore) {
          if (rows.size !== response.total) throw new Error('Queue changed');
          if (!draftUnchanged()) return;
          this.selected.set([...rows.values()]);
          this.selectionRevision++;
          this.verificationGeneration++;
          this.selectionSnapshot = response.selectionVersion;
          this.selectionChanged.set(false);
          this.verifiedVersion = null;
          this.verifiedTotal = null;
          return;
        }
      }
      throw new Error('Selection too large');
    } catch {
      if (
        version === this.selectionGeneration &&
        this.draftRevision === draftRevision &&
        !this.isDirty()
      )
        this.message.set(
          'Could not select all matching requests. Previous selection is unchanged; refresh and retry.',
        );
    } finally {
      if (version === this.selectionGeneration) this.selecting.set(false);
    }
  }
  /**
   * Recheck the exact selected identities against the committed scope. Preview scans every
   * page once and pins the server selection version; confirm only accepts that same version,
   * the same unique identities and an unchanged selection state on both sides of its request.
   */
  protected readonly verifySelection: SelectionVerifier = async (
    ids: string[],
    phase: SelectionCheckPhase,
  ): Promise<SelectionCheckResult> => {
    const scope = this.committed;
    if (!scope)
      return { ok: false, message: 'The acquisition scope changed. Review the selection again.' };
    if (!ids.length) return { ok: false, message: 'No requests are selected.' };
    if (!this.uniqueIds(ids))
      return { ok: false, message: 'The selection is not valid. Review the selection again.' };
    const generation = ++this.verificationGeneration;
    const revision = this.selectionRevision;
    const current = () =>
      generation === this.verificationGeneration &&
      revision === this.selectionRevision &&
      this.committed === scope;
    const changed: SelectionCheckResult = {
      ok: false,
      message:
        'The acquisition queue or scope changed while the selection was checked. Review it again.',
    };
    const incomplete: SelectionCheckResult = {
      ok: false,
      message: 'The selection could not be checked completely. Review it again.',
    };
    if (phase === 'confirm') {
      const expectedVersion = this.verifiedVersion;
      const expectedTotal = this.verifiedTotal;
      if (
        !expectedVersion ||
        expectedTotal === null ||
        this.selectionSnapshot !== expectedVersion ||
        !this.sameSelection(ids, this.selectionIds())
      )
        return {
          ok: false,
          message:
            'The selection changed after this preview. Review the selection again before confirming.',
        };
      const response = await firstValueFrom(
        this.http.get<Table>('/api/acquisition/table', {
          params: this.params(scope, 1, PAGE_SIZE),
        }),
      );
      if (!current()) return changed;
      if (!this.sameSelection(ids, this.selectionIds())) return changed;
      if (
        !this.verifiedVersion ||
        this.verifiedVersion !== expectedVersion ||
        this.selectionSnapshot !== expectedVersion
      )
        return {
          ok: false,
          message:
            'The selection changed after this preview. Review the selection again before confirming.',
        };
      if (
        response.page !== 1 ||
        response.perPage !== PAGE_SIZE ||
        response.total !== expectedTotal ||
        expectedTotal < ids.length
      )
        return incomplete;
      const version = response.selectionVersion;
      if (typeof version !== 'string' || !version) return incomplete;
      if (version !== expectedVersion)
        return {
          ok: false,
          message:
            'The acquisition queue changed after this preview. Review the selection again before confirming.',
        };
      return { ok: true };
    }
    const rows = new Map<string, Row>();
    let version: string | null = null;
    let total: number | null = null;
    for (let page = 1; page <= MAX_SELECTION_PAGES; page++) {
      const response = await firstValueFrom(
        this.http.get<Table>('/api/acquisition/table', {
          params: this.params(scope, page, SELECTION_PAGE_SIZE),
        }),
      );
      if (!current()) return changed;
      if (response.page !== page) return incomplete;
      if (!Number.isInteger(response.total) || response.total < 0) return incomplete;
      if (total === null) total = response.total;
      else if (total !== response.total) return incomplete;
      const scannedVersion = response.selectionVersion;
      if (typeof scannedVersion !== 'string' || !scannedVersion) return incomplete;
      if (version !== null && version !== scannedVersion)
        return {
          ok: false,
          message:
            'The acquisition queue changed while the selection was checked. Review it again.',
        };
      version = scannedVersion;
      if (response.hasMore && !response.items.length) return incomplete;
      for (const row of response.items) {
        if (rows.has(row.id)) return incomplete;
        rows.set(row.id, row);
      }
      if (total !== null && rows.size > total) return incomplete;
      if (!response.hasMore) {
        if (rows.size !== total) return incomplete;
        break;
      }
      if (page === MAX_SELECTION_PAGES)
        return {
          ok: false,
          message: 'The selection is too large to verify safely. Narrow the filters and try again.',
        };
    }
    for (const id of ids) {
      const selected = this.selected().find((row) => row.id === id);
      const latest = rows.get(id);
      if (!selected || !latest)
        return {
          ok: false,
          message:
            'A selected request is no longer in this scope. Clear the selection and choose again.',
        };
      if (
        latest.status.state !== selected.status.state ||
        (latest.reconciliation?.condition ?? null) !== (selected.reconciliation?.condition ?? null)
      )
        return {
          ok: false,
          message: 'A selected request changed in the queue. Review it before continuing.',
        };
    }
    if (!current()) return changed;
    if (!this.sameSelection(ids, this.selectionIds()))
      return {
        ok: false,
        message: 'The selection changed while it was checked. Review it again before continuing.',
      };
    if (!version) return incomplete;
    if (total === null) return incomplete;
    this.verifiedVersion = version;
    this.verifiedTotal = total;
    this.selectionSnapshot = version;
    this.selectionChanged.set(false);
    return { ok: true };
  };
  protected refresh() {
    if (this.loading()) return;
    this.loading.set(true);
    this.message.set('Refreshing service observations…');
    this.http.post('/api/indexing/sync', {}, { params: { job: 'acquisition' } }).subscribe({
      next: () => {
        this.http.post('/api/acquisition/diagnostics/refresh', {}).subscribe({
          next: () => {
            this.message.set('Observations refreshed.');
            this.load();
          },
          error: () => {
            this.message.set('Some diagnostic observations could not be refreshed.');
            this.load();
          },
        });
      },
      error: () => {
        this.message.set(
          'Refresh did not finish. Check integrations or retry after the current sync.',
        );
        this.load();
      },
    });
  }
  protected actionsFinished() {
    this.selectionMode.set(false);
    this.clear();
    this.load();
  }
  ngOnDestroy() {
    this.generation++;
    this.clear();
    clearInterval(this.timer);
    this.sub?.unsubscribe();
  }
}
