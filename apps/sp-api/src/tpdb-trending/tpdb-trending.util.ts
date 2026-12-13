import type { TpdbTrendingSceneCandidate } from '../providers/tpdb/tpdb.adapter';
import {
  TPDB_TRENDING_GROWTH_WINDOW_DAYS,
  TPDB_TRENDING_POOL_LIMIT,
  type TpdbTrendingEvidence,
  type TpdbTrendingSceneRecord,
} from './tpdb-trending.types';

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

export function formatUtcDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function isValidIsoDate(
  value: string | null | undefined,
): value is string {
  if (typeof value !== 'string' || !ISO_DATE_RE.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return (
    !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value
  );
}

export function subtractUtcDays(dateStr: string, days: number): string {
  if (!isValidIsoDate(dateStr)) {
    throw new Error(`Invalid UTC date string: ${String(dateStr)}`);
  }
  const timestamp =
    new Date(`${dateStr}T00:00:00.000Z`).getTime() - days * DAY_MS;
  return formatUtcDate(new Date(timestamp));
}

export function isWithinReleaseWindow(
  releaseDate: string | null | undefined,
  cutoffDate: string,
  todayUtc: string,
): boolean {
  if (!isValidIsoDate(releaseDate)) {
    return false;
  }
  return releaseDate >= cutoffDate && releaseDate <= todayUtc;
}

export function computeSevenDayGrowth(
  snapshots: ReadonlyArray<{ snapshotDate: string; phashSubmissions: number }>,
): {
  latestPhashCount: number;
  sevenDayGrowth: number;
  snapshotCount: number;
  evidence?: TpdbTrendingEvidence;
} {
  if (snapshots.length === 0) {
    return { latestPhashCount: 0, sevenDayGrowth: 0, snapshotCount: 0 };
  }

  const byDate = new Map<string, number>();
  for (const snapshot of snapshots) {
    if (!isValidIsoDate(snapshot.snapshotDate)) {
      continue;
    }
    const existing = byDate.get(snapshot.snapshotDate);
    if (existing === undefined || snapshot.phashSubmissions > existing) {
      byDate.set(snapshot.snapshotDate, snapshot.phashSubmissions);
    }
  }

  const sorted = [...byDate.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([snapshotDate, phashSubmissions]) => ({
      snapshotDate,
      phashSubmissions,
    }));

  if (sorted.length === 0) {
    return { latestPhashCount: 0, sevenDayGrowth: 0, snapshotCount: 0 };
  }

  const latest = sorted[sorted.length - 1];
  if (sorted.length < 2) {
    return {
      latestPhashCount: latest.phashSubmissions,
      sevenDayGrowth: 0,
      snapshotCount: 1,
    };
  }

  const targetBaselineDate = subtractUtcDays(
    latest.snapshotDate,
    TPDB_TRENDING_GROWTH_WINDOW_DAYS,
  );
  let baseline = sorted[0];
  for (let i = sorted.length - 2; i >= 0; i -= 1) {
    if (sorted[i].snapshotDate <= targetBaselineDate) {
      baseline = sorted[i];
      break;
    }
  }

  const observedDays =
    (Date.parse(latest.snapshotDate) - Date.parse(baseline.snapshotDate)) /
    DAY_MS;
  const growth = Math.max(
    0,
    latest.phashSubmissions - baseline.phashSubmissions,
  );
  const confidence =
    observedDays === TPDB_TRENDING_GROWTH_WINDOW_DAYS
      ? 'SEVEN_DAY'
      : observedDays < TPDB_TRENDING_GROWTH_WINDOW_DAYS
        ? 'EARLY'
        : 'GAP';

  return {
    latestPhashCount: latest.phashSubmissions,
    sevenDayGrowth: growth,
    snapshotCount: sorted.length,
    evidence: {
      baselineDate: baseline.snapshotDate,
      latestObservationDate: latest.snapshotDate,
      observedDays,
      growth,
      confidence,
    },
  };
}

export function selectBoundedPool(
  candidates: readonly TpdbTrendingSceneCandidate[],
  cutoffDate: string,
  todayUtc: string,
  maxSize = TPDB_TRENDING_POOL_LIMIT,
  previousActiveIds: ReadonlySet<string> = new Set(),
): TpdbTrendingSceneCandidate[] {
  const byId = new Map<string, TpdbTrendingSceneCandidate>();
  for (const candidate of candidates) {
    if (!isWithinReleaseWindow(candidate.releaseDate, cutoffDate, todayUtc)) {
      continue;
    }
    const existing = byId.get(candidate.id);
    if (!existing || candidate.phashSubmissions >= existing.phashSubmissions) {
      byId.set(candidate.id, candidate);
    }
  }

  return [...byId.values()]
    .sort((a, b) => {
      const aHasPhash = a.phashSubmissions > 0;
      const bHasPhash = b.phashSubmissions > 0;
      if (aHasPhash !== bHasPhash) {
        return aHasPhash ? -1 : 1;
      }

      if (aHasPhash && bHasPhash) {
        if (b.phashSubmissions !== a.phashSubmissions) {
          return b.phashSubmissions - a.phashSubmissions;
        }
        const dateCmp = compareDescDates(a.releaseDate, b.releaseDate);
        if (dateCmp !== 0) {
          return dateCmp;
        }
        const aTracked = previousActiveIds.has(a.id);
        const bTracked = previousActiveIds.has(b.id);
        if (aTracked !== bTracked) {
          return aTracked ? -1 : 1;
        }
        return a.id.localeCompare(b.id);
      }

      const aTracked = previousActiveIds.has(a.id);
      const bTracked = previousActiveIds.has(b.id);
      if (aTracked !== bTracked) {
        return aTracked ? -1 : 1;
      }
      const dateCmp = compareDescDates(a.releaseDate, b.releaseDate);
      if (dateCmp !== 0) {
        return dateCmp;
      }
      return a.id.localeCompare(b.id);
    })
    .slice(0, Math.max(0, maxSize));
}

export function matchesTrendingFilters(
  scene: Pick<
    TpdbTrendingSceneRecord,
    'studioId' | 'studioNetworkId' | 'performerIds' | 'tagIds'
  >,
  filters: {
    studioIds?: readonly string[];
    performerIds?: readonly string[];
    performerMode?: 'OR' | 'AND';
    tagFilter?: {
      tagIds: readonly string[];
      mode: 'OR' | 'AND';
    };
    favorites?: 'ALL' | 'PERFORMER' | 'STUDIO';
    favPerformerIds?: readonly string[];
    favStudioIds?: readonly string[];
  },
): boolean {
  const studioFilterIds = (filters.studioIds ?? [])
    .map((entry) => entry.replace(/^network:/i, '').trim())
    .filter(Boolean);
  if (studioFilterIds.length > 0) {
    const studioSet = new Set(studioFilterIds);
    const matchesStudio =
      (scene.studioId !== null && studioSet.has(scene.studioId)) ||
      (scene.studioNetworkId !== null && studioSet.has(scene.studioNetworkId));
    if (!matchesStudio) {
      return false;
    }
  }

  const performerFilterIds = (filters.performerIds ?? [])
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (performerFilterIds.length > 0) {
    const scenePerformers = new Set(scene.performerIds);
    const matchesPerformers =
      filters.performerMode === 'AND'
        ? performerFilterIds.every((id) => scenePerformers.has(id))
        : performerFilterIds.some((id) => scenePerformers.has(id));
    if (!matchesPerformers) {
      return false;
    }
  }

  const tagFilterIds = (filters.tagFilter?.tagIds ?? [])
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (tagFilterIds.length > 0) {
    const sceneTags = new Set(scene.tagIds);
    const matchesTags =
      filters.tagFilter?.mode === 'AND'
        ? tagFilterIds.every((id) => sceneTags.has(id))
        : tagFilterIds.some((id) => sceneTags.has(id));
    if (!matchesTags) {
      return false;
    }
  }

  if (filters.favorites) {
    const favPerformers = new Set(filters.favPerformerIds ?? []);
    const favStudios = new Set(filters.favStudioIds ?? []);
    const matchesFavPerformer = scene.performerIds.some((id) =>
      favPerformers.has(id),
    );
    const matchesFavStudio =
      (scene.studioId !== null && favStudios.has(scene.studioId)) ||
      (scene.studioNetworkId !== null && favStudios.has(scene.studioNetworkId));

    if (filters.favorites === 'PERFORMER' && !matchesFavPerformer) {
      return false;
    }
    if (filters.favorites === 'STUDIO' && !matchesFavStudio) {
      return false;
    }
    if (
      filters.favorites === 'ALL' &&
      !matchesFavPerformer &&
      !matchesFavStudio
    ) {
      return false;
    }
  }

  return true;
}

export function compareTrendingScenes(
  a: Pick<
    TpdbTrendingSceneRecord,
    'sevenDayGrowth' | 'releaseDate' | 'latestPhashCount' | 'tpdbSceneId'
  >,
  b: Pick<
    TpdbTrendingSceneRecord,
    'sevenDayGrowth' | 'releaseDate' | 'latestPhashCount' | 'tpdbSceneId'
  >,
  direction: 'ASC' | 'DESC' = 'DESC',
): number {
  const growthDiff = a.sevenDayGrowth - b.sevenDayGrowth;
  if (growthDiff !== 0) {
    return direction === 'ASC' ? growthDiff : -growthDiff;
  }

  const dateCmp = compareDescDates(a.releaseDate, b.releaseDate);
  if (dateCmp !== 0) {
    return dateCmp;
  }

  if (b.latestPhashCount !== a.latestPhashCount) {
    return b.latestPhashCount - a.latestPhashCount;
  }

  return a.tpdbSceneId.localeCompare(b.tpdbSceneId);
}

export function summarizeTrendingError(
  rawError: string | null | undefined,
): string | null {
  if (typeof rawError !== 'string') {
    return null;
  }
  const firstLine = rawError
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) {
    return null;
  }

  const sanitized = firstLine.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]');
  return sanitized.length > 180 ? `${sanitized.slice(0, 177)}...` : sanitized;
}

function compareDescDates(
  a: string | null | undefined,
  b: string | null | undefined,
): number {
  const aValid = isValidIsoDate(a) ? a : null;
  const bValid = isValidIsoDate(b) ? b : null;
  if (aValid && bValid) {
    return bValid.localeCompare(aValid);
  }
  if (aValid) {
    return -1;
  }
  if (bValid) {
    return 1;
  }
  return 0;
}
