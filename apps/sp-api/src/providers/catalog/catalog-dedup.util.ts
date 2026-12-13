import {
  CATALOG_PROVIDER_PRIORITY,
  type CatalogProviderKey,
  type DiscoverySource,
  buildCatalogSceneRef,
  parseCatalogSceneRef,
} from './catalog-provider.util';
import { sceneSourceUrl } from './catalog-source-identity.service';

/**
 * Literal evidence for a merged identity. A reason is only recorded when the
 * corresponding match actually happened; it never repeats an id, URL or any
 * provider-supplied value.
 */
export const CATALOG_MATCH_REASONS = [
  'CROSS_REFERENCE',
  'SOURCE_URL',
  'SCENE_METADATA',
  'PERFORMER_METADATA',
] as const;
export type CatalogMatchReason = (typeof CATALOG_MATCH_REASONS)[number];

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
  /** Present only on a merged result; each value is substantiated evidence. */
  matchReasons?: CatalogMatchReason[];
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

/**
 * Collections whose detail URLs identify a performer, studio, category, tag,
 * network or a search page - never a scene. A canonical scene URL may also be a
 * host-root URL with the id only in the query string; that is not scene
 * evidence either.
 */
const NON_SCENE_SOURCE_URL_COLLECTIONS = new Set([
  'performer',
  'performers',
  'model',
  'models',
  'studio',
  'studios',
  'category',
  'categories',
  'search',
  'tag',
  'tags',
  'network',
  'networks',
]);

const SCENE_SOURCE_URL_COLLECTIONS = new Set([
  'scene',
  'scenes',
  'video',
  'videos',
]);

/**
 * Strict scene-evidence URL built on the shared canonicalizer plus a
 * scene-specific path check. The matcher and the combined-feed cursor both use
 * this so a non-scene link can neither merge two rows nor suppress a later one.
 */
