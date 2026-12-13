import { BadGatewayException } from '@nestjs/common';
import { RuntimeHealthService } from '../../runtime-health/runtime-health.service';
import { StashdbAdapter } from './stashdb.adapter';

describe('StashdbAdapter', () => {
  let adapter: StashdbAdapter;
  let runtimeHealthService: {
    recordSuccess: jest.Mock;
    recordFailure: jest.Mock;
  };
  let originalFetch: typeof fetch;
  const fetchMock = jest.fn();

  beforeAll(() => {
    originalFetch = global.fetch;
    Object.assign(global, { fetch: fetchMock });
  });

  afterAll(() => {
    Object.assign(global, { fetch: originalFetch });
  });

  beforeEach(() => {
    jest.clearAllMocks();
    fetchMock.mockReset();
    runtimeHealthService = {
      recordSuccess: jest.fn().mockResolvedValue(undefined),
      recordFailure: jest.fn().mockResolvedValue(undefined),
    };
    adapter = new StashdbAdapter(
      runtimeHealthService as unknown as RuntimeHealthService,
    );
  });

  it('does not record runtime health failures for setup connectivity checks', async () => {
    fetchMock.mockRejectedValue(new Error('network failure'));

    await expect(
      adapter.testConnection({
        baseUrl: 'http://stashdb.local/graphql',
      }),
    ).rejects.toThrow(
      'Failed to reach StashDB provider endpoint: network failure',
    );

    expect(runtimeHealthService.recordFailure).not.toHaveBeenCalled();
    expect(runtimeHealthService.recordSuccess).not.toHaveBeenCalled();
  });

  it('preserves nested Node fetch timeout causes in connectivity errors', async () => {
    const timeout = Object.assign(
      new Error('connect ETIMEDOUT 2606:4700::6810:85e5:443'),
      {
        code: 'ETIMEDOUT',
      },
    );
    const aggregateError = new AggregateError([timeout], 'fetch failed');
    const fetchError = new TypeError('fetch failed', {
      cause: aggregateError,
    });
    fetchMock.mockRejectedValue(fetchError);

    await expect(
      adapter.testConnection({
        baseUrl: 'http://stashdb.local/graphql',
      }),
    ).rejects.toThrow(
      'Failed to reach StashDB provider endpoint: fetch failed; ETIMEDOUT connect ETIMEDOUT 2606:4700::6810:85e5:443',
    );
  });

  it('requests studio images and normalizes studio badge URL from the widest image', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          data: {
            queryScenes: {
              count: 1,
              scenes: [
                {
                  id: 'scene-1',
                  title: 'Scene 1',
                  details: 'Details',
                  date: '2026-03-01',
                  release_date: '2026-03-02',
                  production_date: '2026-03-03',
                  duration: 640,
                  images: [
                    {
                      id: 'img-1',
                      url: 'https://scene-small.jpg',
                      width: 320,
                      height: 180,
                    },
                    {
                      id: 'img-2',
                      url: 'https://scene-large.jpg',
                      width: 1920,
                      height: 1080,
                    },
                  ],
                  studio: {
                    id: 'studio-1',
                    name: 'Studio Name',
                    images: [
                      {
                        id: 'studio-img-1',
                        url: 'https://studio-small.jpg',
                        width: 64,
                        height: 64,
                      },
                      {
                        id: 'studio-img-2',
                        url: 'https://studio-large.jpg',
                        width: 512,
                        height: 512,
                      },
                    ],
                  },
                },
              ],
            },
          },
        }),
    } as Response);

    const result = await adapter.getScenesBySort({
      baseUrl: 'http://stashdb.local/graphql',
      page: 1,
      perPage: 25,
      sort: 'TRENDING',
      direction: 'DESC',
    });

    expect(result).toEqual({
      total: 1,
      scenes: [
        {
          id: 'scene-1',
          title: 'Scene 1',
          details: 'Details',
          imageUrl: 'https://scene-large.jpg',
          studioId: 'studio-1',
          studioName: 'Studio Name',
          studioImageUrl: 'https://studio-large.jpg',
          date: '2026-03-01',
          releaseDate: '2026-03-02',
          productionDate: '2026-03-03',
          duration: 640,
        },
      ],
    });

    const requestBody = JSON.parse(
      (fetchMock.mock.calls[0] as [string, { body: string }])[1].body,
    ) as { query: string };

    expect(requestBody.query).toContain('studio');
    expect(requestBody.query).toContain('images');
  });

  it('returns normalized studioImageUrl for scene details from studio images', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          data: {
            findScene: {
              id: 'scene-1',
              title: 'Scene 1',
              details: 'Details',
              date: '2026-03-01',
              release_date: '2026-03-02',
              production_date: '2026-03-03',
              duration: 640,
              images: [
                {
                  id: 'img-1',
                  url: 'https://scene-large.jpg',
                  width: 1920,
                  height: 1080,
                },
              ],
              tags: [],
              urls: [],
              performers: [],
              studio: {
                id: 'studio-1',
                name: 'Studio Name',
                is_favorite: false,
                child_studios: [{ id: 'child-1' }],
                images: [
                  {
                    id: 'studio-img-1',
                    url: 'https://studio-small.jpg',
                    width: 180,
                    height: 120,
                  },
                  {
                    id: 'studio-img-2',
                    url: 'https://studio-wide.png',
                    width: 860,
                    height: 180,
                  },
                ],
              },
            },
          },
        }),
    } as Response);

    const result = await adapter.getSceneById('scene-1', {
      baseUrl: 'http://stashdb.local/graphql',
    });

    expect(result).toMatchObject({
      id: 'scene-1',
      studioName: 'Studio Name',
      studioImageUrl: 'https://studio-wide.png',
      studioCanFavoriteNetwork: true,
    });

    const requestBody = JSON.parse(
      (fetchMock.mock.calls[0] as [string, { body: string }])[1].body,
    ) as { query: string };

    expect(requestBody.query).toContain('findScene');
    expect(requestBody.query).toContain('studio');
    expect(requestBody.query).toContain('images');
  });

  it('batches lightweight scene metadata lookups with GraphQL aliases', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          data: {
            scene_0: {
              id: 'scene-1',
              title: 'Scene 1',
              details: 'Details 1',
              date: '2026-03-01',
              release_date: '2026-03-02',
              production_date: '2026-03-03',
              duration: 640,
              images: [
                {
                  id: 'img-1',
                  url: 'https://scene-1-large.jpg',
                  width: 1920,
                  height: 1080,
                },
              ],
              studio: {
                id: 'studio-1',
                name: 'Studio One',
                images: [
                  {
                    id: 'studio-1-img',
                    url: 'https://studio-1-large.jpg',
                    width: 512,
                    height: 512,
                  },
                ],
              },
            },
            scene_1: {
              id: 'scene-2',
              title: 'Scene 2',
              details: null,
              date: null,
              release_date: null,
              production_date: '2026-04-01',
              duration: 720,
              images: [],
              studio: null,
            },
          },
        }),
    } as Response);

    const result = await adapter.getSceneMetadataByIds(['scene-1', 'scene-2'], {
      baseUrl: 'http://stashdb.local/graphql',
    });

    expect(result).toEqual([
      {
        id: 'scene-1',
        title: 'Scene 1',
        details: 'Details 1',
        imageUrl: 'https://scene-1-large.jpg',
        studioId: 'studio-1',
        studioName: 'Studio One',
        studioImageUrl: 'https://studio-1-large.jpg',
        releaseDate: '2026-03-02',
        duration: 640,
      },
      {
        id: 'scene-2',
        title: 'Scene 2',
        details: null,
        imageUrl: null,
        studioId: null,
        studioName: null,
        studioImageUrl: null,
        releaseDate: '2026-04-01',
        duration: 720,
      },
    ]);

    const requestBody = JSON.parse(
      (fetchMock.mock.calls[0] as [string, { body: string }])[1].body,
    ) as { query: string; variables: Record<string, string> };

    expect(requestBody.query).toContain('scene_0: findScene(id: $id0)');
    expect(requestBody.query).toContain('scene_1: findScene(id: $id1)');
    expect(requestBody.query).toContain('performers { performer { name } }');
    expect(requestBody.query).not.toContain('is_favorite');
    expect(requestBody.query).not.toContain('tags');
    expect(requestBody.query).not.toContain('urls');
    expect(requestBody.variables).toEqual({
      id0: 'scene-1',
      id1: 'scene-2',
    });
  });

  it('requests date-sorted scenes for the scenes feed', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          data: {
            queryScenes: {
              count: 0,
              scenes: [],
            },
          },
        }),
    } as Response);

    await expect(
      adapter.getScenesSortedByDate({
        baseUrl: 'http://stashdb.local/graphql',
        page: 1,
        perPage: 25,
      }),
    ).resolves.toEqual({
      total: 0,
      scenes: [],
    });

    const requestBody = JSON.parse(
      (fetchMock.mock.calls[0] as [string, { body: string }])[1].body,
    ) as { query: string };

    expect(requestBody.query).toContain('sort: DATE');
    expect(requestBody.query).toContain('direction: DESC');
    expect(runtimeHealthService.recordSuccess).toHaveBeenCalledWith('CATALOG');
  });

  it('passes through selected sort value for scene feeds', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          data: {
            queryScenes: {
              count: 0,
              scenes: [],
            },
          },
        }),
    } as Response);

    await expect(
      adapter.getScenesBySort({
        baseUrl: 'http://stashdb.local/graphql',
        page: 1,
        perPage: 25,
        sort: 'UPDATED_AT',
      }),
    ).resolves.toEqual({
      total: 0,
      scenes: [],
    });

    const requestBody = JSON.parse(
      (fetchMock.mock.calls[0] as [string, { body: string }])[1].body,
    ) as { query: string };

    expect(requestBody.query).toContain('sort: UPDATED_AT');
    expect(requestBody.query).toContain('direction: DESC');
  });

  it('records catalog runtime failures when provider requests fail', async () => {
    fetchMock.mockRejectedValue(new Error('network failure'));

    await expect(
      adapter.getScenesBySort({
        baseUrl: 'http://stashdb.local/graphql',
        page: 1,
        perPage: 25,
        sort: 'DATE',
      }),
    ).rejects.toBeInstanceOf(BadGatewayException);

    expect(runtimeHealthService.recordFailure).toHaveBeenCalledWith(
      'CATALOG',
      'Failed to reach StashDB provider endpoint: network failure',
    );
  });

  it('passes through requested scene direction', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          data: {
            queryScenes: {
              count: 0,
              scenes: [],
            },
          },
        }),
    } as Response);

    await adapter.getScenesBySort({
      baseUrl: 'http://stashdb.local/graphql',
      page: 1,
      perPage: 25,
      sort: 'DATE',
      direction: 'ASC',
    });

    const requestBody = JSON.parse(
      (fetchMock.mock.calls[0] as [string, { body: string }])[1].body,
    ) as { query: string };

    expect(requestBody.query).toContain('direction: ASC');
  });

  it('maps OR tag mode to INCLUDES and sends selected tag ids', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          data: {
            queryScenes: {
              count: 0,
              scenes: [],
            },
          },
        }),
    } as Response);

    await adapter.getScenesBySort({
      baseUrl: 'http://stashdb.local/graphql',
      page: 1,
      perPage: 25,
      sort: 'DATE',
      tagFilter: {
        tagIds: ['tag-1', 'tag-2'],
        mode: 'OR',
      },
    });

    const requestBody = JSON.parse(
      (fetchMock.mock.calls[0] as [string, { body: string }])[1].body,
    ) as { query: string; variables: { tagIds?: string[] } };

    expect(requestBody.query).toContain('modifier: INCLUDES');
    expect(requestBody.variables.tagIds).toEqual(['tag-1', 'tag-2']);
  });

  it('maps AND tag mode to INCLUDES_ALL', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          data: {
            queryScenes: {
              count: 0,
              scenes: [],
            },
          },
        }),
    } as Response);

    await adapter.getScenesBySort({
      baseUrl: 'http://stashdb.local/graphql',
      page: 1,
      perPage: 25,
      sort: 'DATE',
      tagFilter: {
        tagIds: ['tag-9'],
        mode: 'AND',
      },
    });

    const requestBody = JSON.parse(
      (fetchMock.mock.calls[0] as [string, { body: string }])[1].body,
    ) as { query: string };

    expect(requestBody.query).toContain('modifier: INCLUDES_ALL');
  });

  it('omits tags filter when no tag ids are provided', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          data: {
            queryScenes: {
              count: 0,
              scenes: [],
            },
          },
        }),
    } as Response);

    await adapter.getScenesBySort({
      baseUrl: 'http://stashdb.local/graphql',
      page: 1,
      perPage: 25,
      sort: 'DATE',
      tagFilter: {
        tagIds: [],
        mode: 'OR',
      },
    });

    const requestBody = JSON.parse(
      (fetchMock.mock.calls[0] as [string, { body: string }])[1].body,
    ) as { query: string };

    expect(requestBody.query).not.toContain('tags:');
  });

  it('omits favorites filter when favorites is unset', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          data: {
            queryScenes: {
              count: 0,
              scenes: [],
            },
          },
        }),
    } as Response);

    await adapter.getScenesBySort({
      baseUrl: 'http://stashdb.local/graphql',
      page: 1,
      perPage: 25,
      sort: 'DATE',
    });

    const requestBody = JSON.parse(
      (fetchMock.mock.calls[0] as [string, { body: string }])[1].body,
    ) as { query: string };

    expect(requestBody.query).not.toContain('favorites:');
  });

  it('includes favorites: ALL when requested', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          data: {
            queryScenes: {
              count: 0,
              scenes: [],
            },
          },
        }),
    } as Response);

    await adapter.getScenesBySort({
      baseUrl: 'http://stashdb.local/graphql',
      page: 1,
      perPage: 25,
      sort: 'DATE',
      favorites: 'ALL',
    });

    const requestBody = JSON.parse(
      (fetchMock.mock.calls[0] as [string, { body: string }])[1].body,
    ) as { query: string };

    expect(requestBody.query).toContain('favorites: ALL');
  });

  it('includes favorites: PERFORMER when requested', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          data: {
            queryScenes: {
              count: 0,
              scenes: [],
            },
          },
        }),
    } as Response);

    await adapter.getScenesBySort({
      baseUrl: 'http://stashdb.local/graphql',
      page: 1,
      perPage: 25,
      sort: 'DATE',
      favorites: 'PERFORMER',
    });

    const requestBody = JSON.parse(
      (fetchMock.mock.calls[0] as [string, { body: string }])[1].body,
    ) as { query: string };

    expect(requestBody.query).toContain('favorites: PERFORMER');
  });

  it('includes favorites: STUDIO when requested', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          data: {
            queryScenes: {
              count: 0,
              scenes: [],
            },
          },
        }),
    } as Response);

    await adapter.getScenesBySort({
      baseUrl: 'http://stashdb.local/graphql',
      page: 1,
      perPage: 25,
      sort: 'DATE',
      favorites: 'STUDIO',
    });

    const requestBody = JSON.parse(
      (fetchMock.mock.calls[0] as [string, { body: string }])[1].body,
    ) as { query: string };

    expect(requestBody.query).toContain('favorites: STUDIO');
  });

  it('searches tags and normalizes result shape', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          data: {
            queryTags: {
              tags: [
                {
                  id: 'tag-1',
                  name: 'Natural',
                  description: 'Natural scenes',
                  aliases: ['Nat', 42],
                },
                {
                  id: 12,
                  name: 'Invalid',
                  description: null,
                  aliases: [],
                },
              ],
            },
          },
        }),
    } as Response);

    await expect(
      adapter.searchTags({
        baseUrl: 'http://stashdb.local/graphql',
        query: 'nat',
      }),
    ).resolves.toEqual([
      {
        id: 'tag-1',
        name: 'Natural',
        description: 'Natural scenes',
        aliases: ['Nat'],
      },
    ]);

    const requestBody = JSON.parse(
      (fetchMock.mock.calls[0] as [string, { body: string }])[1].body,
    ) as { query: string; variables: { name?: string } };

    expect(requestBody.query).toContain('queryTags');
    expect(requestBody.variables.name).toBe('nat');
  });

  it('queries performers with default NAME sort', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          data: {
            queryPerformers: {
              count: 1,
              performers: [
                {
                  id: 'p-1',
                  name: 'Performer One',
                  gender: 'FEMALE',
                  scene_count: 12,
                  is_favorite: true,
                },
              ],
            },
          },
        }),
    } as Response);

    await expect(
      adapter.getPerformersFeed({
        baseUrl: 'http://stashdb.local/graphql',
        page: 1,
        perPage: 50,
      }),
    ).resolves.toEqual({
      total: 1,
      performers: [
        {
          id: 'p-1',
          name: 'Performer One',
          gender: 'FEMALE',
          sceneCount: 12,
          isFavorite: true,
          imageUrl: null,
        },
      ],
    });

    const requestBody = JSON.parse(
      (fetchMock.mock.calls[0] as [string, { body: string }])[1].body,
    ) as { query: string };

    expect(requestBody.query).toContain('sort: NAME');
    expect(requestBody.query).toContain('direction: ASC');
    expect(requestBody.query).toContain('images');
    expect(requestBody.query).not.toContain('is_favorite: true');
  });

  it('forwards performer feed filters and non-default sort', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          data: {
            queryPerformers: {
              count: 0,
              performers: [],
            },
          },
        }),
    } as Response);

    await adapter.getPerformersFeed({
      baseUrl: 'http://stashdb.local/graphql',
      page: 2,
      perPage: 50,
      name: 'aj',
      gender: 'FEMALE',
      sort: 'SCENE_COUNT',
      favoritesOnly: true,
    });

    const requestBody = JSON.parse(
      (fetchMock.mock.calls[0] as [string, { body: string }])[1].body,
    ) as { query: string; variables: { name?: string } };

    expect(requestBody.query).toContain('name: $name');
    expect(requestBody.query).toContain('gender: FEMALE');
    expect(requestBody.query).toContain('sort: SCENE_COUNT');
    expect(requestBody.query).toContain('direction: ASC');
    expect(requestBody.query).toContain('is_favorite: true');
    expect(requestBody.variables.name).toBe('aj');
  });

  it('passes through requested performer feed direction', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          data: {
            queryPerformers: {
              count: 0,
              performers: [],
            },
          },
        }),
    } as Response);

    await adapter.getPerformersFeed({
      baseUrl: 'http://stashdb.local/graphql',
      page: 1,
      perPage: 50,
      direction: 'DESC',
    });

    const requestBody = JSON.parse(
      (fetchMock.mock.calls[0] as [string, { body: string }])[1].body,
    ) as { query: string };

    expect(requestBody.query).toContain('direction: DESC');
  });

  it('omits is_favorite filter when favoritesOnly is false', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          data: {
            queryPerformers: {
              count: 0,
              performers: [],
            },
          },
        }),
    } as Response);

    await adapter.getPerformersFeed({
      baseUrl: 'http://stashdb.local/graphql',
      page: 1,
      perPage: 50,
      favoritesOnly: false,
    });

    const requestBody = JSON.parse(
      (fetchMock.mock.calls[0] as [string, { body: string }])[1].body,
    ) as { query: string };

    expect(requestBody.query).not.toContain('is_favorite: true');
  });

  it('normalizes findPerformer response for performer details', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          data: {
            findPerformer: {
              id: 'p-1',
              name: 'Performer One',
              disambiguation: 'v2',
              aliases: ['Alias'],
              gender: 'FEMALE',
              birth_date: '1990-01-01',
              death_date: null,
              age: 35,
              ethnicity: 'Ethnicity',
              country: 'US',
              eye_color: 'Brown',
              hair_color: 'Black',
              height: '170cm',
              cup_size: 'C',
              band_size: 34,
              waist_size: 24,
              hip_size: 35,
              breast_type: 'NATURAL',
              career_start_year: 2010,
              career_end_year: null,
              deleted: false,
              merged_ids: ['p-old'],
              merged_into_id: null,
              is_favorite: true,
              created: '2024-01-01',
              updated: '2025-01-01',
              images: [
                {
                  id: 'img-1',
                  url: 'https://small.jpg',
                  width: 320,
                  height: 240,
                },
                {
                  id: 'img-2',
                  url: 'https://large.jpg',
                  width: 1024,
                  height: 768,
                },
              ],
            },
          },
        }),
    } as Response);

    await expect(
      adapter.getPerformerById('p-1', {
        baseUrl: 'http://stashdb.local/graphql',
      }),
    ).resolves.toMatchObject({
      id: 'p-1',
      name: 'Performer One',
      isFavorite: true,
      imageUrl: 'https://large.jpg',
      images: [{ id: 'img-1' }, { id: 'img-2' }],
    });
  });

  it('normalizes findStudio response for studio details', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          data: {
            findStudio: {
              id: 'studio-1',
              name: 'Studio One',
              aliases: ['Alias One'],
              deleted: false,
              is_favorite: true,
              created: '2024-01-01',
              updated: '2024-02-01',
              urls: [
                {
                  url: 'https://stashdb.org/studios/studio-1',
                  type: 'DETAILS',
                  site: {
                    name: 'StashDB',
                    url: 'https://stashdb.org',
                    icon: 'https://stashdb.org/icon.png',
                  },
                },
              ],
              parent: {
                id: 'parent-1',
                name: 'Parent Studio',
                aliases: ['Parent Alias'],
                is_favorite: false,
                urls: [
                  {
                    url: 'https://stashdb.org/studios/parent-1',
                    type: 'DETAILS',
                    site: {
                      name: 'StashDB',
                      url: 'https://stashdb.org',
                      icon: null,
                    },
                  },
                ],
              },
              child_studios: [
                {
                  id: 'child-1',
                  name: 'Child Studio',
                  aliases: [],
                  deleted: false,
                  is_favorite: false,
                  created: '2024-03-01',
                  updated: '2024-03-02',
                  urls: [],
                  images: [
                    {
                      id: 'child-img-1',
                      url: 'https://child-small.jpg',
                      width: 128,
                      height: 128,
                    },
                    {
                      id: 'child-img-2',
                      url: 'https://child-large.jpg',
                      width: 512,
                      height: 256,
                    },
                  ],
                },
              ],
              images: [
                {
                  id: 'studio-img-1',
                  url: 'https://studio-small.jpg',
                  width: 64,
                  height: 64,
                },
                {
                  id: 'studio-img-2',
                  url: 'https://studio-large.jpg',
                  width: 720,
                  height: 400,
                },
              ],
            },
          },
        }),
    } as Response);

    await expect(
      adapter.getStudioById('studio-1', {
        baseUrl: 'http://stashdb.local/graphql',
      }),
    ).resolves.toEqual({
      id: 'studio-1',
      name: 'Studio One',
      aliases: ['Alias One'],
      deleted: false,
      isFavorite: true,
      createdAt: '2024-01-01',
      updatedAt: '2024-02-01',
      imageUrl: 'https://studio-large.jpg',
      images: [
        {
          id: 'studio-img-1',
          url: 'https://studio-small.jpg',
          width: 64,
          height: 64,
        },
        {
          id: 'studio-img-2',
          url: 'https://studio-large.jpg',
          width: 720,
          height: 400,
        },
      ],
      urls: [
        {
          url: 'https://stashdb.org/studios/studio-1',
          type: 'DETAILS',
          siteName: 'StashDB',
          siteUrl: 'https://stashdb.org',
          siteIcon: 'https://stashdb.org/icon.png',
        },
      ],
      parentStudio: {
        id: 'parent-1',
        name: 'Parent Studio',
        aliases: ['Parent Alias'],
        isFavorite: false,
        urls: [
          {
            url: 'https://stashdb.org/studios/parent-1',
            type: 'DETAILS',
            siteName: 'StashDB',
            siteUrl: 'https://stashdb.org',
            siteIcon: null,
          },
        ],
      },
      childStudios: [
        {
          id: 'child-1',
          name: 'Child Studio',
          aliases: [],
          deleted: false,
          isFavorite: false,
          createdAt: '2024-03-01',
          updatedAt: '2024-03-02',
          imageUrl: 'https://child-large.jpg',
        },
      ],
    });

    const requestBody = JSON.parse(
      (fetchMock.mock.calls[0] as [string, { body: string }])[1].body,
    ) as { query: string; variables: { id: string } };

    expect(requestBody.query).toContain('findStudio');
    expect(requestBody.variables.id).toBe('studio-1');
  });

  it('throws NotFoundException when findStudio returns null', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          data: {
            findStudio: null,
          },
        }),
    } as Response);

    await expect(
      adapter.getStudioById('studio-404', {
        baseUrl: 'http://stashdb.local/graphql',
      }),
    ).rejects.toThrow('Studio studio-404 not found in StashDB.');
  });

  it('normalizes studio search with child studios', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          data: {
            queryStudios: {
              studios: [
                {
                  id: 'studio-1',
                  name: 'Network',
                  child_studios: [
                    { id: 'studio-1a', name: 'Child A' },
                    { id: 'studio-1b', name: 'Child B' },
                  ],
                },
              ],
            },
          },
        }),
    } as Response);

    await expect(
      adapter.searchStudios('net', { baseUrl: 'http://stashdb.local/graphql' }),
    ).resolves.toEqual([
      {
        id: 'studio-1',
        name: 'Network',
        childStudios: [
          { id: 'studio-1a', name: 'Child A' },
          { id: 'studio-1b', name: 'Child B' },
        ],
      },
    ]);
  });

  it('queries studios feed with sort/name/favorites and normalizes image + children', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          data: {
            queryStudios: {
              count: 2,
              studios: [
                {
                  id: 'studio-1',
                  name: 'Studio One',
                  is_favorite: true,
                  parent: {
                    id: 'parent-1',
                    name: 'Parent Studio',
                  },
                  images: [
                    {
                      id: 'studio-img-small',
                      url: 'https://studio-small.jpg',
                      width: 64,
                      height: 64,
                    },
                    {
                      id: 'studio-img-large',
                      url: 'https://studio-large.jpg',
                      width: 480,
                      height: 320,
                    },
                  ],
                  child_studios: [
                    { id: 'child-1', name: 'Child One' },
                    { id: 'child-2', name: 'Child Two' },
                  ],
                },
                {
                  id: 'parent-1',
                  name: 'Parent Studio',
                  is_favorite: false,
                  parent: null,
                  images: [],
                  child_studios: [{ id: 'studio-1', name: 'Studio One' }],
                },
              ],
            },
          },
        }),
    } as Response);

    await expect(
      adapter.getStudiosFeed({
        baseUrl: 'http://stashdb.local/graphql',
        page: 2,
        perPage: 25,
        sort: 'UPDATED_AT',
        direction: 'DESC',
        name: 'studio',
        favoritesOnly: true,
      }),
    ).resolves.toEqual({
      total: 2,
      studios: [
        {
          id: 'studio-1',
          name: 'Studio One',
          isFavorite: true,
          canFavoriteNetwork: true,
          imageUrl: 'https://studio-large.jpg',
          parentStudio: { id: 'parent-1', name: 'Parent Studio' },
          childStudios: [
            { id: 'child-1', name: 'Child One' },
            { id: 'child-2', name: 'Child Two' },
          ],
        },
        {
          id: 'parent-1',
          name: 'Parent Studio',
          isFavorite: false,
          canFavoriteNetwork: true,
          imageUrl: null,
          parentStudio: null,
          childStudios: [{ id: 'studio-1', name: 'Studio One' }],
        },
      ],
    });

    const requestBody = JSON.parse(
      (fetchMock.mock.calls[0] as [string, { body: string }])[1].body,
    ) as {
      query: string;
      variables: { page: number; perPage: number; name?: string };
    };

    expect(requestBody.query).toContain('queryStudios');
    expect(requestBody.query).toContain('sort: UPDATED_AT');
    expect(requestBody.query).toContain('direction: DESC');
    expect(requestBody.query).toContain('parent {');
    expect(requestBody.query).toContain('is_favorite: true');
    expect(requestBody.variables).toEqual({
      page: 2,
      perPage: 25,
      name: 'studio',
    });
  });

  it('builds performer-scoped scenes query with optional filters', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          data: {
            queryScenes: {
              count: 0,
              scenes: [],
            },
          },
        }),
    } as Response);

    await adapter.getScenesForPerformer({
      baseUrl: 'http://stashdb.local/graphql',
      performerId: 'p-1',
      page: 1,
      perPage: 25,
      sort: 'DATE',
      studioIds: ['studio-1'],
      tagIds: ['tag-1', 'tag-2'],
      onlyFavoriteStudios: true,
    });

    const requestBody = JSON.parse(
      (fetchMock.mock.calls[0] as [string, { body: string }])[1].body,
    ) as { query: string; variables: Record<string, unknown> };

    expect(requestBody.query).toContain(
      'performers: { value: $performerId, modifier: INCLUDES }',
    );
    expect(requestBody.query).toContain('direction: DESC');
    expect(requestBody.query).toContain(
      'studios: { value: $studioIds, modifier: INCLUDES }',
    );
    expect(requestBody.query).toContain(
      'tags: { value: $tagIds, modifier: INCLUDES }',
    );
    expect(requestBody.query).toContain('favorites: STUDIO');
    expect(requestBody.variables.performerId).toEqual(['p-1']);
    expect(requestBody.variables.studioIds).toEqual(['studio-1']);
    expect(requestBody.variables.tagIds).toEqual(['tag-1', 'tag-2']);
  });

  it('omits optional performer-scoped scene filters when unset', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          data: {
            queryScenes: {
              count: 0,
              scenes: [],
            },
          },
        }),
    } as Response);

    await adapter.getScenesForPerformer({
      baseUrl: 'http://stashdb.local/graphql',
      performerId: 'p-1',
      page: 1,
      perPage: 25,
      sort: 'DATE',
    });

    const requestBody = JSON.parse(
      (fetchMock.mock.calls[0] as [string, { body: string }])[1].body,
    ) as { query: string };

    expect(requestBody.query).not.toContain('studios:');
    expect(requestBody.query).not.toContain('tags:');
    expect(requestBody.query).not.toContain('favorites: STUDIO');
    expect(requestBody.query).toContain('direction: DESC');
  });

  it('passes through requested performer-scenes direction', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          data: {
            queryScenes: {
              count: 0,
              scenes: [],
            },
          },
        }),
    } as Response);

    await adapter.getScenesForPerformer({
      baseUrl: 'http://stashdb.local/graphql',
      performerId: 'p-1',
      page: 1,
      perPage: 25,
      sort: 'DATE',
      direction: 'ASC',
    });

    const requestBody = JSON.parse(
      (fetchMock.mock.calls[0] as [string, { body: string }])[1].body,
    ) as { query: string };

    expect(requestBody.query).toContain('direction: ASC');
  });

  it('favorites performer successfully', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          data: {
            favoritePerformer: true,
          },
        }),
    } as Response);

    await expect(
      adapter.favoritePerformer('performer-1', true, {
        baseUrl: 'http://stashdb.local/graphql',
      }),
    ).resolves.toEqual({
      favorited: true,
      alreadyFavorited: false,
    });
  });

  it('treats performer duplicate favorite as idempotent success', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          data: null,
          errors: [
            {
              message:
                'ERROR: duplicate key value violates unique constraint "performer_favorites_unique_idx" (SQLSTATE 23505)',
              path: ['favoritePerformer'],
            },
          ],
        }),
    } as Response);

    await expect(
      adapter.favoritePerformer('performer-1', true, {
        baseUrl: 'http://stashdb.local/graphql',
      }),
    ).resolves.toEqual({
      favorited: true,
      alreadyFavorited: true,
    });
  });

  it('favorites studio successfully', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          data: {
            favoriteStudio: true,
          },
        }),
    } as Response);

    await expect(
      adapter.favoriteStudio('studio-1', true, {
        baseUrl: 'http://stashdb.local/graphql',
      }),
    ).resolves.toEqual({
      favorited: true,
      alreadyFavorited: false,
    });
  });

  it('treats studio duplicate favorite as idempotent success', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          data: null,
          errors: [
            {
              message:
                'ERROR: duplicate key value violates unique constraint "studio_favorites_unique_idx" (SQLSTATE 23505)',
              path: ['favoriteStudio'],
            },
          ],
        }),
    } as Response);

    await expect(
      adapter.favoriteStudio('studio-1', true, {
        baseUrl: 'http://stashdb.local/graphql',
      }),
    ).resolves.toEqual({
      favorited: true,
      alreadyFavorited: true,
    });
  });

  it('unfavorites performer successfully', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          data: {
            favoritePerformer: true,
          },
        }),
    } as Response);

    await expect(
      adapter.favoritePerformer('performer-1', false, {
        baseUrl: 'http://stashdb.local/graphql',
      }),
    ).resolves.toEqual({
      favorited: false,
      alreadyFavorited: false,
    });
  });

  it('unfavorites studio successfully', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          data: {
            favoriteStudio: true,
          },
        }),
    } as Response);

    await expect(
      adapter.favoriteStudio('studio-1', false, {
        baseUrl: 'http://stashdb.local/graphql',
      }),
    ).resolves.toEqual({
      favorited: false,
      alreadyFavorited: false,
    });
  });
  it.each(['AND', 'OR', undefined] as const)(
    'applies performer mode %s before provider pagination, independently of tags',
    async (performerMode) => {
      fetchMock.mockResolvedValue({
        ok: true,
        json: async () => ({
          data: {
            queryScenes: {
              count: 71,
              scenes: [{ id: 'scene-49', title: 'Page three' }],
            },
          },
        }),
      });
      const response = await adapter.getScenesBySort({
        baseUrl: 'http://catalog/graphql',
        page: 3,
        perPage: 24,
        sort: 'DATE',
        direction: 'DESC',
        performerIds: [' p-1 ', 'p-1', 'p-2'],
        performerMode,
        studioIds: ['studio-1'],
        tagFilter: { tagIds: ['tag-1'], mode: 'AND' },
      });
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(body.query).toContain(
        `performers: { value: $performerIds, modifier: ${performerMode === 'AND' ? 'INCLUDES_ALL' : 'INCLUDES'} }`,
      );
      expect(body.query).toContain(
        'studios: { value: $studioIds, modifier: INCLUDES }',
      );
      expect(body.query).toContain(
        'tags: { value: $tagIds, modifier: INCLUDES_ALL }',
      );
      expect(body.variables).toEqual({
        page: 3,
        perPage: 24,
        performerIds: ['p-1', 'p-2'],
        studioIds: ['studio-1'],
        tagIds: ['tag-1'],
      });
      expect(response.total).toBe(71);
      expect(response.scenes.map((s) => s.id)).toEqual(['scene-49']);
    },
  );

  it('uses native studio membership with global popularity sorting and provider totals', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        data: {
          queryPerformers: {
            count: 656,
            performers: [{ id: 'p-25', name: 'Example', scene_count: 8 }],
          },
        },
      }),
    });
    const result = await adapter.getPerformersFeed({
      baseUrl: 'http://catalog/graphql',
      page: 2,
      perPage: 24,
      studioId: ' studio-1 ',
      name: ' Example ',
      gender: 'FEMALE',
      sort: 'POPULARITY',
      direction: 'DESC',
      favoritesOnly: true,
    });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    for (const input of [
      'studio_id: $studioId',
      'sort: POPULARITY',
      'direction: DESC',
      'is_favorite: true',
      'gender: FEMALE',
      'name: $name',
    ])
      expect(body.query).toContain(input);
    expect(body.variables).toEqual({
      page: 2,
      perPage: 24,
      studioId: 'studio-1',
      name: 'Example',
    });
    expect(result.total).toBe(656);
    expect(result.performers.map((p) => p.id)).toEqual(['p-25']);
  });

  it('reports unsupported provider filters as errors instead of unfiltered or empty results', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ errors: [{ message: 'Unknown studio_id' }] }),
    });
    await expect(
      adapter.getPerformersFeed({
        baseUrl: 'http://catalog/graphql',
        page: 1,
        perPage: 24,
        studioId: 'studio-1',
      }),
    ).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it('expands nested network selections before querying a page, including the parent and exact picks once', async () => {
    const children = new Map([
      ['network', ['child', 'sibling']],
      ['child', ['grandchild']],
      ['sibling', []],
      ['grandchild', ['network']],
    ]);
    const lookups: string[] = [];
    fetchMock.mockImplementation(async (_url, init) => {
      const { query, variables } = JSON.parse(init.body);
      if (query.includes('StudioNetworkChildren')) {
        const data = Object.fromEntries(
          Object.entries(variables).map(([alias, rawId]) => {
            const id = rawId as string;
            lookups.push(id);
            return [
              alias,
              {
                child_studios: children
                  .get(id)
                  ?.map((child) => ({ id: child })),
              },
            ];
          }),
        );
        return Response.json({ data });
      }
      expect(variables).toMatchObject({
        page: 2,
        perPage: 24,
        studioIds: ['network', 'child', 'exact', 'sibling', 'grandchild'],
        performerIds: ['p-1', 'p-2'],
      });
      expect(query).toContain('modifier: INCLUDES_ALL');
      return Response.json({
        data: {
          queryScenes: { count: 100, scenes: [{ id: 'grandchild-scene', title: 'Nested studio scene' }] },
        },
      });
    });
    const result = await adapter.getScenesBySort({
      baseUrl: 'http://catalog/graphql',
      page: 2,
      perPage: 24,
      sort: 'DATE',
      studioIds: ['network:network', 'child', 'exact'],
      performerIds: ['p-1', 'p-2'],
      performerMode: 'AND',
    });
    expect(lookups).toEqual(['network', 'child', 'sibling', 'grandchild']);
    expect(result.total).toBe(100);
    expect(result.scenes[0]?.id).toBe('grandchild-scene');
  });

  it('queries the union of network and individual favorites before sorting and paging scenes', async () => {
    fetchMock.mockImplementation(async (_url: string, request: RequestInit) => {
      const { query, variables } = JSON.parse(String(request.body));
      if (query.includes('FavoriteStudioIds')) {
        expect(query).toContain('is_favorite: true');
        return Response.json({
          data: {
            queryStudios: {
              count: 51,
              studios: variables.page === 1
                ? [{ id: 'child' }, { id: 'direct' }]
                : [{ id: 'second-page' }],
            },
          },
        });
      }
      if (query.includes('StudioNetworkChildren')) {
        const children: Record<string, string[]> = {
          parent: ['child'], child: ['grandchild'], grandchild: [],
        };
        return Response.json({
          data: Object.fromEntries(Object.entries(variables).map(([alias, id]) => [
            alias, { child_studios: children[String(id)].map((child) => ({ id: child })) },
          ])),
        });
      }
      expect(query).toContain('sort: DATE, direction: DESC');
      expect(query).not.toContain('favorites: STUDIO');
      expect(variables).toMatchObject({ page: 2, perPage: 20, tagIds: ['tag-1'] });
      expect(new Set(variables.studioIds)).toEqual(
        new Set(['parent', 'child', 'grandchild', 'direct', 'second-page']),
      );
      expect(variables.studioIds).toHaveLength(5);
      return Response.json({
        data: { queryScenes: { count: 21, scenes: [{ id: 'grandchild-scene' }] } },
      });
    });

    const config = {
      baseUrl: 'http://catalog/graphql',
      page: 2,
      perPage: 20,
      sort: 'DATE' as const,
      favorites: 'STUDIO' as const,
      favoriteNetworkIds: ['parent'],
      tagFilter: { tagIds: ['tag-1'], mode: 'OR' as const },
    };
    await expect(adapter.getScenesBySort(config)).resolves.toMatchObject({ total: 21 });
    await expect(adapter.getScenesBySort({ ...config, studioIds: ['unrelated'] })).resolves.toEqual({
      total: 0,
      scenes: [],
    });
  });

  it('combines scoped performer suggestions across the parent and child studios without duplicate people', async () => {
    fetchMock
      .mockResolvedValueOnce(
        Response.json({
          data: { studio0: { child_studios: [{ id: 'child' }] } },
        }),
      )
      .mockResolvedValueOnce(
        Response.json({ data: { studio0: { child_studios: [] } } }),
      )
      .mockResolvedValueOnce(
        Response.json({
          data: {
            studio0: { performers: [{ id: 'shared', name: 'Example B' }] },
            studio1: {
              performers: [
                { id: 'shared', name: 'Example B' },
                { id: 'child-only', name: 'Example A' },
              ],
            },
          },
        }),
      );
    await expect(
      adapter.searchPerformersInStudioNetwork('Example', 'network:parent', {
        baseUrl: 'http://catalog/graphql',
      }),
    ).resolves.toEqual([
      { id: 'child-only', name: 'Example A' },
      { id: 'shared', name: 'Example B' },
    ]);
    expect(JSON.parse(fetchMock.mock.calls[2][1].body).variables).toEqual({
      name: 'Example',
      studio0: 'parent',
      studio1: 'child',
    });
  });

  it('fails an incomplete network lookup before requesting the scene feed', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ data: {} }));
    await expect(
      adapter.getScenesBySort({
        baseUrl: 'http://catalog/graphql',
        page: 1,
        perPage: 24,
        sort: 'DATE',
        studioIds: ['network:parent'],
      }),
    ).rejects.toThrow('Studio network membership');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps the established feed shape for a valid exact page', async () => {
    fetchMock.mockResolvedValue(
      Response.json({
        data: {
          queryScenes: {
            count: 2,
            scenes: [
              { id: 's-1', title: 'Scene 1' },
              { id: 's-2', title: 'Scene 2' },
            ],
          },
        },
      }),
    );

    const result = await adapter.getScenesBySort({
      baseUrl: 'http://catalog/graphql',
      page: 1,
      perPage: 25,
      sort: 'DATE',
    });

    expect(result.total).toBe(2);
    expect(result.scenes.map((scene) => scene.id)).toEqual(['s-1', 's-2']);
    expect(result).not.toHaveProperty('totalKnown');
    expect(result).not.toHaveProperty('incomplete');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('preserves a 25-row page in provider order at the page-size boundary', async () => {
    const rows = Array.from({ length: 25 }, (_, index) => ({
      id: `s-${index + 1}`,
      title: `Scene ${index + 1}`,
    }));
    fetchMock.mockResolvedValue(
      Response.json({
        data: { queryScenes: { count: 25, scenes: rows } },
      }),
    );

    const result = await adapter.getScenesBySort({
      baseUrl: 'http://catalog/graphql',
      page: 1,
      perPage: 25,
      sort: 'DATE',
    });

    expect(result.total).toBe(25);
    expect(result.scenes.map((scene) => scene.id)).toEqual(
      rows.map((row) => row.id),
    );
    expect(result).not.toHaveProperty('incomplete');
    expect(result).not.toHaveProperty('totalKnown');
  });

  it('marks totalKnown false when the upstream count is absent or invalid', async () => {
    fetchMock
      .mockResolvedValueOnce(
        Response.json({
          data: {
            queryScenes: {
              scenes: [{ id: 's-1', title: 'Scene 1' }],
            },
          },
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          data: {
            queryScenes: {
              count: '3',
              scenes: [{ id: 's-2', title: 'Scene 2' }],
            },
          },
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          data: {
            queryScenes: {
              count: -1,
              scenes: [{ id: 's-3', title: 'Scene 3' }],
            },
          },
        }),
      );

    const config = {
      baseUrl: 'http://catalog/graphql',
      page: 1,
      perPage: 25,
      sort: 'DATE' as const,
    };

    const absent = await adapter.getScenesBySort(config);
    expect(absent).toEqual({
      total: 0,
      scenes: [expect.objectContaining({ id: 's-1' })],
      totalKnown: false,
    });
    expect(absent).not.toHaveProperty('incomplete');

    const invalidType = await adapter.getScenesBySort(config);
    expect(invalidType.total).toBe(0);
    expect(invalidType).toHaveProperty('totalKnown', false);
    expect(invalidType.scenes.map((scene) => scene.id)).toEqual(['s-2']);

    const negative = await adapter.getScenesBySort(config);
    expect(negative.total).toBe(0);
    expect(negative).toHaveProperty('totalKnown', false);
    expect(negative.scenes.map((scene) => scene.id)).toEqual(['s-3']);
  });

  it('flags a missing or malformed scene collection instead of a successful empty feed', async () => {
    fetchMock
      .mockResolvedValueOnce(
        Response.json({ data: { queryScenes: { count: 5 } } }),
      )
      .mockResolvedValueOnce(
        Response.json({
          data: { queryScenes: { count: 5, scenes: 'not-an-array' } },
        }),
      )
      .mockResolvedValueOnce(Response.json({ data: {} }));

    const config = {
      baseUrl: 'http://catalog/graphql',
      page: 1,
      perPage: 25,
      sort: 'DATE' as const,
    };

    const missing = await adapter.getScenesBySort(config);
    expect(missing).toEqual({ total: 5, scenes: [], incomplete: true });
    expect(missing).not.toHaveProperty('totalKnown');

    const malformed = await adapter.getScenesBySort(config);
    expect(malformed).toEqual({ total: 5, scenes: [], incomplete: true });

    const absent = await adapter.getScenesBySort(config);
    expect(absent).toEqual({
      total: 0,
      scenes: [],
      totalKnown: false,
      incomplete: true,
    });
  });

  it('flags rows lost to invalid normalization and count contradictions', async () => {
    fetchMock
      .mockResolvedValueOnce(
        Response.json({
          data: {
            queryScenes: {
              count: 3,
              scenes: [
                { id: 's-1', title: 'Scene 1' },
                { id: 's-2' },
                { title: 'Scene 3' },
              ],
            },
          },
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          data: {
            queryScenes: {
              count: 1,
              scenes: [
                { id: 's-4', title: 'Scene 4' },
                { id: 's-5', title: 'Scene 5' },
              ],
            },
          },
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          data: { queryScenes: { count: 3, scenes: [] } },
        }),
      );

    const config = {
      baseUrl: 'http://catalog/graphql',
      page: 1,
      perPage: 25,
      sort: 'DATE' as const,
    };

    const partial = await adapter.getScenesBySort(config);
    expect(partial.total).toBe(3);
    expect(partial.scenes.map((scene) => scene.id)).toEqual(['s-1']);
    expect(partial).toHaveProperty('incomplete', true);

    const contradicting = await adapter.getScenesBySort(config);
    expect(contradicting.total).toBe(1);
    expect(contradicting.scenes.map((scene) => scene.id)).toEqual([
      's-4',
      's-5',
    ]);
    expect(contradicting).toHaveProperty('incomplete', true);

    const emptyAgainstCount = await adapter.getScenesBySort(config);
    expect(emptyAgainstCount.total).toBe(3);
    expect(emptyAgainstCount).toHaveProperty('incomplete', true);
  });

  it('rejects an error-only GraphQL payload instead of returning an empty feed', async () => {
    fetchMock.mockResolvedValue(
      Response.json({ errors: [{ message: 'Provider rejected query' }] }),
    );

    await expect(
      adapter.getScenesBySort({
        baseUrl: 'http://catalog/graphql',
        page: 1,
        perPage: 25,
        sort: 'DATE',
      }),
    ).rejects.toThrow('Provider rejected query');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('exposes retryAfterMs on a GraphQL 429 and recovers on the next request', async () => {
    fetchMock
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        headers: new Headers({ 'Retry-After': '17' }),
        text: () => Promise.resolve(''),
        json: () => Promise.resolve({}),
      } as Response)
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        headers: new Headers({
          'Retry-After': new Date(Date.now() + 9_000).toUTCString(),
        }),
        text: () => Promise.resolve(''),
        json: () => Promise.resolve({}),
      } as Response)
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        text: () => Promise.resolve(''),
        json: () => Promise.resolve({}),
      } as Response)
      .mockResolvedValueOnce(
        Response.json({
          data: {
            queryScenes: {
              count: 1,
              scenes: [{ id: 'recovered', title: 'Recovered' }],
            },
          },
        }),
      );

    const config = {
      baseUrl: 'http://catalog/graphql',
      page: 1,
      perPage: 25,
      sort: 'DATE' as const,
    };

    const seconds = await adapter
      .getScenesBySort(config)
      .catch((error: unknown) => error);
    expect(seconds).toBeInstanceOf(BadGatewayException);
    expect((seconds as Error).name).toBe('StashdbRateLimitError');
    expect((seconds as { retryAfterMs?: number | null }).retryAfterMs).toBe(
      17_000,
    );

    const httpDate = await adapter
      .getScenesBySort(config)
      .catch((error: unknown) => error);
    expect((httpDate as Error).name).toBe('StashdbRateLimitError');
    const dateDelay = (httpDate as { retryAfterMs?: number | null })
      .retryAfterMs;
    expect(dateDelay).toBeGreaterThanOrEqual(6_000);
    expect(dateDelay).toBeLessThanOrEqual(11_000);

    const absent = await adapter
      .getScenesBySort(config)
      .catch((error: unknown) => error);
    expect((absent as Error).name).toBe('StashdbRateLimitError');
    expect(
      (absent as { retryAfterMs?: number | null }).retryAfterMs,
    ).toBeNull();

    const recovered = await adapter.getScenesBySort(config);
    expect(recovered.total).toBe(1);
    expect(recovered.scenes.map((scene) => scene.id)).toEqual(['recovered']);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('marks the thrown error timedOut when the request aborts on timeout', async () => {
    fetchMock.mockRejectedValueOnce(
      Object.assign(new Error('This operation was aborted'), {
        name: 'AbortError',
      }),
    );

    const error = await adapter
      .getScenesBySort({
        baseUrl: 'http://catalog/graphql',
        page: 1,
        perPage: 25,
        sort: 'DATE',
      })
      .catch((failure: unknown) => failure);

    expect(error).toBeInstanceOf(BadGatewayException);
    expect((error as { timedOut?: boolean }).timedOut).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('flags impossible offsets, terminal overlap and empty mid-pages against the count', async () => {
    const makeRows = (rowCount: number) =>
      Array.from({ length: rowCount }, (_, index) => ({
        id: `s-offset-${index + 1}`,
        title: `Offset Scene ${index + 1}`,
      }));
    fetchMock
      .mockResolvedValueOnce(
        Response.json({
          data: { queryScenes: { count: 25, scenes: makeRows(10) } },
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          data: { queryScenes: { count: 30, scenes: makeRows(2) } },
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          data: { queryScenes: { count: 50, scenes: [] } },
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          data: { queryScenes: { count: 40, scenes: [] } },
        }),
      );

    const baseConfig = {
      baseUrl: 'http://catalog/graphql',
      page: 2,
      perPage: 20,
      sort: 'DATE' as const,
    };

    const overlap = await adapter.getScenesBySort(baseConfig);
    expect(overlap.scenes).toHaveLength(10);
    expect(overlap).toHaveProperty('incomplete', true);

    const impossible = await adapter.getScenesBySort({
      ...baseConfig,
      page: 3,
    });
    expect(impossible.scenes).toHaveLength(2);
    expect(impossible).toHaveProperty('incomplete', true);

    const emptyMidPage = await adapter.getScenesBySort(baseConfig);
    expect(emptyMidPage.total).toBe(50);
    expect(emptyMidPage).toHaveProperty('incomplete', true);

    const genuineTerminal = await adapter.getScenesBySort({
      ...baseConfig,
      page: 3,
    });
    expect(genuineTerminal).toEqual({ total: 40, scenes: [] });
  });

  it('treats an unsafe upstream count as unknown', async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({
        data: {
          queryScenes: {
            count: 9_007_199_254_740_992,
            scenes: [{ id: 's-unsafe', title: 'Unsafe Count' }],
          },
        },
      }),
    );

    const result = await adapter.getScenesBySort({
      baseUrl: 'http://catalog/graphql',
      page: 1,
      perPage: 25,
      sort: 'DATE',
    });

    expect(result.total).toBe(0);
    expect(result).toHaveProperty('totalKnown', false);
    expect(result.scenes.map((scene) => scene.id)).toEqual(['s-unsafe']);
  });

  it('preserves a Retry-After beyond two minutes and recovers', async () => {
    const httpDate = new Date(Date.now() + 300_000).toUTCString();
    fetchMock
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        headers: new Headers({ 'Retry-After': '300' }),
        text: () => Promise.resolve(''),
        json: () => Promise.resolve({}),
      } as Response)
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        headers: new Headers({ 'Retry-After': httpDate }),
        text: () => Promise.resolve(''),
        json: () => Promise.resolve({}),
      } as Response)
      .mockResolvedValueOnce(
        Response.json({
          data: {
            queryScenes: {
              count: 1,
              scenes: [{ id: 's-long-wait', title: 'Long Wait' }],
            },
          },
        }),
      );

    const config = {
      baseUrl: 'http://catalog/graphql',
      page: 1,
      perPage: 25,
      sort: 'DATE' as const,
    };

    const seconds = await adapter
      .getScenesBySort(config)
      .catch((error: unknown) => error);
    expect((seconds as Error).name).toBe('StashdbRateLimitError');
    expect((seconds as { retryAfterMs?: number | null }).retryAfterMs).toBe(
      300_000,
    );

    const dated = await adapter
      .getScenesBySort(config)
      .catch((error: unknown) => error);
    expect((dated as Error).name).toBe('StashdbRateLimitError');
    const dateDelay = (dated as { retryAfterMs?: number | null }).retryAfterMs;
    expect(dateDelay).toBeGreaterThanOrEqual(295_000);
    expect(dateDelay).toBeLessThanOrEqual(305_000);

    const recovered = await adapter.getScenesBySort(config);
    expect(recovered.scenes.map((scene) => scene.id)).toEqual(['s-long-wait']);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('keeps normalized created/updated timestamps on internal scene records', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          data: {
            queryScenes: {
              count: 1,
              scenes: [
                {
                  id: 's-time',
                  title: 'Timed Scene',
                  created: '2026-01-01T00:00:00.000Z',
                  updated: '2026-02-01T00:00:00.000Z',
                },
              ],
            },
          },
        }),
    } as Response);

    const result = await adapter.getScenesBySort({
      baseUrl: 'http://stashdb.local/graphql',
      page: 1,
      perPage: 25,
      sort: 'DATE',
    });

    expect(result.scenes[0]).toMatchObject({
      id: 's-time',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-02-01T00:00:00.000Z',
    });
  });

  it('marks missing StashDB performer and studio counts as unknown instead of an exact zero', async () => {
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve({
            data: {
              queryPerformers: {
                performers: [{ id: 'p-1', name: 'No Count' }],
              },
            },
          }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve({
            data: {
              queryStudios: {
                studios: [{ id: 's-1', name: 'No Count Studio' }],
              },
            },
          }),
      } as Response);

    const performers = await adapter.getPerformersFeed({
      baseUrl: 'http://stashdb.local/graphql',
      page: 1,
      perPage: 25,
    });
    expect(performers.total).toBe(1);
    expect(performers).toHaveProperty('totalKind', 'UNKNOWN');
    expect(performers.performers[0]).toMatchObject({
      sceneCount: 0,
      sceneCountKnown: false,
    });

    const studios = await adapter.getStudiosFeed({
      baseUrl: 'http://stashdb.local/graphql',
      page: 1,
      perPage: 25,
    });
    expect(studios.total).toBe(1);
    expect(studios).toHaveProperty('totalKind', 'UNKNOWN');
  });
});
