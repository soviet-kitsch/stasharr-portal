import { Routes } from '@angular/router';
import {
  bootstrapOnlyWhenRequiredGuard,
  loginOnlyWhenLoggedOutGuard,
  requireAuthenticatedGuard,
} from './core/guards/auth-route.guard';
import {
  requireSetupCompleteGuard,
  setupOnlyWhenIncompleteGuard,
} from './core/guards/setup-route.guard';
import { AppShellLayoutComponent } from './layouts/app-shell-layout/app-shell-layout.component';
import { BootstrapPageComponent } from './features/auth/bootstrap-page.component';
import { LoginPageComponent } from './features/auth/login-page.component';
import { SetupPageComponent } from './features/setup/setup-page.component';
import { AcquisitionTableComponent } from './pages/acquisition/acquisition-table.component';
import { HydraSettingsComponent } from './shared/request-diagnostics/hydra-settings.component';
import { LibraryPageComponent } from './pages/library/library-page.component';
import { ScenesPageComponent } from './pages/scenes/scenes-page.component';
import { ScenePageComponent } from './pages/scene/scene-page.component';
import { IndexingSettingsPageComponent } from './pages/settings/indexing-settings-page.component';
import { SettingsAboutPageComponent } from './pages/settings/settings-about-page.component';
import { SettingsAccountPageComponent } from './pages/settings/settings-account-page.component';
import { SettingsIntegrationsPageComponent } from './pages/settings/settings-integrations-page.component';
import { SettingsOverviewPageComponent } from './pages/settings/settings-overview-page.component';
import { SettingsPageComponent } from './pages/settings/settings-page.component';
import { PerformersPageComponent } from './pages/performers/performers-page.component';
import { PerformerPageComponent } from './pages/performer/performer-page.component';
import { StudiosPageComponent } from './pages/studios/studios-page.component';
import { StudioPageComponent } from './pages/studio/studio-page.component';
import { discoveryCapabilitiesResolver } from './core/discovery/discovery-capabilities.resolver';

/**
 * Source/sort/filter rules are fetched once when an authenticated discovery
 * route is entered. Query-only filter changes reuse the resolved data, while a
 * fresh entry (including after leaving the page) resolves again.
 */
const discoveryCapabilitiesRoute = {
  resolve: { discoveryCapabilities: discoveryCapabilitiesResolver },
  runGuardsAndResolvers: 'pathParamsChange',
} as const;

export const routes: Routes = [
  {
    path: 'bootstrap',
    component: BootstrapPageComponent,
    canActivate: [bootstrapOnlyWhenRequiredGuard],
  },
  {
    path: 'login',
    component: LoginPageComponent,
    canActivate: [loginOnlyWhenLoggedOutGuard],
  },
  {
    path: 'setup',
    component: SetupPageComponent,
    canActivate: [requireAuthenticatedGuard, setupOnlyWhenIncompleteGuard],
  },
  {
    path: '',
    component: AppShellLayoutComponent,
    canActivate: [requireAuthenticatedGuard, requireSetupCompleteGuard],
    children: [
      {
        path: 'home',
        loadComponent: () =>
          import('./pages/home/home-page.component').then((module) => module.HomePageComponent),
        ...discoveryCapabilitiesRoute,
      },
      {
        path: 'scene/:stashId',
        component: ScenePageComponent,
      },
      {
        path: 'scenes',
        component: ScenesPageComponent,
        ...discoveryCapabilitiesRoute,
      },
      {
        path: 'acquisition',
        component: AcquisitionTableComponent,
      },
      {
        path: 'library',
        component: LibraryPageComponent,
      },
      {
        path: 'performers',
        component: PerformersPageComponent,
        ...discoveryCapabilitiesRoute,
      },
      {
        path: 'studios',
        component: StudiosPageComponent,
        ...discoveryCapabilitiesRoute,
      },
      {
        path: 'performer/:performerId',
        component: PerformerPageComponent,
        ...discoveryCapabilitiesRoute,
      },
      {
        path: 'studio/:studioId',
        component: StudioPageComponent,
        ...discoveryCapabilitiesRoute,
      },
      {
        path: 'settings',
        component: SettingsPageComponent,
        children: [
          { path: 'acquisition', component: HydraSettingsComponent },
          {
            path: '',
            component: SettingsOverviewPageComponent,
          },
          {
            path: 'integrations',
            component: SettingsIntegrationsPageComponent,
          },
          {
            path: 'indexing',
            component: IndexingSettingsPageComponent,
          },
          {
            path: 'account',
            component: SettingsAccountPageComponent,
          },
          {
            path: 'about',
            component: SettingsAboutPageComponent,
          },
        ],
      },
      {
        path: '',
        pathMatch: 'full',
        redirectTo: 'home',
      },
    ],
  },
  {
    path: '**',
    redirectTo: '',
  },
];
