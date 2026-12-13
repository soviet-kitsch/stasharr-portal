import { describe, expect, it } from 'vitest';
import type {
  DiscoverResponse,
  PerformerFeedItem,
  PerformerFeedResponse,
  StudioFeedResponse,
} from '../api/discover.types';

describe('discovery response contract additions', () => {
  it('accepts the additive honesty fields used by the backend', () => {
    const performer: PerformerFeedItem = {
      id: 'performer-1',
      name: 'Performer',
      gender: null,
      sceneCount: 0,
      sceneCountKnown: false,
      isFavorite: false,
      imageUrl: null,
      cardImageUrl: null,
    };
    const performers: PerformerFeedResponse = {
      total: 0,
      page: 1,
      perPage: 20,
      hasMore: false,
      items: [performer],
      totalKind: 'UNKNOWN',
      limited: true,
    };
    const studios: StudioFeedResponse = {
      total: 0,
      page: 1,
      perPage: 20,
      hasMore: false,
      items: [],
      totalKind: 'ESTIMATED',
      limited: true,
    };
    const scenes: DiscoverResponse = {
      total: 0,
      page: 1,
      perPage: 20,
      hasMore: false,
      items: [],
      totalKind: 'EXACT',
      limited: false,
    };

    expect(performers.items[0].sceneCountKnown).toBe(false);
    expect(performers.totalKind).toBe('UNKNOWN');
    expect(studios.limited).toBe(true);
    expect(scenes.totalKind).toBe('EXACT');
  });

  it('keeps legacy responses without the new fields valid', () => {
    const legacyPerformer: PerformerFeedItem = {
      id: 'performer-1',
      name: 'Performer',
      gender: null,
      sceneCount: 3,
      isFavorite: false,
      imageUrl: null,
      cardImageUrl: null,
    };
    const legacyPerformers: PerformerFeedResponse = {
      total: 1,
      page: 1,
      perPage: 20,
      hasMore: false,
      items: [legacyPerformer],
    };
    const legacyScenes: DiscoverResponse = {
      total: 0,
      page: 1,
      perPage: 20,
      hasMore: false,
      items: [],
    };

    expect(legacyPerformers.totalKind).toBeUndefined();
    expect(legacyScenes.limited).toBeUndefined();
  });
});
