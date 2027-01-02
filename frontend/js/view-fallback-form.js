// Streamlined Public Fallback Consent Form (One Question at a Time + Senior-Friendly Edit Picker)

import { apiRequest } from './api.js';
import { escapeHtml, icon, showToast } from './ui.js';

export async function renderFallbackFormView(container, token) {
  container.innerHTML = `<div class="max-w-md mx-auto py-16 text-center text-xs text-slate-400">Loading...</div>`;
  const res = await apiRequest(`/api/public/respond/${encodeURIComponent(token)}`);
  if (!res.ok) {
    container.innerHTML = `
      <div class="max-w-md mx-auto py-12">
        <div class="p-6 rounded-2xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-center space-y-2">
          <div class="w-10 h-10 mx-auto rounded-full bg-rose-100 dark:bg-rose-900 text-rose-600 flex items-center justify-center">${icon('alert', 'w-5 h-5')}</div>
          <h1 class="text-base font-extrabold text-rose-700 dark:text-rose-300">Invalid Link</h1>
          <p class="text-xs text-rose-600 dark:text-rose-400">${escapeHtml(res.error || 'Link expired.')}</p>
        </div>
      </div>
    `;
    return;
  }

  const { session, form } = res;
  const allQs = form.questions || [];
  const isEditingExisting = session.status === 'completed' || session.status === 'declined';
  const canEditExisting = isEditingExisting && form.status === 'active';

  const answers = {};
  for (const [qid, val] of Object.entries(session.answers || {})) {
    if (qid.startsWith('__')) continue;
    if (val && typeof val === 'object' && val.skipped) continue;
    if (val !== undefined && val !== null && val !== '') answers[qid] = val;
  }

  let stepIdx = 0;
  let singleEditMode = false;
  let followUpGuide = '';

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

  function evalRule(rule, ansObj) {
    const prev = ansObj ? ansObj[rule.questionId] : undefined;
    if (prev === undefined || prev === null || prev === '') return false;
    if (typeof prev === 'object' && prev.skipped) return false;
    const actual = (typeof prev === 'object' ? String(prev.value ?? prev.label ?? '') : String(prev)).trim();
    if (!actual) return false;
    if (rule.operator === 'not_empty') return true;
    const target = String(rule.value ?? '').trim().toLowerCase();
    const actualLow = actual.toLowerCase();
    if (rule.operator === 'not_equals') return actualLow !== target;
    if (rule.operator === 'contains') return target.length > 0 && actualLow.includes(target);
    return actualLow === target;
  }

  function getApplicable(ansObj = answers) {
    const out = [];
    const visibleIds = new Set();
    for (const q of allQs) {
      const cond = normalizeShowIf(q.showIf);
      if (!cond) {
        out.push(q);
        if (q.id) visibleIds.add(q.id);
        continue;
      }
      const visAns = {};
      for (const vid of visibleIds) {
        if (ansObj && Object.prototype.hasOwnProperty.call(ansObj, vid)) visAns[vid] = ansObj[vid];
      }
      const ok = cond.match === 'any'
        ? cond.rules.some((r) => evalRule(r, visAns))
        : cond.rules.every((r) => evalRule(r, visAns));
      if (ok) {
        out.push(q);
        if (q.id) visibleIds.add(q.id);
      }
    }
    return out;
  }

  function pruneInapplicableAnswers() {
    let changed = true;
    while (changed) {
      changed = false;
      const appIds = new Set(getApplicable(answers).map((q) => q.id));
      for (const k of Object.keys(answers)) {
        if (!appIds.has(k)) {
          delete answers[k];
          changed = true;
        }
      }
    }
  }

  function renderHeaderShell(pct) {
    return `
      <div class="p-4 rounded-2xl bg-white dark:bg-neutral-950 border border-slate-200/80 dark:border-neutral-800">
        <div class="flex items-start justify-between gap-2">
          <div class="min-w-0">
            <h1 class="text-base font-extrabold leading-snug">${escapeHtml(form.title)}</h1>
            <p class="mt-0.5 text-[11px] text-slate-400">${escapeHtml(session.student_name)} (${escapeHtml(session.class_name)}) · ${escapeHtml(form.sender_label)}</p>
          </div>
          ${form.drive_file_url ? `
            <a href="${escapeHtml(form.drive_file_url)}" target="_blank" rel="noopener" title="${escapeHtml(form.drive_file_name)}"
              class="p-2 rounded-xl bg-teal-50 dark:bg-teal-950/60 text-teal-700 dark:text-teal-300 border border-teal-200 dark:border-teal-800 shrink-0">
              ${icon('clip', 'w-4 h-4')}
            </a>
          ` : ''}
        </div>
        <div class="mt-3 h-1.5 rounded-full bg-slate-100 dark:bg-neutral-900 overflow-hidden">
          <div class="h-full bg-emerald-500 transition-all" style="width:${pct}%"></div>
        </div>
      </div>
    `;
  }

  function renderEditPicker(returnTo = 'review') {
    pruneInapplicableAnswers();
    const applicable = getApplicable();
    const applicableIds = new Set(applicable.map((q) => q.id));

    container.innerHTML = `
      <div class="max-w-md mx-auto pt-4 space-y-3">
        ${renderHeaderShell(100)}
        <div class="p-5 rounded-2xl bg-white dark:bg-neutral-950 border border-slate-200/80 dark:border-neutral-800 shadow-xs space-y-3.5">
          <div>
            <h2 class="text-base font-extrabold">What would you like to change?</h2>
            <p class="mt-0.5 text-xs text-slate-500 dark:text-neutral-400">Tap a question to change it, or restart from Question 1.</p>
          </div>

          <div class="space-y-2">
            ${allQs.map((q, idx) => {
              const isApp = applicableIds.has(q.id);
              const a = answers[q.id];
              const val = a ? (typeof a === 'object' ? (a.label || a.value || '') : String(a)) : 'Not answered';
              if (!isApp) {
                return `
                  <div class="p-3 rounded-xl border border-dashed border-slate-200 dark:border-neutral-800 bg-slate-50/40 dark:bg-black/40 opacity-65 flex items-center justify-between gap-2 text-xs">
                    <div class="min-w-0">
                      <div class="font-semibold text-slate-400 italic">${idx + 1}. ${escapeHtml(q.shortLabel || q.prompt)}</div>
                      <div class="text-[11px] text-slate-400">Not needed based on your answers</div>
                    </div>
                    <span class="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-neutral-900 text-slate-400 text-[10px] font-bold uppercase shrink-0">NA</span>
                  </div>
                `;
              }
              return `
                <button type="button" data-edit-qid="${escapeHtml(q.id)}"
                  class="w-full text-left p-3.5 rounded-xl border border-slate-200 dark:border-neutral-700 hover:border-emerald-500 hover:bg-emerald-50/40 dark:hover:bg-emerald-950/30 transition-colors flex items-center justify-between gap-3">
                  <div class="min-w-0">
                    <div class="text-xs font-extrabold text-slate-900 dark:text-white">${idx + 1}. ${escapeHtml(q.shortLabel || q.prompt)}</div>
                    <div class="mt-0.5 text-xs text-emerald-700 dark:text-emerald-400 font-semibold break-words">${escapeHtml(val)}</div>
                  </div>
                  <span class="shrink-0 inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-neutral-900 text-xs font-bold text-slate-700 dark:text-neutral-200">
                    Change ${icon('chevRight', 'w-3.5 h-3.5')}
                  </span>
                </button>
              `;
            }).join('')}
          </div>

          <div class="pt-2 border-t border-slate-100 dark:border-neutral-800 flex gap-2">
            <button id="fb-picker-back" type="button" class="px-4 py-2.5 rounded-xl border border-slate-300 dark:border-neutral-700 text-xs font-bold">
              Back
            </button>
            <button id="fb-picker-restart" type="button" class="flex-1 py-2.5 rounded-xl border border-rose-300 dark:border-rose-800 bg-rose-50/70 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 hover:bg-rose-100 dark:hover:bg-rose-950/70 text-xs font-bold inline-flex items-center justify-center gap-1.5">
              ${icon('sync', 'w-3.5 h-3.5')} Restart Whole Form
            </button>
          </div>
        </div>
      </div>
    `;

    container.querySelectorAll('[data-edit-qid]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const qid = btn.getAttribute('data-edit-qid');
        const app = getApplicable();
        const idx = app.findIndex((q) => q.id === qid);
        if (idx < 0) return;
        singleEditMode = true;
        followUpGuide = '';
        stepIdx = idx;
        renderStep();
      });
    });

    container.querySelector('#fb-picker-restart')?.addEventListener('click', () => {
      for (const k of Object.keys(answers)) delete answers[k];
      singleEditMode = false;
      followUpGuide = '';
      stepIdx = 0;
      renderStep();
    });

    container.querySelector('#fb-picker-back')?.addEventListener('click', () => {
      if (returnTo === 'recorded') renderRecordedScreen();
      else {
        singleEditMode = false;
        stepIdx = getApplicable().length;
        renderStep();
      }
    });
  }

  function renderRecordedScreen() {
    const ansListHtml = allQs.map((q, i) => {
      const a = session.answers?.[q.id];
      const isSkipped = a === undefined || a === null || a === '' || (typeof a === 'object' && a.skipped);
      const val = isSkipped ? 'NA · Skipped' : (typeof a === 'object' ? (a.label || a.value || '') : String(a));
      return `
        <div class="flex items-center justify-between gap-2 py-1.5 border-b border-slate-100 dark:border-neutral-800 last:border-0 text-left text-xs">
          <span class="${isSkipped ? 'text-slate-400 italic' : 'text-slate-500 dark:text-neutral-400 font-semibold'}">${i + 1}. ${escapeHtml(q.shortLabel || q.prompt)}</span>
          <span class="${isSkipped ? 'text-slate-400 italic text-[11px]' : 'font-bold text-slate-900 dark:text-white'} text-right">${escapeHtml(val)}</span>
        </div>
      `;
    }).join('');

    container.innerHTML = `
      <div class="max-w-md mx-auto py-10">
        <div class="p-6 rounded-2xl bg-white dark:bg-neutral-950 border border-emerald-200 dark:border-emerald-900/70 text-center space-y-3 shadow-sm">
          <div class="w-12 h-12 mx-auto rounded-full bg-emerald-100 dark:bg-emerald-900 text-emerald-600 dark:text-emerald-300 flex items-center justify-center">${icon('check', 'w-7 h-7')}</div>
          <div>
            <h1 class="text-base font-extrabold text-emerald-800 dark:text-emerald-300">Consent Recorded</h1>
            <p class="mt-0.5 text-xs text-slate-600 dark:text-neutral-300"><strong>${escapeHtml(form.title)}</strong> · ${escapeHtml(session.student_name)} (${escapeHtml(session.class_name)})</p>
            <span class="mt-1.5 inline-block text-[10px] font-mono uppercase px-2 py-0.5 rounded-full bg-emerald-200/70 dark:bg-emerald-900 text-emerald-800 dark:text-emerald-200">${escapeHtml(session.status === 'declined' ? 'completed' : session.status)}</span>
          </div>
          ${allQs.length ? `<div class="p-3 rounded-xl bg-slate-50 dark:bg-black border border-slate-200/80 dark:border-neutral-800">${ansListHtml}</div>` : ''}
          ${canEditExisting ? `
            <button id="fb-reedit-btn" type="button" class="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold inline-flex items-center justify-center gap-1.5 transition-colors">
              ${icon('edit', 'w-4 h-4')} Edit Response
            </button>
          ` : form.status === 'closed' ? `
            <div class="p-2.5 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900/60 text-[11px] text-rose-700 dark:text-rose-300 font-semibold inline-flex items-center justify-center gap-1.5 w-full">
              ${icon('lock', 'w-3.5 h-3.5')} This form is closed and no longer accepts edits.
            </div>
          ` : ''}
        </div>
      </div>
    `;
    container.querySelector('#fb-reedit-btn')?.addEventListener('click', () => {
      renderEditPicker('recorded');
    });
  }

  function advanceAfterAnswer(answeredQId) {
    pruneInapplicableAnswers();
    const nextApp = getApplicable();
    const pos = nextApp.findIndex((x) => x.id === answeredQId);

    if (singleEditMode) {
      let missingIdx = -1;
      for (let i = Math.max(0, pos + 1); i < nextApp.length; i++) {
        if (!answers[nextApp[i].id]) { missingIdx = i; break; }
      }
      if (missingIdx < 0) {
        missingIdx = nextApp.findIndex((x) => !answers[x.id]);
      }
      if (missingIdx >= 0) {
        followUpGuide = 'Based on your new answer, please answer this question too:';
        stepIdx = missingIdx;
      } else {
        singleEditMode = false;
        followUpGuide = '';
        stepIdx = nextApp.length; // Jump straight to Confirm Answers!
      }
    } else {
      followUpGuide = '';
      stepIdx = pos >= 0 ? pos + 1 : stepIdx + 1;
    }
    renderStep();
  }

  function renderStep() {
    const applicable = getApplicable();
    const maxTotal = Math.max(allQs.length, applicable.length);
    const isReview = stepIdx >= applicable.length;
    const currentQ = isReview ? null : applicable[stepIdx];
    const displayNum = currentQ ? (allQs.findIndex((x) => x.id === currentQ.id) + 1 || (stepIdx + 1)) : maxTotal;
    const pct = isReview ? 100 : Math.min(100, Math.round(((displayNum - 0.5) / Math.max(1, maxTotal)) * 100));

    container.innerHTML = `
      <div class="max-w-md mx-auto pt-4 space-y-3">
        ${renderHeaderShell(pct)}
        <div class="p-5 rounded-2xl bg-white dark:bg-neutral-950 border border-slate-200/80 dark:border-neutral-800 shadow-xs" id="fb-step-card"></div>
      </div>
    `;

    const card = document.getElementById('fb-step-card');
    if (isReview) {
      const applicableIds = new Set(applicable.map((q) => q.id));
      const summaryRows = allQs.map((q, i) => {
        const a = answers[q.id];
        const isSkipped = !applicableIds.has(q.id) || a === undefined || a === null || a === '' || (typeof a === 'object' && a.skipped);
        if (isSkipped) {
          return `
            <div class="p-2.5 rounded-xl bg-slate-50/40 dark:bg-black/40 border border-dashed border-slate-200 dark:border-neutral-800 flex items-center justify-between gap-2 opacity-75">
              <span class="text-slate-400 italic font-medium flex items-center gap-1.5">
                <span class="w-4 h-4 rounded-full bg-slate-200 dark:bg-neutral-800 text-slate-500 dark:text-neutral-400 text-[10px] font-bold flex items-center justify-center shrink-0">–</span>
                <span>${i + 1}. ${escapeHtml(q.shortLabel || q.prompt)}</span>
              </span>
              <span class="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-neutral-900 text-slate-400 dark:text-neutral-500 text-[10px] font-bold uppercase shrink-0" title="Skipped based on previous answers">NA · Skipped</span>
            </div>
          `;
        }
        const val = typeof a === 'object' ? (a.label || a.value || '') : String(a);
        return `
          <div class="p-2.5 rounded-xl bg-slate-50 dark:bg-neutral-900/80 border border-emerald-200/70 dark:border-emerald-900/60 flex items-center justify-between gap-2">
            <span class="text-slate-600 dark:text-neutral-300 font-semibold flex items-center gap-1.5">
              <span class="text-emerald-600 dark:text-emerald-400 shrink-0">${icon('check', 'w-4 h-4')}</span>
              <span>${i + 1}. ${escapeHtml(q.shortLabel || q.prompt)}</span>
            </span>
            <span class="font-bold text-right text-slate-900 dark:text-white">${escapeHtml(val)}</span>
          </div>
        `;
      }).join('');

      card.innerHTML = `
        <h2 class="text-sm font-extrabold mb-3">Confirm Answers (${allQs.length}/${allQs.length})</h2>
        <div class="space-y-2 text-xs mb-4">${summaryRows}</div>
        <div class="flex gap-2">
          <button id="fb-edit-btn" type="button" class="flex-1 py-2.5 rounded-xl border border-slate-300 dark:border-neutral-700 text-xs font-bold">Edit</button>
          <button id="fb-submit-btn" type="button" class="flex-1 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold inline-flex items-center justify-center gap-1.5">${icon('check', 'w-4 h-4')} Submit</button>
        </div>
      `;
      card.querySelector('#fb-edit-btn')?.addEventListener('click', () => renderEditPicker('review'));
      card.querySelector('#fb-submit-btn')?.addEventListener('click', async () => {
        const btn = card.querySelector('#fb-submit-btn');
        btn.disabled = true; btn.textContent = 'Submitting...';
        const payloadAnswers = {};
        for (const q of allQs) {
          const a = answers[q.id];
          const isSkipped = !applicableIds.has(q.id) || a === undefined || a === null || a === '' || (typeof a === 'object' && a.skipped);
          payloadAnswers[q.id] = isSkipped ? { label: 'NA', value: 'NA', skipped: true } : a;
        }
        const r = await apiRequest(`/api/public/respond/${encodeURIComponent(token)}`, { method: 'POST', body: { answers: payloadAnswers, allow_edit: isEditingExisting } });
        if (r.ok) { showToast(isEditingExisting ? 'Response updated!' : 'Recorded!', 'success'); renderFallbackFormView(container, token); }
        else { btn.disabled = false; btn.textContent = 'Submit'; showToast(r.error || 'Failed', 'error'); }
      });
      return;
    }

    const q = currentQ;
    const opts = Array.isArray(q.options) && q.options.length
      ? q.options
      : (q.type === 'acknowledgement' ? ['Yes - I Acknowledge'] : []);
    const isChoice = ['consent', 'acknowledgement', 'buttons', 'list'].includes(q.type) && opts.length > 0;
    const prevVal = answers[q.id]?.label || answers[q.id]?.value || '';

    card.innerHTML = `
      ${followUpGuide ? `<div class="mb-3 p-2.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200 text-xs font-semibold">${escapeHtml(followUpGuide)}</div>` : ''}
      <div class="text-[10px] font-bold uppercase text-slate-400 mb-1">Question ${displayNum} / ${maxTotal}</div>
      <h2 class="text-sm sm:text-base font-bold mb-4">${escapeHtml(q.prompt)}</h2>
      ${isChoice ? `
        <div class="space-y-2">
          ${opts.map((o) => {
            const lbl = o.label || o;
            const isSelected = prevVal && prevVal.toLowerCase() === String(lbl).toLowerCase();
            return `
              <button type="button" data-choice="${escapeHtml(lbl)}"
                class="w-full text-left px-4 py-3 rounded-xl border ${isSelected ? 'border-emerald-500 bg-emerald-50/60 dark:bg-emerald-950/50' : 'border-slate-200 dark:border-neutral-700 hover:border-emerald-500 hover:bg-emerald-50/50 dark:hover:bg-emerald-950/40'} text-sm font-bold flex items-center justify-between transition-colors">
                <span>${escapeHtml(lbl)}</span>
                ${icon('chevRight', 'w-4 h-4 text-slate-400')}
              </button>
            `;
          }).join('')}
        </div>
      ` : `
        <div class="space-y-3">
          <input id="fb-q-input" type="${q.type === 'number' ? 'number' : q.type === 'date' ? 'date' : 'text'}" value="${escapeHtml(prevVal)}"
            placeholder="Your answer..."
            class="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 dark:border-neutral-700 bg-slate-50 dark:bg-black text-sm" />
          <button id="fb-next-btn" type="button" class="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-bold">${singleEditMode ? 'Save & Continue' : 'Next'}</button>
        </div>
      `}
      ${singleEditMode ? `<button id="fb-back-picker" type="button" class="mt-3 text-xs font-bold text-slate-400 hover:text-slate-600">← Back to question list</button>` : (stepIdx > 0 ? `<button id="fb-back-btn" type="button" class="mt-3 text-xs font-bold text-slate-400 hover:text-slate-600">← Back</button>` : '')}
    `;

    card.querySelectorAll('[data-choice]').forEach((b) => {
      b.addEventListener('click', () => {
        const val = b.getAttribute('data-choice');
        answers[q.id] = { label: val, value: val };
        advanceAfterAnswer(q.id);
      });
    });

    card.querySelector('#fb-next-btn')?.addEventListener('click', () => {
      const val = (card.querySelector('#fb-q-input')?.value || '').trim();
      if (!val) { showToast('Please enter an answer.', 'warning'); return; }
      answers[q.id] = { label: val, value: q.type === 'number' ? Number(val) : val };
      advanceAfterAnswer(q.id);
    });

    card.querySelector('#fb-back-picker')?.addEventListener('click', () => renderEditPicker('review'));
    card.querySelector('#fb-back-btn')?.addEventListener('click', () => { stepIdx = Math.max(0, stepIdx - 1); renderStep(); });
  }

  if (session.status === 'superseded') {
    container.innerHTML = `
      <div class="max-w-md mx-auto py-12">
        <div class="p-6 rounded-2xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-center space-y-2">
          <div class="w-12 h-12 mx-auto rounded-full bg-emerald-100 dark:bg-emerald-900 text-emerald-600 dark:text-emerald-300 flex items-center justify-center">${icon('check', 'w-7 h-7')}</div>
          <h1 class="text-base font-extrabold text-emerald-800 dark:text-emerald-300">Already Completed</h1>
          <p class="text-xs text-slate-600 dark:text-neutral-300">Consent for <strong>${escapeHtml(form.title)}</strong> (${escapeHtml(session.student_name)}) has already been submitted by another registered caregiver.</p>
        </div>
      </div>
    `;
    return;
  }

  if (isEditingExisting) {
    renderRecordedScreen();
    return;
  }

  if (form.status && form.status !== 'active') {
    container.innerHTML = `
      <div class="max-w-md mx-auto py-12">
        <div class="p-6 rounded-2xl bg-white dark:bg-neutral-950 border border-rose-200 dark:border-rose-900/70 text-center space-y-2.5 shadow-sm">
          <div class="w-12 h-12 mx-auto rounded-full bg-rose-100 dark:bg-rose-950/70 text-rose-600 dark:text-rose-400 flex items-center justify-center">${icon('lock', 'w-6 h-6')}</div>
          <h1 class="text-base font-extrabold text-rose-700 dark:text-rose-300">Form Closed</h1>
          <p class="text-xs text-slate-600 dark:text-neutral-300"><strong>${escapeHtml(form.title)}</strong> is currently closed and is no longer accepting new responses or edits.</p>
          <p class="text-[11px] text-slate-400">Please contact ${escapeHtml(form.sender_label || 'the school office')} if you need assistance.</p>
        </div>
      </div>
    `;
    return;
  }

  renderStep();
}
