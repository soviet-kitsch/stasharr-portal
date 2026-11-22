import { Component, EventEmitter, Input, OnChanges, Output, inject, signal } from '@angular/core';
import { MenuItem } from 'primeng/api';
import { Menu } from 'primeng/menu';
import { finalize } from 'rxjs';
import { DiscoverService } from '../../core/api/discover.service';
import { AppNotificationsService } from '../../core/notifications/app-notifications.service';

export interface StudioFavoriteChange {
  studioId: string;
  isFavorite: boolean;
  isNetworkFavorite: boolean;
}

@Component({
  selector: 'app-studio-favorite',
  imports: [Menu],
  templateUrl: './studio-favorite.component.html',
  styleUrl: './studio-favorite.component.scss',
})
export class StudioFavoriteComponent implements OnChanges {
  private readonly discover = inject(DiscoverService);
  private readonly notifications = inject(AppNotificationsService);

  @Input({ required: true }) studioId!: string;
  @Input() studioName: string | null = null;
  @Input({ required: true }) isFavorite!: boolean;
  @Input({ required: true }) isNetworkFavorite!: boolean;
  @Input({ required: true }) canFavoriteNetwork!: boolean;
  @Output() readonly favoriteChange = new EventEmitter<StudioFavoriteChange>();

  protected readonly busy = signal(false);
  protected readonly open = signal(false);
  protected hasMenu(): boolean {
    return this.canFavoriteNetwork || this.isNetworkFavorite;
  }

  protected label(): string {
    let label = this.isFavorite ? 'Unfavorite studio' : 'Favorite studio';
    if (this.hasMenu()) {
      if (this.isFavorite && this.isNetworkFavorite) label = 'Favorites: studio and network';
      else if (this.isNetworkFavorite) label = 'Favorites: whole network';
      else if (this.isFavorite) label = 'Favorites: this studio';
      else label = 'Favorite studio or network';
    }
    const name = this.studioName?.trim();
    return name ? `${label} (${name})` : label;
  }

  protected options: MenuItem[] = [];

  ngOnChanges(): void {
    this.options = [
      {
        label: this.isFavorite ? 'Unfavorite this studio' : 'Favorite this studio',
        icon: this.isFavorite ? 'pi pi-star-fill' : 'pi pi-star',
        command: () => this.toggle(),
      },
      {
        label: this.isNetworkFavorite ? 'Unfavorite whole network' : 'Favorite whole network',
        icon: 'pi pi-sitemap',
        command: () => this.toggle(true),
      },
    ];
  }

  protected toggle(network = false): void {
    if (this.busy()) return;
    const studioId = this.studioId;
    const favorite = network ? !this.isNetworkFavorite : !this.isFavorite;
    const label = network ? 'Studio network' : 'Studio';
    this.busy.set(true);
    const update = network
      ? this.discover.setStudioNetworkFavorite(studioId, favorite)
      : this.discover.favoriteStudio(studioId, favorite);
    update.pipe(finalize(() => this.busy.set(false))).subscribe({
      next: (result) => {
        if (this.studioId === studioId) {
          this.favoriteChange.emit({
            studioId,
            isFavorite: network ? this.isFavorite : result.favorited,
            isNetworkFavorite: network ? result.favorited : this.isNetworkFavorite,
          });
        }
        if (favorite && 'alreadyFavorited' in result && result.alreadyFavorited) {
          this.notifications.info('Studio already favorited');
        } else {
          this.notifications.success(`${label} ${result.favorited ? 'favorited' : 'unfavorited'}`);
        }
      },
      error: () => this.notifications.error(
        `Failed to ${favorite ? 'favorite' : 'unfavorite'} ${label.toLowerCase()}`,
      ),
    });
  }
}
