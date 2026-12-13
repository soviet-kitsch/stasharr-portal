import { CatalogSourceIdentityService } from './catalog-source-identity.service';
import { StashdbAdapter } from '../stashdb/stashdb.adapter';
import { TpdbAdapter } from '../tpdb/tpdb.adapter';
import {
  createFakeTransport,
  jsonResponse,
  type FakeTransport,
} from '../../../test/evaluation/fake-transport';

const guardedFetch = global.fetch;
const runtimeHealth = {
  recordSuccess: jest.fn().mockResolvedValue(undefined),
  recordFailure: jest.fn().mockResolvedValue(undefined),
};

function configFor(type: string) {
  return {
    enabled: true,
    status: 'CONFIGURED',
    baseUrl:
      type === 'TPDB'
        ? 'https://tpdb.fixture'
        : type === 'FANSDB'
          ? 'https://fansdb.fixture/graphql'
          : 'https://stashdb.fixture/graphql',
    apiKey: `${type.toLowerCase()}-key`,
  };
}

describe('CatalogSourceIdentityService provider routing', () => {
  let transport: FakeTransport | undefined;

  afterEach(() => {
    global.fetch = guardedFetch;
    transport = undefined;
    jest.clearAllMocks();
  });

  it('loads TPDB source identity through the REST scene route only', async () => {
    transport = createFakeTransport([
      {
        method: 'GET',
        path: '/scenes/tpdb-1',
        handler: () =>
          jsonResponse({
            data: {
              id: 'tpdb-1',
              title: 'Scene',
              duration: 120,
              url: 'https://example.test/55/scene',
              site: { id: 7, name: 'Studio' },
            },
          }),
      },
    ]);
    global.fetch = transport.fetch;
    const prisma = {
      integrationConfig: {
        findUnique: jest.fn().mockResolvedValue(configFor('TPDB')),
      },
    };
    const stashdb = { getSceneById: jest.fn() } as unknown as StashdbAdapter;
    const service = new CatalogSourceIdentityService(
      prisma as never,
      stashdb,
      new TpdbAdapter(),
    );

    await expect(service.get('tpdb-1', 'TPDB')).resolves.toEqual({
      urls: ['https://example.test/55/scene'],
      studioId: '7',
      duration: 120,
    });
    expect(stashdb.getSceneById).not.toHaveBeenCalled();
    expect(transport.requests).toHaveLength(1);
    expect(transport.requests[0].method).toBe('GET');
    expect(transport.requests[0].url.pathname).toBe('/scenes/tpdb-1');
    expect(transport.requests[0].body).toBeNull();
  });

  it.each(['STASHDB', 'FANSDB'] as const)(
    'loads %s source identity through GraphQL and never calls the TPDB adapter',
    async (provider) => {
      transport = createFakeTransport([
        {
          method: 'POST',
          path: '/graphql',
          handler: () =>
            jsonResponse({
              data: {
                findScene: {
                  id: `${provider.toLowerCase()}-1`,
                  title: 'Scene',
                  duration: 120,
                  urls: [{ url: 'https://example.test/55/scene' }],
                  studio: { id: 'studio-1', name: 'Studio' },
                },
              },
            }),
        },
      ]);
      global.fetch = transport.fetch;
      const prisma = {
        integrationConfig: {
          findUnique: jest.fn().mockResolvedValue(configFor(provider)),
        },
      };
      const stashdb = new StashdbAdapter(runtimeHealth as never);
      const tpdb = { getSceneById: jest.fn() } as unknown as TpdbAdapter;
      const service = new CatalogSourceIdentityService(
        prisma as never,
        stashdb,
        tpdb,
      );

      await expect(
        service.get(`${provider.toLowerCase()}-1`, provider),
      ).resolves.toEqual({
        urls: ['https://example.test/55/scene'],
        studioId: 'studio-1',
        duration: 120,
      });
      expect(tpdb.getSceneById).not.toHaveBeenCalled();
      expect(transport.requests).toHaveLength(1);
      expect(transport.requests[0].method).toBe('POST');
      expect(transport.requests[0].url.pathname).toBe('/graphql');
      expect(transport.requests[0].body).toContain('findScene');
    },
  );

  it('keeps cache and namespace isolation per provider', async () => {
    transport = createFakeTransport([
      {
        method: 'GET',
        path: '/scenes/shared-id',
        handler: () =>
          jsonResponse({
            data: {
              id: 'shared-id',
              title: 'TPDB Scene',
              duration: 120,
              url: 'https://example.test/tpdb/scene',
              site: { id: 7, name: 'Studio' },
            },
          }),
      },
      {
        method: 'POST',
        path: '/graphql',
        handler: () =>
          jsonResponse({
            data: {
              findScene: {
                id: 'shared-id',
                title: 'StashDB Scene',
                duration: 120,
                urls: [{ url: 'https://example.test/stashdb/scene' }],
                studio: { id: 'studio-1', name: 'Studio' },
              },
            },
          }),
      },
    ]);
    global.fetch = transport.fetch;
    const prisma = {
      integrationConfig: {
        findUnique: jest.fn().mockImplementation(({ where }) =>
          Promise.resolve(configFor(where.type)),
        ),
      },
    };
    const service = new CatalogSourceIdentityService(
      prisma as never,
      new StashdbAdapter(runtimeHealth as never),
      new TpdbAdapter(),
    );

    const tpdb = await service.get('shared-id', 'TPDB');
    const tpdbAgain = await service.get('shared-id', 'TPDB');
    const stashdb = await service.get('shared-id', 'STASHDB');

    expect(tpdbAgain).toEqual(tpdb);
    expect(tpdb?.urls).toEqual(['https://example.test/tpdb/scene']);
    expect(stashdb?.urls).toEqual(['https://example.test/stashdb/scene']);
    expect(transport.requests).toHaveLength(2);
    expect(prisma.integrationConfig.findUnique).toHaveBeenCalledWith({
      where: { type: 'TPDB' },
    });
    expect(prisma.integrationConfig.findUnique).toHaveBeenCalledWith({
      where: { type: 'STASHDB' },
    });
  });

  it('does not cache a provider transport failure as absence', async () => {
    transport = createFakeTransport([
      {
        method: 'GET',
        path: '/scenes/tpdb-1',
        handler: () => {
          throw new Error('transport unavailable');
        },
      },
    ]);
    global.fetch = transport.fetch;
    const prisma = {
      integrationConfig: {
        findUnique: jest.fn().mockResolvedValue(configFor('TPDB')),
      },
    };
    const service = new CatalogSourceIdentityService(
      prisma as never,
      { getSceneById: jest.fn() } as unknown as StashdbAdapter,
      new TpdbAdapter(),
    );

    await expect(service.get('tpdb-1', 'TPDB')).rejects.toThrow(
      'Failed to reach ThePornDB API endpoint.',
    );
    await expect(service.get('tpdb-1', 'TPDB')).rejects.toThrow(
      'Failed to reach ThePornDB API endpoint.',
    );
    expect(transport.requests).toHaveLength(2);
  });
});
