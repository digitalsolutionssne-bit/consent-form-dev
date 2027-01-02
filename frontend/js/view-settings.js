// Streamlined Settings — Default Caregiver Message, WhatsApp Config, Sheets/Drive Sync, Failover & Staff

import { apiRequest, getConsentConfig, isStaticGithubHost, isWorkerHost } from './api.js';
import { AppState } from './state.js';
import {
  customAlert,
  DEFAULT_SHARE_MESSAGE_TEMPLATE,
  escapeHtml,
  icon,
  openCustomModal,
  showToast
} from './ui.js';
import { openChangelogModal } from './changelog.js';
import { isAppInstalled, triggerInstallFlow } from './pwa.js';

export async function renderSettingsView(container) {
  container.innerHTML = `<div class="p-10 text-center text-xs text-slate-400">Loading...</div>`;
  const res = await apiRequest('/api/admin/settings');
  if (!res.ok) {
    container.innerHTML = `<div class="p-5 rounded-2xl bg-rose-50 dark:bg-rose-950/40 text-rose-700 text-xs">${escapeHtml(res.error || 'Could not load settings')}</div>`;
    return;
  }

  const { settings, outbox, users, webhookUrl, proxyHealth } = res;
  AppState.settings = settings;
  const cfg = getConsentConfig();
  const isAdmin = AppState.user?.role === 'admin';
  const hostLabel = isStaticGithubHost()
    ? 'GitHub Pages'
    : isWorkerHost()
      ? `Edge Proxy → ${proxyHealth?.mode === 'failover' ? 'GitHub Pages' : 'AI Studio'}`
      : 'AI Studio';

  const currentDefaultMsg = settings.default_share_message || DEFAULT_SHARE_MESSAGE_TEMPLATE;
  const placeholders = [
    ['{{title}}', 'Form Title'],
    ['{{deadline}}', 'Auto-Close Date & Time'],
    ['{{link}}', 'WhatsApp Link'],
    ['{{code}}', 'Short Code'],
    ['{{owner}}', 'Form Owner']
  ];

  container.innerHTML = `
    <div class="mb-5 flex flex-wrap items-center justify-between gap-2">
      <h1 class="text-lg sm:text-xl font-extrabold tracking-tight">Settings</h1>
      <span class="px-3 py-1 rounded-full text-[11px] font-bold ${settings.wa_configured ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300' : 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300'}">
        ${settings.wa_configured ? '● WhatsApp Ready' : '○ WhatsApp Pending'}
      </span>
    </div>

    <div class="grid grid-cols-1 lg:grid-cols-12 gap-5">
      <!-- Left: Default Share Message + School/WhatsApp + Staff -->
      <div class="lg:col-span-7 space-y-5">
        <!-- Default Caregiver Message Card (#1 & #2) -->
        <div class="p-4 sm:p-5 rounded-2xl bg-white dark:bg-neutral-950 border border-slate-200/80 dark:border-neutral-800 space-y-3 text-xs">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 class="text-xs font-extrabold uppercase tracking-wider text-slate-500 dark:text-neutral-400">Default Caregiver Message</h2>
              <p class="mt-0.5 text-[11px] text-slate-500 dark:text-neutral-400 leading-relaxed">
                Used automatically for all forms when sharing the free WhatsApp link. Owners can still customise each form's message right before copying.
              </p>
            </div>
            ${isAdmin ? `
              <button type="button" id="btn-reset-default-msg" class="text-[11px] font-bold text-slate-500 hover:text-emerald-600 dark:hover:text-emerald-400 underline">
                Reset Default
              </button>
            ` : ''}
          </div>

          <textarea id="default-share-msg-input" rows="6" ${isAdmin ? '' : 'disabled'}
            class="w-full p-3 rounded-xl border border-slate-200 dark:border-neutral-700 bg-slate-50 dark:bg-black text-xs leading-relaxed focus:outline-none focus:ring-2 focus:ring-emerald-500">${escapeHtml(currentDefaultMsg)}</textarea>

          <div class="space-y-1.5">
            <div class="text-[10px] font-bold uppercase text-slate-400">Tap to insert auto-filled fields:</div>
            <div class="flex flex-wrap gap-1.5">
              ${placeholders.map(([tok, lbl]) => `
                <button type="button" data-insert-placeholder="${escapeHtml(tok)}" ${isAdmin ? '' : 'disabled'}
                  class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-neutral-800 bg-slate-50 dark:bg-black hover:border-emerald-500 text-[11px] font-semibold inline-flex items-center gap-1 disabled:opacity-50">
                  <code class="font-mono text-emerald-600 dark:text-emerald-400">${escapeHtml(tok)}</code>
                  <span class="text-slate-500 dark:text-neutral-400">${escapeHtml(lbl)}</span>
                </button>
              `).join('')}
            </div>
            <p class="text-[11px] text-slate-400 leading-relaxed">
              Tip: <code class="font-mono">{{deadline}}</code> inserts the form's auto-close date &amp; time in <code class="font-mono">DD MMM YYYY, h:mm am/pm</code> format automatically.
            </p>
          </div>

          ${isAdmin ? `
            <div class="flex justify-end pt-1">
              <button id="btn-save-default-msg" type="button" class="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold inline-flex items-center gap-1.5">
                ${icon('save', 'w-3.5 h-3.5')} Save Default Message
              </button>
            </div>
          ` : ''}
        </div>

        <!-- School & WhatsApp Config -->
        <div class="p-4 sm:p-5 rounded-2xl bg-white dark:bg-neutral-950 border border-slate-200/80 dark:border-neutral-800 space-y-3.5 text-xs">
          <div class="flex items-start justify-between gap-2.5 p-3 rounded-xl bg-slate-50 dark:bg-black border border-slate-200/80 dark:border-neutral-800">
            <div class="min-w-0 flex-1">
              <div class="text-[10px] font-bold uppercase text-slate-400">Webhook URL</div>
              <code class="font-mono text-[11px] break-all leading-relaxed">${escapeHtml(webhookUrl || '')}</code>
            </div>
            <button id="btn-copy-webhook" type="button" title="Copy webhook URL" aria-label="Copy webhook URL"
              class="p-2 rounded-lg bg-slate-200/80 dark:bg-neutral-900 hover:bg-emerald-100 dark:hover:bg-emerald-900/50 shrink-0">
              ${icon('copy', 'w-4 h-4')}
            </button>
          </div>

          <form id="settings-form" class="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div class="sm:col-span-2">
              <label class="block text-[10px] font-bold uppercase text-slate-400 mb-1">School Name</label>
              <input name="school_name" type="text" value="${escapeHtml(settings.school_name)}" ${isAdmin ? '' : 'disabled'}
                class="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-neutral-700 bg-slate-50 dark:bg-black" />
            </div>
            <div>
              <label class="block text-[10px] font-bold uppercase text-slate-400 mb-1">School WhatsApp</label>
              <input name="wa_display_phone" type="tel" value="${escapeHtml(settings.wa_display_phone)}" placeholder="+6581234567" ${isAdmin ? '' : 'disabled'}
                class="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-neutral-700 bg-slate-50 dark:bg-black font-mono" />
            </div>
            <div>
              <label class="block text-[10px] font-bold uppercase text-slate-400 mb-1">Country Code</label>
              <input name="default_country_code" type="text" value="${escapeHtml(settings.default_country_code)}" ${isAdmin ? '' : 'disabled'}
                class="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-neutral-700 bg-slate-50 dark:bg-black font-mono" />
            </div>
            <div>
              <label class="block text-[10px] font-bold uppercase text-slate-400 mb-1">Doc Template</label>
              <input name="wa_template_invite_doc" type="text" value="${escapeHtml(settings.wa_template_invite_doc)}" ${isAdmin ? '' : 'disabled'}
                class="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-neutral-700 bg-slate-50 dark:bg-black font-mono" />
            </div>
            <div>
              <label class="block text-[10px] font-bold uppercase text-slate-400 mb-1">Text Template</label>
              <input name="wa_template_invite_text" type="text" value="${escapeHtml(settings.wa_template_invite_text)}" ${isAdmin ? '' : 'disabled'}
                class="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-neutral-700 bg-slate-50 dark:bg-black font-mono" />
            </div>
            <div>
              <label class="block text-[10px] font-bold uppercase text-slate-400 mb-1">Reminder Template</label>
              <input name="wa_template_reminder" type="text" value="${escapeHtml(settings.wa_template_reminder)}" ${isAdmin ? '' : 'disabled'}
                class="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-neutral-700 bg-slate-50 dark:bg-black font-mono" />
            </div>
            <div>
              <label class="block text-[10px] font-bold uppercase text-slate-400 mb-1">Language</label>
              <input name="wa_template_lang" type="text" value="${escapeHtml(settings.wa_template_lang)}" ${isAdmin ? '' : 'disabled'}
                class="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-neutral-700 bg-slate-50 dark:bg-black font-mono" />
            </div>
            <div class="sm:col-span-2">
              <label class="block text-[10px] font-bold uppercase text-slate-400 mb-1">Google OAuth Client ID</label>
              <input name="google_client_id" type="text" value="${escapeHtml(settings.google_client_id)}" placeholder="Optional GIS Client ID" ${isAdmin ? '' : 'disabled'}
                class="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-neutral-700 bg-slate-50 dark:bg-black font-mono" />
            </div>
            ${isAdmin ? `
              <div class="sm:col-span-2 flex justify-end pt-1">
                <button type="submit" class="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold inline-flex items-center gap-1.5">
                  ${icon('save', 'w-3.5 h-3.5')} Save Settings
                </button>
              </div>
            ` : ''}
          </form>

          ${isAdmin ? `
            <div class="pt-3 border-t border-slate-100 dark:border-neutral-800 flex flex-col sm:flex-row gap-2">
              <input id="test-wa-phone" type="tel" placeholder="Test caregiver phone (+65...)" class="flex-1 px-3 py-2 rounded-xl border border-slate-200 dark:border-neutral-700 bg-slate-50 dark:bg-black font-mono" />
              <button id="btn-test-wa" type="button" title="Send WhatsApp test" class="px-4 py-2 rounded-xl bg-slate-900 dark:bg-emerald-700 text-white font-bold inline-flex items-center justify-center gap-1.5 shrink-0">
                ${icon('send', 'w-3.5 h-3.5')} Test
              </button>
            </div>
          ` : ''}
        </div>

        ${isAdmin ? `
          <div class="p-4 sm:p-5 rounded-2xl bg-white dark:bg-neutral-950 border border-slate-200/80 dark:border-neutral-800 space-y-3 text-xs">
            <div class="flex items-center justify-between gap-2">
              <span class="text-xs font-extrabold uppercase tracking-wider text-slate-400">Staff</span>
              <button id="btn-add-user" type="button" title="Add Staff" class="px-3 py-1.5 rounded-xl bg-emerald-600 text-white font-bold inline-flex items-center gap-1">
                ${icon('userPlus', 'w-3.5 h-3.5')} Add Staff
              </button>
            </div>
            <div class="divide-y divide-slate-100 dark:divide-neutral-800">
              ${(users || []).map((u) => `
                <div class="py-2.5 flex items-center justify-between gap-3">
                  <div class="min-w-0">
                    <div class="font-bold flex flex-wrap items-center gap-1.5">
                      <span class="break-words">${escapeHtml(u.name)}</span>
                      <span class="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-neutral-900 text-[10px] uppercase">${escapeHtml(u.role)}</span>
                    </div>
                    <div class="text-[11px] text-slate-400 break-all">${escapeHtml(u.email)}</div>
                  </div>
                  <span class="w-2.5 h-2.5 rounded-full ${u.active ? 'bg-emerald-500' : 'bg-slate-400'} shrink-0" title="${u.active ? 'Active' : 'Disabled'}"></span>
                </div>
              `).join('')}
            </div>
          </div>
        ` : ''}
      </div>

      <!-- Right: Sheets/Drive Sync + Hosting + Release Updates -->
      <div class="lg:col-span-5 space-y-5">
        <div class="p-4 sm:p-5 rounded-2xl bg-white dark:bg-neutral-950 border border-slate-200/80 dark:border-neutral-800 space-y-3.5 text-xs">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="text-xs font-extrabold uppercase tracking-wider text-slate-400">Sheets &amp; Drive Sync</span>
            ${settings.gas_spreadsheet_url ? `
              <a href="${escapeHtml(settings.gas_spreadsheet_url)}" target="_blank" rel="noopener" title="Open Master Google Sheet"
                class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 font-bold hover:underline">
                Open Sheet ${icon('ext', 'w-3 h-3')}
              </a>
            ` : ''}
          </div>
          <div class="grid grid-cols-3 gap-2.5 text-center">
            <div class="p-3 rounded-xl bg-slate-50 dark:bg-neutral-900/80">
              <div class="text-lg font-extrabold text-amber-600">${outbox.pending || 0}</div>
              <div class="mt-0.5 text-[10px] font-bold uppercase text-slate-400">Pending</div>
            </div>
            <div class="p-3 rounded-xl bg-slate-50 dark:bg-neutral-900/80">
              <div class="text-lg font-extrabold text-emerald-600">${outbox.synced || 0}</div>
              <div class="mt-0.5 text-[10px] font-bold uppercase text-slate-400">Synced</div>
            </div>
            <div class="p-3 rounded-xl bg-slate-50 dark:bg-neutral-900/80">
              <div class="text-lg font-extrabold text-rose-600">${outbox.dead_letter || 0}</div>
              <div class="mt-0.5 text-[10px] font-bold uppercase text-slate-400">Failed</div>
            </div>
          </div>
          <div class="flex flex-wrap gap-2">
            ${isAdmin ? `<button id="btn-init-gas" type="button" class="flex-1 py-2 px-3 rounded-xl border border-slate-200 dark:border-neutral-700 font-bold hover:bg-slate-50 dark:hover:bg-neutral-800">Init Drive</button>` : ''}
            <button id="btn-sync-now" type="button" class="flex-1 py-2 px-3 rounded-xl bg-emerald-600 text-white font-bold hover:bg-emerald-700 inline-flex items-center justify-center gap-1.5">
              ${icon('sync', 'w-3.5 h-3.5')} Sync Now
            </button>
          </div>
          ${isAdmin ? `
            <button id="btn-fix-drive-perms" type="button" class="w-full py-2 px-3 rounded-xl border border-teal-200 dark:border-teal-900 bg-teal-50/70 dark:bg-teal-950/30 text-teal-700 dark:text-teal-300 font-bold hover:bg-teal-100 dark:hover:bg-teal-950/60 inline-flex items-center justify-center gap-1.5">
              ${icon('link', 'w-3.5 h-3.5')} Ensure Uploaded Files Are Link-Viewable
            </button>
          ` : ''}
        </div>

        <div class="p-4 sm:p-5 rounded-2xl bg-white dark:bg-neutral-950 border border-slate-200/80 dark:border-neutral-800 space-y-3 text-xs">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="text-xs font-extrabold uppercase tracking-wider text-slate-400">Hosting &amp; Updates</span>
            <span class="px-2.5 py-0.5 rounded-md bg-slate-100 dark:bg-neutral-900 font-bold text-[10px]">${escapeHtml(hostLabel)}</span>
          </div>
          <div class="space-y-1.5 text-[11px] font-mono text-slate-500">
            <div class="break-all">1° ${escapeHtml(cfg.PRIMARY_URL || '—')}</div>
            <div class="break-all">2° ${escapeHtml(cfg.SECONDARY_URL || '—')}</div>
          </div>
          <div class="flex flex-wrap gap-2 pt-1">
            ${isAppInstalled() ? `
              <span class="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-emerald-100/80 dark:bg-emerald-950/60 border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 font-bold">
                ● App Installed
              </span>
            ` : `
              <button id="btn-install-app-settings" type="button"
                class="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold">
                ${icon('download', 'w-3.5 h-3.5')} Install App
              </button>
            `}
            <button id="btn-open-changelog-settings" type="button"
              class="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 font-bold hover:bg-emerald-100 dark:hover:bg-emerald-950">
              ${icon('sparkles', 'w-3.5 h-3.5')} What's New &amp; Guides
            </button>
            ${cfg.APP_ENV === 'Dev' ? `
              <a href="${escapeHtml(window.location.pathname)}?simulate_failover=1#/settings"
                class="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-amber-100 dark:bg-amber-900/50 text-amber-800 dark:text-amber-200 font-bold">
                ${icon('bolt', 'w-3.5 h-3.5')} Test Failover
              </a>
            ` : ''}
          </div>
        </div>

        ${isAdmin ? `
          <!-- 1. General App Password (for everyday Sign-In; authorised by System Admin Password) -->
          <div class="p-4 sm:p-5 rounded-2xl bg-white dark:bg-neutral-950 border border-slate-200/80 dark:border-neutral-800 space-y-3 text-xs">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="text-xs font-extrabold uppercase tracking-wider text-slate-600 dark:text-neutral-300 inline-flex items-center gap-1.5">
                ${icon('key', 'w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400')} App Password
              </span>
              <span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300">
                ● Active
              </span>
            </div>
            <p class="text-[11px] text-slate-500 dark:text-neutral-400 leading-relaxed">
              Password used by staff to <strong>sign in to the app</strong> (password-only login). Changing it requires the <strong>System Admin Password</strong>.
            </p>
            ${!(settings.system_admin_password_set ?? settings.archive_password_set) ? `
              <div class="p-2.5 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-200 text-[11px] font-semibold">
                Set a <strong>System Admin Password</strong> in the card below first to authorise changing the App Password.
              </div>
            ` : ''}
            <form id="app-pw-form" class="space-y-2.5">
              <input id="app-pw-sysadmin" type="password" required autocomplete="off" placeholder="System Admin Password (to authorise) *"
                aria-label="System Admin Password to authorise"
                class="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-neutral-700 bg-slate-50 dark:bg-black" />
              <input id="app-pw-new" type="password" required autocomplete="new-password" placeholder="New App Password (min 6 chars) *"
                aria-label="New App Password"
                class="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-neutral-700 bg-slate-50 dark:bg-black" />
              <input id="app-pw-confirm" type="password" required autocomplete="new-password" placeholder="Confirm New App Password *"
                aria-label="Confirm New App Password"
                class="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-neutral-700 bg-slate-50 dark:bg-black" />
              <div id="app-pw-err" class="hidden p-2.5 rounded-xl bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-[11px] font-bold"></div>
              <div class="flex justify-end pt-0.5">
                <button id="btn-save-app-pw" type="submit" class="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold inline-flex items-center gap-1.5">
                  ${icon('key', 'w-3.5 h-3.5')} Change App Password
                </button>
              </div>
            </form>
          </div>

          <!-- 2. System Admin Password (authorises App Password changes & Archive Permanent Delete) -->
          <div class="p-4 sm:p-5 rounded-2xl bg-white dark:bg-neutral-950 border border-rose-200/70 dark:border-rose-900/60 space-y-3 text-xs">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="text-xs font-extrabold uppercase tracking-wider text-rose-600 dark:text-rose-400 inline-flex items-center gap-1.5">
                ${icon('shield', 'w-3.5 h-3.5')} System Admin Password
              </span>
              <span class="px-2 py-0.5 rounded-full text-[10px] font-bold ${(settings.system_admin_password_set ?? settings.archive_password_set) ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300' : 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300'}">
                ${(settings.system_admin_password_set ?? settings.archive_password_set) ? '● Password Set' : '○ Not Set Yet'}
              </span>
            </div>
            <p class="text-[11px] text-slate-500 dark:text-neutral-400 leading-relaxed">
              Separate admin password required to <strong>authorise changing the App Password</strong> and to <strong>permanently delete forms from the Archive</strong>.
            </p>
            <form id="sysadmin-pw-form" class="space-y-2.5">
              ${(settings.system_admin_password_set ?? settings.archive_password_set) ? `
                <input id="sysadmin-pw-current" type="password" required autocomplete="off" placeholder="Current System Admin Password *"
                  aria-label="Current System Admin Password"
                  class="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-neutral-700 bg-slate-50 dark:bg-black" />
              ` : ''}
              <input id="sysadmin-pw-new" type="password" required autocomplete="new-password" placeholder="${(settings.system_admin_password_set ?? settings.archive_password_set) ? 'New System Admin Password (min 6 chars) *' : 'Set System Admin Password (min 6 chars) *'}"
                aria-label="New System Admin Password"
                class="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-neutral-700 bg-slate-50 dark:bg-black" />
              <input id="sysadmin-pw-confirm" type="password" required autocomplete="new-password" placeholder="Confirm System Admin Password *"
                aria-label="Confirm System Admin Password"
                class="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-neutral-700 bg-slate-50 dark:bg-black" />
              <div id="sysadmin-pw-err" class="hidden p-2.5 rounded-xl bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-[11px] font-bold"></div>
              <div class="flex justify-end pt-0.5">
                <button id="btn-save-sysadmin-pw" type="submit" class="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white font-bold inline-flex items-center gap-1.5">
                  ${icon('shield', 'w-3.5 h-3.5')} ${(settings.system_admin_password_set ?? settings.archive_password_set) ? 'Update System Admin Password' : 'Set System Admin Password'}
                </button>
              </div>
            </form>
          </div>
        ` : ''}
      </div>
    </div>
  `;

  // Placeholder insert chips for default caregiver message
  const msgTextarea = document.getElementById('default-share-msg-input');
  container.querySelectorAll('[data-insert-placeholder]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!msgTextarea || msgTextarea.disabled) return;
      const token = btn.getAttribute('data-insert-placeholder') || '';
      const start = msgTextarea.selectionStart ?? msgTextarea.value.length;
      const end = msgTextarea.selectionEnd ?? msgTextarea.value.length;
      msgTextarea.value = msgTextarea.value.slice(0, start) + token + msgTextarea.value.slice(end);
      msgTextarea.focus();
      msgTextarea.selectionStart = msgTextarea.selectionEnd = start + token.length;
    });
  });

  document.getElementById('btn-reset-default-msg')?.addEventListener('click', () => {
    if (msgTextarea) msgTextarea.value = DEFAULT_SHARE_MESSAGE_TEMPLATE;
  });

  document.getElementById('btn-save-default-msg')?.addEventListener('click', async () => {
    const val = msgTextarea?.value?.trim() || DEFAULT_SHARE_MESSAGE_TEMPLATE;
    const btn = document.getElementById('btn-save-default-msg');
    btn.disabled = true;
    const r = await apiRequest('/api/admin/settings', { method: 'POST', body: { default_share_message: val } });
    btn.disabled = false;
    if (r.ok) {
      AppState.settings = r.settings || AppState.settings;
      showToast('Default caregiver message saved.', 'success');
    } else {
      showToast(r.error || 'Could not save message', 'error');
    }
  });

  document.getElementById('btn-install-app-settings')?.addEventListener('click', () => {
    triggerInstallFlow();
  });

  document.getElementById('btn-open-changelog-settings')?.addEventListener('click', () => {
    openChangelogModal({ force: true });
  });

  document.getElementById('app-pw-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const sysEl = document.getElementById('app-pw-sysadmin');
    const newEl = document.getElementById('app-pw-new');
    const confEl = document.getElementById('app-pw-confirm');
    const errEl = document.getElementById('app-pw-err');
    const sysAdminPw = sysEl?.value || '';
    const next = newEl?.value || '';
    const conf = confEl?.value || '';
    if (errEl) errEl.classList.add('hidden');
    if (!sysAdminPw) {
      if (errEl) { errEl.textContent = 'Enter the System Admin Password to authorise this change.'; errEl.classList.remove('hidden'); }
      return;
    }
    if (next.length < 6) {
      if (errEl) { errEl.textContent = 'New App Password must be at least 6 characters.'; errEl.classList.remove('hidden'); }
      return;
    }
    if (next !== conf) {
      if (errEl) { errEl.textContent = 'New App Passwords do not match.'; errEl.classList.remove('hidden'); }
      return;
    }
    const btn = document.getElementById('btn-save-app-pw');
    btn.disabled = true;
    const r = await apiRequest('/api/admin/app-password', {
      method: 'POST',
      body: { system_admin_password: sysAdminPw, new_password: next }
    });
    btn.disabled = false;
    if (r.ok) {
      if (sysEl) sysEl.value = '';
      if (newEl) newEl.value = '';
      if (confEl) confEl.value = '';
      showToast('App Password updated. Staff will use the new password on their next sign-in.', 'success', 5000);
    } else {
      if (errEl) { errEl.textContent = r.error || 'Could not update App Password.'; errEl.classList.remove('hidden'); }
      showToast(r.error || 'Could not update App Password.', 'error');
    }
  });

  document.getElementById('sysadmin-pw-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const curEl = document.getElementById('sysadmin-pw-current');
    const newEl = document.getElementById('sysadmin-pw-new');
    const confEl = document.getElementById('sysadmin-pw-confirm');
    const errEl = document.getElementById('sysadmin-pw-err');
    const cur = curEl?.value || '';
    const next = newEl?.value || '';
    const conf = confEl?.value || '';
    if (errEl) errEl.classList.add('hidden');
    if (next.length < 6) {
      if (errEl) { errEl.textContent = 'System Admin Password must be at least 6 characters.'; errEl.classList.remove('hidden'); }
      return;
    }
    if (next !== conf) {
      if (errEl) { errEl.textContent = 'System Admin Passwords do not match.'; errEl.classList.remove('hidden'); }
      return;
    }
    const btn = document.getElementById('btn-save-sysadmin-pw');
    btn.disabled = true;
    const r = await apiRequest('/api/admin/system-admin-password', {
      method: 'POST',
      body: { current_password: cur, new_password: next }
    });
    btn.disabled = false;
    if (r.ok) {
      showToast('System Admin Password saved.', 'success');
      renderSettingsView(container);
    } else {
      if (errEl) { errEl.textContent = r.error || 'Could not save System Admin Password.'; errEl.classList.remove('hidden'); }
      showToast(r.error || 'Could not save System Admin Password.', 'error');
    }
  });

  document.getElementById('btn-copy-webhook')?.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(webhookUrl); showToast('Webhook copied.', 'success'); }
    catch { await customAlert('Webhook URL', webhookUrl); }
  });

  document.getElementById('settings-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const r = await apiRequest('/api/admin/settings', { method: 'POST', body: Object.fromEntries(new FormData(e.target).entries()) });
    if (r.ok) { showToast('Settings saved.', 'success'); renderSettingsView(container); }
    else showToast(r.error || 'Save failed', 'error');
  });

  document.getElementById('btn-init-gas')?.addEventListener('click', async () => {
    const btn = document.getElementById('btn-init-gas');
    btn.disabled = true; btn.textContent = 'Init...';
    const r = await apiRequest('/api/admin/init-gas', { method: 'POST' });
    btn.disabled = false; btn.textContent = 'Init Drive';
    if (r.ok) { showToast('Drive & Sheet ready.', 'success'); renderSettingsView(container); }
    else await customAlert('Init Error', r.error || 'Failed', 'error');
  });

  document.getElementById('btn-fix-drive-perms')?.addEventListener('click', async () => {
    const btn = document.getElementById('btn-fix-drive-perms');
    btn.disabled = true;
    const r = await apiRequest('/api/admin/fix-file-permissions', { method: 'POST' });
    btn.disabled = false;
    if (r.ok) showToast(`Updated ${r.driveUpdated || 0} Drive file(s) to anyone-with-link view.`, 'success', 4000);
    else await customAlert('Permission Update Failed', r.error || 'Failed', 'error');
  });

  document.getElementById('btn-sync-now')?.addEventListener('click', async () => {
    const btn = document.getElementById('btn-sync-now');
    btn.disabled = true;
    const r = await apiRequest('/api/admin/sync-now', { method: 'POST' });
    btn.disabled = false;
    if (r.ok && r.syncResult?.ok !== false) { showToast(`Synced ${r.syncResult?.flushed || 0} row(s).`, 'success'); renderSettingsView(container); }
    else await customAlert('Sync Error', r.syncResult?.error || r.error || 'Failed', 'error');
  });

  document.getElementById('btn-test-wa')?.addEventListener('click', async () => {
    const phone = document.getElementById('test-wa-phone')?.value?.trim() || '';
    if (!phone) { showToast('Enter a phone number.', 'warning'); return; }
    const r = await apiRequest('/api/admin/test-whatsapp', { method: 'POST', body: { phone } });
    if (r.ok) showToast(`Sent! (${r.wamid})`, 'success', 4500);
    else await customAlert('WhatsApp Test Failed', r.errorMessage || r.error || 'Check Meta credentials', 'error');
  });

  document.getElementById('btn-add-user')?.addEventListener('click', () => {
    openCustomModal({
      title: 'Add Staff',
      bodyHtml: `
        <div class="space-y-3 text-xs">
          <input id="u-name" type="text" placeholder="Full name *" class="w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-neutral-700 bg-slate-50 dark:bg-black" />
          <input id="u-email" type="email" placeholder="School email *" class="w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-neutral-700 bg-slate-50 dark:bg-black" />
          <div class="grid grid-cols-2 gap-2">
            <select id="u-role" class="px-3 py-2 rounded-xl border border-slate-300 dark:border-neutral-700 bg-slate-50 dark:bg-black"><option value="teacher">Teacher</option><option value="admin">Admin</option></select>
            <input id="u-dept" type="text" placeholder="Class / Dept" class="px-3 py-2 rounded-xl border border-slate-300 dark:border-neutral-700 bg-slate-50 dark:bg-black" />
          </div>
          <input id="u-pass" type="password" placeholder="Password (optional for GIS)" class="w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-neutral-700 bg-slate-50 dark:bg-black" />
        </div>
      `,
      footerHtml: `
        <button type="button" data-close-modal class="px-3.5 py-2 rounded-xl border border-slate-300 dark:border-neutral-700 text-xs font-semibold">Cancel</button>
        <button type="button" id="save-u-btn" class="px-4 py-2 rounded-xl bg-emerald-600 text-white text-xs font-bold">Save</button>
      `,
      onMount: (overlay, close) => {
        overlay.querySelector('#save-u-btn')?.addEventListener('click', async () => {
          const r = await apiRequest('/api/admin/users', {
            method: 'POST',
            body: {
              name: overlay.querySelector('#u-name').value.trim(),
              email: overlay.querySelector('#u-email').value.trim(),
              role: overlay.querySelector('#u-role').value,
              department: overlay.querySelector('#u-dept').value.trim(),
              password: overlay.querySelector('#u-pass').value
            }
          });
          if (r.ok) { close(); showToast('Staff saved.', 'success'); renderSettingsView(container); }
          else showToast(r.error || 'Save failed', 'error');
        });
      }
    });
  });
}
