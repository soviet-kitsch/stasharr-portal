import { Injectable } from '@angular/core';

export interface SceneRequestConfirmation {
  sceneId: string;
  sceneTitle: string;
  message: string;
  detail: string;
}

interface PendingConfirmation {
  routeSnapshot: unknown;
  confirmation: SceneRequestConfirmation;
}

/**
 * In-memory, one-shot handoff for a confirmation whose modal host is destroyed
 * and recreated by the same view (the Scene page reload). It is never persisted
 * and only matches the exact route snapshot and scene id of the remount.
 */
@Injectable({ providedIn: 'root' })
export class SceneRequestConfirmationHandoff {
  private pending: PendingConfirmation | null = null;

  handOff(routeSnapshot: unknown, confirmation: SceneRequestConfirmation): void {
    this.pending = { routeSnapshot, confirmation };
  }

  take(routeSnapshot: unknown, sceneId: string): SceneRequestConfirmation | null {
    const pending = this.pending;
    if (!pending) {
      return null;
    }

    // A different navigation can never consume an earlier view's handoff.
    if (pending.routeSnapshot !== routeSnapshot) {
      this.pending = null;
      return null;
    }

    // Another modal instance on the same route is not the target; keep the
    // handoff for an instance that matches the exact submitted scene id.
    if (pending.confirmation.sceneId !== sceneId) {
      return null;
    }

    this.pending = null;
    return pending.confirmation;
  }

  clear(): void {
    this.pending = null;
  }
}
