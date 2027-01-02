// Application Entrypoint & Bootstrap

import { apiRequest, getConsentConfig, setStoredToken } from './api.js';
import { AppState } from './state.js';
import { initThemeToggle, showToast } from './ui.js';
import { VersionSync } from './version-check.js';
import { LiveSync } from './live-sync.js';
import { routeNow } from './router.js';
import { checkAndShowChangelogOnUpdate, openChangelogModal } from './changelog.js';
import { initPwa } from './pwa.js';

function hasOpenModal() {
  return Boolean(document.querySelector('#modal-root > div'));
}

function isUserTyping() {
  const a = document.activeElement;
  if (!a) return false;
  return ['INPUT', 'TEXTAREA', 'SELECT'].includes(a.tagName) || a.isContentEditable || hasOpenModal();
}

async function bootstrap() {
  if (typeof window.__cfMarkBooted === 'function') window.__cfMarkBooted();
  initThemeToggle();
  initPwa();
  VersionSync.init();

  const cfg = getConsentConfig();
  const devBanner = document.getElementById('dev-env-banner');
  if (devBanner && cfg.APP_ENV && cfg.APP_ENV !== 'Prod') {
    devBanner.classList.remove('hidden');
  }

  // Check active session
  const me = await apiRequest('/api/auth/me');
  if (me.ok && me.user) {
    AppState.user = me.user;
    AppState.settings = me.settings || {};
  }

  document.getElementById('btn-whats-new')?.addEventListener('click', () => {
    openChangelogModal({ force: true });
  });

  // Wire global header buttons
  document.getElementById('btn-global-refresh')?.addEventListener('click', async () => {
    if (typeof AppState.silentRefresh === 'function') {
      await AppState.silentRefresh({ force: true });
    } else {
      await routeNow();
    }
    showToast('Refreshed.', 'info', 1500);
  });

  document.getElementById('btn-logout')?.addEventListener('click', async () => {
    await apiRequest('/api/auth/logout', { method: 'POST' });
    setStoredToken('');
    AppState.user = null;
    showToast('Signed out.', 'info');
    routeNow();
  });

  // Live WebSocket delta & silent background auto-sync (never flashes full page)
  LiveSync.init((domain) => {
    if (!AppState.user) return;
    if (domain === 'poll' || domain === 'forms') {
      if (hasOpenModal()) return;
      if (typeof AppState.silentRefresh === 'function') {
        AppState.silentRefresh();
      }
      return;
    }
    if (isUserTyping()) return;
    if (domain === 'directory' && AppState.activeView === 'directory') {
      routeNow();
    } else if (domain === 'settings' && AppState.activeView === 'settings') {
      routeNow();
    }
  });

  window.addEventListener('hashchange', () => routeNow());
  await routeNow();

  // Immediately show "What's New" changelog when logged-in user's frontend updates
  if (AppState.user && AppState.activeView !== 'respond') {
    checkAndShowChangelogOnUpdate();
  }
}

bootstrap();
