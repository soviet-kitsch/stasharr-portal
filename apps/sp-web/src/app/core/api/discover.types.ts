import { type DiscoverySource } from './discovery-source';
import { CatalogProviderType } from './integrations.types';

export type SceneStatusState =
  | 'NOT_REQUESTED'
  | 'REQUESTED'
  | 'DOWNLOADING'
  | 'IMPORT_PENDING'
  | 'AVAILABLE'
  | 'FAILED';

export interface SceneStatus {
  state: SceneStatusState;
}

export function isSceneStatusRequestable(status: Pick<SceneStatus, 'state'>): boolean {
  return status.state === 'NOT_REQUESTED';
}

/** Server evidence for one merged cross-source identity, in canonical order. */
export const CATALOG_MATCH_REASONS = [
  'CROSS_REFERENCE',
  'SOURCE_URL',
  'SCENE_METADATA',
  'PERFORMER_METADATA',
] as const;

export type CatalogMatchReason = (typeof CATALOG_MATCH_REASONS)[number];

export interface CatalogMatchProvenance {
  /** Plain-language phrases for explicit catalog links, canonical order. */
  readonly explicit: readonly string[];
  /** Plain-language phrases for inferred metadata agreement, canonical order. */
  readonly inferred: readonly string[];
  /** Quiet sentence that keeps links and inferred agreement separate. */
  readonly summary: string;
}

const CATALOG_MATCH_REASON_COPY: Readonly<
  Record<CatalogMatchReason, { text: string; explicit: boolean }>
> = {
  CROSS_REFERENCE: { text: 'library links', explicit: true },
  SOURCE_URL: { text: 'matching scene URLs', explicit: false },
  SCENE_METADATA: { text: 'similar scene details', explicit: false },
  PERFORMER_METADATA: { text: 'similar performer profiles', explicit: false },
};

function isCatalogMatchReason(value: unknown): value is CatalogMatchReason {
  return typeof value === 'string' && (CATALOG_MATCH_REASONS as readonly string[]).includes(value);
}

/**
 * Translate server match evidence into one quiet, plain-language line. Only
 * recognized reasons survive, each once and in canonical order. An absent,
 * empty or entirely unsupported list yields null so legacy and single-source
 * rows render exactly as before.
 */
export function catalogMatchProvenance(
  reasons: readonly unknown[] | null | undefined,
): CatalogMatchProvenance | null {
  if (!Array.isArray(reasons) || reasons.length === 0) {
    return null;
  }

  const present = new Set<CatalogMatchReason>();
  for (const reason of reasons) {
    if (isCatalogMatchReason(reason)) {
      present.add(reason);
    }
  }

  if (present.size === 0) {
    return null;
  }

  const explicit: string[] = [];
  const inferred: string[] = [];
  for (const reason of CATALOG_MATCH_REASONS) {
    if (!present.has(reason)) {
      continue;
    }
    const copy = CATALOG_MATCH_REASON_COPY[reason];
    (copy.explicit ? explicit : inferred).push(copy.text);
  }

  return { explicit, inferred, summary: [...explicit, ...inferred].join(' · ') };
}

export interface DiscoverItem {
  id: string;
  title: string;
  description: string | null;
  imageUrl: string | null;
  cardImageUrl: string | null;
  studioId: string | null;
  studio: string | null;
  studioImageUrl: string | null;
  releaseDate: string | null;
  duration: number | null;
  type: 'SCENE';
  source: DiscoverySource;
  sources?: DiscoverySource[];
  viewUrl?: string;
  status: SceneStatus;
  /** Evidence for a merged cross-source identity; absent on single-source rows. */
  matchReasons?: CatalogMatchReason[];
}

/** UTC sample dates behind one ranked ThePornDB Trending row. */
export interface SceneTrendingEvidence {
  baselineDate: string;
  latestObservationDate: string;
  observedDays: number;
  growth: number;
  confidence: 'EARLY' | 'SEVEN_DAY' | 'GAP';
}

