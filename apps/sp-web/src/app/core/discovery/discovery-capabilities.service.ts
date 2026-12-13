import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';
import {
  parseDiscoveryCapabilities,
  type DiscoveryCapabilitiesParseResult,
} from './discovery-capabilities.parser';

export const DISCOVERY_CAPABILITIES_URL = '/api/discovery/capabilities';

/**
 * Reads the server-owned capability contract. Every response is validated here
 * so route data never exposes a partially shaped capability matrix.
 */
@Injectable({ providedIn: 'root' })
export class DiscoveryCapabilitiesService {
  private readonly http = inject(HttpClient);

  getCapabilities(): Observable<DiscoveryCapabilitiesParseResult> {
    return this.http
      .get<unknown>(DISCOVERY_CAPABILITIES_URL)
      .pipe(map((response) => parseDiscoveryCapabilities(response)));
  }
}
