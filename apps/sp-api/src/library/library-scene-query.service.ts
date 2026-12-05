import { StashAdapter } from '../providers/stash/stash.adapter';
import {
  catalogSourceFilter,
  type DiscoverySourceFilter,
} from '../providers/catalog/catalog-provider.util';
import { linkedSceneSources } from '../providers/catalog/catalog-dedup.util';
import { hasStudioNetworks } from '../providers/studio-selection';
import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  appendBrowserPath,
  integrationBrowserBaseUrl,
  normalizeBrowserUrl,
} from '../integrations/browser-url.util';
import {
  LibrarySceneFeedItemDto,
  LibraryScenesFeedDto,
} from './dto/library-scenes-feed.dto';
import {
  LibrarySceneSort,
  LibrarySortDirection,
  LibraryTagMatchMode,
} from './dto/library-scenes-query.dto';

const librarySceneListSelect =
  Prisma.validator<Prisma.LibrarySceneIndexSelect>()({
    stashSceneId: true,
    linkedStashId: true,
    linkedCatalogRefs: true,
    title: true,
    description: true,
    imageUrl: true,
    studioId: true,
    studioName: true,
    studioImageUrl: true,
    performerNames: true,
    releaseDate: true,
    duration: true,
    viewUrl: true,
    localCreatedAt: true,
  });

type LibrarySceneListRow = Prisma.LibrarySceneIndexGetPayload<{
  select: typeof librarySceneListSelect;
}>;

interface LibrarySceneQueryFilters {
  source?: DiscoverySourceFilter;
  performerIds?: string[];
  performerMode?: LibraryTagMatchMode;
  favoriteMatch?: 'ALL' | 'STUDIO' | 'PERFORMER';
  sort?: LibrarySceneSort;
  direction?: LibrarySortDirection;
  query?: string;
  tagIds?: string[];
  tagMode?: LibraryTagMatchMode;
  studioIds?: string[];
  favoritePerformersOnly?: boolean;
  favoriteStudiosOnly?: boolean;
  favoriteTagsOnly?: boolean;
}

@Injectable()
export class LibrarySceneQueryService {
  static readonly DEFAULT_PAGE = 1;
  static readonly DEFAULT_PER_PAGE = 24;
  static readonly DEFAULT_SORT: LibrarySceneSort = 'RELEASE_DATE';
  static readonly DEFAULT_DIRECTION: LibrarySortDirection = 'DESC';
  static readonly DEFAULT_TAG_MODE: LibraryTagMatchMode = 'OR';

  constructor(
    private readonly prisma: PrismaService,
    private readonly stashAdapter: StashAdapter,
  ) {}

  async getScenesFeed(
    page = LibrarySceneQueryService.DEFAULT_PAGE,
    perPage = LibrarySceneQueryService.DEFAULT_PER_PAGE,
    filters: LibrarySceneQueryFilters = {},
  ): Promise<LibraryScenesFeedDto> {
    const normalizedFilters = await this.normalizeFilters(filters);
    const where = this.buildWhere(normalizedFilters);
    const orderBy = this.buildOrderBy(
      normalizedFilters.sort,
      normalizedFilters.direction,
    );
    const [rows, aggregate, browserBase] = await Promise.all([
      this.prisma.librarySceneIndex.findMany({
        where,
        orderBy,
        skip: (page - 1) * perPage,
        take: perPage,
        select: librarySceneListSelect,
      }),
      this.prisma.librarySceneIndex.aggregate({
        where,
        _count: {
          _all: true,
        },
        _max: {
          lastSyncedAt: true,
        },
      }),
      this.getBrowserBaseUrl(),
    ]);
    const total = aggregate._count._all;

    return {
      total,
      page,
      perPage,
      hasMore: page * perPage < total,
      latestSyncAt: aggregate._max.lastSyncedAt,
      items: rows.map((row) => this.toSceneFeedItem(row, browserBase)),
    };
  }

  async getScenesPreview(
    limit: number,
    filters: LibrarySceneQueryFilters = {},
  ): Promise<LibrarySceneFeedItemDto[]> {
    const normalizedFilters = await this.normalizeFilters(filters);
    const rows = await this.prisma.librarySceneIndex.findMany({
      where: this.buildWhere(normalizedFilters),
      orderBy: this.buildOrderBy(
        normalizedFilters.sort,
        normalizedFilters.direction,
      ),
      take: limit,
      select: librarySceneListSelect,
    });

    const browserBase = await this.getBrowserBaseUrl();
    return rows.map((row) => this.toSceneFeedItem(row, browserBase));
  }

  private async normalizeFilters(
    filters: LibrarySceneQueryFilters,
  ): Promise<
    Required<Omit<LibrarySceneQueryFilters, 'favoriteMatch'>> &
      Pick<LibrarySceneQueryFilters, 'favoriteMatch'>
  > {
    return {
      sort: filters.sort ?? LibrarySceneQueryService.DEFAULT_SORT,
      direction:
        filters.direction ?? LibrarySceneQueryService.DEFAULT_DIRECTION,
      query: filters.query?.trim() ?? '',
      tagIds: this.normalizeIds(filters.tagIds ?? []),
      tagMode: filters.tagMode ?? LibrarySceneQueryService.DEFAULT_TAG_MODE,
      studioIds: await this.resolveStudioIds(filters.studioIds ?? []),
      favoritePerformersOnly: filters.favoritePerformersOnly ?? false,
      favoriteStudiosOnly: filters.favoriteStudiosOnly ?? false,
      favoriteTagsOnly: filters.favoriteTagsOnly ?? false,
      source: filters.source ?? 'ALL',
      performerIds: this.normalizeIds(filters.performerIds ?? []),
      performerMode: filters.performerMode ?? 'OR',
      favoriteMatch: filters.favoriteMatch,
    };
  }