export function sceneEvidenceUrl(value: string): string | null {
  const canonical = sceneSourceUrl(value);
  if (!canonical) {
    return null;
  }
  let segments: string[];
  try {
    segments = new URL(canonical).pathname
      .split('/')
      .filter(Boolean)
      .map((segment) => decodeURIComponent(segment).trim().toLowerCase());
  } catch {
    return null;
  }
  // A root URL with an id only in the query string has no scene path context.
  if (segments.length === 0) {
    return null;
  }
  for (let index = 0; index < segments.length; index += 1) {
    if (!NON_SCENE_SOURCE_URL_COLLECTIONS.has(segments[index])) {
      continue;
    }
    // A scene page nested under a studio/performer path is still a scene.
    const sceneFollows = segments
      .slice(index + 1)
      .some((segment) => SCENE_SOURCE_URL_COLLECTIONS.has(segment));
    if (!sceneFollows) {
      return null;
    }
  }
  return canonical;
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

export interface DeduplicatedPerformerResult<
  T extends DeduplicatablePerformer,
> {
  performer: T;
  sources: T['source'][];
  matchedRefs: CatalogEntityRef<T['source']>[];
  /** Present only on a merged result; each value is substantiated evidence. */
  matchReasons?: CatalogMatchReason[];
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

/**
 * Titles that carry no identifying information. A placeholder title can never
 * corroborate a cross-source duplicate, however many other weak fields agree.
 */
const SCENE_TITLE_PLACEHOLDERS = new Set([
  'unknown',
  'untitled',
  'untitled scene',
  'no title',
  'none',
  'null',
  'nil',
  'scene',
  'scenes',
  'video',
  'videos',
  'clip',
  'clips',
  'trailer',
  'teaser',
  'sample',
  'full scene',
  'placeholder',
  'tba',
  'tbd',
  'n a',
  'na',
]);

const PERFORMER_NAME_PLACEHOLDERS = new Set([
  'unknown',
  'unnamed',
  'none',
  'null',
  'nil',
  'performer',
  'performers',
  'model',
  'models',
  'actor',
  'actress',
  'tba',
  'tbd',
  'n a',
  'na',
]);

function hasMeaningfulText(
  value: string | null | undefined,
  minLength: number,
  placeholders: ReadonlySet<string>,
): boolean {
  const normalized = normalizeComparableText(value);
  return (
    normalized.length >= minLength &&
    !placeholders.has(normalized) &&
    !/^\d+$/.test(normalized)
  );
}

/** A title strong enough to contribute to a metadata match or signature. */
export function isMeaningfulSceneTitle(
  value: string | null | undefined,
): boolean {
  return hasMeaningfulText(value, 4, SCENE_TITLE_PLACEHOLDERS);
}

/** A studio name strong enough to corroborate a metadata match. */
export function isMeaningfulSceneStudio(
  value: string | null | undefined,
): boolean {
  return hasMeaningfulText(value, 3, SCENE_TITLE_PLACEHOLDERS);
}

function isMeaningfulPerformerName(value: string): boolean {
  return (
    value.length >= 2 &&
    !PERFORMER_NAME_PLACEHOLDERS.has(value) &&
    !/^\d+$/.test(value)
  );
}

function isMeaningfulScenePerformer(value: string): boolean {
  return (
    value.length >= 3 &&
    !PERFORMER_NAME_PLACEHOLDERS.has(value) &&
    !/^\d+$/.test(value)
  );
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    return isLeapYear(year) ? 29 : 28;
  }
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

/**
 * Rejects placeholder, out-of-range and impossible calendar dates so a shared
 * non-date cannot pair two rows or persist in a cursor signature.
 */
export function isPlausibleCalendarDate(value: string | null): boolean {
  if (!value) {
    return false;
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  return (
    year >= 1900 &&
    year <= 2100 &&
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= daysInMonth(year, month)
  );
}

/** Scene release dates use the same real-calendar rule as every date field. */
export function isPlausibleSceneReleaseDate(value: string | null): boolean {
  return isPlausibleCalendarDate(value);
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
  const refsByGroup = new Map<string, string[]>();
  for (const key of parent.keys()) {
    const root = find(key);
    const members = refsByGroup.get(root) ?? [];
    members.push(key);
    refsByGroup.set(root, members);
  }
  for (const [root, members] of refsByGroup) {
    // A group claims one identity, so it can hold at most one ref per provider.
    // Two refs from the same provider contradict each other; attributing either
    // one would be an arbitrary choice, so the whole group gives no evidence.
    if (!isConsistentCrossRefGroup(members)) {
      continue;
    }
    for (const ref of members) {
      groups.set(ref, root);
    }
  }
  return groups;
}

function isConsistentCrossRefGroup(refs: readonly string[]): boolean {
  const idsByProvider = new Map<string, Set<string>>();
  for (const ref of refs) {
    const separator = ref.indexOf('|');
    if (separator <= 0) {
      continue;
    }
    const provider = ref.slice(0, separator).trim();
    const rawId = ref.slice(separator + 1).trim();
    if (!provider || !rawId) {
      continue;
    }
    const ids = idsByProvider.get(provider) ?? new Set<string>();
    ids.add(rawId);
    idsByProvider.set(provider, ids);
  }
  return [...idsByProvider.values()].every((ids) => ids.size === 1);
}

/** True when the identity already holds a ref from this provider. */
function ownsSource(
  refs: ReadonlyArray<CatalogEntityRef<DiscoverySource>>,
  source: DiscoverySource,
): boolean {
  return refs.some((ref) => ref.provider === source);
}

/**
 * Conservative identity resolution across sources. An identity holds at most
 * one ref per provider, and a provider slot that two rows could fill equally is
 * left unattributed instead of being awarded to whichever row arrived first.
 */
export function deduplicateScenes<T extends DeduplicatableScene>(
  items: readonly T[],
  crossRefGroups?: ReadonlyMap<string, string>,
): DeduplicatedSceneResult<T>[] {
  const ordered = [...items].sort(
    (a, b) => sceneSourcePriority(a.source) - sceneSourcePriority(b.source),
  );
  const contested = new Set<string>();
  let results: DeduplicatedSceneResult<T>[] = [];
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const pass = deduplicateOrderedScenes(ordered, crossRefGroups, contested);
    results = pass.results;
    let changed = false;
    for (const violation of pass.violations) {
      if (!contested.has(violation)) {
        contested.add(violation);
        changed = true;
      }
    }
    if (!changed) {
      break;
    }
  }
  return results;
}

function deduplicateOrderedScenes<T extends DeduplicatableScene>(
  ordered: readonly T[],
  crossRefGroups: ReadonlyMap<string, string> | undefined,
  contested: ReadonlySet<string>,
): {
  results: DeduplicatedSceneResult<T>[];
  violations: string[];
} {
  interface WinnerRecord {
    result: DeduplicatedSceneResult<T>;
    crossRefGroupRoots: Set<string>;
    normalizedUrls: Set<string>;
    releaseDate: string | null;
    normalizedTitle: string;
    normalizedStudio: string;
    normalizedPerformers: Set<string>;
    reasons: Set<CatalogMatchReason>;
  }

  const winners: WinnerRecord[] = [];
  const byCrossRefGroup = new Map<string, WinnerRecord>();
  const byNormalizedUrl = new Map<string, WinnerRecord[]>();
  const violations: string[] = [];
  const identityKey = (record: WinnerRecord): string =>
    `${record.result.scene.source}|${record.result.scene.rawId}`;
  /**
   * A consistent explicit library group reserves one provider slot per linked
   * ref, for every provider, before any weaker evidence is considered. A
   * metadata or URL rival from a reserved provider can neither take that slot
   * nor evict the linked row, whatever order the rows arrive in.
   */
  const groupSlots = new Map<string, Map<DiscoverySource, string>>();
  if (crossRefGroups) {
    for (const [refKey, root] of crossRefGroups) {
      const separator = refKey.indexOf('|');
      if (separator <= 0) {
        continue;
      }
      const provider = refKey.slice(0, separator) as DiscoverySource;
      const slots = groupSlots.get(root) ?? new Map<DiscoverySource, string>();
      slots.set(provider, refKey);
      groupSlots.set(root, slots);
    }
  }
  const claimsReservedSlot = (
    record: WinnerRecord,
    source: DiscoverySource,
    refKey: string | null,
  ): boolean => {
    for (const root of record.crossRefGroupRoots) {
      const reserved = groupSlots.get(root)?.get(source);
      if (reserved && reserved !== refKey) {
        return true;
      }
    }
    return false;
  };
  /**
   * A canonical scene URL carried by exactly one row of each of two or more
   * providers reserves that provider slot for that row. A metadata-only rival
   * of the same provider cannot claim it first, so a unique cross-source URL
   * match always outranks a metadata-only competitor.
   */
  const urlRefsBySource = new Map<string, Map<DiscoverySource, Set<string>>>();
  for (const item of ordered) {
    const refKey = buildSceneSourceRef(item.source, item.rawId);
    if (!refKey) {
      continue;
    }
    for (const value of item.sourceUrls ?? []) {
      const url = sceneEvidenceUrl(value);
      if (!url) {
        continue;
      }
      const bySource =
        urlRefsBySource.get(url) ?? new Map<DiscoverySource, Set<string>>();
      const refs = bySource.get(item.source) ?? new Set<string>();
      refs.add(refKey);
      bySource.set(item.source, refs);
      urlRefsBySource.set(url, bySource);
    }
  }
  const urlSlots = new Map<string, Map<DiscoverySource, string>>();
  for (const [url, bySource] of urlRefsBySource) {
    if (bySource.size < 2) {
      continue;
    }
    for (const [source, refs] of bySource) {
      if (refs.size !== 1) {
        // Several rows of one provider share the URL: the slot is ambiguous.
        continue;
      }
      const slots = urlSlots.get(url) ?? new Map<DiscoverySource, string>();
      const [reservedRef] = refs;
      if (reservedRef) {
        slots.set(source, reservedRef);
      }
      urlSlots.set(url, slots);
    }
  }
  const claimsReservedUrl = (
    record: WinnerRecord,
    source: DiscoverySource,
    refKey: string | null,
  ): boolean => {
    for (const url of record.normalizedUrls) {
      const reserved = urlSlots.get(url)?.get(source);
      if (reserved && reserved !== refKey) {
        return true;
      }
    }
    return false;
  };
  /**
   * Contested evidence is scoped to its strength. Weaker evidence that a slot
   * is contested never erases a stronger, still-uncontested merge: an explicit
   * group link outranks a canonical URL, and a canonical URL outranks metadata.
   */
  const isContested = (
    record: WinnerRecord,
    source: DiscoverySource,
    kind: 'url' | 'metadata',
  ): boolean =>
    contested.has(`${identityKey(record)}\u0000${source}\u0000${kind}`);
  const canMergeInto = (
    record: WinnerRecord,
    source: DiscoverySource,
    kind: 'url' | 'metadata',
    refKey: string | null,
  ): boolean =>
    !ownsSource(record.result.matchedRefs, source) &&
    !isContested(record, source, kind) &&
    !claimsReservedSlot(record, source, refKey) &&
    !claimsReservedUrl(record, source, refKey);
  const metadataCorroborates = (
    candidate: WinnerRecord,
    normalizedTitle: string,
    releaseDate: string | null,
    normalizedStudio: string,
    normalizedPerformers: ReadonlySet<string>,
  ): boolean => {
    // Local rows are only ever merged through an explicit library link.
    if (candidate.result.scene.source === 'STASH') {
      return false;
    }
    if (
      candidate.releaseDate !== releaseDate ||
      candidate.normalizedTitle !== normalizedTitle ||
      !isMeaningfulSceneTitle(candidate.normalizedTitle)
    ) {
      return false;
    }
    // A substring or different studio is a conflict, not corroboration.
    if (
      isMeaningfulSceneStudio(candidate.normalizedStudio) &&
      isMeaningfulSceneStudio(normalizedStudio) &&
      candidate.normalizedStudio !== normalizedStudio
    ) {
      return false;
    }
    const studioMatch =
      isMeaningfulSceneStudio(candidate.normalizedStudio) &&
      candidate.normalizedStudio === normalizedStudio;
    let performerMatch = false;
    for (const performer of normalizedPerformers) {
      if (candidate.normalizedPerformers.has(performer)) {
        performerMatch = true;
        break;
      }
    }
    // The title/date pair is already required. One strong corroborator must
    // also agree: an exact studio or a meaningful shared performer.
    return studioMatch || performerMatch;
  };

  for (const item of ordered) {
    const refKey = buildSceneSourceRef(item.source, item.rawId);
    const groupKey = refKey ? (crossRefGroups?.get(refKey) ?? null) : null;
    const normalizedUrls = new Set(
      (item.sourceUrls ?? [])
        .map((url) => sceneEvidenceUrl(url))
        .filter((url): url is string => !!url),
    );
    const releaseDate = normalizeDate(
      item.releaseDate ?? item.productionDate ?? item.date,
    );
    const normalizedTitle = normalizeComparableText(item.title);
    const normalizedStudio = normalizeComparableText(item.studioName);
    const normalizedPerformers = new Set(
      (item.performerNames ?? [])
        .map((name) => normalizeComparableText(name))
        .filter((name) => isMeaningfulScenePerformer(name)),
    );

    let match: WinnerRecord | null = null;
    let matchReason: CatalogMatchReason | null = null;

    if (groupKey) {
      const groupWinner = byCrossRefGroup.get(groupKey);
      // An explicit library link is proof of one scene and already owns the
      // provider slots it reserves. Only a group that somehow holds a different
      // ref for this provider is refused; a repeated row of the same ref is the
      // same library identity and merges without adding anything.
      if (
        groupWinner &&
        (!ownsSource(groupWinner.result.matchedRefs, item.source) ||
          groupWinner.result.matchedRefs.some(
            (ref) => ref.provider === item.source && ref.rawId === item.rawId,
          ))
      ) {
        match = groupWinner;
        matchReason = 'CROSS_REFERENCE';
      }
    }

    if (!match && normalizedUrls.size > 0) {
      // A shared canonical scene URL identifies one scene across providers.
      // Distinct ids from the same provider stay distinct even when a URL is
      // duplicated upstream; repeated ids are handled by the seen-ref table.
      const urlMatches: WinnerRecord[] = [];
      for (const url of normalizedUrls) {
        for (const candidate of byNormalizedUrl.get(url) ?? []) {
          if (!canMergeInto(candidate, item.source, 'url', refKey)) {
            continue;
          }
          if (!urlMatches.includes(candidate)) {
            urlMatches.push(candidate);
          }
        }
      }
      // Several plausible owners make the shared URL contradictory; leaving the
      // rows separate is safer than picking one of them arbitrarily.
      if (urlMatches.length === 1) {
        match = urlMatches[0]!;
        matchReason = 'SOURCE_URL';
      }
    }

    if (
      !match &&
      item.source !== 'STASH' &&
      isPlausibleSceneReleaseDate(releaseDate) &&
      isMeaningfulSceneTitle(normalizedTitle)
    ) {
      const metadataMatches = winners.filter(
        (candidate) =>
          canMergeInto(candidate, item.source, 'metadata', refKey) &&
          metadataCorroborates(
            candidate,
            normalizedTitle,
            releaseDate,
            normalizedStudio,
            normalizedPerformers,
          ),
      );
      // Two equally plausible anchors identify different rows upstream.
      // Keeping this row separate avoids attributing it to an arbitrary one.
      if (metadataMatches.length === 1) {
        match = metadataMatches[0]!;
        matchReason = 'SCENE_METADATA';
      }
    }

    if (match) {
      if (matchReason) {
        match.reasons.add(matchReason);
      }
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
        const hits = byNormalizedUrl.get(url) ?? [];
        if (!hits.includes(match)) {
          hits.push(match);
        }
        byNormalizedUrl.set(url, hits);
      }
      if (groupKey) {
        match.crossRefGroupRoots.add(groupKey);
        if (!byCrossRefGroup.has(groupKey)) {
          byCrossRefGroup.set(groupKey, match);
        }
      }
      continue;
    }

    if (!match) {
      // Another row could equally fill a provider slot that an existing
      // identity already holds. Whichever row arrived first must not keep that
      // slot, so the slot is contested at that evidence strength and the
      // identity stays single-sourced. A slot a group reserves for another ref
      // is not contested by a weaker row: the reservation wins outright.
      for (const candidate of winners) {
        if (!ownsSource(candidate.result.matchedRefs, item.source)) {
          continue;
        }
        if (claimsReservedSlot(candidate, item.source, refKey)) {
          continue;
        }
        const sharesUrl = [...normalizedUrls].some((url) =>
          (byNormalizedUrl.get(url) ?? []).includes(candidate),
        );
        const sharesMetadata =
          item.source !== 'STASH' &&
          isPlausibleSceneReleaseDate(releaseDate) &&
          isMeaningfulSceneTitle(normalizedTitle) &&
          metadataCorroborates(
            candidate,
            normalizedTitle,
            releaseDate,
            normalizedStudio,
            normalizedPerformers,
          );
        if (sharesUrl) {
          violations.push(
            `${identityKey(candidate)}\u0000${item.source}\u0000url`,
          );
        }
        if (sharesMetadata) {
          violations.push(
            `${identityKey(candidate)}\u0000${item.source}\u0000metadata`,
          );
        }
      }
    }

    const record: WinnerRecord = {
      result: {
        scene: item,
        sources: [item.source],
        matchedRefs: [{ provider: item.source, rawId: item.rawId }],
      },
      crossRefGroupRoots: new Set(groupKey ? [groupKey] : []),
      normalizedUrls,
      releaseDate,
      normalizedTitle,
      normalizedStudio,
      normalizedPerformers,
      reasons: new Set<CatalogMatchReason>(),
    };
    winners.push(record);
    if (groupKey) {
      byCrossRefGroup.set(groupKey, record);
    }
    for (const url of normalizedUrls) {
      const hits = byNormalizedUrl.get(url) ?? [];
      if (!hits.includes(record)) {
        hits.push(record);
      }
      byNormalizedUrl.set(url, hits);
    }
  }

  return {
    results: winners.map((entry) => {
      if (entry.result.sources.length > 1 && entry.reasons.size > 0) {
        entry.result.matchReasons = orderedMatchReasons(entry.reasons);
      }
      return entry.result;
    }),
    violations,
  };
}

/**
 * Conservative performer identity. A name plus one agreeing demographic is the
 * only metadata evidence, and a provider slot two rows could fill equally stays
 * unattributed instead of being given to the first row seen.
 */
export function deduplicatePerformers<T extends DeduplicatablePerformer>(
  items: readonly T[],
): DeduplicatedPerformerResult<T>[] {
  const ordered = [...items].sort(
    (a, b) => sceneSourcePriority(a.source) - sceneSourcePriority(b.source),
  );
  const contested = new Set<string>();
  let results: DeduplicatedPerformerResult<T>[] = [];
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const pass = deduplicateOrderedPerformers(ordered, contested);
    results = pass.results;
    let changed = false;
    for (const violation of pass.violations) {
      if (!contested.has(violation)) {
        contested.add(violation);
        changed = true;
      }
    }
    if (!changed) {
      break;
    }
  }
  return results;
}

