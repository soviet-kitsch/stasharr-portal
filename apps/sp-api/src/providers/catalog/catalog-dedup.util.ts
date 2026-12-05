import {
  CATALOG_PROVIDER_PRIORITY,
  type CatalogProviderKey,
  type DiscoverySource,
  buildCatalogSceneRef,
  parseCatalogSceneRef,
} from './catalog-provider.util';
import { sceneSourceUrl } from './catalog-source-identity.service';

export interface DeduplicatableScene {
  rawId: string;
  title: string;
  details: string | null;
  imageUrl: string | null;
  studioId: string | null;
  studioName: string | null;
  studioImageUrl: string | null;
  date: string | null;
  releaseDate: string | null;
  productionDate: string | null;
  duration: number | null;
  source: DiscoverySource;
  sourceUrls?: string[];
  performerNames?: string[];
}

export interface CatalogEntityRef<
  T extends DiscoverySource = CatalogProviderKey,
> {
  provider: T;
  rawId: string;
}

export interface DeduplicatedSceneResult<T extends DeduplicatableScene> {
  scene: T;
  sources: T['source'][];
  matchedRefs: CatalogEntityRef<T['source']>[];
}

export function buildSceneSourceRef(
  source: DiscoverySource,
  id: string,
): string | null {
  return source === 'STASH' ? `STASH|${id}` : buildCatalogSceneRef(source, id);
}

export function linkedSceneSources(
  refs: readonly string[],
): CatalogProviderKey[] {
  return [
    ...new Set(
      refs.flatMap((ref) => {
        const catalogRef = parseCatalogSceneRef(ref);
        return catalogRef ? [catalogRef.providerKey] : [];
      }),
    ),
  ];
}

export interface DeduplicatablePerformer {
  rawId: string;
  name: string;
  aliases?: string[];
  gender: string | null;
  birthDate?: string | null;
  sceneCount: number;
  isFavorite: boolean;
  imageUrl: string | null;
  source: DiscoverySource;
}

export interface DeduplicatedPerformerResult<T extends DeduplicatablePerformer> {
  performer: T;
  sources: T['source'][];
  matchedRefs: CatalogEntityRef<T['source']>[];
}

export function normalizeComparableText(
  value: string | null | undefined,
): string {
  if (!value) {
    return '';
  }

  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function buildCrossRefGroupMap(
  rows: ReadonlyArray<{
    linkedCatalogRefs: readonly string[];
    stashSceneId?: string;
  }>,
): Map<string, string> {
  const parent = new Map<string, string>();
  const find = (key: string): string => {
    let current = key;
    while (parent.get(current) && parent.get(current) !== current) {
      current = parent.get(current)!;
    }
    let walk = key;
    while (parent.get(walk) && parent.get(walk) !== current) {
      const next = parent.get(walk)!;
      parent.set(walk, current);
      walk = next;
    }
    return current;
  };
  const union = (a: string, b: string) => {
    if (!parent.has(a)) parent.set(a, a);
    if (!parent.has(b)) parent.set(b, b);
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) {
      parent.set(rb, ra);
    }
  };

  for (const row of rows) {
    const refs = row.linkedCatalogRefs
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    if (row.stashSceneId) refs.push(`STASH|${row.stashSceneId}`);
    if (refs.length < 2) {
      continue;
    }
    const anchor = refs[0];
    for (const ref of refs) {
      union(anchor, ref);
    }
  }

  const groups = new Map<string, string>();
  for (const key of parent.keys()) {
    groups.set(key, find(key));
  }
  return groups;
}