export interface DiscoverResponse {
  total: number;
  page: number;
  perPage: number;
  hasMore: boolean;
  items: DiscoverItem[];
  /** Absent on legacy responses; an absent kind means an exact total. */
  totalKind?: SceneFeedTotalKind;
  /** True when a bounded or failed source slice means the page is partial. */
  limited?: boolean;
}

export interface SceneExplorerItem extends DiscoverItem {
  requestable: boolean;
  /** Present only when the row's samples back the ranking it is shown in. */
  trendingEvidence?: SceneTrendingEvidence;
}

export interface ScenesFeedTrendingStatus {
  provider: 'TPDB';
  state: 'BUILDING' | 'READY' | 'STALE' | 'FAILED';
  trackedCount: number;
  rankedCount: number;
  /** Ranked scenes with positive growth before feed filters; absent on legacy responses. */
  growthCount?: number;
  lastUpdatedAt: string | null;
  /** Age of the last publication at response time; absent on legacy responses. */
  lastUpdatedAgeSeconds?: number | null;
  /** True when the latest refresh attempt failed; absent on legacy responses. */
  lastAttemptFailed?: boolean;
  /** True when a scheduled refresh was missed; absent on legacy responses. */
  missedRun?: boolean;
  lastError: string | null;
}

/** How trustworthy the numeric catalog total is for the current feed. */
export type SceneFeedTotalKind = 'EXACT' | 'ESTIMATED' | 'UNKNOWN';

export type SceneFeedCoverageState = 'OK' | 'FAILED' | 'DEGRADED' | 'EXCLUDED';

export type SceneFeedCoverageReason =
  | 'RATE_LIMITED'
  | 'TIMEOUT'
  | 'UNAVAILABLE'
  | 'INCOMPLETE'
  | 'FILTER'
  | 'LIMIT'
  | 'BUILDING'
  | 'STALE'
  | 'UNSUPPORTED';

/** Per-source completeness for one combined feed response. */
export interface SceneFeedCoverageEntry {
  source: DiscoverySource;
  state: SceneFeedCoverageState;
  reason?: SceneFeedCoverageReason;
  retryAfterMs?: number;
}

/** Continuation options for the combined Scenes feed. */
export interface ScenesFeedContinuation {
  /** Opaque per-source cursor returned by the previous page. */
  cursor?: string;
  /** Ask the server to retry only sources that failed on the previous page. */
  retryFailed?: boolean;
}

export interface ScenesFeedResponse {
  total: number;
  page: number;
  perPage: number;
  hasMore: boolean;
  items: SceneExplorerItem[];
  trendingStatus?: ScenesFeedTrendingStatus | null;
  /** Absent on legacy responses; treat those totals as the previous numeric total. */
  totalKind?: SceneFeedTotalKind;
  /** Opaque continuation for the next request, present even on the terminal page. */
  nextCursor?: string;
  /** Whether the combined range was capped by per-source limits. */
  limited?: boolean;
  /** Per-source coverage for failed, degraded or excluded providers. */
  coverage?: SceneFeedCoverageEntry[];
}

export type SceneFeedSort =
  | 'DATE'
  | 'TRENDING'
  | 'POPULARITY'
  | 'TITLE'
  | 'CREATED_AT'
  | 'UPDATED_AT';
export type SortDirection = 'ASC' | 'DESC';

export type SceneTagMatchMode = 'OR' | 'AND';
export type SceneFavoritesFilter = 'ALL' | 'PERFORMER' | 'STUDIO';

export interface SceneTagOption {
  id: string;
  name: string;
  description: string | null;
  aliases: string[];
}

export interface SceneImage {
  id: string;
  url: string;
  width: number | null;
  height: number | null;
}

export interface SceneTag {
  id: string;
  name: string;
  description: string | null;
}

export interface ScenePerformer {
  id: string;
  name: string;
  gender: string | null;
  isFavorite: boolean;
  imageUrl: string | null;
  cardImageUrl: string | null;
}

export interface SceneUrl {
  url: string;
  type: string | null;
}

export interface SceneStashCopy {
  id: string;
  viewUrl: string;
  width: number | null;
  height: number | null;
  label: string;
}

export interface SceneStashAvailability {
  exists: boolean;
  hasMultipleCopies: boolean;
  copies: SceneStashCopy[];
}

