import {
  Component,
  Input,
  OnDestroy,
  ViewChild,
  ViewChildren,
  ElementRef,
  QueryList,
  afterNextRender,
  computed,
  effect,
  signal,
} from '@angular/core';
import { Menu } from 'primeng/menu';
import { Tooltip } from 'primeng/tooltip';
import { MenuItem, MenuItemCommandEvent } from 'primeng/api';

export interface RowAction {
  key: string;
  label: string;
  icon: string;
  disabled?: boolean;
  href?: string;
  run?: (trigger?: HTMLElement) => void;
}

export function visibleActionCount(total: number, slots: number): number {
  return total <= slots ? total : Math.max(0, slots - 1);
}

const NO_PINNED_KEYS: string[] = [];

@Component({
  selector: 'app-responsive-actions',
  imports: [Menu, Tooltip],
  templateUrl: './responsive-actions.component.html',
  styleUrl: './responsive-actions.component.scss',
})
export class ResponsiveActionsComponent implements OnDestroy {
  private readonly items = signal<RowAction[]>([]);
  private readonly iconOnly = signal(true);
  private readonly pinnedKeys = signal(NO_PINNED_KEYS);
  protected readonly slots = signal(Number.POSITIVE_INFINITY);
  @Input({ required: true }) set actions(value: RowAction[]) {
    this.items.set(value);
  }
  @Input() set compact(value: boolean) {
    this.iconOnly.set(value);
  }
  /** Keys that always render as labelled controls, in this order; the rest go to overflow. */
  @Input() set pinned(value: string[] | null | undefined) {
    this.pinnedKeys.set(value?.length ? value : NO_PINNED_KEYS);
  }
  protected readonly compactView = this.iconOnly.asReadonly();
  protected readonly pinnedActions = computed(() => {
    const items = this.items();
    return this.pinnedKeys()
      .map((key) => items.find((action) => action.key === key))
      .filter((action): action is RowAction => !!action);
  });
  protected readonly visible = computed(() =>
    this.pinnedKeys().length ? this.pinnedActions() : this.items().slice(0, this.inlineCount()),
  );
  protected readonly hidden = computed(() => {
    if (!this.pinnedKeys().length) return this.items().slice(this.inlineCount());
    const pinned = new Set(this.pinnedKeys());
    return this.items().filter((action) => !pinned.has(action.key));
  });
  protected readonly menuItems = computed<MenuItem[]>(() =>
    this.hidden().map((action) => ({
      label: action.label,
      icon: action.icon,
      disabled: action.disabled,
      url: action.href,
      target: action.href ? '_blank' : undefined,
      command: action.run
        ? (event: MenuItemCommandEvent) => {
            this.hideTooltips();
            action.run?.(
              this.overflowTrigger?.nativeElement ??
                (event.originalEvent?.target as HTMLElement | undefined),
            );
          }
        : undefined,
    })),
  );
  private inlineCount() {
    return this.iconOnly()
      ? visibleActionCount(this.items().length, this.slots())
      : this.items().length;
  }
  @ViewChild('toolbar') private toolbar!: ElementRef<HTMLElement>;
  @ViewChild('probe') private probe!: ElementRef<HTMLElement>;
  @ViewChild('overflowTrigger') private overflowTrigger?: ElementRef<HTMLElement>;
  @ViewChild('overflow') private overflow?: Menu;
  @ViewChildren(Tooltip) private tooltips?: QueryList<Tooltip>;
  private observer?: ResizeObserver;
  private overflowSignature = '';
  private lastWidth = 0;
  private lastSize = 0;
  constructor() {
    effect(() => {
      const signature = this.hidden()
        .map((action) => action.key)
        .join('|');
      if (signature !== this.overflowSignature) {
        this.overflow?.hide();
        this.overflowSignature = signature;
      }
    });
    afterNextRender(() => {
      if (typeof ResizeObserver !== 'undefined') {
        this.observer = new ResizeObserver(() => this.measure());
        this.observer.observe(this.toolbar.nativeElement);
        this.observer.observe(this.probe.nativeElement);
      }
      this.measure();
    });
  }
  protected isPinned(key: string): boolean {
    return this.pinnedKeys().includes(key);
  }
  private measure() {
    const element = this.toolbar.nativeElement;
    const width = element.getBoundingClientRect().width;
    const size = this.probe.nativeElement.getBoundingClientRect().width;
    if (!width || !size) return;
    if (width !== this.lastWidth || size !== this.lastSize) this.overflow?.hide();
    this.lastWidth = width;
    this.lastSize = size;
    const gap = Number.parseFloat(getComputedStyle(element).columnGap) || 0;
    const count = Math.max(1, Math.floor((width + gap + 0.1) / (size + gap)));
    if (count !== this.slots()) {
      this.overflow?.hide();
      this.slots.set(count);
    }
  }
  protected activate(action: RowAction, event: Event) {
    this.hideTooltips();
    if (action.disabled) {
      event.preventDefault();
      return;
    }
    action.run?.((event.currentTarget as HTMLElement | null) ?? undefined);
  }
  protected toggleOverflow(event: Event) {
    this.hideTooltips();
    this.overflow?.toggle(event);
  }
  private hideTooltips() {
    this.tooltips?.forEach((tooltip) => tooltip.deactivate());
  }
  protected alignOverflow() {
    const panel = this.overflow?.containerViewChild()?.nativeElement as HTMLElement | undefined;
    const target = this.overflowTrigger?.nativeElement;
    const view = target?.ownerDocument.defaultView;
    if (!panel || !target || !view) return;
    const rect = target.getBoundingClientRect();
    const width = panel.offsetWidth;
    // Keep the menu's right edge on its trigger, clamping only at viewport edges.
    const left = Math.max(8, Math.min(rect.right - width, view.innerWidth - width - 8));
    panel.style.left = `${left + view.scrollX}px`;
  }
  ngOnDestroy() {
    this.observer?.disconnect();
  }
}
