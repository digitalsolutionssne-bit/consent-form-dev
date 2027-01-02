// Streamlined Consent Form Builder & Editor (Draft + Already-Sent Forms)
// Includes: Optional Auto-Close Date & Time, "Form Owner's Name" placeholder,
// Public Link-Viewable Attachment Bar (View + Change + Remove), Drag-and-Drop Reordering,
// Branching Guards, and Level/Class/Group Targeting + Fuzzy Exclusions

import { apiRequest } from './api.js';
import { customAlert, customConfirm, escapeHtml, formatDateTime, icon, showToast, statusBadge } from './ui.js';
import { openSendFormModal } from './view-dashboard.js';
import { LiveSync } from './live-sync.js';
import { mountTargetingWidget, normalizeTargetConfig } from './targeting.js';

function splitSgtDateTimeParts(epochSec) {
  if (!epochSec) return { date: '', time: '' };
  const d = new Date(Number(epochSec) * 1000);
  if (Number.isNaN(d.getTime())) return { date: '', time: '' };
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Singapore',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(d);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const hh = map.hour === '24' ? '00' : map.hour;
  return {
    date: `${map.year}-${map.month}-${map.day}`,
    time: `${hh}:${map.minute}`
  };
}

function parseSgtDateTimeEpoch(dateStr, timeStr) {
  const cleanDate = String(dateStr || '').trim();
  if (!cleanDate) return null;
  const dateMatch = cleanDate.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!dateMatch) return null;
  const cleanTime = String(timeStr || '').trim();
  const timeMatch = cleanTime.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  const hh = timeMatch ? String(Math.min(23, Math.max(0, Number(timeMatch[1])))).padStart(2, '0') : '23';
  const mm = timeMatch ? String(Math.min(59, Math.max(0, Number(timeMatch[2])))).padStart(2, '0') : '59';
  const ss = timeMatch && timeMatch[3] ? String(Math.min(59, Math.max(0, Number(timeMatch[3])))).padStart(2, '0') : '00';
  const ms = Date.parse(`${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]}T${hh}:${mm}:${ss}+08:00`);
  if (Number.isNaN(ms)) return null;
  return Math.floor(ms / 1000);
}

function normalizeShowIf(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (Array.isArray(raw.rules)) {
    const rules = raw.rules
      .filter((r) => r && r.questionId)
      .map((r) => ({
        questionId: String(r.questionId),
        operator: ['equals', 'not_equals', 'contains', 'not_empty'].includes(r.operator) ? r.operator : 'equals',
        value: String(r.value ?? r.equals ?? '')
      }));
    if (!rules.length) return null;
    return { match: raw.match === 'any' ? 'any' : 'all', rules };
  }
  if (raw.questionId) {
    return {
      match: 'all',
      rules: [{
        questionId: String(raw.questionId),
        operator: ['equals', 'not_equals', 'contains', 'not_empty'].includes(raw.operator) ? raw.operator : 'equals',
        value: String(raw.value ?? raw.equals ?? '')
      }]
    };
  }
  return null;
}

function cloneShowIf(raw) {
  const norm = normalizeShowIf(raw);
  if (!norm) return null;
  return { match: norm.match, rules: norm.rules.map((r) => ({ ...r })) };
}

function formatRuleText(rule, questions) {
  const qIdx = questions.findIndex((x) => x.id === rule.questionId);
  const qObj = qIdx >= 0 ? questions[qIdx] : null;
  const qLabel = qObj ? `Q${qIdx + 1} (${qObj.shortLabel || qObj.id})` : rule.questionId;
  if (rule.operator === 'not_empty') return `${qLabel} is answered`;
  const opTxt = rule.operator === 'not_equals' ? 'is not' : (rule.operator === 'contains' ? 'contains' : 'is');
  return `${qLabel} ${opTxt} "${rule.value || '…'}"`;
}