export interface SceneWhisparrAvailability {
  exists: boolean;
  viewUrl: string;
}

export type SceneStashCheckState =
  | 'AVAILABLE'
  | 'NOT_FOUND'
  | 'NOT_CONFIGURED'
  | 'INCOMPLETE'
  | 'UNAVAILABLE';

export interface SceneStashCheck {
  state: SceneStashCheckState;
  lastVerifiedAt: string | null;
  lastVerifiedAvailable: boolean | null;
}

export interface SceneDetails {
  id: string;
  title: string;
  description: string | null;
  imageUrl: string | null;
  images: SceneImage[];
  studioId: string | null;
  studioIsFavorite: boolean;
  studioIsNetworkFavorite: boolean;
  studioCanFavoriteNetwork: boolean;
  studio: string | null;
  studioImageUrl: string | null;
  studioUrl: string | null;
  releaseDate: string | null;
  duration: number | null;
  tags: SceneTag[];
  performers: ScenePerformer[];
  sourceUrls: SceneUrl[];
  source: CatalogProviderType;
  sources?: CatalogProviderType[];
  status: SceneStatus;
  stash: SceneStashAvailability | null;
  stashCheck?: SceneStashCheck | null;
  whisparr: SceneWhisparrAvailability | null;
  whisparrRequestable?: boolean;
  whisparrUnavailableReason?: string | null;
}

export interface SceneRequestOptionsRootFolder {
  id: number;
  path: string;
  accessible: boolean;
}

export interface SceneRequestOptionsQualityProfile {
  id: number;
  name: string;
}

export interface SceneRequestOptionsTag {
  id: number;
  label: string;
}

export interface SceneRequestOptions {
  requiresSettings?: boolean;
  plannedAction?: string;
  plannedMessage?: string;
  defaultSources?: {
    rootFolderPath: 'SAVED' | 'CONFIGURED' | 'ONLY_OPTION' | 'REQUIRED';
    qualityProfileId: 'SAVED' | 'CONFIGURED' | 'ONLY_OPTION' | 'REQUIRED';
  };
  settingsNotice?: string;
  scene: {
    stashId: string;
    title: string;
    studio: string | null;
  };
  defaults: {
    monitored: boolean;
    searchForMovie: boolean;
    rootFolderPath?: string | null;
    qualityProfileId?: number | null;
    tags?: number[];
  };
  rootFolders: SceneRequestOptionsRootFolder[];
  qualityProfiles: SceneRequestOptionsQualityProfile[];
  tags: SceneRequestOptionsTag[];
}

export interface SubmitSceneRequestPayload {
  operationKey?: string;
  monitored: boolean;
  rootFolderPath: string;
  searchForMovie: boolean;
  qualityProfileId: number;
  tags: number[];
}

export type ResumeSceneRequestPayload = Omit<
  SubmitSceneRequestPayload,
  'rootFolderPath' | 'qualityProfileId'
> &
  Partial<Pick<SubmitSceneRequestPayload, 'rootFolderPath' | 'qualityProfileId'>>;

export interface SubmitSceneRequestResponse {
  outcome?: string;
  message?: string;
  commandId?: number;
  accepted: boolean;
  alreadyExists: boolean;
  stashId: string;
  whisparrMovieId: number | null;
}

export interface FavoriteMutationResponse {
  favorited: boolean;
  alreadyFavorited: boolean;
}

export interface SceneRequestContext {
  id: string;
  title: string;
  imageUrl: string | null;
}

export type PerformerSort =
  | 'NAME'
  | 'BIRTHDATE'
  | 'SCENE_COUNT'
  | 'POPULARITY'
  | 'CAREER_START_YEAR'
  | 'DEBUT'
  | 'LAST_SCENE'
  | 'CREATED_AT'
  | 'UPDATED_AT';

export type PerformerGender =
  | 'MALE'
  | 'FEMALE'
  | 'UNKNOWN'
  | 'TRANSGENDER_MALE'
  | 'TRANSGENDER_FEMALE'
  | 'INTERSEX'
  | 'NON_BINARY';

