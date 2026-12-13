import { HttpErrorResponse } from '@angular/common/http';
import { inject } from '@angular/core';
import { ResolveFn } from '@angular/router';
import { TimeoutError, of } from 'rxjs';
import { catchError, map, timeout } from 'rxjs/operators';
import { DiscoveryCapabilitiesService } from './discovery-capabilities.service';
import {
  discoveryCapabilitiesFailure,
  type DiscoveryCapabilitiesFailedRouteData,
  type DiscoveryCapabilitiesRouteData,
} from './discovery-capabilities.route-state';

/**
 * Bounded capabilities fetch. A slow or failed request resolves to an explicit
 * failed state instead of blocking navigation, and every fresh route entry asks
 * the server again so configuration changes are never cached across entries.
 */
export const DISCOVERY_CAPABILITIES_TIMEOUT_MS = 10_000;

function failureFromError(error: unknown): DiscoveryCapabilitiesFailedRouteData {
  if (error instanceof TimeoutError) {
    return discoveryCapabilitiesFailure('timeout');
  }
  if (error instanceof HttpErrorResponse) {
    return discoveryCapabilitiesFailure(error.status === 404 ? 'not-found' : 'http');
  }
  return discoveryCapabilitiesFailure('unexpected');
}

export const discoveryCapabilitiesResolver: ResolveFn<DiscoveryCapabilitiesRouteData> = () => {
  const service = inject(DiscoveryCapabilitiesService);
  return service.getCapabilities().pipe(
    timeout({ first: DISCOVERY_CAPABILITIES_TIMEOUT_MS }),
    map((result) =>
      result.ok
        ? { status: 'ready' as const, capabilities: result.capabilities }
        : discoveryCapabilitiesFailure('malformed'),
    ),
    catchError((error: unknown) => of(failureFromError(error))),
  );
};
