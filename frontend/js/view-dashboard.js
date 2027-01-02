// Streamlined Consent Dashboard & Form Analytics
// Features: Year Categorisation + Open/Closed/Date/Title Sorting (#6),
// Obvious View File Links (#5), Editable Auto-Saved Share Messages (#1 & #2),
// Zero Text Truncation & Spacious Desktop/Mobile Layout (#7),
// Silent Differential Auto-Refresh, Per-Column Sorting & Dynamic Charts.

import { apiRequest, getExportCsvUrl, getStoredToken } from './api.js';
import { AppState } from './state.js';
import {
  customAlert,
  customConfirm,
  escapeHtml,
  formatDateTime,
  icon,
  openCustomModal,
  renderDefaultShareMessage,
  showToast,
  statusBadge
} from './ui.js';
import { LiveSync } from './live-sync.js';
import { deriveStudentLevel, mountTargetingWidget } from './targeting.js';
import {
  getAnswerText,
  loadDashboardLayout,
  normalizeStatusGroup,
  renderVisualizationStudio
} from './dashboard-viz.js';

function buildFormsListFingerprint(forms) {
  return (forms || []).map((f) => {
    const s = f.stats || {};
    return `${f.id}|${f.title}|${f.status}|${f.deadline_at || 0}|${f.drive_file_url || ''}|${f.updated_at}|${(f.questions || []).length}|${s.total || 0}|${s.completed || 0}|${s.declined || 0}|${s.failed || 0}|${s.alerts || 0}`;
  }).join(';;');
}

function buildAnalyticsFingerprint(data) {
  const f = data?.form || {};
  const fn = data?.funnel || {};
  const sess = (data?.sessions || []).map((s) =>
    `${s.id}|${s.status}|${s.updated_at}|${s.confirmed_at}|${s.has_alert_flag}|${s.error_message || ''}|${JSON.stringify(s.answers || {})}`
  ).join(';');
  return `${f.updated_at || 0}|${f.title || ''}|${f.status || ''}|${f.deadline_at || 0}|${f.drive_file_url || ''}|${(f.questions || []).length}|${JSON.stringify(fn)}|${data?.chainTipHash || ''}|${sess}`;
}

function getFormYear(form) {
  const ts = Number(form.created_at || form.updated_at || 0);
  if (!ts) return String(new Date().getFullYear());
  const d = new Date(ts * 1000);
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Singapore', year: 'numeric' }).format(d);
  } catch {
    return String(d.getFullYear());
  }
}

function formatShortDate(epochSec) {
  if (!epochSec) return '';
  const d = new Date(Number(epochSec) * 1000);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-SG', { timeZone: 'Asia/Singapore', day: 'numeric', month: 'short', year: 'numeric' });
}

function getPublicViewUrl(form) {
  if (form?.drive_file_url) return form.drive_file_url;
  if (form?.drive_file_id) return `https://drive.google.com/file/d/${encodeURIComponent(form.drive_file_id)}/view?usp=sharing`;
  return '';
}

function loadListPrefs() {
  try {
    const raw = sessionStorage.getItem('cf_forms_org_v1');
    if (raw) return JSON.parse(raw);
  } catch {}
  return { year: 'all', status: 'all', sort: 'open_first', search: '', collapsedYears: [] };
}

function saveListPrefs(prefs) {
  try { sessionStorage.setItem('cf_forms_org_v1', JSON.stringify(prefs)); } catch {}
}

