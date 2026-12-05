import { BadRequestException, Injectable, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { appendBrowserPath } from '../integrations/browser-url.util';
import { StashAdapter } from '../providers/stash/stash.adapter';
import {
  normalizeComparableText,
  sceneSourcePriority,
} from '../providers/catalog/catalog-dedup.util';
import { CatalogProviderService } from '../providers/catalog/catalog-provider.service';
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
  StashdbStudiosFeedResult,
} from '../providers/stashdb/stashdb.adapter';
import { TpdbAdapter } from '../providers/tpdb/tpdb.adapter';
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

    const { providerKey, baseUrl, apiKey } =
      await this.catalogProviderService.getConfiguredCatalogProvider();

    const studios = await this.stashdbAdapter.getStudiosFeed({
      baseUrl,
      apiKey,
      page,
      perPage,
      name: filters?.name,
      sort: filters?.sort ?? StudiosService.DEFAULT_SORT,
      direction: filters?.direction ?? StudiosService.DEFAULT_DIRECTION,
      favoritesOnly: filters?.favoritesOnly === true,
    });
    const networkFavorites = await this.prisma.studioNetworkFavorite.findMany({
      where: {
        provider: providerKey,
        studioId: { in: studios.studios.map(({ id }) => id) },
      },
      select: { studioId: true },
    });
    const networkFavoriteIds = new Set(networkFavorites.map(({ studioId }) => studioId));

    const hasMore = page * perPage < studios.total;

    return {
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
    const usePrefix = combined && page * perPage <= 100;
    const query = {
      ...filters,
      page: usePrefix ? 1 : page,
      perPage: usePrefix ? Math.min((page + 1) * perPage, 100) : perPage,
    };

    const sources = await Promise.allSettled([
      ...catalogs.map(async (provider) => {
        const key = provider.providerKey;
        if (key === 'TPDB') {
          if (!this.tpdbAdapter)
            return {
              source: key,
              result: { total: 0, studios: [] },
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
            : await this.tpdbAdapter.getStudiosFeed({ ...provider, ...query });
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
    for (const group of groups.sort(
      (a, b) => sceneSourcePriority(a.source) - sceneSourcePriority(b.source),
    )) {
      total += group.result.total;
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
    return {
      total,
      page,
      perPage,
      hasMore: page * perPage < total,
      items: items.slice(offset, offset + perPage),
    };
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
    const details = await Promise.allSettled(
      ids.map((id) => this.tpdbAdapter!.getStudioById(id, provider)),
    );
    const studios = details
      .flatMap((entry) => (entry.status === 'fulfilled' ? [entry.value] : []))
      .filter(({ name }) =>
        name.toLowerCase().includes(query.name?.trim().toLowerCase() ?? ''),
      )
      .sort(
        (a, b) =>
          a.name.localeCompare(b.name) * (query.direction === 'DESC' ? -1 : 1),
      )
      .map((studio) => ({
        ...studio,
        isFavorite: true,
        canFavoriteNetwork: false,
      }));
    return {
      total: studios.length,
      studios: studios.slice(
        (query.page - 1) * query.perPage,
        query.page * query.perPage,
      ),
    };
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
