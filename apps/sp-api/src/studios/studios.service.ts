import { BadRequestException, Injectable, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { appendBrowserPath } from '../integrations/browser-url.util';
import { StashAdapter } from '../providers/stash/stash.adapter';
import {
  normalizeComparableText,
  sceneSourcePriority,
} from '../providers/catalog/catalog-dedup.util';
import {
  CatalogProviderService,
  type ConfiguredCatalogProvider,
} from '../providers/catalog/catalog-provider.service';
import {
  decodeCatalogEntityId,
  encodeCatalogEntityId,
  catalogSourceFilter,
  type DiscoverySource,
  type DiscoverySourceFilter,
} from '../providers/catalog/catalog-provider.util';
import { StashdbSortDirection } from '../providers/stashdb/stashdb.adapter';
import {
  StashdbAdapter,
  StashdbStudioFeedItem,
  StashdbStudiosFeedResult,
} from '../providers/stashdb/stashdb.adapter';
import { TpdbAdapter } from '../providers/tpdb/tpdb.adapter';
import {
  buildDirectoryCapabilities,
  requireSupportedChoice,
} from '../performers/directory-capabilities.util';
import type { DiscoveryCapabilitySource } from '../discover/discovery-capabilities';
import { StudioDetailsDto } from './dto/studio-details.dto';
import { StudioFeedResponseDto } from './dto/studio-feed-response.dto';
import { StudioSort } from './dto/studios-query.dto';
import { StudioFeedItemDto } from './dto/studio-feed-item.dto';

@Injectable()
export class StudiosService {
  private static readonly DEFAULT_PAGE = 1;
  private static readonly DEFAULT_PER_PAGE = 24;
  private static readonly DEFAULT_SORT: StudioSort = 'NAME';
  private static readonly DEFAULT_DIRECTION: StashdbSortDirection = 'ASC';
  private static readonly TPDB_FAVORITE_POOL_MAX = 100;
  private static readonly TPDB_FAVORITE_CONCURRENCY = 5;

  constructor(
    private readonly catalogProviderService: CatalogProviderService,
    private readonly stashdbAdapter: StashdbAdapter,
    private readonly prisma: PrismaService,
    @Optional() private readonly tpdbAdapter?: TpdbAdapter,
    @Optional() private readonly stashAdapter?: StashAdapter,
  ) {}

  async getStudiosFeed(
    page = StudiosService.DEFAULT_PAGE,
    perPage = StudiosService.DEFAULT_PER_PAGE,
    filters?: {
      name?: string;
      sort?: StudioSort;
      direction?: StashdbSortDirection;
      favoritesOnly?: boolean;
      source?: DiscoverySourceFilter;
    },
  ): Promise<StudioFeedResponseDto> {
    if (filters?.source) return this.browseStudios(page, perPage, filters);

    const provider =
      await this.catalogProviderService.getConfiguredCatalogProvider();
    const sort = filters?.sort ?? StudiosService.DEFAULT_SORT;
    const capabilities = await this.loadDirectoryCapabilities(provider, [
      provider,
    ]);
    requireSupportedChoice(capabilities, 'STUDIOS', provider.providerKey, sort);

    let studios: StashdbStudiosFeedResult;
    let catalogFavoriteIds = new Set<string>();
    if (provider.providerKey === 'TPDB') {
      const favoriteRows =
        (await this.prisma.catalogFavorite?.findMany?.({
          where: { provider: 'TPDB', entityType: 'STUDIO' },
          select: { entityId: true },
        })) ?? [];
      catalogFavoriteIds = new Set(
        favoriteRows.map(({ entityId }) => entityId),
      );
      if (filters?.favoritesOnly === true) {
        studios = await this.getTpdbFavoriteStudios(
          provider,
          {
            page,
            perPage,
            name: filters?.name,
            direction: filters?.direction ?? StudiosService.DEFAULT_DIRECTION,
          },
          [...catalogFavoriteIds],
        );
      } else if (!this.tpdbAdapter) {
        studios = { total: 0, studios: [], totalKind: 'UNKNOWN' };
      } else {
        studios = await this.tpdbAdapter.getStudiosFeed({
          baseUrl: provider.baseUrl,
          apiKey: provider.apiKey,
          page,
          perPage,
          name: filters?.name,
          sort: 'NAME',
          direction: filters?.direction ?? StudiosService.DEFAULT_DIRECTION,
        });
        studios.studios = studios.studios.map((studio) => ({
          ...studio,
          isFavorite: catalogFavoriteIds.has(studio.id),
        }));
      }
    } else {
      studios = await this.stashdbAdapter.getStudiosFeed({
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        page,
        perPage,
        name: filters?.name,
        sort,
        direction: filters?.direction ?? StudiosService.DEFAULT_DIRECTION,
        favoritesOnly: filters?.favoritesOnly === true,
      });
    }

    const networkFavoriteIds =
      provider.providerKey === 'TPDB'
        ? new Set<string>()
        : new Set(
            (
              await this.prisma.studioNetworkFavorite.findMany({
                where: {
                  provider: provider.providerKey,
                  studioId: { in: studios.studios.map(({ id }) => id) },
                },
                select: { studioId: true },
              })
            ).map(({ studioId }) => studioId),
          );

    const hasMore = page * perPage < (studios.reachableTotal ?? studios.total);
    const response: StudioFeedResponseDto = {
      total: studios.total,
      page,
      perPage,
      hasMore,
      items: studios.studios.map((studio) => ({
        id: studio.id,
        name: studio.name,
        isFavorite: studio.isFavorite,
        isNetworkFavorite: networkFavoriteIds.has(studio.id),
        canFavoriteNetwork: studio.canFavoriteNetwork,
        imageUrl: studio.imageUrl,
        parentStudio: studio.parentStudio,
        childStudios: studio.childStudios,
      })),
    };
    if (studios.totalKind && studios.totalKind !== 'EXACT') {
      response.totalKind = studios.totalKind;
    }
    if (studios.limited) {
      response.limited = true;
    }
    return response;
  }

  private async browseStudios(
    page: number,
    perPage: number,
    filters: {
      name?: string;
      sort?: StudioSort;
      direction?: StashdbSortDirection;
      favoritesOnly?: boolean;
      source?: DiscoverySourceFilter;
    },
  ): Promise<StudioFeedResponseDto> {
    const source = filters.source;
    const primary =
      source === 'STASH'
        ? null
        : await this.catalogProviderService.getConfiguredCatalogProvider();
    const catalogKey = catalogSourceFilter(source);
    const catalogs = !primary
      ? []
      : catalogKey
        ? [
            catalogKey === primary.providerKey
              ? primary
              : await this.catalogProviderService.getCatalogProviderByKey(
                  catalogKey,
                ),
          ]
        : await this.catalogProviderService.getConfiguredCatalogProviders();
    const stash =
      this.stashAdapter && (source === 'ALL' || source === 'STASH')
        ? await this.catalogProviderService.getStashSource()
        : null;
    const combined = catalogs.length + Number(!!stash) > 1;
    const prefixLimit = 100;
    const usePrefix = combined && page * perPage <= prefixLimit;
    const nextUsesPrefix = combined && (page + 1) * perPage <= prefixLimit;
    const query = {
      ...filters,
      page: usePrefix ? 1 : page,
      perPage: usePrefix
        ? Math.min((page + 1) * perPage, prefixLimit)
        : perPage,
    };

    if (source !== 'STASH' && primary) {
      const capabilitySource: DiscoveryCapabilitySource = source ?? 'ALL';
      const capabilities = await this.loadDirectoryCapabilities(
        primary,
        catalogs,
      );
      requireSupportedChoice(
        capabilities,
        'STUDIOS',
        capabilitySource,
        query.sort ?? StudiosService.DEFAULT_SORT,
      );
    }

    const sources = await Promise.allSettled([
      ...catalogs.map(async (provider) => {
        const key = provider.providerKey;
        if (key === 'TPDB') {
          if (!this.tpdbAdapter)
            return {
              source: key,
              result: { total: 0, studios: [], reachableTotal: 0 },
              networkIds: new Set<string>(),
            };
          const favorites = await this.prisma.catalogFavorite.findMany({
            where: { provider: key, entityType: 'STUDIO' },
            select: { entityId: true },
          });
          const favoriteIds = new Set(
            favorites.map(({ entityId }) => entityId),
          );
          const result = filters.favoritesOnly
            ? await this.getTpdbFavoriteStudios(provider, query, [
                ...favoriteIds,
              ])
            : await this.tpdbAdapter.getStudiosFeed({
                ...provider,
                ...query,
                sort: 'NAME',
              });
          result.studios = result.studios.map((studio) => ({
            ...studio,
            isFavorite: favoriteIds.has(studio.id),
          }));
          return { source: key, result, networkIds: new Set<string>() };
        }

        const result = await this.stashdbAdapter.getStudiosFeed({
          ...provider,
          ...query,
        });
        const favorites = await this.prisma.studioNetworkFavorite.findMany({
          where: {
            provider: key,
            studioId: { in: result.studios.map(({ id }) => id) },
          },
          select: { studioId: true },
        });
        return {
          source: key,
          result,
          networkIds: new Set(favorites.map(({ studioId }) => studioId)),
        };
      }),
      ...(stash && this.stashAdapter
        ? [
            this.stashAdapter
              .browseStudios(stash, query)
              .then((result) => ({
                source: stash.providerKey,
                result,
                networkIds: new Set<string>(),
              })),
          ]
        : []),
    ]);
    const groups = sources.flatMap((entry) =>
      entry.status === 'fulfilled' ? [entry.value] : [],
    );
    const failure = sources.find((entry) => entry.status === 'rejected');
    if (!groups.length && failure?.status === 'rejected') throw failure.reason;

    const items: StudioFeedItemDto[] = [];
    const byName = new Map<string, StudioFeedItemDto>();
    let duplicates = 0;
    let total = 0;
    let hasLaterSourcePage = false;
    for (const group of groups.sort(
      (a, b) => sceneSourcePriority(a.source) - sceneSourcePriority(b.source),
    )) {
      total += group.result.total;
      const reachable =
        'reachableTotal' in group.result &&
        typeof group.result.reachableTotal === 'number'
          ? group.result.reachableTotal
          : group.result.total;
      if (page * perPage < reachable) hasLaterSourcePage = true;
      for (const studio of group.result.studios) {
        const key = group.source;
        const identity = `${normalizeComparableText(studio.name)}|${normalizeComparableText(studio.parentStudio?.name)}`;
        const existing =
          combined && identity !== '|' ? byName.get(identity) : undefined;
        if (existing && !existing.sources?.includes(key)) {
          existing.sources?.push(key);
          duplicates++;
          continue;
        }
        const encode = (id: string) =>
          key === 'STASH'
            ? `stash:${id}`
            : encodeCatalogEntityId(key, id, primary!.providerKey);
        const viewUrl =
          key === 'STASH' && stash?.browserBase
            ? (appendBrowserPath(
                stash.browserBase,
                `studios/${encodeURIComponent(studio.id)}`,
              ) ?? undefined)
            : undefined;
        const item = {
          ...studio,
          id: encode(studio.id),
          isNetworkFavorite: group.networkIds.has(studio.id),
          parentStudio: studio.parentStudio
            ? { ...studio.parentStudio, id: encode(studio.parentStudio.id) }
            : null,
          childStudios: studio.childStudios.map((child) => ({
            ...child,
            id: encode(child.id),
          })),
          source: key as DiscoverySource,
          sources: [key] as DiscoverySource[],
          ...(viewUrl ? { viewUrl } : {}),
        };
        items.push(item);
        if (!existing) byName.set(identity, item);
      }
    }

    if (combined && (!filters.sort || filters.sort === 'NAME')) {
      const direction = filters.direction === 'DESC' ? -1 : 1;
      items.sort(
        (a, b) =>
          direction * a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
      );
    }
    const offset = usePrefix ? (page - 1) * perPage : 0;
    total -= duplicates;
    const response: StudioFeedResponseDto = {
      total,
      page,
      perPage,
      // Beyond the merged prefix, page N is read separately from each source.
      hasMore:
        hasLaterSourcePage || (nextUsesPrefix && items.length > page * perPage),
      items: items.slice(offset, offset + perPage),
    };
    const unknownTotals = groups.some(
      (group) =>
        'totalKind' in group.result && group.result.totalKind === 'UNKNOWN',
    );
    const estimatedTotals = groups.some(
      (group) =>
        'totalKind' in group.result && group.result.totalKind === 'ESTIMATED',
    );
    if (unknownTotals) {
      response.totalKind = 'UNKNOWN';
    } else if (estimatedTotals || combined) {
      response.totalKind = 'ESTIMATED';
    }
    if (
      groups.some(
        (group) => 'limited' in group.result && group.result.limited === true,
      ) ||
      (usePrefix && !nextUsesPrefix)
    ) {
      response.limited = true;
    }
    return response;
  }

  private async getTpdbFavoriteStudios(
    provider: { baseUrl: string; apiKey: string | null },
    query: {
      page: number;
      perPage: number;
      name?: string;
      direction?: StashdbSortDirection;
    },
    ids: string[],
  ): Promise<StashdbStudiosFeedResult> {
    const uniqueIds = [
      ...new Set(ids.map((id) => id.trim()).filter((id) => id.length > 0)),
    ];
    if (uniqueIds.length === 0) {
      return { total: 0, studios: [], totalKind: 'EXACT' };
    }
    const poolIds = uniqueIds.slice(0, StudiosService.TPDB_FAVORITE_POOL_MAX);
    const limited = uniqueIds.length > poolIds.length;
    const search = query.name?.trim().toLowerCase() ?? '';
    const byId = new Map<string, StashdbStudioFeedItem>();
    let failures = 0;

    await this.runWithConcurrency(
      poolIds,
      StudiosService.TPDB_FAVORITE_CONCURRENCY,
      async (id) => {
        try {
          const studio = await this.tpdbAdapter!.getStudioById(id, provider);
          if (search && !studio.name.toLowerCase().includes(search)) {
            return;
          }
          if (!byId.has(studio.id)) {
            byId.set(studio.id, {
              ...studio,
              isFavorite: true,
              canFavoriteNetwork: false,
            });
          }
        } catch {
          failures += 1;
        }
      },
    );

    const direction = query.direction === 'DESC' ? -1 : 1;
    const studios = [...byId.values()].sort(
      (left, right) =>
        left.name.localeCompare(right.name) * direction ||
        left.id.localeCompare(right.id),
    );
    const offset = (query.page - 1) * query.perPage;
    const result: StashdbStudiosFeedResult = {
      total: studios.length,
      studios: studios.slice(offset, offset + query.perPage),
    };
    if (limited || failures > 0) {
      result.totalKind = 'UNKNOWN';
    }
    if (limited) {
      result.limited = true;
    }
    return result;
  }

  private async getStashSourceOrNull() {
    if (!this.catalogProviderService.getStashSource) {
      return null;
    }
    try {
      return await this.catalogProviderService.getStashSource();
    } catch {
      return null;
    }
  }

  private async loadDirectoryCapabilities(
    primary: ConfiguredCatalogProvider,
    providers: readonly ConfiguredCatalogProvider[],
  ) {
    const stash = await this.getStashSourceOrNull();
    return buildDirectoryCapabilities({
      primarySource: primary.providerKey,
      configuredCatalogSources: providers.map(
        (provider) => provider.providerKey,
      ),
      stashConfigured: stash !== null,
    });
  }

  private async runWithConcurrency<T>(
    items: readonly T[],
    limit: number,
    worker: (item: T) => Promise<void>,
  ): Promise<void> {
    let next = 0;
    const runners = Array.from(
      { length: Math.min(Math.max(limit, 1), items.length) },
      async () => {
        while (true) {
          const index = next;
          next += 1;
          if (index >= items.length) {
            return;
          }
          await worker(items[index]);
        }
      },
    );
    await Promise.all(runners);
  }

  async getStudioById(studioId: string): Promise<StudioDetailsDto> {
    const normalizedInput = this.normalizeStudioId(studioId);
    const primary =
      await this.catalogProviderService.getConfiguredCatalogProvider();
    const decoded = decodeCatalogEntityId(normalizedInput, primary.providerKey);
    const targetProvider =
      decoded.provider === primary.providerKey
        ? primary
        : await this.catalogProviderService.getCatalogProviderByKey(
            decoded.provider,
          );
    const externalId = this.normalizeStudioId(decoded.externalId);

    if (targetProvider.providerKey === 'TPDB') {
      if (!this.tpdbAdapter) {
        throw new BadRequestException('ThePornDB adapter is unavailable.');
      }
      const [studio, catalogFavorite] = await Promise.all([
        this.tpdbAdapter.getStudioById(externalId, {
          baseUrl: targetProvider.baseUrl,
          apiKey: targetProvider.apiKey,
        }),
        this.prisma.catalogFavorite.findUnique({
          where: {
            provider_entityType_entityId: {
              provider: 'TPDB',
              entityType: 'STUDIO',
              entityId: externalId,
            },
          },
        }),
      ]);

      return {
        id: encodeCatalogEntityId('TPDB', studio.id, primary.providerKey),
        name: studio.name,
        aliases: studio.aliases,
        deleted: studio.deleted,
        isFavorite: catalogFavorite !== null,
        isNetworkFavorite: false,
        createdAt: studio.createdAt,
        updatedAt: studio.updatedAt,
        imageUrl: studio.imageUrl,
        images: studio.images,
        urls: studio.urls,
        parentStudio: studio.parentStudio
          ? {
              ...studio.parentStudio,
              id: encodeCatalogEntityId(
                'TPDB',
                studio.parentStudio.id,
                primary.providerKey,
              ),
            }
          : null,
        childStudios: studio.childStudios.map((child) => ({
          ...child,
          id: encodeCatalogEntityId('TPDB', child.id, primary.providerKey),
        })),
      };
    }

    const [studio, networkFavorite] = await Promise.all([
      this.stashdbAdapter.getStudioById(externalId, {
        baseUrl: targetProvider.baseUrl,
        apiKey: targetProvider.apiKey,
      }),
      this.prisma.studioNetworkFavorite.findUnique({
        where: {
          provider_studioId: {
            provider: targetProvider.providerKey,
            studioId: externalId,
          },
        },
      }),
    ]);

    return {
      id: encodeCatalogEntityId(
        targetProvider.providerKey,
        studio.id,
        primary.providerKey,
      ),
      name: studio.name,
      aliases: studio.aliases,
      deleted: studio.deleted,
      isFavorite: studio.isFavorite,
      isNetworkFavorite: networkFavorite !== null,
      createdAt: studio.createdAt,
      updatedAt: studio.updatedAt,
      imageUrl: studio.imageUrl,
      images: studio.images,
      urls: studio.urls,
      parentStudio: studio.parentStudio
        ? {
            ...studio.parentStudio,
            id: encodeCatalogEntityId(
              targetProvider.providerKey,
              studio.parentStudio.id,
              primary.providerKey,
            ),
          }
        : null,
      childStudios: studio.childStudios.map((child) => ({
        ...child,
        id: encodeCatalogEntityId(
          targetProvider.providerKey,
          child.id,
          primary.providerKey,
        ),
      })),
    };
  }

  async setNetworkFavorite(
    studioId: string,
    favorite: boolean,
  ): Promise<{ favorited: boolean }> {
    const normalizedInput = this.normalizeStudioId(studioId);
    const primary =
      await this.catalogProviderService.getConfiguredCatalogProvider();
    const decoded = decodeCatalogEntityId(normalizedInput, primary.providerKey);
    const targetProvider =
      decoded.provider === primary.providerKey
        ? primary
        : await this.catalogProviderService.getCatalogProviderByKey(
            decoded.provider,
          );
    const externalId = this.normalizeStudioId(decoded.externalId);

    if (targetProvider.providerKey === 'TPDB') {
      throw new BadRequestException(
        'Studio network favorites are not supported for ThePornDB.',
      );
    }

    const key = { provider: targetProvider.providerKey, studioId: externalId };

    if (favorite) {
      const studio = await this.stashdbAdapter.getStudioById(externalId, {
        baseUrl: targetProvider.baseUrl,
        apiKey: targetProvider.apiKey,
      });
      if (studio.deleted || !studio.childStudios.some((child) => !child.deleted)) {
        throw new BadRequestException(
          'Only a studio with child studios can be favorited as a network.',
        );
      }
      await this.prisma.studioNetworkFavorite.createMany({
        data: [key],
        skipDuplicates: true,
      });
    } else {
      await this.prisma.studioNetworkFavorite.deleteMany({ where: key });
    }

    return { favorited: favorite };
  }

  private normalizeStudioId(studioId: string): string {
    const normalized = studioId.trim();
    if (!normalized) {
      throw new BadRequestException('Studio id is required.');
    }
    return normalized;
  }
}