export async function renderDashboardList(container) {
  const prefs = loadListPrefs();
  let selectedYear = prefs.year || 'all';
  let selectedStatus = prefs.status || 'all';
  let sortMode = prefs.sort || 'open_first';
  let searchTerm = prefs.search || '';
  const collapsedYears = new Set(Array.isArray(prefs.collapsedYears) ? prefs.collapsedYears : []);

  const persistPrefs = () => saveListPrefs({
    year: selectedYear,
    status: selectedStatus,
    sort: sortMode,
    search: searchTerm,
    collapsedYears: [...collapsedYears]
  });

  container.innerHTML = `
    <div class="flex flex-wrap items-center justify-between gap-2.5 mb-5">
      <h1 class="text-lg sm:text-xl font-extrabold tracking-tight">Forms</h1>
      <div class="flex items-center gap-2">
        <a href="#/directory" title="People & Groups" aria-label="People & Groups"
          class="px-3 py-2 rounded-xl border border-slate-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 hover:bg-slate-50 dark:hover:bg-neutral-800 text-slate-700 dark:text-neutral-200 text-xs font-bold inline-flex items-center gap-1.5 transition-colors">
          ${icon('users', 'w-4 h-4')}
          <span>People</span>
        </a>
        <a href="#/forms/new" class="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-xs transition-colors inline-flex items-center gap-1.5">
          ${icon('plus', 'w-4 h-4')}
          <span>New Form</span>
        </a>
      </div>
    </div>

    <div id="dash-kpis" class="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-5"></div>

    <!-- Scalable Forms Organisation Bar (#6: Year Categories, Open/Closed Filter, Date/Status Sort, Search) -->
    <div id="dash-org-bar" class="hidden mb-5 p-3.5 sm:p-4 rounded-2xl bg-white dark:bg-neutral-950 border border-slate-200/80 dark:border-neutral-800 space-y-3">
      <div class="flex flex-col sm:flex-row sm:items-center gap-2.5">
        <div class="relative flex-1">
          <span class="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400">${icon('search', 'w-4 h-4')}</span>
          <input id="dash-search-input" type="search" value="${escapeHtml(searchTerm)}" placeholder="Search by form title, code, or owner..."
            aria-label="Search forms"
            class="w-full pl-9 pr-3 py-2 rounded-xl border border-slate-200 dark:border-neutral-700 bg-slate-50 dark:bg-black text-xs focus:outline-none focus:ring-2 focus:ring-emerald-500" />
        </div>
        <div class="flex items-center gap-2 shrink-0">
          <label for="dash-sort-select" class="text-[11px] font-bold text-slate-400 whitespace-nowrap">Sort by</label>
          <select id="dash-sort-select" aria-label="Sort forms"
            class="px-3 py-2 rounded-xl border border-slate-200 dark:border-neutral-700 bg-slate-50 dark:bg-black text-xs font-bold focus:outline-none focus:ring-2 focus:ring-emerald-500">
            <option value="open_first" ${sortMode === 'open_first' ? 'selected' : ''}>Open First (Newest)</option>
            <option value="closed_first" ${sortMode === 'closed_first' ? 'selected' : ''}>Closed First</option>
            <option value="date_desc" ${sortMode === 'date_desc' ? 'selected' : ''}>Date: Newest First</option>
            <option value="date_asc" ${sortMode === 'date_asc' ? 'selected' : ''}>Date: Oldest First</option>
            <option value="deadline_asc" ${sortMode === 'deadline_asc' ? 'selected' : ''}>Closing Soonest</option>
            <option value="title_asc" ${sortMode === 'title_asc' ? 'selected' : ''}>Title (A–Z)</option>
          </select>
        </div>
      </div>

      <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 pt-2 border-t border-slate-100 dark:border-neutral-800/80">
        <div id="dash-year-pills" class="flex flex-wrap items-center gap-1.5"></div>
        <div id="dash-status-pills" class="flex flex-wrap items-center gap-1.5"></div>
      </div>
    </div>

    <div id="dash-forms-list" class="space-y-5">
      <div class="p-8 text-center text-xs text-slate-400">Loading...</div>
    </div>
  `;

  let lastFp = '';
  let inFlight = false;

  const STATUS_PRIORITY_OPEN_FIRST = { active: 1, draft: 2, closed: 3, archived: 4 };
  const STATUS_PRIORITY_CLOSED_FIRST = { closed: 1, active: 2, draft: 3, archived: 4 };

  function sortForms(list) {
    const arr = [...list];
    arr.sort((a, b) => {
      const ta = Number(a.created_at || a.updated_at || 0);
      const tb = Number(b.created_at || b.updated_at || 0);
      if (sortMode === 'open_first') {
        const diff = (STATUS_PRIORITY_OPEN_FIRST[a.status] || 9) - (STATUS_PRIORITY_OPEN_FIRST[b.status] || 9);
        return diff !== 0 ? diff : tb - ta;
      }
      if (sortMode === 'closed_first') {
        const diff = (STATUS_PRIORITY_CLOSED_FIRST[a.status] || 9) - (STATUS_PRIORITY_CLOSED_FIRST[b.status] || 9);
        return diff !== 0 ? diff : tb - ta;
      }
      if (sortMode === 'date_desc') return tb - ta;
      if (sortMode === 'date_asc') return ta - tb;
      if (sortMode === 'deadline_asc') {
        const da = a.deadline_at ? Number(a.deadline_at) : Number.MAX_SAFE_INTEGER;
        const db = b.deadline_at ? Number(b.deadline_at) : Number.MAX_SAFE_INTEGER;
        return da !== db ? da - db : tb - ta;
      }
      if (sortMode === 'title_asc') {
        return String(a.title || '').localeCompare(String(b.title || ''), undefined, { sensitivity: 'base' });
      }
      return tb - ta;
    });
    return arr;
  }

  function renderFormCard(f) {
    const s = f.stats || {};
    const total = Number(s.total || 0);
    const done = Number(s.completed || 0) + Number(s.declined || 0);
    const pct = total ? Math.round((done / total) * 100) : 0;
    const viewFileUrl = getPublicViewUrl(f);
    const createdStr = formatShortDate(f.created_at);
    const deadlineStr = f.deadline_at ? formatDateTime(Number(f.deadline_at)) : '';

    return `
      <div class="p-4 sm:p-5 rounded-2xl bg-white dark:bg-neutral-950 border border-slate-200/80 dark:border-neutral-800 hover:border-emerald-400/70 transition-colors">
        <div class="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div class="min-w-0 flex-1 space-y-2">
            <div class="flex flex-wrap items-center gap-2">
              <a href="#/forms/${encodeURIComponent(f.id)}" class="text-sm sm:text-base font-extrabold hover:text-emerald-600 dark:hover:text-emerald-400 leading-snug break-words">${escapeHtml(f.title)}</a>
              ${statusBadge(f.status)}
              ${Number(s.failed || 0) > 0 ? `<span title="${s.failed} failed delivery(s)" class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-rose-100 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300 text-[10px] font-bold">${icon('sync', 'w-3 h-3')} ${s.failed} failed</span>` : ''}
              ${Number(s.alerts || 0) > 0 ? `<span title="${s.alerts} alert flag(s)" class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-100 dark:bg-amber-900/50 text-amber-700 dark:text-amber-300 text-[10px] font-bold">${icon('alert', 'w-3 h-3')} ${s.alerts} alert${s.alerts === 1 ? '' : 's'}</span>` : ''}
            </div>

            <div class="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-slate-500 dark:text-neutral-400">
              <span class="font-medium break-words">${escapeHtml(f.sender_label)}</span>
              <span class="text-slate-300 dark:text-neutral-700">·</span>
              <span>${(f.questions || []).length} Questions</span>
              <span class="text-slate-300 dark:text-neutral-700">·</span>
              <span class="font-mono text-[11px]">${escapeHtml(f.short_code)}</span>
              ${createdStr ? `<span class="text-slate-300 dark:text-neutral-700">·</span><span>Created ${escapeHtml(createdStr)}</span>` : ''}
            </div>

            ${deadlineStr || viewFileUrl ? `
              <div class="flex flex-wrap items-center gap-2 pt-0.5">
                ${viewFileUrl ? `
                  <a href="${escapeHtml(viewFileUrl)}" target="_blank" rel="noopener" title="Open attached file: ${escapeHtml(f.drive_file_name || 'Attachment')}"
                    class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-teal-50 dark:bg-teal-950/60 border border-teal-200 dark:border-teal-800 text-teal-700 dark:text-teal-300 hover:bg-teal-100 dark:hover:bg-teal-950 text-[11px] font-bold transition-colors">
                    ${icon('pdf', 'w-3.5 h-3.5')}
                    <span class="break-all">View File${f.drive_file_name ? ': ' + escapeHtml(f.drive_file_name) : ''}</span>
                    ${icon('ext', 'w-3 h-3')}
                  </a>
                ` : ''}
                ${deadlineStr ? `
                  <span class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-neutral-900 text-slate-600 dark:text-neutral-300 text-[11px] font-semibold">
                    ${icon('clock', 'w-3.5 h-3.5 text-amber-500')}
                    <span>${f.status === 'closed' ? 'Closed' : 'Auto-closes'}: ${escapeHtml(deadlineStr)}</span>
                  </span>
                ` : ''}
              </div>
            ` : ''}

            <div class="pt-1 flex items-center gap-3">
              <div class="flex-1 h-2 rounded-full bg-slate-100 dark:bg-neutral-900 overflow-hidden max-w-sm">
                <div class="h-full rounded-full bg-emerald-500 transition-all" style="width:${pct}%"></div>
              </div>
              <span class="text-[11px] font-bold text-slate-500 dark:text-neutral-400 whitespace-nowrap">${done}/${total} · ${pct}%</span>
            </div>
          </div>

          <div class="flex flex-wrap items-center gap-2 shrink-0">
            ${f.status !== 'draft' ? `
              <button type="button" data-quick-toggle-status="${escapeHtml(f.id)}" data-cur-status="${escapeHtml(f.status)}" data-form-title="${escapeHtml(f.title)}"
                title="${f.status === 'closed' ? 'Reopen Form' : 'Close Form'}" aria-label="${f.status === 'closed' ? 'Reopen form' : 'Close form'}"
                class="px-3 py-2 rounded-xl border ${f.status === 'closed' ? 'border-emerald-300 dark:border-emerald-800 text-emerald-600 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-950/50' : 'border-slate-200 dark:border-neutral-700 text-slate-600 dark:text-neutral-300 hover:bg-rose-50 dark:hover:bg-rose-950/40 hover:text-rose-600'} text-xs font-bold inline-flex items-center gap-1.5 transition-colors">
                ${icon(f.status === 'closed' ? 'unlock' : 'lock', 'w-4 h-4')}
                <span>${f.status === 'closed' ? 'Reopen' : 'Close'}</span>
              </button>
            ` : ''}
            <a href="#/forms/${encodeURIComponent(f.id)}/edit" title="${f.status === 'draft' ? 'Edit Draft' : 'Edit Form'}" aria-label="Edit form"
              class="px-3 py-2 rounded-xl border border-slate-200 dark:border-neutral-700 hover:bg-slate-100 dark:hover:bg-neutral-800 text-slate-700 dark:text-neutral-200 text-xs font-bold inline-flex items-center gap-1.5 transition-colors">
              ${icon('edit', 'w-4 h-4')}
              <span>Edit</span>
            </a>
            <button type="button" data-quick-send="${escapeHtml(f.id)}" ${f.status === 'closed' ? 'disabled' : ''} title="${f.status === 'closed' ? 'Reopen form to send' : '1-Click Send via WhatsApp'}" aria-label="Send form"
              class="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 disabled:cursor-not-allowed text-white text-xs font-bold inline-flex items-center gap-1.5 transition-colors">
              ${icon('send', 'w-4 h-4')}
              <span>Send</span>
            </button>
            <a href="#/forms/${encodeURIComponent(f.id)}" title="Open Dashboard" aria-label="Open Dashboard"
              class="px-3 py-2 rounded-xl border border-slate-200 dark:border-neutral-700 hover:bg-slate-100 dark:hover:bg-neutral-800 text-slate-700 dark:text-neutral-200 text-xs font-bold inline-flex items-center gap-1.5 transition-colors">
              ${icon('chart', 'w-4 h-4')}
              <span>Dashboard</span>
            </a>
            <button type="button" data-quick-archive="${escapeHtml(f.id)}" data-form-title="${escapeHtml(f.title)}"
              title="Move Form to Archive" aria-label="Delete form (move to archive)"
              class="p-2 rounded-xl border border-slate-200 dark:border-neutral-700 text-slate-500 dark:text-neutral-400 hover:border-rose-300 dark:hover:border-rose-800 hover:bg-rose-50 dark:hover:bg-rose-950/40 hover:text-rose-600 dark:hover:text-rose-400 text-xs font-bold inline-flex items-center transition-colors">
              ${icon('trash', 'w-4 h-4')}
            </button>
          </div>
        </div>
      </div>
    `;
  }

  function paintDashboardList(forms) {
    AppState.forms = forms || [];
    const totals = AppState.forms.reduce((acc, f) => {
      const s = f.stats || {};
      acc.forms += 1;
      acc.dispatched += Number(s.total || 0);
      acc.completed += Number(s.completed || 0);
      acc.alerts += Number(s.alerts || 0);
      return acc;
    }, { forms: 0, dispatched: 0, completed: 0, alerts: 0 });

    const rate = totals.dispatched ? Math.round((totals.completed / totals.dispatched) * 100) : 0;
    const kpisEl = document.getElementById('dash-kpis');
    if (kpisEl) {
      kpisEl.innerHTML = [
        { ic: 'pdf', val: totals.forms, lbl: 'Forms', tone: 'text-slate-800 dark:text-neutral-100' },
        { ic: 'send', val: totals.dispatched, lbl: 'Sent', tone: 'text-sky-600 dark:text-sky-400' },
        { ic: 'check', val: `${rate}%`, lbl: 'Completed', tone: 'text-emerald-600 dark:text-emerald-400' },
        { ic: 'alert', val: totals.alerts, lbl: 'Alerts', tone: 'text-amber-600 dark:text-amber-400' }
      ].map((k) => `
        <div class="p-3.5 rounded-2xl bg-white dark:bg-neutral-950 border border-slate-200/80 dark:border-neutral-800 flex items-center gap-3">
          <div class="w-9 h-9 rounded-xl bg-slate-100 dark:bg-neutral-900 flex items-center justify-center shrink-0 ${k.tone}">${icon(k.ic, 'w-4 h-4')}</div>
          <div class="min-w-0">
            <div class="text-lg sm:text-xl font-extrabold leading-none ${k.tone}">${k.val}</div>
            <div class="mt-1 text-[10px] font-bold uppercase tracking-wider text-slate-400">${k.lbl}</div>
          </div>
        </div>
      `).join('');
    }

    const orgBar = document.getElementById('dash-org-bar');
    const listEl = document.getElementById('dash-forms-list');
    if (!listEl) return;

    if (AppState.forms.length === 0) {
      orgBar?.classList.add('hidden');
      listEl.innerHTML = `
        <div class="p-10 rounded-2xl bg-white dark:bg-neutral-950 border border-dashed border-slate-300 dark:border-neutral-700 text-center space-y-3">
          <div class="w-12 h-12 mx-auto rounded-2xl bg-emerald-50 dark:bg-emerald-950/60 text-emerald-600 dark:text-emerald-400 flex items-center justify-center">${icon('pdf', 'w-6 h-6')}</div>
          <div class="text-sm font-bold">No consent forms yet</div>
          <div class="flex flex-wrap justify-center gap-2.5">
            <a href="#/directory" class="px-3.5 py-2 rounded-xl border border-slate-300 dark:border-neutral-700 text-xs font-bold inline-flex items-center gap-1.5">${icon('users', 'w-3.5 h-3.5')} People</a>
            <a href="#/forms/new" class="px-4 py-2 rounded-xl bg-emerald-600 text-white text-xs font-bold inline-flex items-center gap-1.5">${icon('plus', 'w-3.5 h-3.5')} New Form</a>
          </div>
        </div>
      `;
      return;
    }

    orgBar?.classList.remove('hidden');

    // Compute dynamic year pills
    const yearCounts = new Map();
    for (const f of AppState.forms) {
      const y = getFormYear(f);
      yearCounts.set(y, (yearCounts.get(y) || 0) + 1);
    }
    const yearsDesc = [...yearCounts.keys()].sort((a, b) => Number(b) - Number(a));
    if (selectedYear !== 'all' && !yearCounts.has(selectedYear)) selectedYear = 'all';

    const yearPillsEl = document.getElementById('dash-year-pills');
    if (yearPillsEl) {
      yearPillsEl.innerHTML = `
        <span class="text-[10px] font-bold uppercase text-slate-400 mr-1 inline-flex items-center gap-1">${icon('calendar', 'w-3.5 h-3.5')} Year:</span>
        <button type="button" data-year-filter="all"
          class="px-2.5 py-1 rounded-lg text-[11px] font-bold transition-colors ${selectedYear === 'all' ? 'bg-emerald-600 text-white' : 'bg-slate-100 dark:bg-neutral-900 text-slate-600 dark:text-neutral-300 hover:bg-slate-200 dark:hover:bg-neutral-800'}">
          All (${AppState.forms.length})
        </button>
        ${yearsDesc.map((yr) => `
          <button type="button" data-year-filter="${yr}"
            class="px-2.5 py-1 rounded-lg text-[11px] font-bold transition-colors ${selectedYear === yr ? 'bg-emerald-600 text-white' : 'bg-slate-100 dark:bg-neutral-900 text-slate-600 dark:text-neutral-300 hover:bg-slate-200 dark:hover:bg-neutral-800'}">
            ${yr} (${yearCounts.get(yr)})
          </button>
        `).join('')}
      `;
      yearPillsEl.querySelectorAll('[data-year-filter]').forEach((b) => {
        b.addEventListener('click', () => {
          selectedYear = b.getAttribute('data-year-filter');
          persistPrefs();
          paintDashboardList(AppState.forms);
        });
      });
    }

    // Status counts within the selected year
    const yearScoped = selectedYear === 'all' ? AppState.forms : AppState.forms.filter((f) => getFormYear(f) === selectedYear);
    const statusCounts = {
      all: yearScoped.length,
      active: yearScoped.filter((f) => f.status === 'active').length,
      closed: yearScoped.filter((f) => f.status === 'closed').length,
      draft: yearScoped.filter((f) => f.status === 'draft').length
    };
    const statusPillsEl = document.getElementById('dash-status-pills');
    if (statusPillsEl) {
      statusPillsEl.innerHTML = [
        ['all', `All (${statusCounts.all})`],
        ['active', `Open (${statusCounts.active})`],
        ['closed', `Closed (${statusCounts.closed})`],
        ['draft', `Draft (${statusCounts.draft})`]
      ].map(([k, lbl]) => `
        <button type="button" data-status-filter="${k}"
          class="px-2.5 py-1 rounded-lg text-[11px] font-bold transition-colors ${selectedStatus === k ? 'bg-slate-900 dark:bg-emerald-600 text-white' : 'bg-slate-100 dark:bg-neutral-900 text-slate-600 dark:text-neutral-300 hover:bg-slate-200 dark:hover:bg-neutral-800'}">
          ${lbl}
        </button>
      `).join('');
      statusPillsEl.querySelectorAll('[data-status-filter]').forEach((b) => {
        b.addEventListener('click', () => {
          selectedStatus = b.getAttribute('data-status-filter');
          persistPrefs();
          paintDashboardList(AppState.forms);
        });
      });
    }

    // Apply filters + search
    const qLower = searchTerm.trim().toLowerCase();
    const filtered = yearScoped.filter((f) => {
      if (selectedStatus !== 'all' && f.status !== selectedStatus) return false;
      if (qLower) {
        const hay = `${f.title} ${f.short_code} ${f.sender_label} ${f.drive_file_name || ''}`.toLowerCase();
        if (!hay.includes(qLower)) return false;
      }
      return true;
    });

    if (filtered.length === 0) {
      listEl.innerHTML = `
        <div class="p-8 rounded-2xl bg-white dark:bg-neutral-950 border border-slate-200/80 dark:border-neutral-800 text-center space-y-2.5">
          <div class="text-sm font-bold text-slate-600 dark:text-neutral-300">No forms match your current filters</div>
          <button type="button" id="btn-clear-form-filters" class="px-3.5 py-1.5 rounded-xl bg-emerald-600 text-white text-xs font-bold">Reset Filters</button>
        </div>
      `;
      listEl.querySelector('#btn-clear-form-filters')?.addEventListener('click', () => {
        selectedYear = 'all';
        selectedStatus = 'all';
        searchTerm = '';
        const inp = document.getElementById('dash-search-input');
        if (inp) inp.value = '';
        persistPrefs();
        paintDashboardList(AppState.forms);
      });
      return;
    }

    // Group cleanly by Year (newest year first, or oldest first when date_asc is selected)
    const groupedByYear = new Map();
    for (const f of filtered) {
      const yr = getFormYear(f);
      if (!groupedByYear.has(yr)) groupedByYear.set(yr, []);
      groupedByYear.get(yr).push(f);
    }
    const orderedYears = [...groupedByYear.keys()].sort((a, b) =>
      sortMode === 'date_asc' ? Number(a) - Number(b) : Number(b) - Number(a)
    );

    listEl.innerHTML = orderedYears.map((yr) => {
      const items = sortForms(groupedByYear.get(yr));
      const openCnt = items.filter((x) => x.status === 'active').length;
      const closedCnt = items.filter((x) => x.status === 'closed').length;
      const draftCnt = items.filter((x) => x.status === 'draft').length;
      const isCollapsed = collapsedYears.has(yr);

      const summaryBits = [];
      if (openCnt) summaryBits.push(`${openCnt} open`);
      if (closedCnt) summaryBits.push(`${closedCnt} closed`);
      if (draftCnt) summaryBits.push(`${draftCnt} draft`);

      return `
        <section class="space-y-3" data-year-section="${yr}">
          <button type="button" data-toggle-year="${yr}"
            class="w-full px-3.5 py-2 rounded-xl bg-slate-100/90 dark:bg-neutral-900/90 hover:bg-slate-200/80 dark:hover:bg-neutral-800/80 flex flex-wrap items-center justify-between gap-2 text-left transition-colors">
            <div class="flex items-center gap-2">
              <span class="text-slate-500 dark:text-neutral-400">${icon(isCollapsed ? 'chevRight' : 'chevDown', 'w-4 h-4')}</span>
              <span class="text-sm font-extrabold tracking-tight">${yr}</span>
              <span class="px-2 py-0.5 rounded-full bg-white dark:bg-black text-[11px] font-bold text-slate-600 dark:text-neutral-300 border border-slate-200 dark:border-neutral-800">${items.length} form${items.length === 1 ? '' : 's'}</span>
            </div>
            <span class="text-[11px] font-semibold text-slate-500 dark:text-neutral-400">${summaryBits.join(' · ')}</span>
          </button>
          ${isCollapsed ? '' : `<div class="space-y-3">${items.map(renderFormCard).join('')}</div>`}
        </section>
      `;
    }).join('');

    listEl.querySelectorAll('[data-toggle-year]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const yr = btn.getAttribute('data-toggle-year');
        if (collapsedYears.has(yr)) collapsedYears.delete(yr);
        else collapsedYears.add(yr);
        persistPrefs();
        paintDashboardList(AppState.forms);
      });
    });

    listEl.querySelectorAll('[data-quick-send]').forEach((btn) => {
      btn.addEventListener('click', () => openSendFormModal(btn.getAttribute('data-quick-send'), () => silentRefreshList({ force: true })));
    });

    listEl.querySelectorAll('[data-quick-archive]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const fid = btn.getAttribute('data-quick-archive');
        const fTitle = btn.getAttribute('data-form-title') || 'this form';
        const ok = await customConfirm(
          'Move Form to Archive?',
          `Move "${fTitle}" to the Archive?\n\nThe form will be hidden from the main list and closed to caregivers, but all responses remain safe. You can restore it anytime from the Archive menu.`,
          'Move to Archive',
          true
        );
        if (!ok) return;
        const r = await apiRequest(`/api/forms/${encodeURIComponent(fid)}/archive`, { method: 'POST' });
        if (r.ok) {
          LiveSync.emit('forms', { formId: fid });
          showToast('Moved to Archive.', 'info', 3500);
          await silentRefreshList({ force: true });
        } else {
          showToast(r.error || 'Could not archive form', 'error');
        }
      });
    });

    listEl.querySelectorAll('[data-quick-toggle-status]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const fid = btn.getAttribute('data-quick-toggle-status');
        const cur = btn.getAttribute('data-cur-status');
        const fTitle = btn.getAttribute('data-form-title') || 'this form';
        const closing = cur !== 'closed';
        const ok = await customConfirm(
          closing ? 'Close Consent Form?' : 'Reopen Consent Form?',
          closing
            ? `Close "${fTitle}"? Caregivers will no longer be able to submit new entries or edit existing responses via WhatsApp or web link.`
            : `Reopen "${fTitle}" to accept new responses and edits again?`,
          closing ? 'Close Form' : 'Reopen Form',
          closing
        );
        if (!ok) return;
        const r = await apiRequest(`/api/forms/${encodeURIComponent(fid)}/status`, {
          method: 'POST',
          body: { status: closing ? 'closed' : 'active' }
        });
        if (r.ok) {
          LiveSync.emit('forms', { formId: fid });
          const extra = r.clearedPastDeadline ? ' (past auto-close time cleared)' : '';
          showToast(closing ? 'Form closed.' : `Form reopened${extra}.`, closing ? 'warning' : 'success');
          await silentRefreshList({ force: true });
        } else {
          showToast(r.error || 'Could not update form status', 'error');
        }
      });
    });
  }

  document.getElementById('dash-search-input')?.addEventListener('input', (e) => {
    searchTerm = e.target.value;
    persistPrefs();
    paintDashboardList(AppState.forms);
  });
  document.getElementById('dash-sort-select')?.addEventListener('change', (e) => {
    sortMode = e.target.value;
    persistPrefs();
    paintDashboardList(AppState.forms);
  });

  async function silentRefreshList({ force = false } = {}) {
    if (inFlight || AppState.activeView !== 'dashboard') return;
    inFlight = true;
    try {
      const next = await apiRequest('/api/forms');
      if (!next.ok || AppState.activeView !== 'dashboard') return;
      if (next.defaultShareMessage) {
        AppState.settings = { ...(AppState.settings || {}), default_share_message: next.defaultShareMessage };
      }
      const fp = buildFormsListFingerprint(next.forms);
      if (!force && fp === lastFp) return;
      lastFp = fp;
      paintDashboardList(next.forms || []);
    } finally {
      inFlight = false;
    }
  }

  const res = await apiRequest('/api/forms');
  if (!res.ok) {
    document.getElementById('dash-forms-list').innerHTML =
      `<div class="p-4 rounded-2xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-xs font-semibold">${escapeHtml(res.error || 'Could not load forms')}</div>`;
    return;
  }

  if (res.defaultShareMessage) {
    AppState.settings = { ...(AppState.settings || {}), default_share_message: res.defaultShareMessage };
  }
  lastFp = buildFormsListFingerprint(res.forms);
  paintDashboardList(res.forms || []);
  AppState.silentRefresh = silentRefreshList;
}

export function openShareWaLinkModal({
  formId = '',
  title,
  shortCode,
  senderLabel = '',
  deadlineAt = null,
  caregiverStartLink,
  savedMessage = '',
  defaultTemplate = '',
  summaryNote = '',
  onMessageSaved = null
}) {
  if (!caregiverStartLink) {
    showToast('Configure WhatsApp display phone in Settings first.', 'warning');
    return;
  }

  const tpl = defaultTemplate || AppState.settings?.default_share_message || '';
  const defaultRendered = renderDefaultShareMessage({
    template: tpl,
    title,
    link: caregiverStartLink,
    code: shortCode,
    owner: senderLabel,
    deadlineAt
  });
  let currentMessage = (savedMessage && String(savedMessage).trim()) ? String(savedMessage) : defaultRendered;
  let isCustom = Boolean(savedMessage && String(savedMessage).trim());
  let saveTimer = null;
  let lastSavedText = currentMessage;

  openCustomModal({
    id: 'shareWaLinkModal',
    title: 'Share Free WhatsApp Link',
    maxWidth: 'max-w-lg',
    bodyHtml: `
      <div class="space-y-3.5 text-xs">
        ${summaryNote ? `
          <div class="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200 font-semibold flex items-start gap-2">
            ${icon('check', 'w-4 h-4 shrink-0 mt-0.5')}
            <span class="break-words">${escapeHtml(summaryNote)}</span>
          </div>
        ` : ''}
        <div class="text-slate-500 dark:text-neutral-400 leading-relaxed">
          Share this <strong>$0 free</strong> link via Parents Gateway, class chat, email, or QR code. When a caregiver taps it and sends <code class="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-neutral-900 font-mono font-bold text-emerald-600 dark:text-emerald-400">START ${escapeHtml(shortCode)}</code>, WhatsApp automatically delivers the reference file and questions one at a time.
        </div>
        <div>
          <div class="text-[10px] font-bold uppercase text-slate-400 mb-1">Direct WhatsApp Link</div>
          <div class="p-2.5 rounded-xl bg-slate-50 dark:bg-black border border-slate-200 dark:border-neutral-800 font-mono text-[11px] break-all select-all">${escapeHtml(caregiverStartLink)}</div>
        </div>
        <div>
          <div class="flex flex-wrap items-center justify-between gap-2 mb-1.5">
            <label for="wa-share-msg-box" class="text-[10px] font-bold uppercase text-slate-400">Message to Parents (Editable · Auto-Saved)</label>
            <div class="flex items-center gap-2">
              <span id="wa-share-save-status" class="text-[10px] font-bold ${isCustom ? 'text-emerald-600 dark:text-emerald-400' : 'text-slate-400'}">
                ${isCustom ? 'Saved for this form' : 'Using default template'}
              </span>
              ${formId ? `
                <button type="button" id="btn-reset-form-share-msg" class="text-[10px] font-bold text-slate-500 hover:text-emerald-600 dark:hover:text-emerald-400 underline ${isCustom ? '' : 'hidden'}">
                  Reset to Default
                </button>
              ` : ''}
            </div>
          </div>
          <textarea id="wa-share-msg-box" rows="6"
            class="w-full p-3 rounded-xl bg-white dark:bg-black border border-slate-300 dark:border-neutral-700 text-xs leading-relaxed focus:outline-none focus:ring-2 focus:ring-emerald-500">${escapeHtml(currentMessage)}</textarea>
          <div class="mt-1 text-[10px] text-slate-400">
            Any edits you make here are automatically saved for this form. Edit the global default in <a href="#/settings" data-close-modal class="underline text-emerald-600 dark:text-emerald-400">Settings</a>.
          </div>
        </div>
      </div>
    `,
    footerHtml: `
      <button type="button" data-close-modal class="px-3.5 py-2 rounded-xl border border-slate-300 dark:border-neutral-700 text-xs font-semibold">Done</button>
      <button type="button" id="btn-copy-wa-only" class="px-3.5 py-2 rounded-xl border border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 text-xs font-bold inline-flex items-center gap-1.5">${icon('link', 'w-3.5 h-3.5')} Copy Link</button>
      <button type="button" id="btn-copy-wa-msg" class="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold inline-flex items-center gap-1.5">${icon('copy', 'w-3.5 h-3.5')} Copy Message</button>
    `,
    onMount: (overlay) => {
      const box = overlay.querySelector('#wa-share-msg-box');
      const statusEl = overlay.querySelector('#wa-share-save-status');
      const resetBtn = overlay.querySelector('#btn-reset-form-share-msg');

      async function persistMessageNow(forceReset = false) {
        if (!formId) return;
        if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
        const val = forceReset ? '' : (box?.value ?? '');
        if (!forceReset && val === lastSavedText) return;
        if (statusEl) {
          statusEl.textContent = 'Saving...';
          statusEl.className = 'text-[10px] font-bold text-amber-500';
        }
        const r = await apiRequest(`/api/forms/${encodeURIComponent(formId)}/share-message`, {
          method: 'PUT',
          body: { message: val, reset: forceReset }
        });
        if (r.ok) {
          lastSavedText = forceReset ? defaultRendered : val;
          isCustom = !forceReset && Boolean(val.trim());
          if (statusEl) {
            statusEl.textContent = isCustom ? 'Auto-saved' : 'Using default template';
            statusEl.className = `text-[10px] font-bold ${isCustom ? 'text-emerald-600 dark:text-emerald-400' : 'text-slate-400'}`;
          }
          if (resetBtn) resetBtn.classList.toggle('hidden', !isCustom);
          if (typeof onMessageSaved === 'function') onMessageSaved(isCustom ? val : '');
        } else if (statusEl) {
          statusEl.textContent = 'Save failed';
          statusEl.className = 'text-[10px] font-bold text-rose-500';
        }
      }

      box?.addEventListener('input', () => {
        currentMessage = box.value;
        if (!formId) return;
        if (statusEl) {
          statusEl.textContent = 'Saving...';
          statusEl.className = 'text-[10px] font-bold text-amber-500';
        }
        if (saveTimer) clearTimeout(saveTimer);
        saveTimer = setTimeout(() => persistMessageNow(false), 600);
      });

      resetBtn?.addEventListener('click', async () => {
        if (box) box.value = defaultRendered;
        currentMessage = defaultRendered;
        await persistMessageNow(true);
        showToast('Reset to default message.', 'info', 2000);
      });

      overlay.querySelector('#btn-copy-wa-only')?.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(caregiverStartLink); showToast('WhatsApp link copied.', 'success'); }
        catch { showToast('Select and copy the link above.', 'info'); }
      });

      overlay.querySelector('#btn-copy-wa-msg')?.addEventListener('click', async () => {
        const textToCopy = box?.value ?? currentMessage;
        await persistMessageNow(false);
        try { await navigator.clipboard.writeText(textToCopy); showToast('Message copied & saved.', 'success'); }
        catch { box?.select(); showToast('Press Ctrl+C to copy.', 'info'); }
      });

      overlay.querySelectorAll('[data-close-modal]').forEach((btn) => {
        btn.addEventListener('click', () => {
          if (saveTimer) persistMessageNow(false);
        });
      });
    }
  });
}

export async function openSendFormModal(formId, onDone, prefillConfig = null) {
  const [dir, formDash] = await Promise.all([
    apiRequest('/api/directory'),
    apiRequest(`/api/forms/${encodeURIComponent(formId)}/dashboard`)
  ]);
  if (!dir.ok) {
    showToast(dir.error || 'Could not load directory', 'error');
    return;
  }

  const formTitle = formDash.ok ? (formDash.form?.title || 'Consent Form') : 'Consent Form';
  const initialConfig = prefillConfig || (formDash.ok ? formDash.form?.target_config : null);
  const existingSessions = formDash.ok ? (formDash.sessions || []) : [];
  const existingSentStudentIds = new Set(
    existingSessions.filter((s) => s.status !== 'failed').map((s) => s.student_id)
  );
  const existingFailedStudentIds = new Set(
    existingSessions.filter((s) => s.status === 'failed' && !existingSentStudentIds.has(s.student_id)).map((s) => s.student_id)
  );
  const hasExistingHistory = existingSentStudentIds.size > 0 || existingFailedStudentIds.size > 0;

  openCustomModal({
    id: 'sendFormModal',
    title: `Send: ${formTitle}`,
    maxWidth: 'max-w-xl',
    bodyHtml: `<div id="send-targeting-root"></div>`,
    footerHtml: `
      <button type="button" data-close-modal class="px-3.5 py-2 rounded-xl border border-slate-300 dark:border-neutral-700 text-xs font-semibold">Cancel</button>
      <button type="button" id="confirm-send-btn" disabled
        class="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-45 disabled:cursor-not-allowed text-white text-xs font-bold inline-flex items-center gap-1.5">
        ${icon('send', 'w-3.5 h-3.5')} <span id="confirm-send-lbl">Send</span>
      </button>
    `,
    onMount: (overlay, close) => {
      const root = overlay.querySelector('#send-targeting-root');
      const btn = overlay.querySelector('#confirm-send-btn');
      const lbl = overlay.querySelector('#confirm-send-lbl');

      let latestEval = null;
      const widget = mountTargetingWidget(root, {
        directory: dir,
        initialConfig,
        existingSentStudentIds,
        existingFailedStudentIds,
        onChange: (ev) => {
          latestEval = ev;
          const targetCount = hasExistingHistory ? ev.dispatchableCount : ev.finalStudents.length;
          const targetCgs = hasExistingHistory ? ev.dispatchableCaregiverCount : ev.finalCaregiverCount;
          const blocked = ev.isEmptyInclusion || ev.isAllExcluded || targetCount === 0 || targetCgs === 0;
          btn.disabled = blocked;
          if (ev.isEmptyInclusion) lbl.textContent = 'Select Recipients';
          else if (ev.isAllExcluded) lbl.textContent = '0 Recipients (All Excluded)';
          else if (hasExistingHistory && targetCount === 0) lbl.textContent = 'All Already Sent';
          else if (targetCgs === 0) lbl.textContent = 'No Active Caregivers';
          else if (ev.failedRetryStudents.length > 0 && ev.newStudents.length === 0) {
            lbl.textContent = `Retry ${ev.failedRetryStudents.length} Failed (${targetCgs} CG)`;
          } else if (ev.failedRetryStudents.length > 0 && ev.newStudents.length > 0) {
            lbl.textContent = `Send ${ev.newStudents.length} New + ${ev.failedRetryStudents.length} Retry`;
          } else if (hasExistingHistory) {
            lbl.textContent = `Send to ${ev.newStudents.length} New (${targetCgs} CG)`;
          } else {
            lbl.textContent = `Send to ${targetCount} Student${targetCount === 1 ? '' : 's'} (${targetCgs} CG)`;
          }
        }
      });

      btn?.addEventListener('click', async () => {
        const ev = latestEval || widget.getEvaluation();
        const summary = widget.getSummary();
        const targetCount = hasExistingHistory ? ev.dispatchableCount : ev.finalStudents.length;
        const targetCgs = hasExistingHistory ? ev.dispatchableCaregiverCount : ev.finalCaregiverCount;
        if (ev.isEmptyInclusion || ev.isAllExcluded || targetCount === 0 || targetCgs === 0) return;

        const lines = [
          `Form: ${formTitle}`,
          `Include: ${summary.includeText}`,
          `Exclude: ${summary.excludeText}`,
          `Final: ${ev.finalStudents.length} student(s) (${ev.excludedCount} excluded)`
        ];
        if (hasExistingHistory) {
          const parts = [`${ev.alreadySentStudents.length} already sent (skipped)`];
          if (ev.failedRetryStudents.length) parts.push(`${ev.failedRetryStudents.length} failed (will retry)`);
          parts.push(`${ev.newStudents.length} new student(s)`);
          lines.push(`Duplicate Guard: ${parts.join(' · ')} (${targetCgs} caregiver(s))`);
        } else {
          lines.push(`Messages to queue: ${targetCgs} caregiver(s)`);
        }
        if (ev.noCaregiverStudents.length > 0) {
          lines.push(`Notice: ${ev.noCaregiverStudents.length} student(s) have no active caregiver and will be skipped.`);
        }

        const ok = await customConfirm('Confirm WhatsApp Dispatch', lines.join('\n'), 'Dispatch Now', false);
        if (!ok) return;

        btn.disabled = true;
        lbl.textContent = 'Sending...';
        const res = await apiRequest(`/api/forms/${encodeURIComponent(formId)}/send`, {
          method: 'POST',
          body: { target_config: widget.getConfig() }
        });
        close();
        if (res.ok) {
          LiveSync.emit('forms', { formId });
          const notes = [];
          if (res.retriedSessions) notes.push(`${res.retriedSessions} retried`);
          if (res.skippedAlreadySent) notes.push(`${res.skippedAlreadySent} already sent skipped`);
          const suffix = notes.length ? ` (${notes.join(', ')})` : '';
          if (res.dispatchMode === 'caregiver_link' && res.caregiverStartLink) {
            showToast(`Prepared ${res.queuedSessions} session(s) for free WA Link${suffix}.`, 'success', 4000);
            if (typeof onDone === 'function') onDone();
            openShareWaLinkModal({
              formId,
              title: res.formTitle || formTitle,
              shortCode: res.shortCode || '',
              senderLabel: res.senderLabel || formDash.form?.sender_label || '',
              deadlineAt: res.deadlineAt ?? formDash.form?.deadline_at ?? null,
              caregiverStartLink: res.caregiverStartLink,
              savedMessage: res.shareMessage || formDash.form?.share_message || '',
              defaultTemplate: res.defaultShareMessage || '',
              summaryNote: `${res.queuedSessions} caregiver session(s) queued ($0 Meta template fee)${suffix}.`
            });
          } else {
            showToast(
              res.waConfigured
                ? `Dispatched to ${res.queuedSessions} caregiver(s)${suffix}.`
                : `Queued ${res.queuedSessions} session(s)${suffix}.`,
              'success',
              4500
            );
            if (typeof onDone === 'function') onDone();
          }
        } else {
          await customAlert('Dispatch Error', res.error || 'Failed to send form', 'error');
        }
      });
    }
  });
}

export async function renderFormAnalytics(container, formId) {
  container.innerHTML = `<div class="p-10 text-center text-xs text-slate-400">Loading...</div>`;
  const res = await apiRequest(`/api/forms/${encodeURIComponent(formId)}/dashboard`);
  if (!res.ok) {
    container.innerHTML = `<div class="p-5 rounded-2xl bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 text-xs">${escapeHtml(res.error || 'Could not load form')}</div>`;
    return;
  }

  let form = res.form;
  let funnel = res.funnel;
  let sessions = res.sessions || [];
  let chainTipHash = res.chainTipHash || '';
  let defaultShareMessage = res.defaultShareMessage || AppState.settings?.default_share_message || '';
  const caregiverStartLink = res.caregiverStartLink || '';
  let lastFingerprint = buildAnalyticsFingerprint(res);
  let lastSessionStamps = new Map(sessions.map((s) => [s.id, `${s.status}|${s.updated_at}|${JSON.stringify(s.answers || {})}`]));
  let recentlyUpdatedIds = new Set();
  let syncInFlight = false;

  let statusFilter = 'all';
  let searchQuery = '';
  let chartFilter = null;
  let responseFilters = []; // [{ qid, value }]
  let selectedFilterQid = '';
  let sortCol = null;
  let sortDir = null;
  let customizeMode = false;

  let questions = Array.isArray(form.questions) ? form.questions : [];
  let qById = new Map(questions.map((q) => [q.id, q]));
  let totalCols = 5 + questions.length;
  let dashLayout = loadDashboardLayout(formId, questions);

  const getKpiMetrics = () => ({
    all: funnel.total,
    pending: funnel.queued + funnel.sent + funnel.delivered + funnel.read + funnel.in_progress,
    completed: funnel.completed + funnel.declined,
    failed: funnel.failed,
    alerts: funnel.alerts
  });
  const initKpis = getKpiMetrics();

  const STATUS_RANK = {
    completed: 1,
    declined: 1,
    awaiting_confirmation: 3,
    in_progress: 4,
    read: 5,
    delivered: 6,
    sent: 7,
    queued: 8,
    failed: 9,
    superseded: 10
  };

  const viewFileUrl = getPublicViewUrl(form);

  container.innerHTML = `
    <div class="mb-5 space-y-3">
      <div class="flex items-start gap-2.5">
        <a href="#/dashboard" title="Back to Forms" aria-label="Back to Forms"
          class="p-2 mt-0.5 rounded-xl border border-slate-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 hover:bg-slate-100 dark:hover:bg-neutral-800 shrink-0">
          ${icon('back', 'w-4 h-4')}
        </a>
        <div class="min-w-0 flex-1 space-y-1.5">
          <div class="flex flex-wrap items-center gap-2">
            <h1 class="text-base sm:text-xl font-extrabold tracking-tight leading-snug break-words">${escapeHtml(form.title)}</h1>
            <span id="analytics-status-badge">${statusBadge(form.status)}</span>
          </div>
          <div class="text-xs text-slate-500 dark:text-neutral-400 flex flex-wrap items-center gap-x-2 gap-y-1">
            <span class="font-medium break-words">${escapeHtml(form.sender_label)}</span>
            <span>·</span>
            <span class="font-mono text-[11px]">${escapeHtml(form.short_code)}</span>
            ${form.deadline_at ? `<span>·</span><span id="analytics-deadline-text" class="inline-flex items-center gap-1 font-semibold text-amber-600 dark:text-amber-400">${icon('clock', 'w-3.5 h-3.5')} ${form.status === 'closed' ? 'Closed' : 'Auto-closes'}: ${escapeHtml(formatDateTime(Number(form.deadline_at)))}</span>` : '<span id="analytics-deadline-text" class="hidden"></span>'}
          </div>
        </div>
      </div>

      <!-- Spacious Action Toolbar (Wraps Cleanly, Zero Truncation) -->
      <div class="flex flex-wrap items-center gap-2">
        ${viewFileUrl ? `
          <a href="${escapeHtml(viewFileUrl)}" target="_blank" rel="noopener" id="btn-analytics-view-file"
            title="Open attached file: ${escapeHtml(form.drive_file_name || 'Reference File')}"
            class="px-3 py-2 rounded-xl bg-teal-600 hover:bg-teal-700 text-white text-xs font-bold inline-flex items-center gap-1.5 shadow-xs transition-colors">
            ${icon('pdf', 'w-4 h-4')}
            <span>View File</span>
            ${icon('ext', 'w-3.5 h-3.5')}
          </a>
        ` : ''}
        <button id="btn-customize-dash" type="button" title="Customize Dashboard & Charts" aria-label="Customize Dashboard"
          class="px-3 py-2 rounded-xl border border-slate-200 dark:border-neutral-700 bg-white dark:bg-neutral-950 hover:bg-slate-100 dark:hover:bg-neutral-800 text-xs font-bold inline-flex items-center gap-1.5 transition-colors">
          ${icon('sliders', 'w-4 h-4')} <span>Customize</span>
        </button>
        <span id="status-toggle-slot" class="inline-flex"></span>
        <a href="#/forms/${encodeURIComponent(form.id)}/edit" title="${form.status === 'draft' ? 'Edit Draft' : 'Edit Form'}" aria-label="Edit Form"
          class="px-3 py-2 rounded-xl border border-slate-200 dark:border-neutral-700 bg-white dark:bg-neutral-950 hover:bg-slate-100 dark:hover:bg-neutral-800 text-xs font-bold inline-flex items-center gap-1.5">
          ${icon('edit', 'w-4 h-4')} <span>Edit</span>
        </a>
        <button id="btn-send-more" type="button" title="1-Click Send" aria-label="Send"
          class="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 disabled:cursor-not-allowed text-white text-xs font-bold inline-flex items-center gap-1.5">
          ${icon('send', 'w-4 h-4')} <span>Send</span>
        </button>
        <span id="retry-btn-slot" class="inline-flex"></span>
        <button id="btn-remind-non" type="button" title="Remind Non-Responders" aria-label="Remind"
          class="px-3 py-2 rounded-xl bg-amber-500 hover:bg-amber-600 disabled:opacity-40 disabled:cursor-not-allowed text-slate-950 text-xs font-bold inline-flex items-center gap-1.5">
          ${icon('bell', 'w-4 h-4')} <span>Remind</span>
        </button>
        ${caregiverStartLink ? `
          <button id="btn-copy-wa-link" type="button" title="Share Zero-Cost WhatsApp Start Link" aria-label="Share WhatsApp Start Link"
            class="px-3 py-2 rounded-xl border border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 text-xs font-bold inline-flex items-center gap-1.5">
            ${icon('link', 'w-4 h-4')} <span>WA Link</span>
          </button>
        ` : ''}
        <button id="btn-export-csv" type="button" title="Download CSV" aria-label="Download CSV"
          class="px-3 py-2 rounded-xl border border-slate-200 dark:border-neutral-700 bg-white dark:bg-neutral-950 hover:bg-slate-100 dark:hover:bg-neutral-800 text-xs font-bold inline-flex items-center gap-1.5">
          ${icon('download', 'w-4 h-4')} <span>CSV</span>
        </button>
        <button id="btn-export-pdf" type="button" title="Generate Audit PDF in Google Drive" aria-label="Audit PDF"
          class="px-3 py-2 rounded-xl border border-slate-200 dark:border-neutral-700 bg-white dark:bg-neutral-950 hover:bg-slate-100 dark:hover:bg-neutral-800 text-xs font-bold inline-flex items-center gap-1.5">
          ${icon('pdf', 'w-4 h-4')} <span>Audit PDF</span>
        </button>
        ${form.status !== 'archived' ? `
          <button id="btn-archive-form" type="button" title="Move Form to Archive" aria-label="Delete form"
            class="px-3 py-2 rounded-xl border border-rose-200 dark:border-rose-900/70 bg-white dark:bg-neutral-950 hover:bg-rose-50 dark:hover:bg-rose-950/40 text-rose-600 dark:text-rose-400 text-xs font-bold inline-flex items-center gap-1.5">
            ${icon('trash', 'w-4 h-4')} <span>Delete</span>
          </button>
        ` : ''}
      </div>
    </div>

    <!-- Archived Form Banner -->
    <div id="form-archived-banner" class="mb-5 p-3.5 rounded-2xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900/70 text-amber-900 dark:text-amber-200 text-xs flex flex-wrap items-center justify-between gap-2.5 ${form.status === 'archived' ? '' : 'hidden'}">
      <div class="flex items-start gap-2">
        ${icon('archive', 'w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400')}
        <span class="leading-relaxed"><strong>Archived Form:</strong> This form is currently in the Archive and hidden from the main list. Restore it to resume editing or collecting responses.</span>
      </div>
      <div class="flex items-center gap-2">
        <a href="#/archive" class="px-3 py-1.5 rounded-xl border border-amber-300 dark:border-amber-800 text-xs font-bold">Back to Archive</a>
        <button type="button" id="btn-banner-restore" class="px-3.5 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold inline-flex items-center gap-1.5">
          ${icon('restore', 'w-3.5 h-3.5')} Restore
        </button>
      </div>
    </div>

    <!-- Closed Form Banner -->
    <div id="form-closed-banner" class="mb-5 p-3.5 rounded-2xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900/70 text-rose-800 dark:text-rose-200 text-xs flex flex-wrap items-center justify-between gap-2.5 ${form.status === 'closed' ? '' : 'hidden'}">
      <div class="flex items-start gap-2">
        ${icon('lock', 'w-4 h-4 shrink-0 mt-0.5 text-rose-600 dark:text-rose-400')}
        <span class="leading-relaxed"><strong>Form Closed:</strong> Caregivers trying to submit new entries or edit existing answers receive a closed notice.</span>
      </div>
      <button type="button" id="btn-banner-reopen" class="px-3.5 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold inline-flex items-center gap-1.5">
        ${icon('unlock', 'w-3.5 h-3.5')} Reopen
      </button>
    </div>

    <!-- Clickable 5-Metric KPI Strip (2-col on mobile, 5-col on sm+ so labels never clip) -->
    <div id="dash-kpi-strip" class="grid grid-cols-2 sm:grid-cols-5 gap-2.5 mb-5 ${dashLayout.showKpis ? '' : 'hidden'}">
      ${[
        ['all', 'Total', initKpis.all, 'text-slate-900 dark:text-white'],
        ['pending', 'Pending', initKpis.pending, 'text-sky-600 dark:text-sky-400'],
        ['completed', 'Completed', initKpis.completed, 'text-emerald-600 dark:text-emerald-400'],
        ['failed', 'Failed', initKpis.failed, 'text-rose-600 dark:text-rose-400'],
        ['alerts', 'Alerts', initKpis.alerts, 'text-amber-600 dark:text-amber-400']
      ].map(([fKey, lbl, val, cls]) => `
        <button type="button" data-kpi-filter="${fKey}" title="Filter table by ${lbl}"
          class="p-3.5 rounded-2xl bg-white dark:bg-neutral-950 border border-slate-200/80 dark:border-neutral-800 hover:border-emerald-500/60 text-center transition-colors cursor-pointer">
          <div data-kpi-val="${fKey}" class="text-lg sm:text-xl font-extrabold leading-none ${cls}">${val}</div>
          <div class="mt-1.5 text-[10px] font-bold uppercase tracking-wide text-slate-400 leading-tight">${lbl}</div>
        </button>
      `).join('')}
    </div>

    <!-- Dynamic Customizable Visualizations Studio -->
    <div id="dash-viz-studio"></div>

    <!-- Sortable Student Matrix -->
    <div class="rounded-2xl bg-white dark:bg-neutral-950 border border-slate-200/80 dark:border-neutral-800 overflow-hidden">
      <div class="p-3.5 sm:p-4 border-b border-slate-200 dark:border-neutral-800 space-y-2.5">
        <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
          <div class="flex flex-wrap items-center gap-2">
            <div class="flex flex-wrap items-center gap-1.5 text-[11px] font-bold" id="status-filter-pills">
              ${[
                ['all', 'All'],
                ['completed', 'Completed'],
                ['pending', 'Pending'],
                ['failed', 'Failed'],
                ['alerts', 'Alerts']
              ].map(([k, lbl]) => `
                <button type="button" data-filter="${k}" class="px-3 py-1.5 rounded-lg ${k === 'all' ? 'bg-emerald-600 text-white' : 'bg-slate-100 dark:bg-neutral-900 text-slate-600 dark:text-neutral-300'}">${lbl}</button>
              `).join('')}
            </div>
            <span id="filtered-row-count" class="text-[11px] font-bold text-slate-400"></span>
          </div>
          <input id="session-search" type="search" placeholder="Search responses..." aria-label="Search responses"
            class="px-3 py-2 rounded-xl border border-slate-200 dark:border-neutral-700 bg-slate-50 dark:bg-black text-xs w-full sm:w-56 focus:outline-none focus:ring-2 focus:ring-emerald-500" />
        </div>

        <!-- Filter by Specific Question Response -->
        <div id="response-filter-bar" class="flex flex-wrap items-center gap-2 pt-1 text-xs">
          <span class="text-[10px] font-extrabold uppercase tracking-wider text-slate-400 shrink-0">Filter by Response:</span>
          <select id="resp-filter-q" aria-label="Filter by question"
            class="px-2.5 py-1.5 rounded-xl border border-slate-200 dark:border-neutral-700 bg-slate-50 dark:bg-black text-xs font-semibold max-w-full sm:max-w-[240px]">
          </select>
          <select id="resp-filter-val" aria-label="Filter by answer" disabled
            class="px-2.5 py-1.5 rounded-xl border border-slate-200 dark:border-neutral-700 bg-slate-50 dark:bg-black text-xs font-semibold disabled:opacity-50 max-w-full sm:max-w-[240px]">
            <option value="">Select answer…</option>
          </select>
          <div id="active-filter-chips" class="flex flex-wrap items-center gap-1.5"></div>
        </div>
      </div>

      <div class="overflow-x-auto">
        <table class="w-full text-left text-xs">
          <thead id="sessions-thead" class="bg-slate-50 dark:bg-neutral-900/80 text-[10px] uppercase text-slate-400 select-none"></thead>
          <tbody id="sessions-tbody" class="divide-y divide-slate-100 dark:divide-neutral-800"></tbody>
        </table>
      </div>
    </div>

    <div id="analytics-chain-wrap" class="mt-4 flex items-start gap-1.5 text-[10px] text-slate-400 font-mono break-all ${chainTipHash ? '' : 'hidden'}" title="${escapeHtml(chainTipHash)}">
      ${icon('shield', 'w-3.5 h-3.5 text-emerald-500 mt-0.5')} <span id="analytics-chain-hash">${escapeHtml(chainTipHash)}</span>
    </div>
  `;

  function getSortLabel(colKey) {
    if (colKey === 'student') return 'Student';
    if (colKey === 'class') return 'Class';
    if (colKey === 'caregiver') return 'Caregiver';
    if (colKey === 'status') return 'Status';
    if (colKey?.startsWith('q:')) {
      const qid = colKey.slice(2);
      const qIdx = questions.findIndex((q) => q.id === qid);
      const q = qById.get(qid);
      return q ? `Q${qIdx + 1}. ${q.shortLabel || q.prompt || ''}` : colKey;
    }
    return '';
  }

  function renderTableHeader() {
    const thead = document.getElementById('sessions-thead');
    if (!thead) return;
    const cols = [
      { key: 'student', label: 'Student', title: 'Sort by Student name' },
      { key: 'class', label: 'Class', title: 'Sort by Class' },
      { key: 'caregiver', label: 'Caregiver', title: 'Sort by Caregiver' },
      { key: 'status', label: 'Status', title: 'Sort by Status' },
      ...questions.map((q, idx) => ({
        key: `q:${q.id}`,
        label: `Q${idx + 1}. ${q.shortLabel || q.prompt || `Q${idx + 1}`}`,
        title: `Sort by ${q.prompt || q.shortLabel || `Q${idx + 1}`}`
      }))
    ];

    thead.innerHTML = `
      <tr>
        ${cols.map((c) => {
          const active = sortCol === c.key && sortDir;
          const ic = active ? (sortDir === 'asc' ? 'sortAsc' : 'sortDesc') : 'sort';
          return `
            <th class="px-4 py-3 font-bold min-w-[110px] align-bottom" aria-sort="${active ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}">
              <button type="button" data-sort-col="${escapeHtml(c.key)}" title="${escapeHtml(c.title)}"
                class="group inline-flex items-center gap-1 text-left hover:text-slate-900 dark:hover:text-white transition-colors ${active ? 'text-emerald-600 dark:text-emerald-400' : ''}">
                <span class="whitespace-normal break-words leading-snug">${escapeHtml(c.label)}</span>
                <span class="${active ? 'opacity-100 text-emerald-500' : 'opacity-45 group-hover:opacity-100'} shrink-0">${icon(ic, 'w-3 h-3')}</span>
              </button>
            </th>
          `;
        }).join('')}
        <th class="px-4 py-3 font-bold text-right align-bottom">Actions</th>
      </tr>
    `;

    thead.querySelectorAll('[data-sort-col]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.getAttribute('data-sort-col');
        if (sortCol !== key) {
          sortCol = key;
          sortDir = 'asc';
        } else if (sortDir === 'asc') {
          sortDir = 'desc';
        } else {
          sortCol = null;
          sortDir = null;
        }
        renderTableHeader();
        renderActiveChips();
        renderRows();
      });
    });
  }

  function getAnswerOptionsForQuestion(qid) {
    const q = qById.get(qid);
    const counts = new Map();
    if (q && Array.isArray(q.options)) {
      q.options.forEach((opt) => {
        const lbl = String(opt.label || opt).trim();
        if (lbl && !counts.has(lbl)) counts.set(lbl, 0);
      });
    } else if (q && q.type === 'acknowledgement') {
      counts.set('Yes - I Acknowledge', 0);
    }
    for (const s of sessions) {
      const ans = getAnswerText(s, qid) || 'Unanswered';
      counts.set(ans, (counts.get(ans) || 0) + 1);
    }
    return [...counts.entries()].map(([val, cnt]) => ({ value: val, count: cnt }));
  }

  function renderResponseFilterControls() {
    const qSel = document.getElementById('resp-filter-q');
    const vSel = document.getElementById('resp-filter-val');
    const bar = document.getElementById('response-filter-bar');
    if (!qSel || !vSel || !bar) return;
    if (!questions.length) {
      bar.classList.add('hidden');
      return;
    }
    bar.classList.remove('hidden');
    if (selectedFilterQid && !qById.has(selectedFilterQid)) selectedFilterQid = '';

    qSel.innerHTML = `<option value="">Choose question…</option>` + questions.map((q, idx) =>
      `<option value="${escapeHtml(q.id)}" ${selectedFilterQid === q.id ? 'selected' : ''}>Q${idx + 1}. ${escapeHtml(q.shortLabel || q.prompt || `Question ${idx + 1}`)}</option>`
    ).join('');

    if (!selectedFilterQid) {
      vSel.disabled = true;
      vSel.innerHTML = `<option value="">Select answer…</option>`;
    } else {
      const opts = getAnswerOptionsForQuestion(selectedFilterQid);
      vSel.disabled = false;
      vSel.innerHTML = `<option value="">Select answer…</option>` + opts.map((o) =>
        `<option value="${escapeHtml(o.value)}">${escapeHtml(o.value)} (${o.count})</option>`
      ).join('');
    }
  }

  function renderActiveChips() {
    const chipsEl = document.getElementById('active-filter-chips');
    if (!chipsEl) return;
    const chips = [];
    responseFilters.forEach((rf, idx) => {
      chips.push(`
        <span class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-300 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 text-[10px] font-bold">
          <span>${escapeHtml(getSortLabel(`q:${rf.qid}`))}: ${escapeHtml(rf.value)}</span>
          <button type="button" data-remove-resp-filter="${idx}" aria-label="Remove response filter" class="hover:text-emerald-950 dark:hover:text-white">${icon('x', 'w-3 h-3')}</button>
        </span>
      `);
    });
    if (chartFilter) {
      let dimLabel = chartFilter.metric;
      if (chartFilter.metric === 'status') dimLabel = 'Status';
      else if (chartFilter.metric === 'alerts') dimLabel = 'Alerts';
      else if (chartFilter.metric === 'class') dimLabel = 'Class';
      else if (chartFilter.metric === 'level') dimLabel = 'Level';
      else if (chartFilter.metric.startsWith('q:')) dimLabel = getSortLabel(chartFilter.metric);
      chips.push(`
        <span class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-300 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 text-[10px] font-bold">
          <span>${escapeHtml(dimLabel)}: ${escapeHtml(chartFilter.value)}</span>
          <button type="button" data-clear-chart-filter aria-label="Clear chart filter" class="hover:text-emerald-950 dark:hover:text-white">${icon('x', 'w-3 h-3')}</button>
        </span>
      `);
    }
    if (sortCol && sortDir) {
      chips.push(`
        <span class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-neutral-900 border border-slate-200 dark:border-neutral-700 text-slate-600 dark:text-neutral-300 text-[10px] font-bold">
          <span>Sort: ${escapeHtml(getSortLabel(sortCol))} (${sortDir === 'asc' ? '↑' : '↓'})</span>
          <button type="button" data-clear-sort aria-label="Clear sort" class="hover:text-slate-950 dark:hover:text-white">${icon('x', 'w-3 h-3')}</button>
        </span>
      `);
    }
    if (responseFilters.length + (chartFilter ? 1 : 0) >= 2) {
      chips.push(`
        <button type="button" data-clear-all-filters class="text-[10px] font-bold text-slate-400 hover:text-rose-500 underline px-1">Clear filters</button>
      `);
    }
    chipsEl.innerHTML = chips.join('');
    chipsEl.querySelectorAll('[data-remove-resp-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.getAttribute('data-remove-resp-filter'));
        responseFilters.splice(idx, 1);
        renderActiveChips();
        renderRows();
      });
    });
    chipsEl.querySelector('[data-clear-all-filters]')?.addEventListener('click', () => {
      responseFilters = [];
      chartFilter = null;
      refreshVizStudio();
      renderActiveChips();
      renderRows();
    });
    chipsEl.querySelector('[data-clear-chart-filter]')?.addEventListener('click', () => {
      chartFilter = null;
      refreshVizStudio();
      renderActiveChips();
      renderRows();
    });
    chipsEl.querySelector('[data-clear-sort]')?.addEventListener('click', () => {
      sortCol = null;
      sortDir = null;
      renderTableHeader();
      renderActiveChips();
      renderRows();
    });
  }

  function refreshVizStudio() {
    const kpiStrip = document.getElementById('dash-kpi-strip');
    if (kpiStrip) kpiStrip.classList.toggle('hidden', !dashLayout.showKpis);

    const custBtn = document.getElementById('btn-customize-dash');
    if (custBtn) {
      custBtn.className = customizeMode
        ? 'px-3 py-2 rounded-xl border border-emerald-500 bg-emerald-600 text-white text-xs font-bold inline-flex items-center gap-1.5 transition-colors'
        : 'px-3 py-2 rounded-xl border border-slate-200 dark:border-neutral-700 bg-white dark:bg-neutral-950 hover:bg-slate-100 dark:hover:bg-neutral-800 text-xs font-bold inline-flex items-center gap-1.5 transition-colors';
    }

    renderVisualizationStudio(document.getElementById('dash-viz-studio'), {
      formId,
      sessions,
      questions,
      layout: dashLayout,
      customizeMode,
      activeFilter: chartFilter,
      onLayoutChange: (nextLayout) => {
        dashLayout = nextLayout;
        refreshVizStudio();
      },
      onFilterToggle: (metric, value) => {
        if (chartFilter && chartFilter.metric === metric && chartFilter.value === value) {
          chartFilter = null;
        } else {
          chartFilter = { metric, value };
        }
        refreshVizStudio();
        renderActiveChips();
        renderRows();
      }
    });
  }

  function compareSessions(a, b) {
    if (!sortCol || !sortDir) return 0;
    const mult = sortDir === 'asc' ? 1 : -1;

    if (sortCol === 'student') {
      return mult * String(a.student_name || '').localeCompare(String(b.student_name || ''), undefined, { numeric: true, sensitivity: 'base' });
    }
    if (sortCol === 'class') {
      return mult * String(a.class_name || '').localeCompare(String(b.class_name || ''), undefined, { numeric: true, sensitivity: 'base' });
    }
    if (sortCol === 'caregiver') {
      return mult * String(a.caregiver_name || '').localeCompare(String(b.caregiver_name || ''), undefined, { numeric: true, sensitivity: 'base' });
    }
    if (sortCol === 'status') {
      const ra = STATUS_RANK[a.status] || 99;
      const rb = STATUS_RANK[b.status] || 99;
      return mult * (ra - rb);
    }
    if (sortCol.startsWith('q:')) {
      const qid = sortCol.slice(2);
      const q = qById.get(qid);
      const va = getAnswerText(a, qid);
      const vb = getAnswerText(b, qid);
      const emptyA = !va || va.toUpperCase() === 'NA';
      const emptyB = !vb || vb.toUpperCase() === 'NA';
      if (emptyA && emptyB) return 0;
      if (emptyA) return 1;
      if (emptyB) return -1;
      if (q?.type === 'number') {
        const na = Number(va);
        const nb = Number(vb);
        if (!Number.isNaN(na) && !Number.isNaN(nb)) return mult * (na - nb);
      }
      return mult * va.localeCompare(vb, undefined, { numeric: true, sensitivity: 'base' });
    }
    return 0;
  }

  function renderRows() {
    const tbody = document.getElementById('sessions-tbody');
    const filtered = sessions.filter((s) => {
      if (statusFilter === 'alerts' && !s.has_alert_flag) return false;
      else if (statusFilter === 'pending' && !['queued', 'sent', 'delivered', 'read', 'in_progress', 'awaiting_confirmation'].includes(s.status)) return false;
      else if (statusFilter === 'completed' && !['completed', 'declined'].includes(s.status)) return false;
      else if (statusFilter === 'failed' && s.status !== 'failed') return false;

      if (responseFilters.length) {
        for (const rf of responseFilters) {
          const ans = getAnswerText(s, rf.qid) || 'Unanswered';
          if (ans.toLowerCase() !== String(rf.value).toLowerCase()) return false;
        }
      }

      if (chartFilter) {
        const { metric, value } = chartFilter;
        if (metric === 'status' && normalizeStatusGroup(s.status) !== value) return false;
        if (metric === 'alerts' && (s.has_alert_flag ? 'Flagged' : 'Clear') !== value) return false;
        if (metric === 'class' && (s.class_name || 'Unassigned') !== value) return false;
        if (metric === 'level' && deriveStudentLevel({ grade: s.grade, class_name: s.class_name }) !== value) return false;
        if (metric.startsWith('q:')) {
          const ans = getAnswerText(s, metric.slice(2)) || 'Unanswered';
          if (ans !== value) return false;
        }
      }

      if (searchQuery) {
        const ansText = Object.values(s.answers || {})
          .map((a) => (a && typeof a === 'object' ? (a.label || a.value || '') : String(a || '')))
          .join(' ');
        const hay = `${s.student_name} ${s.class_name} ${s.caregiver_name} ${s.caregiver_phone} ${ansText}`.toLowerCase();
        if (!hay.includes(searchQuery)) return false;
      }
      return true;
    });

    if (sortCol && sortDir) {
      filtered.sort(compareSessions);
    }

    const countEl = document.getElementById('filtered-row-count');
    if (countEl) {
      const hasAnyFilter = statusFilter !== 'all' || Boolean(searchQuery) || Boolean(chartFilter) || responseFilters.length > 0;
      countEl.textContent = hasAnyFilter ? `Showing ${filtered.length} of ${sessions.length}` : `${sessions.length} total`;
    }

    if (!filtered.length) {
      tbody.innerHTML = `<tr><td colspan="${totalCols}" class="px-4 py-8 text-center text-slate-400">No matching responses.</td></tr>`;
      return;
    }

    tbody.innerHTML = filtered.map((s) => {
      const fallbackUrl = `${window.location.origin}${window.location.pathname}#/respond/${encodeURIComponent(s.fallback_token)}`;
      const qCells = questions.map((q) => {
        const raw = s.answers?.[q.id];
        if (raw === undefined || raw === null || raw === '') {
          return `<td class="px-4 py-3 text-slate-300 dark:text-neutral-700 align-top">—</td>`;
        }
        const isSkipped = (typeof raw === 'object' && raw.skipped === true);
        const label = typeof raw === 'object' ? String(raw.label || raw.value || '') : String(raw);
        const fileUrl = typeof raw === 'object' ? (raw.driveFileUrl || '') : '';
        const lower = label.toLowerCase();
        if (isSkipped || lower.trim() === 'na' || lower.trim() === 'n/a') {
          return `<td class="px-4 py-3 align-top"><span title="Not applicable based on previous answers" class="inline-flex px-2 py-0.5 rounded-md bg-slate-100 dark:bg-neutral-900 text-slate-400 dark:text-neutral-500 text-[11px] font-semibold italic">NA</span></td>`;
        }
        const isFlagged =
          (Array.isArray(q.flagOnValues) && q.flagOnValues.some((fv) => lower.includes(String(fv).toLowerCase()))) ||
          (q.flagIfNonEmpty && label.trim() && !['none', 'no', 'nil', 'na', 'n/a'].includes(lower.trim()));

        if (fileUrl) {
          return `<td class="px-4 py-3 align-top">
            <a href="${escapeHtml(fileUrl)}" target="_blank" rel="noopener" class="inline-flex items-center gap-1 text-teal-600 dark:text-teal-400 font-semibold hover:underline break-all">
              ${icon('clip', 'w-3.5 h-3.5')} <span>${escapeHtml(label || 'File')}</span>
            </a>
          </td>`;
        }
        if (q.type === 'consent' || q.type === 'acknowledgement') {
          const declined = lower.includes('no') || lower.includes('decline');
          const cls = declined
            ? 'bg-rose-100 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300'
            : 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300';
          return `<td class="px-4 py-3 align-top"><span class="inline-flex px-2 py-0.5 rounded-md font-bold text-[11px] whitespace-normal ${cls}">${escapeHtml(label)}</span></td>`;
        }
        if (isFlagged) {
          return `<td class="px-4 py-3 align-top min-w-[140px]">
            <span class="inline-flex items-start gap-1 px-2 py-1 rounded-md bg-amber-100 dark:bg-amber-900/50 text-amber-800 dark:text-amber-200 font-bold text-[11px] whitespace-normal break-words">
              <span class="mt-0.5">${icon('alert', 'w-3 h-3')}</span> <span>${escapeHtml(label)}</span>
            </span>
          </td>`;
        }
        return `<td class="px-4 py-3 align-top min-w-[140px] max-w-[280px] whitespace-normal break-words font-medium leading-snug">${escapeHtml(label)}</td>`;
      }).join('');

      const rowHighlight = recentlyUpdatedIds.has(s.id)
        ? 'bg-emerald-50/70 dark:bg-emerald-950/35 transition-colors duration-700'
        : 'hover:bg-slate-50/70 dark:hover:bg-neutral-900/60 transition-colors duration-700';

      return `
        <tr class="${rowHighlight}">
          <td class="px-4 py-3 align-top">
            <div class="font-bold break-words">${escapeHtml(s.student_name)}</div>
          </td>
          <td class="px-4 py-3 align-top">
            <span class="inline-flex px-2 py-0.5 rounded-md bg-slate-100 dark:bg-neutral-900 text-slate-600 dark:text-neutral-300 text-[11px] font-bold">${escapeHtml(s.class_name)}</span>
          </td>
          <td class="px-4 py-3 align-top">
            <div class="font-semibold break-words">${escapeHtml(s.caregiver_name)}</div>
            <div class="text-[11px] font-mono text-slate-400">${escapeHtml(s.caregiver_phone)}</div>
          </td>
          <td class="px-4 py-3 align-top">
            <div class="flex items-center gap-1">
              ${statusBadge(s.status === 'declined' ? 'completed' : s.status)}
              ${s.has_alert_flag ? `<span title="${escapeHtml(s.alert_summary)}" class="text-amber-500">${icon('alert', 'w-3.5 h-3.5')}</span>` : ''}
            </div>
            ${s.status === 'failed' && s.error_message ? `<div class="mt-1 text-[11px] text-rose-500 max-w-[220px] whitespace-normal break-words">${escapeHtml(s.error_message)}</div>` : ''}
          </td>
          ${qCells}
          <td class="px-4 py-3 text-right align-top">
            <div class="inline-flex items-center gap-1">
              ${s.status === 'failed' ? `
                <button type="button" data-retry-sess="${escapeHtml(s.id)}" data-retry-name="${escapeHtml(s.student_name)}" title="Retry Failed Attempt" aria-label="Retry Failed Attempt"
                  class="p-1.5 rounded-lg bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-800 text-rose-600 dark:text-rose-400 hover:bg-rose-100 dark:hover:bg-rose-900/60">
                  ${icon('sync', 'w-3.5 h-3.5')}
                </button>
              ` : ''}
              <button type="button" data-view-sess="${escapeHtml(s.id)}" title="View Answers & Audit" aria-label="View Details"
                class="p-1.5 rounded-lg border border-slate-200 dark:border-neutral-700 text-slate-600 dark:text-neutral-300 hover:bg-slate-100 dark:hover:bg-neutral-800">
                ${icon('eye', 'w-3.5 h-3.5')}
              </button>
              <button type="button" data-copy-fb="${escapeHtml(fallbackUrl)}" title="Copy Fallback Web Link" aria-label="Copy Web Link"
                class="p-1.5 rounded-lg bg-slate-100 dark:bg-neutral-900 text-slate-600 dark:text-neutral-300 hover:bg-emerald-100 dark:hover:bg-emerald-900/50 hover:text-emerald-700">
                ${icon('link', 'w-3.5 h-3.5')}
              </button>
            </div>
          </td>
        </tr>
      `;
    }).join('');

    tbody.querySelectorAll('[data-retry-sess]').forEach((b) => {
      b.addEventListener('click', async () => {
        const sid = b.getAttribute('data-retry-sess');
        const stuName = b.getAttribute('data-retry-name') || 'this recipient';
        const ok = await customConfirm('Retry Failed Delivery', `Re-queue and retry WhatsApp delivery for ${stuName}?`, 'Retry Now');
        if (!ok) return;
        b.disabled = true;
        const r = await apiRequest(`/api/forms/${encodeURIComponent(formId)}/retry-failed`, {
          method: 'POST',
          body: { session_id: sid }
        });
        if (r.ok) {
          LiveSync.emit('forms', { formId });
          const failedAgain = r.drainResult?.failed || 0;
          if (failedAgain > 0) {
            showToast(`Retry attempted for ${stuName} — delivery failed again (check row error).`, 'warning', 4500);
          } else {
            showToast(`Retried delivery for ${stuName}.`, 'success');
          }
          await silentRefreshAnalytics({ force: true });
        } else {
          b.disabled = false;
          showToast(r.error || 'Retry failed', 'error');
        }
      });
    });

    tbody.querySelectorAll('[data-copy-fb]').forEach((b) => {
      b.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(b.getAttribute('data-copy-fb')); showToast('Web link copied.', 'success'); }
        catch { await customAlert('Fallback Link', b.getAttribute('data-copy-fb')); }
      });
    });

    tbody.querySelectorAll('[data-view-sess]').forEach((b) => {
      b.addEventListener('click', () => {
        const sess = sessions.find((x) => x.id === b.getAttribute('data-view-sess'));
        if (!sess) return;
        const ansRows = (form.questions || []).map((q, i) => {
          const a = sess.answers?.[q.id];
          const isSkipped = typeof a === 'object' && a?.skipped === true;
          const val = typeof a === 'object' ? (a.label || a.value || '') : (a ?? '—');
          return `<div class="py-2.5 border-b border-slate-100 dark:border-neutral-800 last:border-0">
            <div class="text-[11px] font-bold text-slate-400 break-words">Q${i + 1}. ${escapeHtml(q.shortLabel || q.prompt)}</div>
            <div class="mt-0.5 text-sm break-words ${isSkipped ? 'text-slate-400 italic font-medium' : 'font-semibold'}">${escapeHtml(isSkipped ? 'NA (skipped)' : val)}</div>
            ${a?.driveFileUrl ? `<a href="${escapeHtml(a.driveFileUrl)}" target="_blank" class="text-xs text-emerald-600 underline">View File ↗</a>` : ''}
          </div>`;
        }).join('');
        openCustomModal({
          title: `${sess.student_name} (${sess.class_name})`,
          bodyHtml: `
            <div class="space-y-3 text-xs">
              <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5 p-3 rounded-xl bg-slate-50 dark:bg-neutral-900/80">
                <div><span class="text-slate-400">Caregiver</span><div class="font-bold break-words">${escapeHtml(sess.caregiver_name)}</div></div>
                <div><span class="text-slate-400">Phone</span><div class="font-mono font-bold">${escapeHtml(sess.caregiver_phone)}</div></div>
                <div><span class="text-slate-400">Status</span><div class="mt-0.5">${statusBadge(sess.status)}</div></div>
                <div><span class="text-slate-400">Confirmed</span><div class="font-bold">${formatDateTime(sess.confirmed_at)}</div></div>
              </div>
              <div>${ansRows || '<p class="text-slate-400">No answers yet.</p>'}</div>
            </div>
          `
        });
      });
    });
  }

  function renderRetryButtonSlot() {
    const slot = document.getElementById('retry-btn-slot');
    if (!slot) return;
    if (funnel.failed > 0 && form.status !== 'closed') {
      slot.innerHTML = `
        <button id="btn-retry-failed" type="button" title="Retry ${funnel.failed} Failed Attempt(s)" aria-label="Retry Failed"
          class="px-3 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold inline-flex items-center gap-1.5">
          ${icon('sync', 'w-4 h-4')} <span>Retry (${funnel.failed})</span>
        </button>
      `;
      slot.querySelector('#btn-retry-failed')?.addEventListener('click', async () => {
        const ok = await customConfirm(
          'Retry All Failed Attempts',
          `Re-queue and retry WhatsApp delivery for all ${funnel.failed} failed recipient(s) on "${form.title}"?`,
          `Retry ${funnel.failed} Failed`
        );
        if (!ok) return;
        const btn = slot.querySelector('#btn-retry-failed');
        btn.disabled = true;
        const r = await apiRequest(`/api/forms/${encodeURIComponent(formId)}/retry-failed`, { method: 'POST', body: {} });
        if (r.ok) {
          LiveSync.emit('forms', { formId });
          const sentNow = r.drainResult?.sent || 0;
          const failedAgain = r.drainResult?.failed || 0;
          if (failedAgain > 0 && sentNow === 0) {
            showToast(`Retried ${r.retriedCount} session(s) — ${failedAgain} failed again.`, 'warning', 5000);
          } else if (failedAgain > 0) {
            showToast(`Retried ${r.retriedCount}: ${sentNow} sent, ${failedAgain} failed again.`, 'warning', 5000);
          } else {
            showToast(`Retried ${r.retriedCount} failed session(s) cleanly.`, 'success', 4000);
          }
          await silentRefreshAnalytics({ force: true });
        } else {
          btn.disabled = false;
          showToast(r.error || 'Retry failed', 'error');
        }
      });
    } else {
      slot.innerHTML = '';
    }
  }

  async function toggleFormOpenClosed() {
    const closing = form.status !== 'closed';
    const ok = await customConfirm(
      closing ? 'Close Consent Form?' : 'Reopen Consent Form?',
      closing
        ? `Close "${form.title}"?\n\nCaregivers will no longer be able to submit new responses or edit existing answers via WhatsApp or web link until you reopen it.`
        : `Reopen "${form.title}" so caregivers can submit responses and edits again?`,
      closing ? 'Close Form' : 'Reopen Form',
      closing
    );
    if (!ok) return;
    const r = await apiRequest(`/api/forms/${encodeURIComponent(formId)}/status`, {
      method: 'POST',
      body: { status: closing ? 'closed' : 'active' }
    });
    if (r.ok) {
      LiveSync.emit('forms', { formId });
      const extra = r.clearedPastDeadline ? ' Past auto-close deadline was cleared.' : '';
      showToast(closing ? 'Form closed — new entries & edits are now blocked.' : `Form reopened — now accepting responses.${extra}`, closing ? 'warning' : 'success', 4000);
      await silentRefreshAnalytics({ force: true });
    } else {
      showToast(r.error || 'Could not update form status', 'error');
    }
  }

  function renderStatusControls() {
    const isClosed = form.status === 'closed';
    const isArchived = form.status === 'archived';
    const badgeEl = document.getElementById('analytics-status-badge');
    if (badgeEl) badgeEl.innerHTML = statusBadge(form.status);

    const bannerEl = document.getElementById('form-closed-banner');
    if (bannerEl) bannerEl.classList.toggle('hidden', !isClosed);

    const archBannerEl = document.getElementById('form-archived-banner');
    if (archBannerEl) archBannerEl.classList.toggle('hidden', !isArchived);

    const dlEl = document.getElementById('analytics-deadline-text');
    if (dlEl) {
      if (form.deadline_at) {
        dlEl.classList.remove('hidden');
        dlEl.innerHTML = `${icon('clock', 'w-3.5 h-3.5')} ${isClosed ? 'Closed' : 'Auto-closes'}: ${escapeHtml(formatDateTime(Number(form.deadline_at)))}`;
      } else {
        dlEl.classList.add('hidden');
      }
    }

    const sendBtn = document.getElementById('btn-send-more');
    if (sendBtn) {
      sendBtn.disabled = isClosed || isArchived;
      sendBtn.title = isArchived ? 'Restore form to send' : (isClosed ? 'Reopen form to send' : '1-Click Send');
    }
    const remindBtn = document.getElementById('btn-remind-non');
    if (remindBtn) {
      remindBtn.disabled = isClosed || isArchived;
      remindBtn.title = isArchived ? 'Restore form to remind' : (isClosed ? 'Reopen form to remind' : 'Remind Non-Responders');
    }

    const slot = document.getElementById('status-toggle-slot');
    if (slot) {
      if (form.status === 'draft' || isArchived) {
        slot.innerHTML = '';
      } else {
        slot.innerHTML = `
          <button id="btn-toggle-form-status" type="button" title="${isClosed ? 'Reopen Form' : 'Close Form'}" aria-label="${isClosed ? 'Reopen Form' : 'Close Form'}"
            class="px-3 py-2 rounded-xl border text-xs font-bold inline-flex items-center gap-1.5 transition-colors ${isClosed ? 'border-emerald-500 bg-emerald-600 hover:bg-emerald-700 text-white' : 'border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 hover:bg-rose-100 dark:hover:bg-rose-950/70'}">
            ${icon(isClosed ? 'unlock' : 'lock', 'w-4 h-4')} <span>${isClosed ? 'Reopen' : 'Close'}</span>
          </button>
        `;
        slot.querySelector('#btn-toggle-form-status')?.addEventListener('click', toggleFormOpenClosed);
      }
    }
  }

  function patchKpiNumbers() {
    const m = getKpiMetrics();
    for (const [k, val] of Object.entries(m)) {
      const el = document.querySelector(`[data-kpi-val="${k}"]`);
      if (el && el.textContent !== String(val)) {
        el.textContent = String(val);
      }
    }
  }

  async function silentRefreshAnalytics({ force = false } = {}) {
    if (syncInFlight || AppState.activeView !== 'form-detail' || AppState.activeFormId !== formId) return;
    syncInFlight = true;
    try {
      const next = await apiRequest(`/api/forms/${encodeURIComponent(formId)}/dashboard`);
      if (!next.ok || AppState.activeView !== 'form-detail' || AppState.activeFormId !== formId) return;
      if (next.defaultShareMessage) defaultShareMessage = next.defaultShareMessage;
      const nextFp = buildAnalyticsFingerprint(next);
      if (!force && nextFp === lastFingerprint) return;

      const prevQKey = questions.map((q) => `${q.id}:${q.shortLabel}`).join('|');
      const nextSessions = next.sessions || [];
      const changedIds = new Set();
      const nextStamps = new Map();
      for (const s of nextSessions) {
        const st = `${s.status}|${s.updated_at}|${JSON.stringify(s.answers || {})}`;
        nextStamps.set(s.id, st);
        if (lastSessionStamps.get(s.id) !== st) changedIds.add(s.id);
      }

      lastFingerprint = nextFp;
      lastSessionStamps = nextStamps;
      recentlyUpdatedIds = changedIds;
      form = next.form;
      funnel = next.funnel;
      sessions = nextSessions;
      chainTipHash = next.chainTipHash || '';
      questions = Array.isArray(form.questions) ? form.questions : [];
      qById = new Map(questions.map((q) => [q.id, q]));
      totalCols = 5 + questions.length;

      patchKpiNumbers();
      renderStatusControls();
      renderRetryButtonSlot();
      if (questions.map((q) => `${q.id}:${q.shortLabel}`).join('|') !== prevQKey) {
        renderTableHeader();
      }
      renderResponseFilterControls();
      refreshVizStudio();
      renderRows();

      const chainWrap = document.getElementById('analytics-chain-wrap');
      const chainEl = document.getElementById('analytics-chain-hash');
      if (chainWrap && chainEl) {
        chainWrap.classList.toggle('hidden', !chainTipHash);
        chainWrap.title = chainTipHash;
        chainEl.textContent = chainTipHash;
      }

      if (changedIds.size > 0) {
        setTimeout(() => {
          recentlyUpdatedIds = new Set();
          if (AppState.activeView === 'form-detail' && AppState.activeFormId === formId) {
            renderRows();
          }
        }, 2200);
      }
    } finally {
      syncInFlight = false;
    }
  }

  renderStatusControls();
  renderRetryButtonSlot();
  renderTableHeader();
  renderResponseFilterControls();
  renderActiveChips();
  refreshVizStudio();
  renderRows();
  AppState.silentRefresh = silentRefreshAnalytics;

  document.getElementById('resp-filter-q')?.addEventListener('change', (e) => {
    selectedFilterQid = e.target.value || '';
    renderResponseFilterControls();
  });

  document.getElementById('resp-filter-val')?.addEventListener('change', (e) => {
    const val = e.target.value;
    if (!selectedFilterQid || !val) return;
    const existingIdx = responseFilters.findIndex((rf) => rf.qid === selectedFilterQid);
    if (existingIdx >= 0) responseFilters[existingIdx] = { qid: selectedFilterQid, value: val };
    else responseFilters.push({ qid: selectedFilterQid, value: val });
    e.target.value = '';
    renderActiveChips();
    renderRows();
  });

  document.getElementById('btn-banner-reopen')?.addEventListener('click', toggleFormOpenClosed);

  document.getElementById('btn-archive-form')?.addEventListener('click', async () => {
    const ok = await customConfirm(
      'Move Form to Archive?',
      `Move "${form.title}" to the Archive?\n\nIt will be hidden from the main list and closed to caregivers, while keeping all collected responses safe. You can restore it anytime from the Archive menu.`,
      'Move to Archive',
      true
    );
    if (!ok) return;
    const r = await apiRequest(`/api/forms/${encodeURIComponent(formId)}/archive`, { method: 'POST' });
    if (r.ok) {
      LiveSync.emit('forms', { formId });
      showToast('Moved to Archive.', 'info', 3500);
      window.location.hash = '#/archive';
    } else {
      showToast(r.error || 'Could not archive form', 'error');
    }
  });

  document.getElementById('btn-banner-restore')?.addEventListener('click', async () => {
    const r = await apiRequest(`/api/forms/${encodeURIComponent(formId)}/restore`, { method: 'POST' });
    if (r.ok) {
      LiveSync.emit('forms', { formId });
      showToast(`Form restored (${r.status}).`, 'success');
      await silentRefreshAnalytics({ force: true });
    } else {
      showToast(r.error || 'Could not restore form', 'error');
    }
  });

  document.getElementById('btn-customize-dash')?.addEventListener('click', () => {
    customizeMode = !customizeMode;
    refreshVizStudio();
  });

  function applyStatusFilter(nextFilter) {
    statusFilter = nextFilter;
    document.querySelectorAll('#status-filter-pills button').forEach((b) => {
      b.className = b.getAttribute('data-filter') === statusFilter
        ? 'px-3 py-1.5 rounded-lg bg-emerald-600 text-white'
        : 'px-3 py-1.5 rounded-lg bg-slate-100 dark:bg-neutral-900 text-slate-600 dark:text-neutral-300';
    });
    renderRows();
  }

  document.querySelectorAll('[data-kpi-filter]').forEach((kpiBtn) => {
    kpiBtn.addEventListener('click', () => applyStatusFilter(kpiBtn.getAttribute('data-kpi-filter')));
  });

  document.getElementById('status-filter-pills')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-filter]');
    if (!btn) return;
    applyStatusFilter(btn.getAttribute('data-filter'));
  });

  document.getElementById('session-search')?.addEventListener('input', (e) => {
    searchQuery = e.target.value.trim().toLowerCase();
    renderRows();
  });

  document.getElementById('btn-send-more')?.addEventListener('click', () => openSendFormModal(formId, () => silentRefreshAnalytics({ force: true })));

  document.getElementById('btn-remind-non')?.addEventListener('click', async () => {
    const promptMsg = form.dispatch_mode === 'caregiver_link'
      ? 'Send a free interactive reminder to pending caregivers with an open 24h chat window? (For others, re-share the free WA Link.)'
      : 'Send a WhatsApp reminder to caregivers who have not finished yet?';
    const ok = await customConfirm('Remind Non-Responders', promptMsg, 'Remind');
    if (!ok) return;
    const r = await apiRequest(`/api/forms/${encodeURIComponent(formId)}/remind`, { method: 'POST' });
    if (r.ok) {
      if (r.remindedCount > 0) {
        const extra = r.skippedOutOfWindow ? ` (${r.skippedOutOfWindow} outside 24h window — re-share free WA Link)` : '';
        showToast(`Queued ${r.remindedCount} free reminder(s)${extra}.`, 'success', 4500);
      } else if (r.skippedOutOfWindow > 0 && r.caregiverStartLink) {
        openShareWaLinkModal({
          formId: form.id,
          title: form.title,
          shortCode: form.short_code,
          senderLabel: form.sender_label,
          deadlineAt: form.deadline_at,
          caregiverStartLink: r.caregiverStartLink,
          savedMessage: form.share_message || '',
          defaultTemplate: defaultShareMessage,
          onMessageSaved: (m) => { form.share_message = m; },
          summaryNote: `${r.skippedOutOfWindow} pending caregiver(s) are outside the 24h chat window — re-share the free WA Link below ($0 fee).`
        });
      } else {
        showToast('No eligible non-responders to remind right now.', 'info');
      }
    } else {
      showToast(r.error || 'Reminder failed', 'error');
    }
  });

  document.getElementById('btn-export-csv')?.addEventListener('click', async () => {
    const url = getExportCsvUrl(formId);
    const token = getStoredToken();
    const resp = await fetch(url, { credentials: 'include', headers: token ? { Authorization: `Bearer ${token}` } : {} });
    if (!resp.ok) { showToast('CSV export failed', 'error'); return; }
    const blob = await resp.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `consent_${form.short_code}.csv`;
    a.click();
    showToast('CSV downloaded.', 'success');
  });

  document.getElementById('btn-export-pdf')?.addEventListener('click', async () => {
    const btn = document.getElementById('btn-export-pdf');
    btn.disabled = true;
    const r = await apiRequest(`/api/forms/${encodeURIComponent(formId)}/export-pdf`, { method: 'POST' });
    btn.disabled = false;
    if (r.ok && r.fileUrl) {
      await customAlert('Audit PDF Saved', `${r.fileName}\nSHA-256: ${r.pdfSha256}\n\n${r.fileUrl}`, 'success');
    } else {
      await customAlert('PDF Export Failed', r.error || 'Initialize Drive in Settings first.', 'error');
    }
  });

  document.getElementById('btn-copy-wa-link')?.addEventListener('click', () => {
    openShareWaLinkModal({
      formId: form.id,
      title: form.title,
      shortCode: form.short_code,
      senderLabel: form.sender_label,
      deadlineAt: form.deadline_at,
      caregiverStartLink,
      savedMessage: form.share_message || '',
      defaultTemplate: defaultShareMessage,
      onMessageSaved: (m) => { form.share_message = m; }
    });
  });
}

