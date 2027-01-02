// Universal PWA Installer & Service Worker Registration
// Supports Desktop (Windows/macOS/Linux/ChromeOS), Android, and iPhone/iPad (iOS/iPadOS).

import { openCustomModal, showToast } from './ui.js';

let _deferredPrompt = null;
let _installed = false;
const _listeners = new Set();

export function isAppInstalled() {
  if (_installed) return true;
  try {
    if (window.navigator.standalone === true) return true;
    if (window.matchMedia && (
      window.matchMedia('(display-mode: standalone)').matches ||
      window.matchMedia('(display-mode: window-controls-overlay)').matches
    )) {
      return true;
    }
  } catch {}
  return false;
}

export function canPromptNativeInstall() {
  return Boolean(_deferredPrompt);
}

function detectPlatform() {
  const ua = navigator.userAgent || '';
  const platform = navigator.platform || '';
  const isIPadDesktopMode = platform === 'MacIntel' && navigator.maxTouchPoints > 1;
  const isIOS = /iPhone|iPad|iPod/i.test(ua) || isIPadDesktopMode;
  const isAndroid = /Android/i.test(ua);
  const isMac = /Macintosh|Mac OS X/i.test(ua) && !isIOS;
  const isSafari = /Safari/i.test(ua) && !/Chrome|CriOS|FxiOS|EdgiOS|Edg|OPR|SamsungBrowser/i.test(ua);
  const isEdge = /Edg|EdgiOS|EdgA/i.test(ua);
  const isFirefox = /Firefox|FxiOS/i.test(ua);
  const isSamsung = /SamsungBrowser/i.test(ua);

  if (isIOS && isSafari) return 'ios-safari';
  if (isIOS) return 'ios-other';
  if (isAndroid && isSamsung) return 'android-samsung';
  if (isAndroid && isFirefox) return 'android-firefox';
  if (isAndroid) return 'android';
  if (isMac && isSafari) return 'mac-safari';
  if (isEdge) return 'desktop-edge';
  if (isFirefox) return 'desktop-firefox';
  return 'desktop';
}

function buildManualInstallGuideHtml() {
  const plat = detectPlatform();
  const shareSvg = `<svg class="w-4 h-4 inline-block align-text-bottom text-emerald-600 dark:text-emerald-400" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5m-13.5-9L12 3m0 0l4.5 4.5M12 3v13.5"/></svg>`;

  if (plat === 'ios-safari') {
    return {
      title: 'Install on iPhone / iPad',
      html: `
        <div class="space-y-3 text-xs text-slate-600 dark:text-neutral-300 leading-relaxed">
          <p>Add <strong>Consent Form Platform</strong> to your Home Screen so it opens full-screen like a regular app:</p>
          <ol class="space-y-2.5 list-none pl-0">
            <li class="p-3 rounded-xl bg-slate-50 dark:bg-neutral-900 border border-slate-200 dark:border-neutral-800">
              <span class="font-extrabold text-emerald-600 dark:text-emerald-400">Step 1:</span> Tap the <strong>Share</strong> icon ${shareSvg} in Safari's toolbar.
            </li>
            <li class="p-3 rounded-xl bg-slate-50 dark:bg-neutral-900 border border-slate-200 dark:border-neutral-800">
              <span class="font-extrabold text-emerald-600 dark:text-emerald-400">Step 2:</span> Scroll down and tap <strong>Add to Home Screen</strong>.
            </li>
            <li class="p-3 rounded-xl bg-slate-50 dark:bg-neutral-900 border border-slate-200 dark:border-neutral-800">
              <span class="font-extrabold text-emerald-600 dark:text-emerald-400">Step 3:</span> Tap <strong>Add</strong> in the top-right corner.
            </li>
          </ol>
        </div>
      `
    };
  }

  if (plat === 'ios-other') {
    return {
      title: 'Install on iPhone / iPad',
      html: `
        <div class="space-y-3 text-xs text-slate-600 dark:text-neutral-300 leading-relaxed">
          <p>Add <strong>Consent Form Platform</strong> to your Home Screen:</p>
          <ol class="space-y-2.5 list-none pl-0">
            <li class="p-3 rounded-xl bg-slate-50 dark:bg-neutral-900 border border-slate-200 dark:border-neutral-800">
              <span class="font-extrabold text-emerald-600 dark:text-emerald-400">Step 1:</span> Tap the <strong>Share</strong> icon ${shareSvg} in the top-right of the address bar (or open this link in <strong>Safari</strong>).
            </li>
            <li class="p-3 rounded-xl bg-slate-50 dark:bg-neutral-900 border border-slate-200 dark:border-neutral-800">
              <span class="font-extrabold text-emerald-600 dark:text-emerald-400">Step 2:</span> Tap <strong>Add to Home Screen</strong>, then tap <strong>Add</strong>.
            </li>
          </ol>
        </div>
      `
    };
  }

  if (plat === 'mac-safari') {
    return {
      title: 'Install on Mac (Safari)',
      html: `
        <div class="space-y-3 text-xs text-slate-600 dark:text-neutral-300 leading-relaxed">
          <p>Add <strong>Consent Form Platform</strong> directly to your Mac Dock:</p>
          <ol class="space-y-2.5 list-none pl-0">
            <li class="p-3 rounded-xl bg-slate-50 dark:bg-neutral-900 border border-slate-200 dark:border-neutral-800">
              <span class="font-extrabold text-emerald-600 dark:text-emerald-400">Step 1:</span> Click the <strong>Share</strong> button ${shareSvg} in Safari's toolbar (or click <strong>File</strong> in the top menu bar).
            </li>
            <li class="p-3 rounded-xl bg-slate-50 dark:bg-neutral-900 border border-slate-200 dark:border-neutral-800">
              <span class="font-extrabold text-emerald-600 dark:text-emerald-400">Step 2:</span> Select <strong>Add to Dock...</strong> and click <strong>Add</strong>.
            </li>
          </ol>
        </div>
      `
    };
  }

  if (plat.startsWith('android')) {
    return {
      title: 'Install on Android',
      html: `
        <div class="space-y-3 text-xs text-slate-600 dark:text-neutral-300 leading-relaxed">
          <p>Install <strong>Consent Form Platform</strong> onto your Android Home Screen:</p>
          <ol class="space-y-2.5 list-none pl-0">
            <li class="p-3 rounded-xl bg-slate-50 dark:bg-neutral-900 border border-slate-200 dark:border-neutral-800">
              <span class="font-extrabold text-emerald-600 dark:text-emerald-400">Step 1:</span> Tap the browser menu button (<strong>⋮</strong> or <strong>≡</strong>) in the corner.
            </li>
            <li class="p-3 rounded-xl bg-slate-50 dark:bg-neutral-900 border border-slate-200 dark:border-neutral-800">
              <span class="font-extrabold text-emerald-600 dark:text-emerald-400">Step 2:</span> Tap <strong>Install app</strong> or <strong>Add to Home screen</strong>, then confirm <strong>Install</strong>.
            </li>
          </ol>
        </div>
      `
    };
  }

  return {
    title: 'Install on Computer',
    html: `
      <div class="space-y-3 text-xs text-slate-600 dark:text-neutral-300 leading-relaxed">
        <p>Install <strong>Consent Form Platform</strong> as a standalone desktop app:</p>
        <ol class="space-y-2.5 list-none pl-0">
          <li class="p-3 rounded-xl bg-slate-50 dark:bg-neutral-900 border border-slate-200 dark:border-neutral-800">
            <span class="font-extrabold text-emerald-600 dark:text-emerald-400">Chrome / Edge / Brave:</span> Click the <strong>Install</strong> icon on the right side of the address bar, or open menu <strong>⋮ → Cast, save, and share → Install Consent Form Platform</strong>.
          </li>
          <li class="p-3 rounded-xl bg-slate-50 dark:bg-neutral-900 border border-slate-200 dark:border-neutral-800">
            <span class="font-extrabold text-emerald-600 dark:text-emerald-400">macOS Safari:</span> Click <strong>File → Add to Dock...</strong>
          </li>
        </ol>
      </div>
    `
  };
}

