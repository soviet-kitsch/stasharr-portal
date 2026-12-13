import type { PerformerSort, SceneFeedSort, StudioFeedSort } from '../api/discover.types';
import type { CatalogProviderType } from '../api/integrations.types';

/**
 * Client mirror of the server-owned discovery capability contract returned by
 * `GET /api/discovery/capabilities`.
 *
 * The server decides which source, sort and filter combinations are available.
 * This module only describes the wire shape so the web app can render those
 * decisions without carrying a second capability matrix.
 */

export const DISCOVERY_CAPABILITY_SURFACES = [
  'SCENES',
  'PERFORMERS',
  'STUDIOS',
  'PERFORMER_SCENES',
  'STUDIO_SCENES',
  'HOME',
] as const;
export type DiscoveryCapabilitySurface = (typeof DISCOVERY_CAPABILITY_SURFACES)[number];

export const DISCOVERY_CAPABILITY_SOURCES = ['ALL', 'STASHDB', 'FANSDB', 'TPDB', 'STASH'] as const;
export type DiscoveryCapabilitySource = (typeof DISCOVERY_CAPABILITY_SOURCES)[number];

/**
 * The server union is `SceneFeedSort | PerformerSort | PerformerScenesSort |
 * StudioSort`. The performer-scene sorts are a subset of `SceneFeedSort`, and
 * `DEATHDATE` exists on the server performer list but not yet on the web
 * performer feed type, so it is added explicitly here.
 */
export type DiscoveryCapabilitySort = SceneFeedSort | PerformerSort | StudioFeedSort | 'DEATHDATE';

/** Runtime list used by the safe parser to reject unknown sort values. */
export const DISCOVERY_CAPABILITY_SORTS = [
  'TRENDING',
  'POPULARITY',
  'DATE',
  'TITLE',
  'CREATED_AT',
  'UPDATED_AT',
  'NAME',
  'BIRTHDATE',
  'DEATHDATE',
  'SCENE_COUNT',
  'CAREER_START_YEAR',
  'DEBUT',
  'LAST_SCENE',
] as const satisfies readonly DiscoveryCapabilitySort[];

export type DiscoveryCapabilityMatchMode = 'OR' | 'AND';
export type DiscoveryCapabilityFavorite = 'ALL' | 'STUDIO' | 'PERFORMER';

export interface DiscoveryCapabilityFilters {
  maxPerformers: number;
  maxStudios: number;
  maxTags: number;
  performerModes: DiscoveryCapabilityMatchMode[];
  tagModes: DiscoveryCapabilityMatchMode[];
  /** Supported scene favourite scopes. Empty when the path has no favourite filter. */
  favorites: DiscoveryCapabilityFavorite[];
  /** Whether a `network:` studio id is expanded by the source. */
  networkStudios: boolean;
  gender: boolean;
  studio: boolean;
  name: boolean;
}

export interface DiscoveryCapabilitySelection {
  source: DiscoveryCapabilitySource;
  sort: DiscoveryCapabilitySort;
}

export interface DiscoveryCapabilityChoice extends DiscoveryCapabilitySelection {
  supported: boolean;
  /** Null when supported; otherwise a short, server-written reason. */
  reason: string | null;
  /** Supported replacement when unavailable; the server sends one for configured sources. */
  fallback: DiscoveryCapabilitySelection | null;
  filters: DiscoveryCapabilityFilters;
}

export interface DiscoveryCapabilitySurfaceRules {
  /** Natural route for the surface, supported unless nothing is configured yet. */
  fallback: DiscoveryCapabilitySelection;
  choices: DiscoveryCapabilityChoice[];
}

export interface DiscoveryCapabilitySourceEntry {
  source: DiscoveryCapabilitySource;
  label: string;
  configured: boolean;
}

export interface DiscoveryCapabilities {
  primarySource: CatalogProviderType | null;
  sources: DiscoveryCapabilitySourceEntry[];
  surfaces: Record<DiscoveryCapabilitySurface, DiscoveryCapabilitySurfaceRules>;
}