export interface PerformerFeedItem {
  id: string;
  name: string;
  gender: PerformerGender | null;
  sceneCount: number;
  /** Present only when the provider omitted the count; `sceneCount` is then 0. */
  sceneCountKnown?: false;
  isFavorite: boolean;
  imageUrl: string | null;
  cardImageUrl: string | null;
  source?: DiscoverySource;
  sources?: DiscoverySource[];
  viewUrl?: string;
  /** Evidence for a merged cross-source identity; absent on single-source rows. */
  matchReasons?: CatalogMatchReason[];
}

export interface PerformerFeedResponse {
  total: number;
  page: number;
  perPage: number;
  hasMore: boolean;
  items: PerformerFeedItem[];
  /** Absent on legacy responses; an absent kind means an exact total. */
  totalKind?: SceneFeedTotalKind;
  /** True when a bounded local pool or window could not cover the slice. */
  limited?: boolean;
}

export interface PerformerDetailsImage {
  id: string;
  url: string;
  width: number | null;
  height: number | null;
}

export interface PerformerDetails {
  id: string;
  name: string;
  disambiguation: string | null;
  aliases: string[];
  gender: PerformerGender | null;
  birthDate: string | null;
  deathDate: string | null;
  age: number | null;
  ethnicity: string | null;
  country: string | null;
  eyeColor: string | null;
  hairColor: string | null;
  height: string | null;
  cupSize: string | null;
  bandSize: number | null;
  waistSize: number | null;
  hipSize: number | null;
  breastType: string | null;
  careerStartYear: number | null;
  careerEndYear: number | null;
  deleted: boolean;
  mergedIds: string[];
  mergedIntoId: string | null;
  isFavorite: boolean;
  createdAt: string | null;
  updatedAt: string | null;
  imageUrl: string | null;
  images: PerformerDetailsImage[];
  source?: CatalogProviderType;
  sources?: CatalogProviderType[];
}

export interface PerformerStudioOption {
  id: string;
  name: string;
  childStudios: Array<{
    id: string;
    name: string;
  }>;
}

export type StudioFeedSort = 'NAME' | 'CREATED_AT' | 'UPDATED_AT';

export interface StudioFeedChild {
  id: string;
  name: string;
}

export interface StudioFeedItem {
  id: string;
  name: string;
  isFavorite: boolean;
  isNetworkFavorite: boolean;
  canFavoriteNetwork: boolean;
  imageUrl: string | null;
  parentStudio: StudioFeedChild | null;
  childStudios: StudioFeedChild[];
  source?: DiscoverySource;
  sources?: DiscoverySource[];
  viewUrl?: string;
}

export interface StudioFeedResponse {
  total: number;
  page: number;
  perPage: number;
  hasMore: boolean;
  items: StudioFeedItem[];
  /** Absent on legacy responses; an absent kind means an exact total. */
  totalKind?: SceneFeedTotalKind;
  /** True when a bounded local pool could not cover the advertised order. */
  limited?: boolean;
}

export interface StudioDetailsImage {
  id: string;
  url: string;
  width: number | null;
  height: number | null;
}

export interface StudioDetailsUrl {
  url: string;
  type: string | null;
  siteName: string | null;
  siteUrl: string | null;
  siteIcon: string | null;
}

export interface StudioDetailsParent {
  id: string;
  name: string;
  aliases: string[];
  isFavorite: boolean;
  urls: StudioDetailsUrl[];
}

export interface StudioDetailsChild {
  id: string;
  name: string;
  aliases: string[];
  deleted: boolean;
  isFavorite: boolean;
  createdAt: string | null;
  updatedAt: string | null;
  imageUrl: string | null;
}

export interface StudioDetails {
  id: string;
  name: string;
  aliases: string[];
  deleted: boolean;
  isFavorite: boolean;
  isNetworkFavorite: boolean;
  createdAt: string | null;
  updatedAt: string | null;
  imageUrl: string | null;
  images: StudioDetailsImage[];
  urls: StudioDetailsUrl[];
  parentStudio: StudioDetailsParent | null;
  childStudios: StudioDetailsChild[];
}
