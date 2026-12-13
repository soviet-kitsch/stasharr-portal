import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';
import { type DiscoverySourceFilter } from './discovery-source';
import {
  DiscoverResponse,
  PerformerDetails,
  PerformerFeedResponse,
  PerformerGender,
  PerformerSort,
  PerformerStudioOption,
  FavoriteMutationResponse,
  StudioFeedResponse,
  StudioFeedSort,
  SceneFavoritesFilter,
  SceneFeedSort,
  SortDirection,
  SceneTagMatchMode,
  SceneTagOption,
  SceneDetails,
  SceneRequestOptions,
  ScenesFeedContinuation,
  ScenesFeedResponse,
  SubmitSceneRequestPayload,
  ResumeSceneRequestPayload,
  SubmitSceneRequestResponse,
  StudioDetails,
} from './discover.types';

@Injectable({
  providedIn: 'root',
})
export class DiscoverService {
  private readonly http = inject(HttpClient);

  getScenesFeed(
    page: number,
    perPage: number,
    sort?: SceneFeedSort,
    direction?: SortDirection,
    tagIds?: string[],
    tagMode?: SceneTagMatchMode,
    favorites?: SceneFavoritesFilter,
    studioIds?: string[],
    performerIds?: string[],
    performerMode?: SceneTagMatchMode,
    source?: DiscoverySourceFilter,
    studioIdentity?: { name: string; parentName?: string },
    continuation?: ScenesFeedContinuation,
  ): Observable<ScenesFeedResponse> {
    let params = new HttpParams().set('page', page.toString()).set('perPage', perPage.toString());

    if (sort) {
      params = params.set('sort', sort);
    }
    if (direction) {
      params = params.set('direction', direction);
    }
    if (tagIds && tagIds.length > 0) {
      params = params.set('tagIds', tagIds.join(','));
    }
    if (tagMode) {
      params = params.set('tagMode', tagMode);
    }
    if (favorites) {
      params = params.set('favorites', favorites);
    }
    if (studioIds && studioIds.length > 0) {
      params = params.set('studioIds', studioIds.join(','));
    }

    if (performerIds?.length) {
      params = params.set('performerIds', performerIds.join(','));
      if (performerMode) params = params.set('performerMode', performerMode);
    }
    if (source) {
      params = params.set('source', source);
    }
    if (studioIdentity) {
      params = params.set('studioName', studioIdentity.name);
      if (studioIdentity.parentName)
        params = params.set('studioParentName', studioIdentity.parentName);
    }
    if (continuation?.cursor) {
      params = params.set('cursor', continuation.cursor);
    }
    if (continuation?.retryFailed) {
      params = params.set('retryFailed', 'true');
    }
    return this.http.get<ScenesFeedResponse>('/api/scenes', { params });
  }

  searchSceneTags(query: string, source?: DiscoverySourceFilter): Observable<SceneTagOption[]> {
    let params = new HttpParams().set('query', query);
    if (source) params = params.set('source', source);
    return this.http.get<SceneTagOption[]>('/api/scenes/tags', { params });
  }

  getSceneDetails(stashId: string): Observable<SceneDetails> {
    return this.http.get<SceneDetails>(`/api/scenes/${encodeURIComponent(stashId)}`);
  }

  getSceneRequestOptions(
    stashId: string,
    scope: 'single' | 'batch' | 'resume' = 'single',
  ): Observable<SceneRequestOptions> {
    return this.http.get<SceneRequestOptions>(
      `/api/requests/${encodeURIComponent(stashId)}/options`,
      { params: scope === 'single' ? new HttpParams() : new HttpParams().set('scope', scope) },
    );
  }

  submitSceneRequest(
    stashId: string,
    payload: SubmitSceneRequestPayload | ResumeSceneRequestPayload,
    rerequest = false,
  ): Observable<SubmitSceneRequestResponse> {
    return this.http.post<SubmitSceneRequestResponse>(
      `/api/requests/${encodeURIComponent(stashId)}${rerequest ? '/rerequest' : ''}`,
      payload,
    );
  }