// =========================================================
// SEPARATE ARCHIVE VIEW (#/archive) — Restore & Admin-Only Permanent Delete
// =========================================================

export async function renderArchiveView(container) {
  const isAdmin = AppState.user?.role === 'admin';
  let archivedForms = [];
  let archivePasswordSet = false;
  let searchQuery = '';

  container.innerHTML = `
    <div class="mb-5 flex flex-wrap items-center justify-between gap-2.5">
      <div class="flex items-center gap-2.5">
        <h1 class="text-lg sm:text-xl font-extrabold tracking-tight">Archive</h1>
        <span id="archive-count-pill" class="px-2.5 py-0.5 rounded-full bg-slate-100 dark:bg-neutral-900 text-xs font-bold text-slate-600 dark:text-neutral-300">0</span>
      </div>
      <a href="#/dashboard" class="px-3.5 py-2 rounded-xl border border-slate-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 hover:bg-slate-50 dark:hover:bg-neutral-800 text-xs font-bold inline-flex items-center gap-1.5">
        ${icon('back', 'w-4 h-4')} <span>Back to Forms</span>
      </a>
    </div>

    <div class="mb-5 p-3.5 sm:p-4 rounded-2xl bg-slate-100/80 dark:bg-neutral-950 border border-slate-200/80 dark:border-neutral-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
      <div class="flex items-start gap-2.5 text-slate-600 dark:text-neutral-300">
        <span class="mt-0.5 text-amber-500 shrink-0">${icon('archive', 'w-4 h-4')}</span>
        <span class="leading-relaxed">
          Deleted forms are stored safely here and can be <strong>restored</strong> anytime.${isAdmin ? ' Enter the <strong>System Admin Password</strong> to permanently delete a form from the Archive.' : ' Only a System Admin can permanently delete archived forms.'}
        </span>
      </div>
      <div class="relative sm:w-60 shrink-0">
        <span class="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400">${icon('search', 'w-3.5 h-3.5')}</span>
        <input id="archive-search" type="search" placeholder="Search archive..." aria-label="Search archived forms"
          class="w-full pl-8 pr-3 py-2 rounded-xl border border-slate-200 dark:border-neutral-700 bg-white dark:bg-black text-xs focus:outline-none focus:ring-2 focus:ring-emerald-500" />
      </div>
    </div>

    <div id="archive-list" class="space-y-3">
      <div class="p-8 text-center text-xs text-slate-400">Loading...</div>
    </div>
  `;

  function openPermanentDeleteModal(formObj) {
    if (!isAdmin) return;
    if (!archivePasswordSet) {
      openCustomModal({
        id: 'sysAdminPwNeededModal',
        title: 'Set System Admin Password First',
        maxWidth: 'max-w-md',
        bodyHtml: `
          <div class="space-y-3 text-xs text-slate-600 dark:text-neutral-300 leading-relaxed">
            <div class="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-200 flex items-start gap-2">
              <span class="mt-0.5 shrink-0">${icon('shield', 'w-4 h-4')}</span>
              <span>Permanently deleting an archived form requires the <strong>System Admin Password</strong>.</span>
            </div>
            <p>Set this password once under <strong>Settings → System Admin Password</strong>, then return here to delete permanently.</p>
          </div>
        `,
        footerHtml: `
          <button type="button" data-close-modal class="px-3.5 py-2 rounded-xl border border-slate-300 dark:border-neutral-700 text-xs font-semibold">Cancel</button>
          <a href="#/settings" data-close-modal class="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold inline-flex items-center gap-1.5">
            ${icon('shield', 'w-3.5 h-3.5')} Go to Settings
          </a>
        `
      });
      return;
    }

    openCustomModal({
      id: 'permanentDeleteModal',
      title: 'Permanently Delete Form?',
      maxWidth: 'max-w-md',
      bodyHtml: `
        <div class="space-y-3.5 text-xs">
          <div class="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-200 space-y-1">
            <div class="font-extrabold flex items-center gap-1.5">${icon('alert', 'w-4 h-4')} This cannot be undone</div>
            <p class="leading-relaxed">Permanently deleting <strong>"${escapeHtml(formObj.title)}"</strong> (${escapeHtml(formObj.short_code)}) will erase the form and all ${Number(formObj.stats?.total || 0)} caregiver response record(s) from the platform.</p>
          </div>
          <div>
            <label for="perm-del-pw" class="block text-[10px] font-extrabold uppercase tracking-wider text-slate-400 mb-1.5">System Admin Password *</label>
            <input id="perm-del-pw" type="password" autocomplete="off" placeholder="Enter System Admin Password"
              class="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 dark:border-neutral-700 bg-slate-50 dark:bg-black text-xs focus:outline-none focus:ring-2 focus:ring-rose-500" />
          </div>
          <div id="perm-del-err" class="hidden p-2.5 rounded-xl bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-[11px] font-bold"></div>
        </div>
      `,
      footerHtml: `
        <button type="button" data-close-modal class="px-3.5 py-2 rounded-xl border border-slate-300 dark:border-neutral-700 text-xs font-semibold">Cancel</button>
        <button type="button" id="btn-confirm-perm-del" class="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold inline-flex items-center gap-1.5">
          ${icon('trash', 'w-3.5 h-3.5')} Delete Permanently
        </button>
      `,
      onMount: (overlay, close) => {
        const pwInput = overlay.querySelector('#perm-del-pw');
        const errEl = overlay.querySelector('#perm-del-err');
        const btn = overlay.querySelector('#btn-confirm-perm-del');
        setTimeout(() => pwInput?.focus(), 30);

        async function runDelete() {
          const password = pwInput?.value || '';
          if (!password) {
            errEl.textContent = 'Please enter the System Admin Password.';
            errEl.classList.remove('hidden');
            return;
          }
          errEl.classList.add('hidden');
          btn.disabled = true;
          btn.textContent = 'Deleting...';
          const r = await apiRequest(`/api/forms/${encodeURIComponent(formObj.id)}/permanent-delete`, {
            method: 'POST',
            body: { password }
          });
          if (r.ok) {
            close();
            LiveSync.emit('forms', { formId: formObj.id });
            showToast(`"${formObj.title}" permanently deleted.`, 'warning', 4000);
            await loadArchived();
          } else {
            btn.disabled = false;
            btn.innerHTML = `${icon('trash', 'w-3.5 h-3.5')} Delete Permanently`;
            errEl.textContent = r.error || 'Could not delete form.';
            errEl.classList.remove('hidden');
          }
        }

        btn?.addEventListener('click', runDelete);
        pwInput?.addEventListener('keydown', (e) => { if (e.key === 'Enter') runDelete(); });
      }
    });
  }

  function paintArchived() {
    const countEl = document.getElementById('archive-count-pill');
    if (countEl) countEl.textContent = String(archivedForms.length);

    const listEl = document.getElementById('archive-list');
    if (!listEl) return;

    const q = searchQuery.trim().toLowerCase();
    const filtered = archivedForms.filter((f) => {
      if (!q) return true;
      return `${f.title} ${f.short_code} ${f.sender_label} ${f.archived_by || ''}`.toLowerCase().includes(q);
    });

    if (!filtered.length) {
      listEl.innerHTML = `
        <div class="p-10 rounded-2xl bg-white dark:bg-neutral-950 border border-dashed border-slate-300 dark:border-neutral-700 text-center space-y-2.5">
          <div class="w-12 h-12 mx-auto rounded-2xl bg-slate-100 dark:bg-neutral-900 text-slate-400 flex items-center justify-center">${icon('archive', 'w-6 h-6')}</div>
          <div class="text-sm font-bold text-slate-600 dark:text-neutral-300">${archivedForms.length ? 'No matching archived forms' : 'Archive is empty'}</div>
          <div class="text-xs text-slate-400">${archivedForms.length ? 'Try a different search keyword.' : 'Deleted forms will appear here so you can restore them anytime.'}</div>
        </div>
      `;
      return;
    }

    listEl.innerHTML = filtered.map((f) => {
      const s = f.stats || {};
      const total = Number(s.total || 0);
      const done = Number(s.completed || 0) + Number(s.declined || 0);
      const viewFileUrl = getPublicViewUrl(f);
      const archivedStr = formatDateTime(Number(f.archived_at || f.updated_at));
      const prevLabel = f.prev_status === 'active' ? 'Open' : (f.prev_status === 'draft' ? 'Draft' : 'Closed');

      return `
        <div class="p-4 sm:p-5 rounded-2xl bg-white dark:bg-neutral-950 border border-slate-200/80 dark:border-neutral-800">
          <div class="flex flex-col md:flex-row md:items-center justify-between gap-4">
            <div class="min-w-0 flex-1 space-y-2">
              <div class="flex flex-wrap items-center gap-2">
                <a href="#/forms/${encodeURIComponent(f.id)}" class="text-sm sm:text-base font-extrabold hover:text-emerald-600 dark:hover:text-emerald-400 leading-snug break-words">${escapeHtml(f.title)}</a>
                ${statusBadge('archived')}
                <span class="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-neutral-900 text-slate-500 dark:text-neutral-400 text-[10px] font-bold">Was ${prevLabel}</span>
              </div>

              <div class="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-slate-500 dark:text-neutral-400">
                <span class="font-medium break-words">${escapeHtml(f.sender_label)}</span>
                <span class="text-slate-300 dark:text-neutral-700">·</span>
                <span>${(f.questions || []).length} Questions</span>
                <span class="text-slate-300 dark:text-neutral-700">·</span>
                <span class="font-mono text-[11px]">${escapeHtml(f.short_code)}</span>
                <span class="text-slate-300 dark:text-neutral-700">·</span>
                <span>${done}/${total} responses</span>
              </div>

              <div class="flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
                <span>Archived ${escapeHtml(archivedStr)}${f.archived_by ? ' by ' + escapeHtml(f.archived_by) : ''}</span>
                ${viewFileUrl ? `
                  <a href="${escapeHtml(viewFileUrl)}" target="_blank" rel="noopener"
                    class="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-teal-50 dark:bg-teal-950/60 border border-teal-200 dark:border-teal-800 text-teal-700 dark:text-teal-300 font-bold">
                    ${icon('pdf', 'w-3 h-3')} <span class="break-all">View File</span> ${icon('ext', 'w-3 h-3')}
                  </a>
                ` : ''}
              </div>
            </div>

            <div class="flex flex-wrap items-center gap-2 shrink-0">
              <button type="button" data-restore-form="${escapeHtml(f.id)}" data-form-title="${escapeHtml(f.title)}"
                class="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold inline-flex items-center gap-1.5 transition-colors">
                ${icon('restore', 'w-4 h-4')} <span>Restore</span>
              </button>
              <a href="#/forms/${encodeURIComponent(f.id)}"
                class="px-3 py-2 rounded-xl border border-slate-200 dark:border-neutral-700 hover:bg-slate-100 dark:hover:bg-neutral-800 text-slate-700 dark:text-neutral-200 text-xs font-bold inline-flex items-center gap-1.5 transition-colors">
                ${icon('chart', 'w-4 h-4')} <span>View</span>
              </a>
              ${isAdmin ? `
                <button type="button" data-perm-delete-form="${escapeHtml(f.id)}"
                  class="px-3 py-2 rounded-xl border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 hover:bg-rose-100 dark:hover:bg-rose-950/70 text-rose-700 dark:text-rose-300 text-xs font-bold inline-flex items-center gap-1.5 transition-colors">
                  ${icon('trash', 'w-4 h-4')} <span>Delete Forever</span>
                </button>
              ` : ''}
            </div>
          </div>
        </div>
      `;
    }).join('');

    listEl.querySelectorAll('[data-restore-form]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const fid = btn.getAttribute('data-restore-form');
        const fTitle = btn.getAttribute('data-form-title') || 'this form';
        const ok = await customConfirm(
          'Restore Form?',
          `Restore "${fTitle}" back to your main Forms list?`,
          'Restore Form'
        );
        if (!ok) return;
        const r = await apiRequest(`/api/forms/${encodeURIComponent(fid)}/restore`, { method: 'POST' });
        if (r.ok) {
          LiveSync.emit('forms', { formId: fid });
          showToast(`Restored "${fTitle}".`, 'success');
          await loadArchived();
        } else {
          showToast(r.error || 'Could not restore form', 'error');
        }
      });
    });

    listEl.querySelectorAll('[data-perm-delete-form]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const fObj = archivedForms.find((x) => x.id === btn.getAttribute('data-perm-delete-form'));
        if (fObj) openPermanentDeleteModal(fObj);
      });
    });
  }

  async function loadArchived() {
    const res = await apiRequest('/api/forms/archived');
    if (!res.ok) {
      document.getElementById('archive-list').innerHTML =
        `<div class="p-4 rounded-2xl bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 text-xs font-semibold">${escapeHtml(res.error || 'Could not load archive')}</div>`;
      return;
    }
    archivedForms = res.forms || [];
    archivePasswordSet = Boolean(res.archivePasswordSet);
    paintArchived();
  }

  document.getElementById('archive-search')?.addEventListener('input', (e) => {
    searchQuery = e.target.value;
    paintArchived();
  });

  await loadArchived();
}