export async function renderFormBuilder(container, editFormId = null) {
  container.innerHTML = `<div class="p-10 text-center text-xs text-slate-400">Loading...</div>`;

  const [dirRes, existingRes] = await Promise.all([
    apiRequest('/api/directory'),
    editFormId ? apiRequest(`/api/forms/${encodeURIComponent(editFormId)}/dashboard`) : Promise.resolve(null)
  ]);

  if (editFormId && (!existingRes || !existingRes.ok)) {
    container.innerHTML = `<div class="p-5 rounded-2xl bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 text-xs font-semibold">${escapeHtml(existingRes?.error || 'Could not load form for editing.')}</div>`;
    return;
  }

  const existingForm = existingRes?.form || null;
  const existingSessions = existingRes?.sessions || [];
  const existingFunnel = existingRes?.funnel || { total: 0, completed: 0, declined: 0, in_progress: 0 };
  const isEditing = Boolean(existingForm);
  const isSentForm = Boolean(existingForm && (existingForm.status === 'active' || existingSessions.length > 0));

  const answeredCountByQid = {};
  const recordedValuesByQid = {};
  const originalQuestionById = {};
  const existingSentStudentIds = new Set(existingSessions.filter((s) => s.status !== 'failed').map((s) => s.student_id));
  const existingFailedStudentIds = new Set(existingSessions.filter((s) => s.status === 'failed' && !existingSentStudentIds.has(s.student_id)).map((s) => s.student_id));

  if (existingForm) {
    for (const q of existingForm.questions || []) {
      originalQuestionById[q.id] = { ...q, options: [...(q.options || [])] };
      answeredCountByQid[q.id] = 0;
      recordedValuesByQid[q.id] = new Set();
    }
    for (const s of existingSessions) {
      for (const [qid, val] of Object.entries(s.answers || {})) {
        if (val === undefined || val === null || val === '') continue;
        answeredCountByQid[qid] = (answeredCountByQid[qid] || 0) + 1;
        const lbl = typeof val === 'object' ? String(val.label || val.value || '') : String(val);
        if (lbl) {
          if (!recordedValuesByQid[qid]) recordedValuesByQid[qid] = new Set();
          recordedValuesByQid[qid].add(lbl);
        }
      }
    }
  }

  const initialDeadlineParts = existingForm ? splitSgtDateTimeParts(existingForm.deadline_at) : { date: '', time: '' };
  const draft = existingForm
    ? {
        id: existingForm.id,
        short_code: existingForm.short_code,
        status: existingForm.status || 'draft',
        title: existingForm.title || '',
        sender_label: existingForm.sender_label || '',
        description: existingForm.description || '',
        deadline_date: initialDeadlineParts.date,
        deadline_time: initialDeadlineParts.time,
        dual_caregiver_mode: 'either',
        dispatch_mode: existingForm.dispatch_mode === 'template_push' ? 'template_push' : 'caregiver_link',
        drive_file_id: existingForm.drive_file_id || '',
        drive_file_url: existingForm.drive_file_url || '',
        drive_file_name: existingForm.drive_file_name || '',
        drive_file_mime: existingForm.drive_file_mime || '',
        file_sha256: existingForm.file_sha256 || '',
        wa_media_id: existingForm.wa_media_id || '',
        wa_media_uploaded_at: Number(existingForm.wa_media_uploaded_at || 0),
        target_config: normalizeTargetConfig(existingForm.target_config || existingForm.target_summary),
        questions: (existingForm.questions || []).map((q) => {
          const normShowIf = cloneShowIf(q.showIf);
          return {
            ...q,
            options: Array.isArray(q.options) ? [...q.options] : [],
            showIf: normShowIf,
            showBranch: Boolean(normShowIf?.rules?.length)
          };
        })
      }
    : {
        id: null,
        short_code: '',
        status: 'draft',
        title: '',
        sender_label: '',
        description: '',
        deadline_date: '',
        deadline_time: '',
        dual_caregiver_mode: 'either',
        dispatch_mode: 'caregiver_link',
        drive_file_id: '',
        drive_file_url: '',
        drive_file_name: '',
        drive_file_mime: '',
        file_sha256: '',
        wa_media_id: '',
        wa_media_uploaded_at: 0,
        target_config: normalizeTargetConfig(null),
        questions: [
          {
            id: 'q1',
            type: 'consent',
            shortLabel: 'Consent',
            prompt: 'Do you give consent for your child to participate in this activity?',
            options: ['Yes - I Consent', 'No - I Decline'],
            flagOnValues: ['No - I Decline'],
            showIf: null,
            showBranch: false
          },
          {
            id: 'q2',
            type: 'buttons',
            shortLabel: 'Allergies / Medical',
            prompt: 'Does your child have any food allergies or medical conditions we should note?',
            options: ['No', 'Yes'],
            flagOnValues: ['Yes'],
            showIf: { match: 'all', rules: [{ questionId: 'q1', operator: 'equals', value: 'Yes - I Consent' }] },
            showBranch: true
          },
          {
            id: 'q3',
            type: 'text',
            shortLabel: 'Medical Details',
            prompt: 'Please specify allergies, medication, or emergency notes.',
            options: [],
            flagIfNonEmpty: true,
            showIf: { match: 'all', rules: [{ questionId: 'q2', operator: 'equals', value: 'Yes' }] },
            showBranch: true
          }
        ]
      };

  let previewStep = 0;
  let uploadingFile = false;
  const headingTitle = isEditing ? (isSentForm ? 'Edit Sent Form' : 'Edit Draft') : 'New Form';
  const backHref = isEditing ? `#/forms/${encodeURIComponent(draft.id)}` : '#/dashboard';
  const activeToggleCls = 'px-3 py-1.5 rounded-lg bg-white dark:bg-neutral-950 shadow-xs text-emerald-700 dark:text-emerald-400';
  const idleToggleCls = 'px-3 py-1.5 rounded-lg text-slate-500';

  container.innerHTML = `
    <div class="mb-5 flex flex-wrap items-center justify-between gap-3">
      <div class="flex items-center gap-2.5 min-w-0">
        ${isEditing ? `
          <a href="${backHref}" title="Back" aria-label="Back"
            class="p-2 rounded-xl border border-slate-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 hover:bg-slate-100 dark:hover:bg-neutral-800 shrink-0">
            ${icon('back', 'w-4 h-4')}
          </a>
        ` : ''}
        <div class="flex flex-wrap items-center gap-2">
          <h1 class="text-lg sm:text-xl font-extrabold tracking-tight">${headingTitle}</h1>
          ${isEditing ? statusBadge(draft.status) : ''}
          ${draft.short_code ? `<span class="font-mono text-xs text-slate-400">${escapeHtml(draft.short_code)}</span>` : ''}
        </div>
      </div>
      <div class="flex flex-wrap items-center gap-2 shrink-0">
        <button id="btn-save-draft" type="button" title="${isSentForm ? 'Save Changes' : 'Save Draft'}"
          class="px-3.5 py-2 rounded-xl border border-slate-200 dark:border-neutral-700 bg-white dark:bg-neutral-950 hover:bg-slate-50 dark:hover:bg-neutral-800 text-xs font-bold inline-flex items-center gap-1.5">
          ${icon('save', 'w-4 h-4')} <span>${isSentForm ? 'Save' : 'Draft'}</span>
        </button>
        <button id="btn-save-and-send" type="button" title="${isSentForm ? 'Save & Send to Additional Recipients' : 'Save & Send via WhatsApp'}"
          class="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-xs inline-flex items-center gap-1.5">
          ${icon('send', 'w-4 h-4')} <span>${isSentForm ? 'Save & Send New' : 'Save & Send'}</span>
        </button>
      </div>
    </div>

    ${isSentForm ? `
      <div class="mb-5 p-3.5 rounded-2xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-amber-900 dark:text-amber-200 text-xs flex items-start gap-2.5">
        ${icon('alert', 'w-4 h-4 mt-0.5 shrink-0 text-amber-600 dark:text-amber-400')}
        <div class="space-y-1">
          <div class="font-extrabold">Editing an already-sent form (${existingFunnel.total} session${existingFunnel.total === 1 ? '' : 's'}: ${existingFunnel.completed + (existingFunnel.declined || 0)} completed, ${Math.max(0, existingFunnel.total - existingFunnel.completed - (existingFunnel.declined || 0))} pending)</div>
          <div class="text-[11px] opacity-90 leading-relaxed">Already-completed responses keep their confirmed answers. Edits apply to newly dispatched and unfinished sessions, and are recorded in the audit log.</div>
        </div>
      </div>
    ` : ''}

    <div class="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
      <!-- Left: Builder + Questions + Recipients & Exclusions -->
      <div class="lg:col-span-7 space-y-4">
        <div class="p-4 sm:p-5 rounded-2xl bg-white dark:bg-neutral-950 border border-slate-200/80 dark:border-neutral-800 space-y-4">
          <div>
            <label for="fb-title" class="block text-[10px] font-extrabold uppercase tracking-wider text-slate-400 mb-1.5">Form Title *</label>
            <input id="fb-title" type="text" value="${escapeHtml(draft.title)}" placeholder="e.g., P4 Science Excursion Consent Form"
              class="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 dark:border-neutral-700 bg-slate-50 dark:bg-black text-sm font-bold focus:outline-none focus:ring-2 focus:ring-emerald-500" />
          </div>

          <div>
            <label for="fb-sender" class="block text-[10px] font-extrabold uppercase tracking-wider text-slate-400 mb-1.5">Form Owner *</label>
            <input id="fb-sender" type="text" value="${escapeHtml(draft.sender_label)}" placeholder="Form Owner's Name" aria-label="Form Owner's Name" title="Form Owner's Name"
              class="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 dark:border-neutral-700 bg-slate-50 dark:bg-black text-xs font-semibold focus:outline-none focus:ring-2 focus:ring-emerald-500" />
          </div>

          <!-- Separate Cross-Device Date + Time (SGT) Auto-Close Picker (Required) -->
          <div id="fb-deadline-box" class="p-3 rounded-xl border border-slate-200/80 dark:border-neutral-800 bg-slate-50/50 dark:bg-black/40 space-y-2 transition-all">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="text-[10px] font-extrabold uppercase tracking-wider text-slate-400 inline-flex items-center gap-1.5">
                ${icon('clock', 'w-3.5 h-3.5 text-amber-500')} Auto-Close Date &amp; Time (SGT) *
              </span>
              <button id="fb-deadline-clear" type="button" class="text-[11px] font-bold text-rose-500 hover:underline ${draft.deadline_date ? '' : 'hidden'}">Clear</button>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div class="min-w-0">
                <label for="fb-deadline-date" class="block text-[10px] font-bold text-slate-500 dark:text-neutral-400 mb-1">Closing Date *</label>
                <input id="fb-deadline-date" type="date" required value="${escapeHtml(draft.deadline_date)}" aria-label="Auto-Close Date (Required)"
                  class="w-full min-w-0 px-3 py-2 rounded-xl border border-slate-200 dark:border-neutral-700 bg-white dark:bg-black text-xs font-semibold focus:outline-none focus:ring-2 focus:ring-emerald-500" />
              </div>
              <div class="min-w-0">
                <label for="fb-deadline-time" class="block text-[10px] font-bold text-slate-500 dark:text-neutral-400 mb-1">Closing Time (24h · SGT) *</label>
                <input id="fb-deadline-time" type="time" required value="${escapeHtml(draft.deadline_time)}" aria-label="Auto-Close Time SGT (Required)"
                  class="w-full min-w-0 px-3 py-2 rounded-xl border border-slate-200 dark:border-neutral-700 bg-white dark:bg-black text-xs font-semibold focus:outline-none focus:ring-2 focus:ring-emerald-500" />
              </div>
            </div>
            <div id="fb-deadline-hint" class="text-[11px] text-slate-400 leading-snug">
              Required. Pick a closing date &amp; time (time defaults to 23:59 SGT). Automatically shown in the default parent message.
            </div>
          </div>

          <!-- Delivery Mode + Reference File Card (Separated View / Change / Remove controls) -->
          <div class="pt-3 border-t border-slate-100 dark:border-neutral-800 space-y-3 text-xs">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">WhatsApp Delivery Mode</span>
              <div class="inline-flex rounded-xl bg-slate-100 dark:bg-neutral-900 p-0.5 font-bold" id="mode-toggle">
                <button type="button" data-mode="caregiver_link" title="100% Free — Caregivers start via shared WhatsApp link (no Meta template fees)" class="${draft.dispatch_mode === 'caregiver_link' ? activeToggleCls : idleToggleCls}">WA Link (Free)</button>
                <button type="button" data-mode="template_push" title="Paid Meta Utility template push — requires Meta billing &amp; approved templates" class="${draft.dispatch_mode === 'template_push' ? activeToggleCls : idleToggleCls}">WA Push</button>
              </div>
            </div>

            <div>
              <div class="text-[10px] font-extrabold uppercase tracking-wider text-slate-400 mb-1.5">Reference Attachment (Optional · Link-Viewable Without Login)</div>
              <input id="fb-file" type="file" accept=".pdf,image/png,image/jpeg,image/webp" class="hidden" />
              <div id="fb-attachment-bar"></div>
            </div>
          </div>
        </div>

        <!-- Recipients & Exclusions Card -->
        <div class="p-4 sm:p-5 rounded-2xl bg-white dark:bg-neutral-950 border border-slate-200/80 dark:border-neutral-800 space-y-3">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="text-xs font-extrabold uppercase tracking-wider text-slate-400">Recipients &amp; Exclusions</span>
            <span class="text-[11px] font-semibold text-slate-400">Levels · Classes · Groups · Fuzzy Exclude</span>
          </div>
          <div id="fb-targeting-root"></div>
        </div>

        <!-- Questions -->
        <div class="p-4 sm:p-5 rounded-2xl bg-white dark:bg-neutral-950 border border-slate-200/80 dark:border-neutral-800 space-y-3">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex flex-wrap items-center gap-2">
              <span class="text-xs font-extrabold uppercase tracking-wider text-slate-400">Questions (1 at a time)</span>
              ${!isEditing ? `
                <div class="inline-flex rounded-xl bg-slate-100 dark:bg-neutral-900 p-0.5 text-[11px] font-bold" id="form-preset-toggle">
                  <button type="button" data-preset="consent" title="Standard consent form with Yes/No consent + optional follow-up questions"
                    class="px-2.5 py-1 rounded-lg bg-white dark:bg-neutral-800 text-emerald-700 dark:text-emerald-300 shadow-xs transition-colors">Consent</button>
                  <button type="button" data-preset="acknowledgement" title="1-question FYI acknowledgement form with a single 'Yes - I Acknowledge' button (no Decline option)"
                    class="px-2.5 py-1 rounded-lg text-slate-500 dark:text-neutral-400 hover:text-slate-800 dark:hover:text-white transition-colors">Acknowledgement (FYI)</button>
                </div>
              ` : ''}
            </div>
            <button id="btn-add-q-top" type="button" title="Insert a new question at the top (before Question 1)"
              class="px-3 py-1.5 rounded-full border border-slate-200 dark:border-neutral-700 bg-slate-50 dark:bg-black hover:border-emerald-500 hover:text-emerald-600 dark:hover:text-emerald-400 text-slate-600 dark:text-neutral-300 text-xs font-bold inline-flex items-center gap-1 transition-colors">
              ${icon('plus', 'w-3.5 h-3.5')} Add at Top
            </button>
          </div>
          <div id="fb-questions-list" class="space-y-2"></div>
        </div>
      </div>

      <!-- Right: Compact WhatsApp Chat Preview -->
      <div class="lg:col-span-5 lg:sticky lg:top-16">
        <div class="rounded-2xl overflow-hidden border border-slate-200/80 dark:border-neutral-800 shadow-md bg-white dark:bg-neutral-950">
          <div class="px-4 py-3 bg-emerald-700 text-white flex items-center justify-between">
            <div class="flex items-center gap-2">
              <div class="w-7 h-7 rounded-full bg-white/20 flex items-center justify-center font-extrabold text-[11px]">WA</div>
              <div class="text-xs font-extrabold">WhatsApp Preview</div>
            </div>
            <div class="flex items-center gap-1">
              <button id="prev-step-btn" type="button" title="Previous step" aria-label="Previous step" class="p-1.5 rounded-lg bg-white/15 hover:bg-white/25">${icon('chevLeft', 'w-4 h-4')}</button>
              <button id="next-step-btn" type="button" title="Next step" aria-label="Next step" class="p-1.5 rounded-lg bg-white/15 hover:bg-white/25">${icon('chevRight', 'w-4 h-4')}</button>
            </div>
          </div>
          <div id="wa-live-preview" class="wa-preview-bg p-4 min-h-[300px] max-h-[460px] overflow-y-auto space-y-2.5 text-xs"></div>
        </div>
      </div>
    </div>
  `;

  function renderAttachmentBar() {
    const bar = document.getElementById('fb-attachment-bar');
    if (!bar) return;

    if (uploadingFile) {
      bar.innerHTML = `
        <div class="p-3 rounded-xl border border-emerald-200 dark:border-emerald-800 bg-emerald-50/70 dark:bg-emerald-950/30 text-emerald-700 dark:text-emerald-300 font-bold flex items-center gap-2">
          ${icon('sync', 'w-4 h-4 animate-spin')}
          <span>Uploading file to Google Drive &amp; setting link-viewable permissions...</span>
        </div>
      `;
      return;
    }

    if (!draft.drive_file_name) {
      bar.innerHTML = `
        <button type="button" id="btn-trigger-file-upload"
          class="w-full sm:w-auto px-4 py-2.5 rounded-xl border border-dashed border-slate-300 dark:border-neutral-700 hover:border-emerald-500 bg-slate-50/70 dark:bg-black font-bold text-slate-600 dark:text-neutral-300 inline-flex items-center justify-center gap-2 transition-colors">
          ${icon('clip', 'w-4 h-4 text-emerald-600')}
          <span>Attach PDF / Image</span>
        </button>
      `;
      bar.querySelector('#btn-trigger-file-upload')?.addEventListener('click', () => {
        document.getElementById('fb-file')?.click();
      });
      return;
    }

    const viewHref = draft.drive_file_url || (draft.drive_file_id ? `https://drive.google.com/file/d/${encodeURIComponent(draft.drive_file_id)}/view?usp=sharing` : '');
    bar.innerHTML = `
      <div class="p-3 rounded-xl border border-teal-200 dark:border-teal-800/80 bg-teal-50/60 dark:bg-teal-950/30 space-y-2.5">
        <div class="flex items-start gap-2">
          <span class="mt-0.5 text-teal-600 dark:text-teal-400 shrink-0">${icon('pdf', 'w-4 h-4')}</span>
          <div class="min-w-0 flex-1">
            <div class="font-bold text-slate-900 dark:text-white break-all leading-snug">${escapeHtml(draft.drive_file_name)}</div>
            <div class="text-[10px] text-teal-700 dark:text-teal-300 font-semibold">Anyone with link can view (no Google sign-in required)</div>
          </div>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          ${viewHref ? `
            <a href="${escapeHtml(viewHref)}" target="_blank" rel="noopener" id="btn-view-attached-file"
              class="px-3.5 py-2 rounded-xl bg-teal-600 hover:bg-teal-700 text-white text-xs font-bold inline-flex items-center gap-1.5 shadow-xs transition-colors">
              ${icon('eye', 'w-3.5 h-3.5')}
              <span>View File</span>
              ${icon('ext', 'w-3 h-3')}
            </a>
          ` : ''}
          <button type="button" id="btn-change-attached-file"
            class="px-3 py-2 rounded-xl border border-slate-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 hover:border-emerald-500 text-slate-700 dark:text-neutral-200 text-xs font-bold inline-flex items-center gap-1.5 transition-colors">
            ${icon('upload', 'w-3.5 h-3.5')}
            <span>Change File</span>
          </button>
          <button type="button" id="btn-remove-attached-file" title="Remove attachment" aria-label="Remove attachment"
            class="px-3 py-2 rounded-xl border border-rose-200 dark:border-rose-900/70 bg-white dark:bg-neutral-950 hover:bg-rose-50 dark:hover:bg-rose-950/40 text-rose-600 dark:text-rose-400 text-xs font-bold inline-flex items-center gap-1.5 transition-colors">
            ${icon('trash', 'w-3.5 h-3.5')}
            <span>Remove</span>
          </button>
        </div>
      </div>
    `;

    bar.querySelector('#btn-change-attached-file')?.addEventListener('click', () => {
      document.getElementById('fb-file')?.click();
    });
    bar.querySelector('#btn-remove-attached-file')?.addEventListener('click', async () => {
      const ok = await customConfirm('Remove Attachment', `Remove "${draft.drive_file_name}" from this form?`, 'Remove', true);
      if (!ok) return;
      draft.drive_file_id = '';
      draft.drive_file_url = '';
      draft.drive_file_name = '';
      draft.drive_file_mime = '';
      draft.file_sha256 = '';
      draft.wa_media_id = '';
      draft.wa_media_uploaded_at = 0;
      const inp = document.getElementById('fb-file');
      if (inp) inp.value = '';
      renderAttachmentBar();
      renderPreview();
      showToast('Attachment removed.', 'info');
    });
  }

  // Mount live Recipients & Exclusions widget
  let targetingWidget = null;
  if (dirRes?.ok) {
    targetingWidget = mountTargetingWidget(document.getElementById('fb-targeting-root'), {
      directory: dirRes,
      initialConfig: draft.target_config,
      existingSentStudentIds,
      existingFailedStudentIds,
      onChange: (ev) => {
        draft.target_config = ev.config;
      }
    });
  } else {
    document.getElementById('fb-targeting-root').innerHTML =
      `<div class="text-xs text-rose-500">Could not load directory for targeting.</div>`;
  }

  function renderQuestions() {
    const qWrap = document.getElementById('fb-questions-list');
    qWrap.innerHTML = draft.questions.map((q, idx) => {
      const priorQs = draft.questions.slice(0, idx);
      const showOpts = ['consent', 'buttons', 'list'].includes(q.type);
      const isAck = q.type === 'acknowledgement';
      const cond = normalizeShowIf(q.showIf);
      const rules = cond?.rules || [];
      const matchMode = cond?.match || 'all';
      const ansCnt = answeredCountByQid[q.id] || 0;

      const rulesHtml = !priorQs.length
        ? ''
        : rules.length === 0
          ? `
            <div class="pt-0.5">
              <button type="button" data-rule-add="${idx}"
                class="px-3 py-1.5 rounded-lg border border-emerald-300 dark:border-emerald-800 bg-white dark:bg-neutral-950 hover:bg-emerald-50 dark:hover:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 text-[11px] font-bold inline-flex items-center gap-1 transition-colors">
                ${icon('plus', 'w-3.5 h-3.5')} Add Condition
              </button>
            </div>
          `
          : `
        <div class="p-3 rounded-xl border border-emerald-200/70 dark:border-emerald-900/60 bg-emerald-50/40 dark:bg-emerald-950/20 space-y-2.5">
          <div class="flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <div class="flex flex-wrap items-center gap-1.5 font-bold text-slate-600 dark:text-neutral-300">
              <span>Show this question when</span>
              ${rules.length >= 2 ? `
                <div class="inline-flex rounded-lg bg-slate-200/80 dark:bg-neutral-900 p-0.5 text-[10px] font-extrabold">
                  <button type="button" data-q-match="${idx}" data-match-val="all" title="Show this question only when EVERY condition below matches"
                    class="px-2 py-0.5 rounded-md transition-colors ${matchMode === 'all' ? 'bg-emerald-600 text-white shadow-xs' : 'text-slate-500 dark:text-neutral-400'}">ALL (AND)</button>
                  <button type="button" data-q-match="${idx}" data-match-val="any" title="Show this question when AT LEAST ONE condition below matches"
                    class="px-2 py-0.5 rounded-md transition-colors ${matchMode === 'any' ? 'bg-emerald-600 text-white shadow-xs' : 'text-slate-500 dark:text-neutral-400'}">ANY (OR)</button>
                </div>
                <span>of these match:</span>
              ` : `<span>this condition matches:</span>`}
            </div>
            <button type="button" data-q-cond-clear="${idx}" class="text-[10px] font-bold text-slate-400 hover:text-rose-500 underline">
              Clear all
            </button>
          </div>

          <div class="space-y-2">
            ${rules.map((rule, rIdx) => {
              const targetQ = priorQs.find((pq) => pq.id === rule.questionId) || priorQs[0];
              const targetOpts = targetQ && ['consent', 'acknowledgement', 'buttons', 'list'].includes(targetQ.type) && Array.isArray(targetQ.options) && targetQ.options.length > 0
                ? targetQ.options.map((o) => String(o.label || o))
                : [];
              const useOptSelect = targetOpts.length > 0 && (rule.operator === 'equals' || rule.operator === 'not_equals');
              const valMismatch = useOptSelect && rule.value && !targetOpts.some((o) => o.toLowerCase() === String(rule.value).toLowerCase());

              return `
                <div class="space-y-1">
                  ${rIdx > 0 ? `<div class="text-[10px] font-extrabold uppercase tracking-wider text-emerald-600 dark:text-emerald-400 pl-1">${matchMode === 'any' ? 'OR' : 'AND'}</div>` : ''}
                  <div class="flex flex-col sm:flex-row items-stretch sm:items-center gap-1.5">
                    <select data-rule-q="${idx}:${rIdx}" aria-label="Condition question"
                      class="sm:flex-1 min-w-0 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 text-[11px] font-semibold">
                      ${priorQs.map((pq, pIdx) => `<option value="${escapeHtml(pq.id)}" ${rule.questionId === pq.id ? 'selected' : ''}>Q${pIdx + 1}. ${escapeHtml(pq.shortLabel || pq.prompt || `Question ${pIdx + 1}`)}</option>`).join('')}
                    </select>
                    <select data-rule-op="${idx}:${rIdx}" aria-label="Condition operator"
                      class="sm:w-28 px-2 py-1.5 rounded-lg border border-slate-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 text-[11px] font-bold">
                      <option value="equals" ${rule.operator === 'equals' ? 'selected' : ''}>is</option>
                      <option value="not_equals" ${rule.operator === 'not_equals' ? 'selected' : ''}>is not</option>
                      <option value="contains" ${rule.operator === 'contains' ? 'selected' : ''}>contains</option>
                      <option value="not_empty" ${rule.operator === 'not_empty' ? 'selected' : ''}>is answered</option>
                    </select>
                    ${rule.operator === 'not_empty' ? `
                      <div class="sm:flex-1 px-2.5 py-1.5 rounded-lg bg-slate-100/80 dark:bg-neutral-900 text-[11px] text-slate-400 italic">Any answer</div>
                    ` : useOptSelect ? `
                      <select data-rule-val="${idx}:${rIdx}" aria-label="Condition answer value"
                        class="sm:flex-1 min-w-0 px-2.5 py-1.5 rounded-lg border ${valMismatch ? 'border-amber-400 dark:border-amber-600' : 'border-slate-200 dark:border-neutral-800'} bg-white dark:bg-neutral-950 text-[11px] font-semibold">
                        <option value="">Choose option...</option>
                        ${valMismatch ? `<option value="${escapeHtml(rule.value)}" selected>${escapeHtml(rule.value)} (not in current options)</option>` : ''}
                        ${targetOpts.map((opt) => `<option value="${escapeHtml(opt)}" ${String(rule.value).toLowerCase() === opt.toLowerCase() ? 'selected' : ''}>${escapeHtml(opt)}</option>`).join('')}
                      </select>
                    ` : `
                      <input type="text" data-rule-val="${idx}:${rIdx}" value="${escapeHtml(rule.value || '')}" placeholder="Answer value..."
                        aria-label="Condition answer value"
                        class="sm:flex-1 min-w-0 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 text-[11px]" />
                    `}
                    <button type="button" data-rule-del="${idx}:${rIdx}" title="Remove condition" aria-label="Remove condition"
                      class="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/50 self-end sm:self-auto shrink-0">
                      ${icon('x', 'w-3.5 h-3.5')}
                    </button>
                  </div>
                  ${valMismatch ? `<div class="text-[10px] font-semibold text-amber-600 dark:text-amber-400 pl-1">Note: "${escapeHtml(rule.value)}" does not match any option in Q${priorQs.indexOf(targetQ) + 1}. Pick an updated option above.</div>` : ''}
                </div>
              `;
            }).join('')}
          </div>

          <div class="pt-0.5">
            <button type="button" data-rule-add="${idx}"
              class="px-2.5 py-1 rounded-lg border border-emerald-300 dark:border-emerald-800 bg-white dark:bg-neutral-950 hover:bg-emerald-50 dark:hover:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 text-[11px] font-bold inline-flex items-center gap-1 transition-colors">
              ${icon('plus', 'w-3 h-3')} Add Condition
            </button>
          </div>
        </div>
      `;

      return `
        <div class="p-3.5 rounded-xl border border-slate-200 dark:border-neutral-800 bg-slate-50/70 dark:bg-black/80 space-y-2.5 transition-all" data-q-card="${idx}" data-q-idx="${idx}">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex items-center gap-1.5 flex-1 min-w-[160px]">
              <button type="button" draggable="true" data-drag-handle="${idx}" title="Drag to reorder" aria-label="Drag to reorder question ${idx + 1}"
                class="p-1 -ml-1 rounded-lg text-slate-400 hover:text-emerald-600 dark:hover:text-emerald-400 cursor-grab active:cursor-grabbing touch-none shrink-0">
                ${icon('grip', 'w-4 h-4')}
              </button>
              <span class="w-6 h-6 rounded-lg bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-400 text-[11px] font-extrabold flex items-center justify-center shrink-0">${idx + 1}</span>
              <input type="text" data-q-label="${idx}" value="${escapeHtml(q.shortLabel)}" placeholder="Short label" aria-label="Question label"
                class="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-neutral-700 bg-white dark:bg-neutral-950 text-xs font-bold" />
              ${ansCnt > 0 ? `<span title="${ansCnt} caregiver(s) already answered this question" class="px-2 py-0.5 rounded-md bg-amber-100 dark:bg-amber-950 text-amber-700 dark:text-amber-300 text-[10px] font-bold shrink-0">${ansCnt} ans</span>` : ''}
            </div>
            <div class="flex items-center gap-1.5 shrink-0">
              <select data-q-type="${idx}" aria-label="Question type" class="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-neutral-700 bg-white dark:bg-neutral-950 text-[11px] font-bold">
                <option value="consent" ${q.type === 'consent' ? 'selected' : ''}>Consent</option>
                <option value="acknowledgement" ${q.type === 'acknowledgement' ? 'selected' : ''}>Acknowledgement (FYI)</option>
                <option value="buttons" ${q.type === 'buttons' ? 'selected' : ''}>Buttons</option>
                <option value="list" ${q.type === 'list' ? 'selected' : ''}>List</option>
                <option value="text" ${q.type === 'text' ? 'selected' : ''}>Text</option>
                <option value="number" ${q.type === 'number' ? 'selected' : ''}>Number</option>
                <option value="date" ${q.type === 'date' ? 'selected' : ''}>Date</option>
                <option value="media" ${q.type === 'media' ? 'selected' : ''}>Upload</option>
              </select>
              ${draft.questions.length > 1 ? `
                <button type="button" data-q-del="${idx}" title="Remove question" aria-label="Remove question"
                  class="p-1.5 rounded-lg text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/50">
                  ${icon('trash', 'w-3.5 h-3.5')}
                </button>
              ` : ''}
            </div>
          </div>

          <textarea data-q-prompt="${idx}" rows="2" placeholder="Prompt sent to caregiver..."
            class="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-neutral-700 bg-white dark:bg-neutral-950 text-xs leading-relaxed">${escapeHtml(q.prompt)}</textarea>

          ${isAck ? `
            <div class="space-y-1">
              <input type="text" data-q-ack-btn="${idx}" maxlength="20" value="${escapeHtml((q.options && q.options[0]) || 'Yes - I Acknowledge')}" placeholder="Button label (e.g. Yes - I Acknowledge)"
                aria-label="Acknowledgement button label"
                class="w-full px-3 py-2 rounded-lg border border-emerald-300 dark:border-emerald-800 bg-white dark:bg-neutral-950 text-xs font-semibold" />
              <div class="text-[10px] text-emerald-700 dark:text-emerald-400 font-semibold">Single-button FYI acknowledgement (max 20 chars) — no Decline button.</div>
            </div>
          ` : showOpts ? `
            <input type="text" data-q-opts="${idx}" value="${escapeHtml((q.options || []).join(', '))}" placeholder="Options (comma-separated)"
              class="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-neutral-700 bg-white dark:bg-neutral-950 text-xs" />
          ` : ''}

          ${rulesHtml}
        </div>
        <div class="flex items-center gap-2.5 py-1">
          <div class="flex-1 border-t border-dashed border-slate-200 dark:border-neutral-800"></div>
          <button type="button" data-q-insert-after="${idx}" title="Add a new question below Question ${idx + 1}"
            class="px-3.5 py-1 rounded-full border border-slate-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 hover:border-emerald-500 hover:bg-emerald-50 dark:hover:bg-emerald-950/50 hover:text-emerald-700 dark:hover:text-emerald-300 text-slate-500 dark:text-neutral-400 text-[11px] font-bold inline-flex items-center gap-1 shadow-2xs transition-colors">
            ${icon('plus', 'w-3.5 h-3.5')} <span>Add Question</span>
          </button>
          <div class="flex-1 border-t border-dashed border-slate-200 dark:border-neutral-800"></div>
        </div>
      `;
    }).join('');

    async function attemptReorder(fromIdx, toIdx) {
      if (fromIdx === toIdx || fromIdx < 0 || toIdx < 0 || fromIdx >= draft.questions.length || toIdx >= draft.questions.length) {
        return;
      }
      const next = draft.questions.map((q) => ({ ...q, showIf: cloneShowIf(q.showIf) }));
      const [moved] = next.splice(fromIdx, 1);
      next.splice(toIdx, 0, moved);

      const posById = {};
      const labelById = {};
      next.forEach((q, i) => {
        posById[q.id] = i;
        labelById[q.id] = q.shortLabel || `Q${i + 1}`;
      });

      const invalidRules = [];
      next.forEach((q, i) => {
        const cond = normalizeShowIf(q.showIf);
        if (!cond) return;
        cond.rules.forEach((rule) => {
          const depIdx = posById[rule.questionId];
          if (depIdx === undefined || depIdx >= i) {
            invalidRules.push({
              question: q,
              ruleQuestionId: rule.questionId,
              label: q.shortLabel || `Q${i + 1}`,
              depLabel: labelById[rule.questionId] || rule.questionId
            });
          }
        });
      });

      if (invalidRules.length > 0) {
        const bulletLines = invalidRules
          .map((item) => `• "${item.label}" → condition on "${item.depLabel}"`)
          .join('\n');
        const ok = await customConfirm(
          'Remove Invalid Conditions?',
          `Moving this question breaks ${invalidRules.length === 1 ? 'a conditional rule' : `${invalidRules.length} conditional rules`} that depend on an earlier question:\n\n${bulletLines}\n\nContinue reordering and automatically remove only ${invalidRules.length === 1 ? 'this broken condition' : 'these broken conditions'} (valid conditions will be kept)?`,
          'Reorder & Remove',
          true
        );
        if (!ok) return;
        next.forEach((q, i) => {
          const cond = normalizeShowIf(q.showIf);
          if (!cond) return;
          const kept = cond.rules.filter((r) => {
            const depIdx = posById[r.questionId];
            return depIdx !== undefined && depIdx < i;
          });
          if (kept.length > 0) {
            q.showIf = { match: cond.match, rules: kept };
          } else {
            q.showIf = null;
            q.showBranch = false;
          }
        });
        draft.questions = next;
        previewStep = 0;
        renderQuestions();
        renderPreview();
        showToast(`Reordered & removed ${invalidRules.length} invalid condition${invalidRules.length > 1 ? 's' : ''}.`, 'warning');
        return;
      }

      draft.questions = next;
      previewStep = 0;
      renderQuestions();
      renderPreview();
      showToast('Question order updated.', 'success', 2000);
    }

    let dragFromIdx = -1;
    let dropTargetIdx = -1;

    function clearDropIndicators() {
      qWrap.querySelectorAll('[data-q-card]').forEach((c) => {
        c.classList.remove('opacity-40', 'ring-2', 'ring-emerald-500', 'border-emerald-500');
      });
    }

    qWrap.querySelectorAll('[data-drag-handle]').forEach((handle) => {
      const idx = Number(handle.getAttribute('data-drag-handle'));
      const card = qWrap.querySelector(`[data-q-card="${idx}"]`);

      handle.addEventListener('dragstart', (e) => {
        dragFromIdx = idx;
        dropTargetIdx = idx;
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', String(idx));
        if (card && e.dataTransfer.setDragImage) {
          e.dataTransfer.setDragImage(card, 24, 24);
        }
        setTimeout(() => card?.classList.add('opacity-40'), 0);
      });

      handle.addEventListener('dragend', () => {
        dragFromIdx = -1;
        dropTargetIdx = -1;
        clearDropIndicators();
      });

      handle.addEventListener('touchstart', (e) => {
        if (!e.touches?.length) return;
        dragFromIdx = idx;
        dropTargetIdx = idx;
        card?.classList.add('opacity-40');
      }, { passive: true });

      handle.addEventListener('touchmove', (e) => {
        if (dragFromIdx < 0 || !e.touches?.length) return;
        e.preventDefault();
        const touchY = e.touches[0].clientY;
        let hovered = dragFromIdx;
        qWrap.querySelectorAll('[data-q-card]').forEach((c) => {
          const rect = c.getBoundingClientRect();
          const cIdx = Number(c.getAttribute('data-q-card'));
          c.classList.remove('ring-2', 'ring-emerald-500');
          if (touchY >= rect.top && touchY <= rect.bottom) {
            hovered = cIdx;
            if (cIdx !== dragFromIdx) c.classList.add('ring-2', 'ring-emerald-500');
          }
        });
        dropTargetIdx = hovered;
      }, { passive: false });

      handle.addEventListener('touchend', () => {
        const from = dragFromIdx;
        const to = dropTargetIdx;
        dragFromIdx = -1;
        dropTargetIdx = -1;
        clearDropIndicators();
        if (from >= 0 && to >= 0 && from !== to) {
          attemptReorder(from, to);
        }
      });
    });

    qWrap.querySelectorAll('[data-q-card]').forEach((card) => {
      const targetIdx = Number(card.getAttribute('data-q-card'));
      card.addEventListener('dragover', (e) => {
        if (dragFromIdx < 0) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        if (targetIdx !== dragFromIdx) {
          card.classList.add('ring-2', 'ring-emerald-500');
        }
      });
      card.addEventListener('dragleave', () => {
        card.classList.remove('ring-2', 'ring-emerald-500');
      });
      card.addEventListener('drop', (e) => {
        e.preventDefault();
        const from = dragFromIdx >= 0 ? dragFromIdx : Number(e.dataTransfer.getData('text/plain'));
        dragFromIdx = -1;
        dropTargetIdx = -1;
        clearDropIndicators();
        if (!Number.isNaN(from) && from !== targetIdx) {
          attemptReorder(from, targetIdx);
        }
      });
    });

    function makeDefaultRule(qIdx) {
      const prior = draft.questions[qIdx - 1];
      if (!prior) return null;
      const firstOpt = ['consent', 'acknowledgement', 'buttons', 'list'].includes(prior.type) && prior.options?.length
        ? String(prior.options[0].label || prior.options[0])
        : '';
      return { questionId: prior.id, operator: 'equals', value: firstOpt };
    }

    qWrap.querySelectorAll('[data-q-type]').forEach((el) => el.addEventListener('change', (e) => {
      const i = Number(el.getAttribute('data-q-type'));
      const nextType = e.target.value;
      draft.questions[i].type = nextType;
      if (nextType === 'consent' && (!draft.questions[i].options.length || draft.questions[i].options.length === 1)) {
        draft.questions[i].options = ['Yes - I Consent', 'No - I Decline'];
      }
      if (nextType === 'acknowledgement') {
        const curOpt = String(draft.questions[i].options?.[0] || '').trim();
        const isGenericConsent = !curOpt || curOpt.toLowerCase().includes('consent') || curOpt.toLowerCase() === 'yes';
        draft.questions[i].options = [isGenericConsent ? 'Yes - I Acknowledge' : curOpt.slice(0, 20)];
        if (!draft.questions[i].shortLabel || draft.questions[i].shortLabel === 'Consent' || /^Q\d+$/.test(draft.questions[i].shortLabel)) {
          draft.questions[i].shortLabel = 'Acknowledgement';
        }
        if (!draft.questions[i].prompt) {
          draft.questions[i].prompt = 'Please read the notice and tap below to acknowledge.';
        }
        draft.questions[i].flagOnValues = [];
      }
      if (nextType === 'buttons' && !draft.questions[i].options.length) draft.questions[i].options = ['Yes', 'No'];
      renderQuestions();
      renderPreview();
    }));
    qWrap.querySelectorAll('[data-q-label]').forEach((el) => {
      el.addEventListener('input', (e) => {
        draft.questions[Number(el.getAttribute('data-q-label'))].shortLabel = e.target.value;
        renderPreview();
      });
      el.addEventListener('change', () => renderQuestions());
    });
    qWrap.querySelectorAll('[data-q-prompt]').forEach((el) => el.addEventListener('input', (e) => {
      draft.questions[Number(el.getAttribute('data-q-prompt'))].prompt = e.target.value;
      renderPreview();
    }));
    qWrap.querySelectorAll('[data-q-ack-btn]').forEach((el) => {
      el.addEventListener('input', (e) => {
        const lbl = e.target.value.trim().slice(0, 20) || 'Yes - I Acknowledge';
        draft.questions[Number(el.getAttribute('data-q-ack-btn'))].options = [lbl];
        renderPreview();
      });
      el.addEventListener('change', () => renderQuestions());
    });
    qWrap.querySelectorAll('[data-q-opts]').forEach((el) => {
      el.addEventListener('input', (e) => {
        draft.questions[Number(el.getAttribute('data-q-opts'))].options = e.target.value.split(',').map((s) => s.trim()).filter(Boolean);
        renderPreview();
      });
      el.addEventListener('change', () => renderQuestions());
    });
    qWrap.querySelectorAll('[data-q-match]').forEach((el) => el.addEventListener('click', () => {
      const i = Number(el.getAttribute('data-q-match'));
      const val = el.getAttribute('data-match-val') === 'any' ? 'any' : 'all';
      const cond = normalizeShowIf(draft.questions[i].showIf);
      if (cond) {
        draft.questions[i].showIf = { match: val, rules: cond.rules };
        renderQuestions();
        renderPreview();
      }
    }));
    qWrap.querySelectorAll('[data-q-cond-clear]').forEach((el) => el.addEventListener('click', () => {
      const i = Number(el.getAttribute('data-q-cond-clear'));
      draft.questions[i].showIf = null;
      draft.questions[i].showBranch = false;
      renderQuestions();
      renderPreview();
    }));
    qWrap.querySelectorAll('[data-rule-add]').forEach((el) => el.addEventListener('click', () => {
      const i = Number(el.getAttribute('data-rule-add'));
      const q = draft.questions[i];
      const cond = normalizeShowIf(q.showIf) || { match: 'all', rules: [] };
      const usedIds = new Set(cond.rules.map((r) => r.questionId));
      const priorQs = draft.questions.slice(0, i);
      const nextTarget = priorQs.find((pq) => !usedIds.has(pq.id)) || priorQs[priorQs.length - 1];
      if (!nextTarget) return;
      const firstOpt = ['consent', 'acknowledgement', 'buttons', 'list'].includes(nextTarget.type) && nextTarget.options?.length
        ? String(nextTarget.options[0].label || nextTarget.options[0])
        : '';
      cond.rules.push({ questionId: nextTarget.id, operator: 'equals', value: firstOpt });
      q.showIf = cond;
      q.showBranch = true;
      renderQuestions();
      renderPreview();
    }));
    qWrap.querySelectorAll('[data-rule-q]').forEach((el) => el.addEventListener('change', (e) => {
      const [qi, ri] = el.getAttribute('data-rule-q').split(':').map(Number);
      const cond = normalizeShowIf(draft.questions[qi].showIf);
      if (!cond || !cond.rules[ri]) return;
      const newQId = e.target.value;
      const targetQ = draft.questions.find((pq) => pq.id === newQId);
      const firstOpt = targetQ && ['consent', 'buttons', 'list'].includes(targetQ.type) && targetQ.options?.length
        ? String(targetQ.options[0].label || targetQ.options[0])
        : '';
      cond.rules[ri].questionId = newQId;
      cond.rules[ri].value = firstOpt;
      draft.questions[qi].showIf = cond;
      renderQuestions();
      renderPreview();
    }));
    qWrap.querySelectorAll('[data-rule-op]').forEach((el) => el.addEventListener('change', (e) => {
      const [qi, ri] = el.getAttribute('data-rule-op').split(':').map(Number);
      const cond = normalizeShowIf(draft.questions[qi].showIf);
      if (!cond || !cond.rules[ri]) return;
      cond.rules[ri].operator = e.target.value;
      if (e.target.value === 'not_empty') cond.rules[ri].value = '';
      draft.questions[qi].showIf = cond;
      renderQuestions();
      renderPreview();
    }));
    qWrap.querySelectorAll('[data-rule-val]').forEach((el) => {
      const handler = (e) => {
        const [qi, ri] = el.getAttribute('data-rule-val').split(':').map(Number);
        const cond = normalizeShowIf(draft.questions[qi].showIf);
        if (!cond || !cond.rules[ri]) return;
        cond.rules[ri].value = e.target.value;
        draft.questions[qi].showIf = cond;
        renderPreview();
      };
      el.addEventListener(el.tagName === 'SELECT' ? 'change' : 'input', handler);
    });
    qWrap.querySelectorAll('[data-rule-del]').forEach((el) => el.addEventListener('click', () => {
      const [qi, ri] = el.getAttribute('data-rule-del').split(':').map(Number);
      const cond = normalizeShowIf(draft.questions[qi].showIf);
      if (!cond) return;
      cond.rules.splice(ri, 1);
      if (cond.rules.length === 0) {
        draft.questions[qi].showIf = null;
        draft.questions[qi].showBranch = false;
      } else {
        draft.questions[qi].showIf = cond;
      }
      renderQuestions();
      renderPreview();
    }));
    qWrap.querySelectorAll('[data-q-insert-after]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const afterIdx = Number(btn.getAttribute('data-q-insert-after'));
        insertQuestionAt(afterIdx + 1);
      });
    });

    qWrap.querySelectorAll('[data-q-del]').forEach((el) => el.addEventListener('click', async () => {
      const idx = Number(el.getAttribute('data-q-del'));
      const removed = draft.questions[idx];
      const dependents = draft.questions.filter((q, i) => {
        if (i === idx) return false;
        const c = normalizeShowIf(q.showIf);
        return Boolean(c && c.rules.some((r) => r.questionId === removed.id));
      });
      const ansCnt = answeredCountByQid[removed.id] || 0;

      if (ansCnt > 0 || dependents.length > 0) {
        const warnings = [];
        if (ansCnt > 0) {
          warnings.push(`• ${ansCnt} caregiver(s) have ALREADY answered "${removed.shortLabel || removed.id}". Removing it will hide its column from the analytics matrix (raw audit history remains preserved).`);
        }
        if (dependents.length > 0) {
          warnings.push(`• Conditional rules referencing this question will be removed from: ${dependents.map((q) => `"${q.shortLabel || q.id}"`).join(', ')} (other rules on those questions stay intact).`);
        }
        const ok = await customConfirm(
          ansCnt > 0 ? 'Remove Answered Question?' : 'Remove Question & Dependent Rules?',
          `${warnings.join('\n\n')}\n\nAre you sure you want to remove this question?`,
          'Remove Question',
          true
        );
        if (!ok) return;
        for (const dep of dependents) {
          const c = normalizeShowIf(dep.showIf);
          if (!c) continue;
          const remaining = c.rules.filter((r) => r.questionId !== removed.id);
          if (remaining.length > 0) {
            dep.showIf = { match: c.match, rules: remaining };
          } else {
            dep.showIf = null;
            dep.showBranch = false;
          }
        }
      }
      draft.questions.splice(idx, 1);
      previewStep = 0;
      renderQuestions();
      renderPreview();
    }));
  }

  function renderPreview() {
    const box = document.getElementById('wa-live-preview');
    const title = draft.title || 'Science Excursion';
    const sender = draft.sender_label || "Form Owner's Name";
    const deadlineEpoch = parseSgtDateTimeEpoch(draft.deadline_date, draft.deadline_time);
    const deadlineNote = deadlineEpoch
      ? `<div class="text-[11px] text-amber-700 dark:text-amber-300 font-semibold">Closes: ${escapeHtml(formatDateTime(deadlineEpoch))} SGT</div>`
      : '';
    const totalSteps = draft.questions.length + 2;
    previewStep = Math.max(0, Math.min(previewStep, totalSteps - 1));
    const dots = Array.from({ length: totalSteps }, (_, i) =>
      `<span class="w-1.5 h-1.5 rounded-full ${i === previewStep ? 'bg-emerald-600' : 'bg-slate-400/50'}"></span>`
    ).join('');

    let bubbleHtml = '';
    if (previewStep === 0) {
      bubbleHtml = `
        <div class="wa-bubble-bot max-w-[94%] rounded-2xl rounded-tl-xs p-3.5 shadow-xs space-y-2">
          ${draft.drive_file_name ? `<div class="p-2 rounded-xl bg-slate-100 dark:bg-neutral-900 flex items-center gap-1.5 text-[11px] font-bold">${icon('pdf', 'w-3.5 h-3.5 text-teal-600')} <span class="break-all">${escapeHtml(draft.drive_file_name)}</span></div>` : ''}
          <p class="leading-relaxed break-words"><strong>${escapeHtml(title)}</strong><br/>From: ${escapeHtml(sender)} · For: <strong>Alex Lim</strong></p>
          ${deadlineNote}
          <div class="pt-2 border-t border-slate-200 dark:border-neutral-700 text-center text-emerald-600 dark:text-emerald-400 font-bold">Start Form</div>
        </div>
      `;
    } else if (previewStep <= draft.questions.length) {
      const q = draft.questions[previewStep - 1];
      const opts = q.options || [];
      const cond = normalizeShowIf(q.showIf);
      const condBanner = cond
        ? `<div class="p-2 rounded-xl bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-200 dark:border-emerald-900 text-[10px] text-emerald-800 dark:text-emerald-200 leading-snug break-words">
            <strong>Shown if ${cond.rules.length > 1 ? (cond.match === 'any' ? 'ANY' : 'ALL') : ''} match:</strong>
            ${escapeHtml(cond.rules.map((r) => formatRuleText(r, draft.questions)).join(cond.match === 'any' ? ' OR ' : ' AND '))}
          </div>`
        : '';
      bubbleHtml = `
        <div class="wa-bubble-bot max-w-[94%] rounded-2xl rounded-tl-xs p-3.5 shadow-xs space-y-2">
          ${condBanner}
          <div class="text-[11px] text-slate-500 break-words"><strong>(${previewStep}/${draft.questions.length}) ${escapeHtml(title)}</strong> · Alex Lim</div>
          <p class="leading-relaxed break-words">${escapeHtml(q.prompt || '(Question prompt)')}</p>
          ${['consent', 'acknowledgement', 'buttons'].includes(q.type) ? `
            <div class="pt-2 border-t border-slate-200 dark:border-neutral-700 flex flex-col gap-1.5">
              ${(opts.length ? opts : (q.type === 'acknowledgement' ? ['Yes - I Acknowledge'] : [])).slice(0, 3).map((o) => `<div class="py-1.5 px-2 text-center rounded-lg bg-slate-50 dark:bg-neutral-900 text-emerald-600 dark:text-emerald-400 font-bold break-words">${escapeHtml(o)}</div>`).join('')}
            </div>
          ` : `<div class="text-[11px] italic text-slate-400">Caregiver replies (${escapeHtml(q.type)})</div>`}
        </div>
      `;
    } else {
      bubbleHtml = `
        <div class="wa-bubble-bot max-w-[94%] rounded-2xl rounded-tl-xs p-3.5 shadow-xs space-y-2">
          <p class="font-bold">Review &amp; Confirm</p>
          <div class="space-y-1 text-[11px]">${draft.questions.map((q, i) => `<div class="break-words">${i + 1}. <strong>${escapeHtml(q.shortLabel)}:</strong> …</div>`).join('')}</div>
          <div class="pt-2 border-t border-slate-200 dark:border-neutral-700 grid grid-cols-2 gap-1.5 text-center font-bold text-emerald-600 dark:text-emerald-400">
            <div class="py-1.5 rounded-lg bg-slate-50 dark:bg-neutral-900">Confirm</div>
            <div class="py-1.5 rounded-lg bg-slate-50 dark:bg-neutral-900">Edit</div>
          </div>
        </div>
      `;
    }

    box.innerHTML = `${bubbleHtml}<div class="flex justify-center gap-1.5 pt-2">${dots}</div>`;
  }

  document.getElementById('fb-title')?.addEventListener('input', (e) => { draft.title = e.target.value; renderPreview(); });
  document.getElementById('fb-sender')?.addEventListener('input', (e) => { draft.sender_label = e.target.value; renderPreview(); });
  function updateDeadlineHint() {
    const hintEl = document.getElementById('fb-deadline-hint');
    const clearBtn = document.getElementById('fb-deadline-clear');
    const hasDate = Boolean(draft.deadline_date);
    clearBtn?.classList.toggle('hidden', !hasDate && !draft.deadline_time);
    if (!hintEl) return;

    const epoch = parseSgtDateTimeEpoch(draft.deadline_date, draft.deadline_time);
    if (!epoch) {
      hintEl.className = 'text-[11px] text-slate-400 leading-snug';
      hintEl.textContent = 'Required. Pick a closing date & time (time defaults to 23:59 SGT). Automatically shown in the default parent message.';
      return;
    }
    const isPast = epoch <= Math.floor(Date.now() / 1000);
    if (isPast) {
      hintEl.className = 'text-[11px] font-bold text-amber-600 dark:text-amber-400 leading-snug';
      hintEl.textContent = `Heads-up: ${formatDateTime(epoch)} SGT is already in the past — saving will auto-close this form immediately.`;
    } else {
      hintEl.className = 'text-[11px] font-semibold text-emerald-700 dark:text-emerald-400 leading-snug';
      hintEl.textContent = `Will auto-close on ${formatDateTime(epoch)} SGT (added automatically to the default parent message).`;
    }
  }

  function syncDeadlineFromInputs(autoFillTime = false) {
    const dateEl = document.getElementById('fb-deadline-date');
    const timeEl = document.getElementById('fb-deadline-time');
    draft.deadline_date = String(dateEl?.value || '').trim();
    if (autoFillTime && draft.deadline_date && !String(timeEl?.value || '').trim()) {
      timeEl.value = '23:59';
    }
    draft.deadline_time = String(timeEl?.value || '').trim();
    updateDeadlineHint();
    renderPreview();
  }

  const deadlineDateEl = document.getElementById('fb-deadline-date');
  const deadlineTimeEl = document.getElementById('fb-deadline-time');
  deadlineDateEl?.addEventListener('input', () => syncDeadlineFromInputs(true));
  deadlineDateEl?.addEventListener('change', () => syncDeadlineFromInputs(true));
  deadlineTimeEl?.addEventListener('input', () => syncDeadlineFromInputs(false));
  deadlineTimeEl?.addEventListener('change', () => syncDeadlineFromInputs(false));
  document.getElementById('fb-deadline-clear')?.addEventListener('click', () => {
    draft.deadline_date = '';
    draft.deadline_time = '';
    if (deadlineDateEl) deadlineDateEl.value = '';
    if (deadlineTimeEl) deadlineTimeEl.value = '';
    updateDeadlineHint();
    renderPreview();
  });
  updateDeadlineHint();

  document.getElementById('prev-step-btn')?.addEventListener('click', () => { previewStep = Math.max(0, previewStep - 1); renderPreview(); });
  document.getElementById('next-step-btn')?.addEventListener('click', () => { previewStep = Math.min(draft.questions.length + 1, previewStep + 1); renderPreview(); });

  document.getElementById('mode-toggle')?.addEventListener('click', (e) => {
    const b = e.target.closest('[data-mode]');
    if (!b) return;
    draft.dispatch_mode = b.getAttribute('data-mode');
    document.querySelectorAll('#mode-toggle button').forEach((x) => {
      x.className = x === b ? activeToggleCls : idleToggleCls;
    });
  });

  function insertQuestionAt(targetIdx) {
    const pos = Math.max(0, Math.min(targetIdx, draft.questions.length));
    const uid = `q_${Date.now().toString(36).slice(-4)}_${Math.random().toString(36).slice(2, 4)}`;
    draft.questions.splice(pos, 0, {
      id: uid,
      type: 'text',
      shortLabel: `Q${pos + 1}`,
      prompt: '',
      options: [],
      showIf: null,
      showBranch: false
    });
    previewStep = pos + 1;
    renderQuestions();
    renderPreview();
    const newCard = document.querySelector(`[data-q-card="${pos}"]`);
    const newLabelInput = document.querySelector(`[data-q-label="${pos}"]`);
    if (newCard) {
      newCard.classList.add('ring-2', 'ring-emerald-500');
      newCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
      setTimeout(() => newCard.classList.remove('ring-2', 'ring-emerald-500'), 1400);
    }
    if (newLabelInput) {
      newLabelInput.focus();
      newLabelInput.select();
    }
  }

  document.getElementById('form-preset-toggle')?.addEventListener('click', (e) => {
    const b = e.target.closest('[data-preset]');
    if (!b) return;
    const preset = b.getAttribute('data-preset');
    document.querySelectorAll('#form-preset-toggle button').forEach((x) => {
      x.className = x === b
        ? 'px-2.5 py-1 rounded-lg bg-white dark:bg-neutral-800 text-emerald-700 dark:text-emerald-300 shadow-xs transition-colors'
        : 'px-2.5 py-1 rounded-lg text-slate-500 dark:text-neutral-400 hover:text-slate-800 dark:hover:text-white transition-colors';
    });
    if (preset === 'acknowledgement') {
      draft.questions = [
        {
          id: 'q1',
          type: 'acknowledgement',
          shortLabel: 'Acknowledgement',
          prompt: 'Please read the notice and tap below to acknowledge.',
          options: ['Yes - I Acknowledge'],
          flagOnValues: [],
          showIf: null,
          showBranch: false
        }
      ];
      previewStep = 1;
      renderQuestions();
      renderPreview();
      showToast('Switched to 1-question Acknowledgement (FYI) template.', 'info', 2200);
    } else {
      draft.questions = [
        {
          id: 'q1',
          type: 'consent',
          shortLabel: 'Consent',
          prompt: 'Do you give consent for your child to participate in this activity?',
          options: ['Yes - I Consent', 'No - I Decline'],
          flagOnValues: ['No - I Decline'],
          showIf: null,
          showBranch: false
        },
        {
          id: 'q2',
          type: 'buttons',
          shortLabel: 'Allergies / Medical',
          prompt: 'Does your child have any food allergies or medical conditions we should note?',
          options: ['No', 'Yes'],
          flagOnValues: ['Yes'],
          showIf: { match: 'all', rules: [{ questionId: 'q1', operator: 'equals', value: 'Yes - I Consent' }] },
          showBranch: true
        },
        {
          id: 'q3',
          type: 'text',
          shortLabel: 'Medical Details',
          prompt: 'Please specify the allergy or medical details so teachers can prepare safely:',
          options: [],
          flagIfNonEmpty: true,
          showIf: { match: 'all', rules: [{ questionId: 'q2', operator: 'equals', value: 'Yes' }] },
          showBranch: true
        }
      ];
      previewStep = 1;
      renderQuestions();
      renderPreview();
      showToast('Switched to Consent Form template.', 'info', 2200);
    }
  });

  document.getElementById('btn-add-q-top')?.addEventListener('click', () => {
    insertQuestionAt(0);
  });

  document.getElementById('fb-file')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 10 * 1024 * 1024) {
      await customAlert('File Too Large', 'Max attachment size is 10 MB.', 'error');
      e.target.value = '';
      return;
    }
    uploadingFile = true;
    renderAttachmentBar();
    const reader = new FileReader();
    reader.onload = async () => {
      const base64Data = String(reader.result || '').split(',')[1] || '';
      const up = await apiRequest('/api/forms/upload-reference', {
        method: 'POST',
        body: { formId: draft.id || undefined, fileName: file.name, mimeType: file.type || 'application/pdf', base64Data }
      });
      uploadingFile = false;
      if (up.ok) {
        draft.drive_file_id = up.driveFileId || '';
        draft.drive_file_url = up.driveFileUrl || '';
        draft.drive_file_name = up.fileName || file.name;
        draft.drive_file_mime = up.mimeType || file.type;
        draft.file_sha256 = up.fileSha256 || '';
        draft.wa_media_id = up.waMediaId || '';
        draft.wa_media_uploaded_at = up.waMediaUploadedAt || 0;
        renderAttachmentBar();
        renderPreview();
        showToast('File uploaded & set to link-viewable.', 'success');
      } else {
        renderAttachmentBar();
        showToast(up.error || 'Upload failed', 'error');
      }
      e.target.value = '';
    };
    reader.readAsDataURL(file);
  });

  async function saveForm(andSend) {
    if (!draft.title.trim()) { showToast('Enter a form title.', 'warning'); return; }
    if (!draft.sender_label.trim()) {
      showToast("Enter the Form Owner's Name.", 'warning');
      document.getElementById('fb-sender')?.focus();
      return;
    }
    if (draft.questions.some((q) => !q.prompt.trim())) { showToast('Fill every question prompt.', 'warning'); return; }

    // Validate all multi-condition rules have non-empty values (except 'not_empty')
    for (let qi = 0; qi < draft.questions.length; qi++) {
      const c = normalizeShowIf(draft.questions[qi].showIf);
      if (!c) continue;
      for (const r of c.rules) {
        if (r.operator !== 'not_empty' && !String(r.value || '').trim()) {
          showToast(`Fill in the condition answer value on Question ${qi + 1} (or remove the rule).`, 'warning', 4500);
          return;
        }
      }
    }

    const targetEval = targetingWidget ? targetingWidget.getEvaluation() : null;
    if (targetEval?.isAllExcluded) {
      await customAlert('All Included Students Excluded', 'Your exclusion list removes 100% of the included students (0 final recipients). Please adjust Recipients & Exclusions first.', 'error');
      return;
    }

    if (isSentForm) {
      const activeWarnings = [];
      for (const q of draft.questions) {
        const orig = originalQuestionById[q.id];
        const ansCnt = answeredCountByQid[q.id] || 0;
        if (!orig || ansCnt === 0) continue;
        if (orig.type !== q.type) {
          activeWarnings.push(`• "${q.shortLabel || q.id}" type changed (${orig.type} → ${q.type}) with ${ansCnt} existing response(s).`);
        }
        if (['consent', 'buttons', 'list'].includes(q.type)) {
          const newOptSet = new Set((q.options || []).map((o) => o.toLowerCase()));
          const removedUsed = [...(recordedValuesByQid[q.id] || [])].filter((v) => !newOptSet.has(v.toLowerCase()));
          if (removedUsed.length > 0) {
            activeWarnings.push(`• "${q.shortLabel || q.id}" removed option(s) already chosen by caregivers: ${removedUsed.join(', ')}.`);
          }
        }
      }

      const confirmMsg = activeWarnings.length
        ? `This form has already been sent (${existingFunnel.total} session(s)). Your changes affect answered questions:\n\n${activeWarnings.join('\n')}\n\nExisting completed responses keep their confirmed snapshot. Save these changes anyway?`
        : `This form has already been sent to ${existingFunnel.total} session(s). Existing completed responses remain unchanged; updates will apply to new and unfinished sessions.\n\nSave changes?`;

      const ok = await customConfirm(
        activeWarnings.length ? 'Confirm Active Form Edits' : 'Save Changes to Sent Form?',
        confirmMsg,
        'Save Changes',
        activeWarnings.length > 0
      );
      if (!ok) return;
    }

    // Always read latest DOM values in case browser updated date/time without firing change before click
    const liveDateEl = document.getElementById('fb-deadline-date');
    const liveTimeEl = document.getElementById('fb-deadline-time');
    if (liveDateEl) draft.deadline_date = String(liveDateEl.value || '').trim();
    if (liveTimeEl) draft.deadline_time = String(liveTimeEl.value || '').trim();
    const deadlineAt = parseSgtDateTimeEpoch(draft.deadline_date, draft.deadline_time);
    if (!deadlineAt) {
      showToast('Please set the Auto-Close Date & Time (SGT).', 'warning', 4000);
      const box = document.getElementById('fb-deadline-box');
      if (box) {
        box.classList.add('ring-2', 'ring-rose-500');
        box.scrollIntoView({ behavior: 'smooth', block: 'center' });
        setTimeout(() => box.classList.remove('ring-2', 'ring-rose-500'), 1800);
      }
      liveDateEl?.focus();
      return;
    }

    const cleanQuestions = draft.questions.map(({ showBranch, ...q }) => ({
      ...q,
      showIf: normalizeShowIf(q.showIf)
    }));
    const targetConfig = targetingWidget ? targetingWidget.getConfig() : draft.target_config;

    const res = await apiRequest('/api/forms', {
      method: 'POST',
      body: {
        id: draft.id || undefined,
        title: draft.title.trim(),
        sender_label: draft.sender_label.trim(),
        description: draft.description,
        deadline_at: deadlineAt,
        dual_caregiver_mode: draft.dual_caregiver_mode,
        dispatch_mode: draft.dispatch_mode,
        drive_file_id: draft.drive_file_id,
        drive_file_url: draft.drive_file_url,
        drive_file_name: draft.drive_file_name,
        drive_file_mime: draft.drive_file_mime,
        file_sha256: draft.file_sha256,
        wa_media_id: draft.wa_media_id,
        wa_media_uploaded_at: draft.wa_media_uploaded_at,
        questions: cleanQuestions,
        target_config: targetConfig,
        status: isSentForm ? 'active' : (andSend ? 'active' : 'draft')
      }
    });
    if (!res.ok) { await customAlert('Save Failed', res.error || 'Could not save form', 'error'); return; }
    LiveSync.emit('forms', { id: res.id });
    showToast(isEditing ? `Updated (${res.short_code}).` : `Saved (${res.short_code}).`, 'success');
    if (andSend) {
      openSendFormModal(res.id, () => { window.location.hash = `#/forms/${encodeURIComponent(res.id)}`; }, targetConfig);
    } else {
      window.location.hash = `#/forms/${encodeURIComponent(res.id)}`;
    }
  }

  document.getElementById('btn-save-draft')?.addEventListener('click', () => saveForm(false));
  document.getElementById('btn-save-and-send')?.addEventListener('click', () => saveForm(true));

  renderAttachmentBar();
  renderQuestions();
  renderPreview();
}