export async function triggerInstallFlow() {
  if (isAppInstalled()) {
    showToast('Consent Form Platform is already installed on this device.', 'info');
    return;
  }

  if (_deferredPrompt) {
    try {
      const promptEvent = _deferredPrompt;
      _deferredPrompt = null;
      await promptEvent.prompt();
      const choice = await promptEvent.userChoice;
      if (choice?.outcome === 'accepted') {
        _installed = true;
        showToast('Installing Consent Form Platform...', 'success');
      }
      syncInstallButtons();
      return;
    } catch {
      // Fall through to clear manual instructions
    }
  }

  const guide = buildManualInstallGuideHtml();
  openCustomModal({
    id: 'pwaInstallGuideModal',
    title: guide.title,
    maxWidth: 'max-w-md',
    bodyHtml: guide.html,
    footerHtml: `
      <button type="button" data-close-modal class="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold">
        Got It
      </button>
    `
  });
}

export function onPwaStateChange(fn) {
  _listeners.add(fn);
  return () => _listeners.delete(fn);
}

function syncInstallButtons() {
  const installed = isAppInstalled();
  const headerBtn = document.getElementById('btn-install-app');
  if (headerBtn) {
    headerBtn.classList.toggle('hidden', installed);
    headerBtn.title = _deferredPrompt ? 'Install App (1-Click)' : 'Install App';
  }
  _listeners.forEach((fn) => {
    try { fn({ installed, nativePromptReady: Boolean(_deferredPrompt) }); } catch {}
  });
}

export function initPwa() {
  // Register Service Worker cleanly on HTTPS or localhost
  const isSecure = window.location.protocol === 'https:' ||
    window.location.hostname === 'localhost' ||
    window.location.hostname === '127.0.0.1';

  if (isSecure && 'serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {});
    });
  }

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    _deferredPrompt = e;
    syncInstallButtons();
  });

  window.addEventListener('appinstalled', () => {
    _installed = true;
    _deferredPrompt = null;
    syncInstallButtons();
    showToast('Consent Form Platform installed!', 'success');
  });

  document.getElementById('btn-install-app')?.addEventListener('click', () => {
    triggerInstallFlow();
  });

  syncInstallButtons();
}