  private async resolveStudioIds(values: string[]): Promise<string[]> {
    const ids = this.normalizeIds(values);
    if (!hasStudioNetworks(ids)) return ids;

    const stash = await this.prisma.integrationConfig.findUnique({
      where: { type: 'STASH' },
    });
    if (
      !stash?.enabled ||
      stash.status !== 'CONFIGURED' ||
      !stash.baseUrl?.trim()
    ) {
      throw new ServiceUnavailableException(
        'Configure Stash to filter the library by studio network.',
      );
    }
    return this.stashAdapter.resolveStudioIds(ids, {
      baseUrl: stash.baseUrl,
      apiKey: stash.apiKey,
    });
  }

  private buildWhere(
    filters: Awaited<ReturnType<LibrarySceneQueryService['normalizeFilters']>>,
  ): Prisma.LibrarySceneIndexWhereInput {
    const andClauses: Prisma.LibrarySceneIndexWhereInput[] = [];
    const source = catalogSourceFilter(filters.source);
    if (source) andClauses.push({ catalogSources: { has: source } });

    if (filters.performerIds.length) {
      andClauses.push({
        performerIds:
          filters.performerMode === 'AND'
            ? { hasEvery: filters.performerIds }
            : { hasSome: filters.performerIds },
      });
    }

    if (filters.favoriteMatch === 'ALL') {
      andClauses.push({
        OR: [{ hasFavoritePerformer: true }, { favoriteStudio: true }],
      });
    } else if (filters.favoriteMatch === 'PERFORMER') {
      andClauses.push({ hasFavoritePerformer: true });
    } else if (filters.favoriteMatch === 'STUDIO') {
      andClauses.push({ favoriteStudio: true });
    }

    if (filters.query) {
      andClauses.push({
        OR: [
          {
            title: {
              contains: filters.query,
              mode: 'insensitive',
            },
          },
          {
            description: {
              contains: filters.query,
              mode: 'insensitive',
            },
          },
          {
            studioName: {
              contains: filters.query,
              mode: 'insensitive',
            },
          },
        ],
      });
    }

    if (filters.tagIds.length > 0) {
      andClauses.push({
        tagIds:
          filters.tagMode === 'AND'
            ? {
                hasEvery: filters.tagIds,
              }
            : {
                hasSome: filters.tagIds,
              },
      });
    }

    if (filters.studioIds.length > 0) {
      andClauses.push({
        studioId: {
          in: filters.studioIds,
        },
      });
    }

    if (filters.favoritePerformersOnly) {
      andClauses.push({ hasFavoritePerformer: true });
    }

    if (filters.favoriteStudiosOnly) {
      andClauses.push({ favoriteStudio: true });
    }

    if (filters.favoriteTagsOnly) {
      andClauses.push({ hasFavoriteTag: true });
    }

    return andClauses.length > 0 ? { AND: andClauses } : {};
  }

  private buildOrderBy(
    sort: LibrarySceneSort,
    direction: LibrarySortDirection,
  ): Prisma.LibrarySceneIndexOrderByWithRelationInput[] {
    const order: Prisma.SortOrder = direction === 'ASC' ? 'asc' : 'desc';

    switch (sort) {
      case 'TITLE':
        return [{ title: order }, { stashSceneId: 'asc' }];
      case 'RELEASE_DATE':
        return [
          { releaseDate: order },
          { title: 'asc' },
          { stashSceneId: 'asc' },
        ];
      case 'CREATED_AT':
        return [
          { localCreatedAt: order },
          { title: 'asc' },
          { stashSceneId: 'asc' },
        ];
      case 'UPDATED_AT':
      default:
        return [
          { localUpdatedAt: order },
          { title: 'asc' },
          { stashSceneId: 'asc' },
        ];
    }
  }

  private toSceneFeedItem(
    row: LibrarySceneListRow,
    browserBase: string | null,
  ): LibrarySceneFeedItemDto {
    const screenshotUrl = row.imageUrl
      ? `/api/media/stash/scenes/${encodeURIComponent(row.stashSceneId)}/screenshot`
      : null;
    const studioLogoUrl =
      row.studioId && row.studioImageUrl
        ? `/api/media/stash/studios/${encodeURIComponent(row.studioId)}/logo`
        : null;

    return {
      id: row.stashSceneId,
      activeCatalogSceneId: row.linkedStashId,
      title: row.title,
      description: row.description,
      imageUrl: screenshotUrl,
      cardImageUrl: screenshotUrl,
      studioId: row.studioId,
      studio: row.studioName,
      studioImageUrl: studioLogoUrl,
      performerNames: row.performerNames,
      releaseDate: row.releaseDate,
      duration: row.duration,
      localCreatedAt: row.localCreatedAt,
      type: 'SCENE',
      source: 'STASH',
      sources: ['STASH', ...linkedSceneSources(row.linkedCatalogRefs ?? [])],
      viewUrl: browserBase
        ? (appendBrowserPath(
            browserBase,
            `scenes/${encodeURIComponent(row.stashSceneId)}`,
          ) ?? '')
        : (normalizeBrowserUrl(row.viewUrl) ?? ''),
    };
  }

  private async getBrowserBaseUrl(): Promise<string | null> {
    const integration = await this.prisma.integrationConfig.findUnique({
      where: { type: 'STASH' },
    });
    return integration ? integrationBrowserBaseUrl(integration) : null;
  }

  private normalizeIds(values: string[]): string[] {
    return Array.from(
      new Set(
        values.map((value) => value.trim()).filter((value) => value.length > 0),
      ),
    );
  }
}