export function deduplicateScenes<T extends DeduplicatableScene>(
  items: readonly T[],
  crossRefGroups?: ReadonlyMap<string, string>,
): DeduplicatedSceneResult<T>[] {
  const ordered = [...items].sort(
    (a, b) => sceneSourcePriority(a.source) - sceneSourcePriority(b.source),
  );

  interface WinnerRecord {
    result: DeduplicatedSceneResult<T>;
    crossRefGroup: string | null;
    normalizedUrls: Set<string>;
    releaseDate: string | null;
    normalizedTitle: string;
    normalizedStudio: string;
    duration: number | null;
    normalizedPerformers: Set<string>;
  }

  const winners: WinnerRecord[] = [];
  const byCrossRefGroup = new Map<string, WinnerRecord>();
  const byNormalizedUrl = new Map<string, WinnerRecord>();

  for (const item of ordered) {
    const refKey = buildSceneSourceRef(item.source, item.rawId);
    const groupKey = refKey ? (crossRefGroups?.get(refKey) ?? null) : null;
    const normalizedUrls = new Set(
      (item.sourceUrls ?? [])
        .map((url) => sceneSourceUrl(url))
        .filter((url): url is string => !!url),
    );
    const releaseDate = normalizeDate(
      item.releaseDate ?? item.productionDate ?? item.date,
    );
    const normalizedTitle = normalizeComparableText(item.title);
    const normalizedStudio = normalizeComparableText(item.studioName);
    const duration =
      typeof item.duration === 'number' && item.duration > 0
        ? item.duration
        : null;
    const normalizedPerformers = new Set(
      (item.performerNames ?? [])
        .map((name) => normalizeComparableText(name))
        .filter((name) => name.length > 0),
    );

    let match: WinnerRecord | null = null;

    if (groupKey && byCrossRefGroup.has(groupKey)) {
      match = byCrossRefGroup.get(groupKey)!;
    }

    if (!match) {
      for (const url of normalizedUrls) {
        const hit = byNormalizedUrl.get(url);
        if (hit) {
          match = hit;
          break;
        }
      }
    }

    if (
      !match &&
      item.source !== 'STASH' &&
      releaseDate &&
      normalizedTitle.length >= 4
    ) {
      match =
        winners.find((candidate) => {
          if (candidate.result.scene.source === item.source) {
            return false;
          }
          if (
            candidate.releaseDate !== releaseDate ||
            candidate.normalizedTitle !== normalizedTitle
          ) {
            return false;
          }
          const studioMatch =
            candidate.normalizedStudio.length >= 3 &&
            normalizedStudio.length >= 3 &&
            (candidate.normalizedStudio === normalizedStudio ||
              (candidate.normalizedStudio.length >= 4 &&
                normalizedStudio.length >= 4 &&
                (candidate.normalizedStudio.includes(normalizedStudio) ||
                  normalizedStudio.includes(candidate.normalizedStudio))));
          const durationMatch =
            candidate.duration !== null &&
            duration !== null &&
            Math.abs(candidate.duration - duration) <= 30;
          let performerMatch = false;
          for (const performer of normalizedPerformers) {
            if (candidate.normalizedPerformers.has(performer)) {
              performerMatch = true;
              break;
            }
          }
          return studioMatch || durationMatch || performerMatch;
        }) ?? null;
    }

    if (match) {
      if (!match.result.sources.includes(item.source)) {
        match.result.sources = sortSources([
          ...match.result.sources,
          item.source,
        ]);
      }
      if (
        !match.result.matchedRefs.some(
          (ref) => ref.provider === item.source && ref.rawId === item.rawId,
        )
      ) {
        match.result.matchedRefs.push({
          provider: item.source,
          rawId: item.rawId,
        });
      }
      const winnerScene = { ...match.result.scene };
      if (!winnerScene.imageUrl && item.imageUrl) {
        winnerScene.imageUrl = item.imageUrl;
      }
      if (!winnerScene.details && item.details) {
        winnerScene.details = item.details;
      }
      if (!winnerScene.duration && item.duration) {
        winnerScene.duration = item.duration;
      }
      if (!winnerScene.studioName && item.studioName) {
        winnerScene.studioName = item.studioName;
      }
      if (!winnerScene.releaseDate && item.releaseDate) {
        winnerScene.releaseDate = item.releaseDate;
      }
      match.result.scene = winnerScene;
      for (const url of normalizedUrls) {
        match.normalizedUrls.add(url);
        byNormalizedUrl.set(url, match);
      }
      if (groupKey && !byCrossRefGroup.has(groupKey)) {
        byCrossRefGroup.set(groupKey, match);
      }
      continue;
    }

    const record: WinnerRecord = {
      result: {
        scene: item,
        sources: [item.source],
        matchedRefs: [{ provider: item.source, rawId: item.rawId }],
      },
      crossRefGroup: groupKey,
      normalizedUrls,
      releaseDate,
      normalizedTitle,
      normalizedStudio,
      duration,
      normalizedPerformers,
    };
    winners.push(record);
    if (groupKey) {
      byCrossRefGroup.set(groupKey, record);
    }
    for (const url of normalizedUrls) {
      byNormalizedUrl.set(url, record);
    }
  }

  return winners.map((entry) => entry.result);
}