  getPerformersFeed(
    page: number,
    perPage: number,
    filters?: {
      name?: string;
      gender?: PerformerGender;
      sort?: PerformerSort;
      direction?: SortDirection;
      favoritesOnly?: boolean;
      studioId?: string;
      source?: DiscoverySourceFilter;
    },
  ): Observable<PerformerFeedResponse> {
    let params = new HttpParams().set('page', page.toString()).set('perPage', perPage.toString());

    if (filters?.name) {
      params = params.set('name', filters.name);
    }
    if (filters?.gender) {
      params = params.set('gender', filters.gender);
    }
    if (filters?.sort) {
      params = params.set('sort', filters.sort);
    }
    if (filters?.direction) {
      params = params.set('direction', filters.direction);
    }
    if (filters?.favoritesOnly) {
      params = params.set('favoritesOnly', 'true');
    }
    if (filters?.studioId) params = params.set('studioId', filters.studioId);
    if (filters?.source) params = params.set('source', filters.source);
    return this.http.get<PerformerFeedResponse>('/api/performers', { params });
  }

  searchNetworkPerformers(
    name: string,
    studioId: string,
  ): Observable<Array<{ id: string; name: string }>> {
    return this.http.get<Array<{ id: string; name: string }>>(
      '/api/performers/network-suggestions',
      {
        params: new HttpParams().set('name', name).set('studioId', studioId),
      },
    );
  }

  getPerformerDetails(performerId: string): Observable<PerformerDetails> {
    return this.http.get<PerformerDetails>(`/api/performers/${encodeURIComponent(performerId)}`);
  }

  getPerformerScenesFeed(
    performerId: string,
    page: number,
    perPage: number,
    filters?: {
      sort?: SceneFeedSort;
      direction?: SortDirection;
      studioIds?: string[];
      tagIds?: string[];
      onlyFavoriteStudios?: boolean;
      source?: DiscoverySourceFilter;
    },
  ): Observable<DiscoverResponse> {
    let params = new HttpParams().set('page', page.toString()).set('perPage', perPage.toString());

    if (filters?.sort) {
      params = params.set('sort', filters.sort);
    }
    if (filters?.direction) {
      params = params.set('direction', filters.direction);
    }
    if (filters?.studioIds && filters.studioIds.length > 0) {
      params = params.set('studioIds', filters.studioIds.join(','));
    }
    if (filters?.tagIds && filters.tagIds.length > 0) {
      params = params.set('tagIds', filters.tagIds.join(','));
    }
    if (filters?.onlyFavoriteStudios) {
      params = params.set('onlyFavoriteStudios', 'true');
    }
    if (filters?.source) {
      params = params.set('source', filters.source);
    }

    return this.http.get<DiscoverResponse>(
      `/api/performers/${encodeURIComponent(performerId)}/scenes`,
      { params },
    );
  }

  searchPerformerStudios(
    query: string,
    source?: DiscoverySourceFilter,
  ): Observable<PerformerStudioOption[]> {
    let params = new HttpParams().set('query', query);
    if (source) params = params.set('source', source);
    return this.http.get<PerformerStudioOption[]>('/api/performers/studios', {
      params,
    });
  }

  favoritePerformer(performerId: string, favorite: boolean): Observable<FavoriteMutationResponse> {
    return this.http.post<FavoriteMutationResponse>(
      `/api/performers/${encodeURIComponent(performerId)}/favorite`,
      { favorite },
    );
  }

  favoriteStudio(studioId: string, favorite: boolean): Observable<FavoriteMutationResponse> {
    return this.http.post<FavoriteMutationResponse>(
      `/api/scenes/studios/${encodeURIComponent(studioId)}/favorite`,
      { favorite },
    );
  }

  setStudioNetworkFavorite(
    studioId: string,
    favorite: boolean,
  ): Observable<{ favorited: boolean }> {
    return this.http.put<{ favorited: boolean }>(
      `/api/studios/${encodeURIComponent(studioId)}/network-favorite`,
      { favorite },
    );
  }

  getStudiosFeed(
    page: number,
    perPage: number,
    filters?: {
      name?: string;
      sort?: StudioFeedSort;
      direction?: SortDirection;
      favoritesOnly?: boolean;
      source?: DiscoverySourceFilter;
    },
  ): Observable<StudioFeedResponse> {
    let params = new HttpParams().set('page', page.toString()).set('perPage', perPage.toString());

    if (filters?.name) {
      params = params.set('name', filters.name);
    }
    if (filters?.sort) {
      params = params.set('sort', filters.sort);
    }
    if (filters?.direction) {
      params = params.set('direction', filters.direction);
    }
    if (filters?.favoritesOnly) {
      params = params.set('favoritesOnly', 'true');
    }

    if (filters?.source) params = params.set('source', filters.source);
    return this.http.get<StudioFeedResponse>('/api/studios', { params });
  }

  getStudioDetails(studioId: string): Observable<StudioDetails> {
    return this.http.get<StudioDetails>(`/api/studios/${encodeURIComponent(studioId)}`);
  }
}
