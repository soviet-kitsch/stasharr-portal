import { StashAdapter } from '../providers/stash/stash.adapter';
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  LibraryScenesFeedDto,
  LibrarySceneFeedItemDto,
} from './dto/library-scenes-feed.dto';
import {
  LibrarySceneSort,
  LibrarySortDirection,
  LibraryTagMatchMode,
} from './dto/library-scenes-query.dto';
import { LibraryStudioOptionDto } from './dto/library-studio-option.dto';
import { LibraryTagOptionDto } from './dto/library-tag-option.dto';
import { LibrarySceneQueryService } from './library-scene-query.service';
import { type DiscoverySourceFilter } from '../providers/catalog/catalog-provider.util';

@Injectable()
export class LibraryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly librarySceneQueryService: LibrarySceneQueryService,
    private readonly stashAdapter: StashAdapter,
  ) {}

  async getScenesFeed(
    page = LibrarySceneQueryService.DEFAULT_PAGE,
    perPage = LibrarySceneQueryService.DEFAULT_PER_PAGE,
    sort: LibrarySceneSort = LibrarySceneQueryService.DEFAULT_SORT,
    direction: LibrarySortDirection = LibrarySceneQueryService.DEFAULT_DIRECTION,
    query?: string,
    tagIds: string[] = [],
    tagMode: LibraryTagMatchMode = LibrarySceneQueryService.DEFAULT_TAG_MODE,
    studioIds: string[] = [],
    favoritePerformersOnly = false,
    favoriteStudiosOnly = false,
    favoriteTagsOnly = false,
    source?: DiscoverySourceFilter,
  ): Promise<LibraryScenesFeedDto> {
    return this.librarySceneQueryService.getScenesFeed(page, perPage, {
      sort,
      direction,
      query,
      tagIds,
      tagMode,
      studioIds,
      favoritePerformersOnly,
      favoriteStudiosOnly,
      favoriteTagsOnly,
      source,
    });
  }

  async getScenesPreview(
    limit: number,
    sort: LibrarySceneSort = LibrarySceneQueryService.DEFAULT_SORT,
    direction: LibrarySortDirection = LibrarySceneQueryService.DEFAULT_DIRECTION,
    query?: string,
    tagIds: string[] = [],
    tagMode: LibraryTagMatchMode = LibrarySceneQueryService.DEFAULT_TAG_MODE,
    studioIds: string[] = [],
    favoritePerformersOnly = false,
    favoriteStudiosOnly = false,
    favoriteTagsOnly = false,
  ): Promise<LibrarySceneFeedItemDto[]> {
    return this.librarySceneQueryService.getScenesPreview(limit, {
      sort,
      direction,
      query,
      tagIds,
      tagMode,
      studioIds,
      favoritePerformersOnly,
      favoriteStudiosOnly,
      favoriteTagsOnly,
    });
  }

  async searchTags(query?: string): Promise<LibraryTagOptionDto[]> {
    const normalizedQuery = query?.trim() ?? '';
    if (!normalizedQuery) {
      return [];
    }

    return this.prisma.$queryRaw<LibraryTagOptionDto[]>(Prisma.sql`
      SELECT DISTINCT tag.tag_id AS id, tag.tag_name AS name
      FROM "LibrarySceneIndex"
      CROSS JOIN LATERAL unnest("tagIds", "tagNames") AS tag(tag_id, tag_name)
      WHERE library_scene_tag_names_search_text("tagNames") ILIKE ${`%${normalizedQuery}%`}
        AND tag.tag_name ILIKE ${`%${normalizedQuery}%`}
      ORDER BY name ASC
      LIMIT 25
    `);
  }

  async searchStudios(query?: string): Promise<LibraryStudioOptionDto[]> {
    const normalizedQuery = query?.trim() ?? '';
    if (!normalizedQuery) {
      return [];
    }

    const indexed = await this.prisma.$queryRaw<
      LibraryStudioOptionDto[]
    >(Prisma.sql`
      SELECT DISTINCT "studioId" AS id, "studioName" AS name
      FROM "LibrarySceneIndex"
      WHERE "studioId" IS NOT NULL
        AND "studioName" IS NOT NULL
        AND "studioName" ILIKE ${`%${normalizedQuery}%`}
      ORDER BY name ASC
      LIMIT 25
    `);
    const stash = await this.prisma.integrationConfig.findUnique({
      where: { type: 'STASH' },
    });
    if (
      !stash?.enabled ||
      stash.status !== 'CONFIGURED' ||
      !stash.baseUrl?.trim()
    )
      return indexed;
    try {
      const networks = await this.stashAdapter.searchStudios(normalizedQuery, {
        baseUrl: stash.baseUrl,
        apiKey: stash.apiKey,
      });
      const options = new Map(indexed.map((studio) => [studio.id, studio]));
      for (const network of networks) {
        if (network.childStudios.length > 0) options.set(network.id, network);
      }
      return [...options.values()].sort((left, right) =>
        left.name.localeCompare(right.name),
      );
    } catch {
      return indexed;
    }
  }
}
