import { DISCOVERY_CAPABILITIES_ROUTE_DATA_KEY } from '../../core/discovery/discovery-capabilities.route-state';
import type {
  DiscoveryCapabilities,
  DiscoveryCapabilityChoice,
  DiscoveryCapabilityFilters,
} from '../../core/discovery/discovery-capabilities.types';

const noFilters: DiscoveryCapabilityFilters = {
  maxPerformers: 0,
  maxStudios: 0,
  maxTags: 0,
  performerModes: [],
  tagModes: [],
  favorites: [],
  networkStudios: false,
  gender: false,
  studio: false,
  name: false,
};

const directory = {
  ...noFilters,
  name: true,
  gender: true,
  favorites: ['PERFORMER'],
} satisfies DiscoveryCapabilityFilters;
const studios = {
  ...noFilters,
  name: true,
  favorites: ['STUDIO'],
} satisfies DiscoveryCapabilityFilters;
const narrowSceneFilters = {
  ...noFilters,
  maxTags: 1,
  maxStudios: 1,
  tagModes: ['OR', 'AND'],
  studio: true,
  favorites: ['ALL', 'STUDIO', 'PERFORMER'],
} satisfies DiscoveryCapabilityFilters;

function choice(
  source: DiscoveryCapabilityChoice['source'],
  sort: DiscoveryCapabilityChoice['sort'],
  filters: DiscoveryCapabilityFilters = noFilters,
): DiscoveryCapabilityChoice {
  return { source, sort, supported: true, reason: null, fallback: null, filters };
}

function unsupported(
  source: DiscoveryCapabilityChoice['source'],
  sort: DiscoveryCapabilityChoice['sort'],
  reason: string,
  fallback: DiscoveryCapabilityChoice['fallback'],
): DiscoveryCapabilityChoice {
  return { ...choice(source, sort), supported: false, reason, fallback };
}

function rules(first: DiscoveryCapabilityChoice, ...choices: DiscoveryCapabilityChoice[]) {
  return { fallback: { source: first.source, sort: first.sort }, choices: [first, ...choices] };
}

// Representative choice subset from the verified all-sources, TPDB-primary contract.
export const readyDiscoveryData = {
  [DISCOVERY_CAPABILITIES_ROUTE_DATA_KEY]: {
    status: 'ready',
    capabilities: {
      primarySource: 'TPDB',
      sources: [
        { source: 'ALL', label: 'All Sources', configured: true },
        { source: 'STASHDB', label: 'StashDB', configured: true },
        { source: 'FANSDB', label: 'FansDB', configured: true },
        { source: 'TPDB', label: 'ThePornDB', configured: true },
        { source: 'STASH', label: 'Stash', configured: true },
      ],
      surfaces: {
        SCENES: rules(choice('ALL', 'DATE', narrowSceneFilters), choice('TPDB', 'TRENDING')),
        PERFORMERS: rules(
          choice('ALL', 'NAME', { ...directory, studio: true, maxStudios: 1 }),
          unsupported('ALL', 'SCENE_COUNT', 'Combined performer lists use Name.', {
            source: 'ALL',
            sort: 'NAME',
          }),
          choice('TPDB', 'NAME', directory),
          choice('STASHDB', 'NAME', { ...directory, studio: true, maxStudios: 1 }),
          choice('STASHDB', 'DEATHDATE', { ...directory, studio: true, maxStudios: 1 }),
        ),
        STUDIOS: rules(
          choice('ALL', 'NAME', studios),
          unsupported('ALL', 'CREATED_AT', 'Combined studio lists use Name.', {
            source: 'ALL',
            sort: 'NAME',
          }),
          choice('TPDB', 'NAME', studios),
        ),
        PERFORMER_SCENES: rules(
          choice('ALL', 'DATE', { ...narrowSceneFilters, tagModes: ['OR'], favorites: ['STUDIO'] }),
          choice('TPDB', 'DATE', { ...narrowSceneFilters, tagModes: ['OR'], favorites: [] }),
          choice('STASHDB', 'TRENDING', {
            ...narrowSceneFilters,
            maxTags: 20,
            maxStudios: 20,
            tagModes: ['OR'],
            favorites: ['STUDIO'],
            networkStudios: true,
          }),
          choice('FANSDB', 'TRENDING', {
            ...narrowSceneFilters,
            maxTags: 20,
            maxStudios: 20,
            tagModes: ['OR'],
            favorites: ['STUDIO'],
            networkStudios: true,
          }),
          unsupported('ALL', 'TRENDING', 'Trending ranks are per source.', {
            source: 'STASHDB',
            sort: 'TRENDING',
          }),
          unsupported('TPDB', 'TRENDING', 'ThePornDB performer scenes fall back to release date.', {
            source: 'TPDB',
            sort: 'DATE',
          }),
        ),
        STUDIO_SCENES: rules(
          choice('ALL', 'DATE', {
            ...narrowSceneFilters,
            maxPerformers: 4,
            performerModes: ['OR', 'AND'],
          }),
          choice('TPDB', 'DATE', {
            ...narrowSceneFilters,
            maxPerformers: 4,
            performerModes: ['OR', 'AND'],
          }),
          choice('TPDB', 'TRENDING', {
            ...narrowSceneFilters,
            maxTags: 20,
            maxPerformers: 20,
            performerModes: ['OR', 'AND'],
          }),
          unsupported('ALL', 'TRENDING', 'Trending ranks are per source.', {
            source: 'TPDB',
            sort: 'TRENDING',
          }),
        ),
        HOME: rules(
          choice('TPDB', 'DATE', narrowSceneFilters),
          choice('TPDB', 'TRENDING', { ...narrowSceneFilters, maxTags: 20, maxStudios: 20 }),
          choice('STASHDB', 'TRENDING', {
            ...narrowSceneFilters,
            maxTags: 20,
            maxStudios: 20,
            networkStudios: true,
          }),
          choice('FANSDB', 'TRENDING', {
            ...narrowSceneFilters,
            maxTags: 20,
            maxStudios: 20,
            networkStudios: true,
          }),
          choice('STASH', 'CREATED_AT', {
            ...narrowSceneFilters,
            maxTags: 20,
            maxStudios: 20,
            networkStudios: true,
            name: true,
            favorites: ['STUDIO', 'PERFORMER'],
          }),
          unsupported('TPDB', 'POPULARITY', 'Stored catalog rails use Release Date.', {
            source: 'TPDB',
            sort: 'DATE',
          }),
        ),
      },
    } satisfies DiscoveryCapabilities,
  },
};
