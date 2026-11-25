import { BadRequestException, Injectable, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CatalogProviderService } from '../providers/catalog/catalog-provider.service';
import {
  decodeCatalogEntityId,
  encodeCatalogEntityId,
} from '../providers/catalog/catalog-provider.util';
import { StashdbSortDirection } from '../providers/stashdb/stashdb.adapter';
import { StashdbAdapter } from '../providers/stashdb/stashdb.adapter';
import { TpdbAdapter } from '../providers/tpdb/tpdb.adapter';
import { StudioDetailsDto } from './dto/studio-details.dto';
import { StudioFeedResponseDto } from './dto/studio-feed-response.dto';
import { StudioSort } from './dto/studios-query.dto';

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
  ) {}

  async getStudiosFeed(
    page = StudiosService.DEFAULT_PAGE,
    perPage = StudiosService.DEFAULT_PER_PAGE,
    filters?: {
      name?: string;
      sort?: StudioSort;
      direction?: StashdbSortDirection;
      favoritesOnly?: boolean;
    },
  ): Promise<StudioFeedResponseDto> {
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