export function deduplicatePerformers<T extends DeduplicatablePerformer>(
  items: readonly T[],
): DeduplicatedPerformerResult<T>[] {
  const ordered = [...items].sort(
    (a, b) => sceneSourcePriority(a.source) - sceneSourcePriority(b.source),
  );

  interface PerformerWinner {
    result: DeduplicatedPerformerResult<T>;
    normalizedName: string;
    normalizedAliases: Set<string>;
    gender: string | null;
    birthDate: string | null;
  }

  const winners: PerformerWinner[] = [];

  for (const item of ordered) {
    const normalizedName = normalizeComparableText(item.name);
    const normalizedAliases = new Set(
      (item.aliases ?? [])
        .map((alias) => normalizeComparableText(alias))
        .filter((alias) => alias.length > 0),
    );
    const birthDate = normalizeDate(item.birthDate);
    const gender = normalizePerformerGenderForDedup(item.gender);

    const match =
      winners.find((candidate) => {
        if (candidate.result.performer.source === item.source) {
          return false;
        }
        if (
          candidate.gender &&
          gender &&
          candidate.gender !== gender
        ) {
          return false;
        }
        if (
          candidate.birthDate &&
          birthDate &&
          candidate.birthDate !== birthDate
        ) {
          return false;
        }
        if (
          normalizedName.length > 0 &&
          candidate.normalizedName === normalizedName
        ) {
          return true;
        }
        if (candidate.birthDate && birthDate && candidate.birthDate === birthDate) {
          return (
            candidate.normalizedAliases.has(normalizedName) ||
            normalizedAliases.has(candidate.normalizedName)
          );
        }
        return false;
      }) ?? null;

    if (match) {
      if (!match.result.sources.includes(item.source)) {
        match.result.sources = sortSources([
          ...match.result.sources,
          item.source,
        ]);
      }
      if (
        !match.result.matchedRefs.some(
          (ref) => ref.provider === item.source && ref.rawId === item.rawId,
        )
      ) {
        match.result.matchedRefs.push({
          provider: item.source,
          rawId: item.rawId,
        });
      }
      const winner = { ...match.result.performer };
      winner.isFavorite = winner.isFavorite || item.isFavorite;
      winner.sceneCount = Math.max(winner.sceneCount, item.sceneCount);
      if (!winner.imageUrl && item.imageUrl) {
        winner.imageUrl = item.imageUrl;
      }
      if (!winner.gender && item.gender) {
        winner.gender = item.gender;
      }
      match.result.performer = winner;
      for (const alias of normalizedAliases) {
        match.normalizedAliases.add(alias);
      }
      continue;
    }

    winners.push({
      result: {
        performer: item,
        sources: [item.source],
        matchedRefs: [{ provider: item.source, rawId: item.rawId }],
      },
      normalizedName,
      normalizedAliases,
      gender,
      birthDate,
    });
  }

  return winners.map((entry) => entry.result);
}

function sortSources<T extends DiscoverySource>(sources: readonly T[]): T[] {
  return [...sources].sort(
    (a, b) => sceneSourcePriority(a) - sceneSourcePriority(b),
  );
}

export function sceneSourcePriority(source: DiscoverySource): number {
  return source === 'STASH' ? 3 : CATALOG_PROVIDER_PRIORITY[source];
}

function normalizeDate(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }

  const trimmed = value.trim();
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed);
  return match ? match[1] : null;
}

function normalizePerformerGenderForDedup(
  gender: string | null | undefined,
): string | null {
  if (!gender || gender === 'UNKNOWN') {
    return null;
  }
  return gender;
}