function deduplicateOrderedPerformers<T extends DeduplicatablePerformer>(
  ordered: readonly T[],
  contested: ReadonlySet<string>,
): {
  results: DeduplicatedPerformerResult<T>[];
  violations: string[];
} {
  interface PerformerWinner {
    result: DeduplicatedPerformerResult<T>;
    normalizedName: string;
    normalizedAliases: Set<string>;
    gender: string | null;
    birthDate: string | null;
    reasons: Set<CatalogMatchReason>;
  }

  const winners: PerformerWinner[] = [];
  const violations: string[] = [];
  const identityKey = (record: PerformerWinner): string =>
    `${record.result.performer.source}|${record.result.performer.rawId}`;
  const canMergeInto = (
    record: PerformerWinner,
    source: DiscoverySource,
  ): boolean =>
    !ownsSource(record.result.matchedRefs, source) &&
    !contested.has(`${identityKey(record)}\u0000${source}`);
  const performerCorroborates = (
    candidate: PerformerWinner,
    source: DiscoverySource,
    normalizedName: string,
    normalizedAliases: ReadonlySet<string>,
    gender: string | null,
    birthDate: string | null,
  ): boolean => {
    // A local performer is only linked when a provider relationship proves it;
    // a shared name is not a link.
    if (candidate.result.performer.source === 'STASH' || source === 'STASH') {
      return false;
    }
    if (candidate.gender && gender && candidate.gender !== gender) {
      return false;
    }
    if (candidate.birthDate && birthDate && candidate.birthDate !== birthDate) {
      return false;
    }
    const exactName =
      isMeaningfulPerformerName(candidate.normalizedName) &&
      candidate.normalizedName === normalizedName;
    const aliasMatch =
      !!candidate.birthDate &&
      candidate.birthDate === birthDate &&
      isPlausibleCalendarDate(candidate.birthDate) &&
      (candidate.normalizedAliases.has(normalizedName) ||
        normalizedAliases.has(candidate.normalizedName));
    if (!exactName && !aliasMatch) {
      return false;
    }
    // A name alone is ambiguous. At least one independent demographic field
    // must be present on both sides and agree.
    const birthDateCorroborates =
      !!candidate.birthDate &&
      candidate.birthDate === birthDate &&
      isPlausibleCalendarDate(candidate.birthDate);
    const genderCorroborates =
      !!candidate.gender && !!gender && candidate.gender === gender;
    return birthDateCorroborates || genderCorroborates;
  };

  for (const item of ordered) {
    const normalizedName = normalizeComparableText(item.name);
    const normalizedAliases = new Set(
      (item.aliases ?? [])
        .map((alias) => normalizeComparableText(alias))
        .filter((alias) => alias.length > 0),
    );
    const birthDate = normalizeDate(item.birthDate);
    const gender = normalizePerformerGenderForDedup(item.gender);

    const matchCandidates = isMeaningfulPerformerName(normalizedName)
      ? winners.filter(
          (candidate) =>
            canMergeInto(candidate, item.source) &&
            performerCorroborates(
              candidate,
              item.source,
              normalizedName,
              normalizedAliases,
              gender,
              birthDate,
            ),
        )
      : [];
    // Two equally plausible anchors identify different performers upstream.
    // Keeping this one separate avoids attributing it to an arbitrary anchor.
    const match = matchCandidates.length === 1 ? matchCandidates[0] : null;

    if (match) {
      match.reasons.add('PERFORMER_METADATA');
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

    if (!match && isMeaningfulPerformerName(normalizedName)) {
      // A provider slot another performer could equally fill must not stay with
      // whichever row arrived first.
      for (const candidate of winners) {
        if (!ownsSource(candidate.result.matchedRefs, item.source)) {
          continue;
        }
        if (
          performerCorroborates(
            candidate,
            item.source,
            normalizedName,
            normalizedAliases,
            gender,
            birthDate,
          )
        ) {
          violations.push(`${identityKey(candidate)}\u0000${item.source}`);
        }
      }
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
      reasons: new Set<CatalogMatchReason>(),
    });
  }

  return {
    results: winners.map((entry) => {
      if (entry.result.sources.length > 1 && entry.reasons.size > 0) {
        entry.result.matchReasons = orderedMatchReasons(entry.reasons);
      }
      return entry.result;
    }),
    violations,
  };
}

function orderedMatchReasons(
  reasons: ReadonlySet<CatalogMatchReason>,
): CatalogMatchReason[] {
  return CATALOG_MATCH_REASONS.filter((reason) => reasons.has(reason));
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
