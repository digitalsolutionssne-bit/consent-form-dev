// Dynamic & Customizable Form Analytics Visualization Engine
// Pure SVG + Tailwind charts (Bar, Donut, Column, Stacked by Class/Level) with Cross-Filtering & Persistence

import { escapeHtml, icon, openCustomModal, showToast } from './ui.js';
import { deriveStudentLevel } from './targeting.js';

const PALETTE = [
  '#10b981', // emerald
  '#0ea5e9', // sky
  '#f59e0b', // amber
  '#f43f5e', // rose
  '#8b5cf6', // violet
  '#14b8a6', // teal
  '#ec4899', // pink
  '#64748b'  // slate
];

const STATUS_COLORS = {
  Completed: '#10b981',
  Declined: '#f43f5e',
  Pending: '#0ea5e9',
  'In Progress': '#f59e0b',
  Failed: '#e11d48',
  Superseded: '#71717a'
};

export function normalizeStatusGroup(status) {
  if (status === 'completed' || status === 'declined') return 'Completed';
  if (status === 'failed') return 'Failed';
  if (status === 'superseded') return 'Superseded';
  if (status === 'in_progress' || status === 'awaiting_confirmation') return 'In Progress';
  return 'Pending';
}

export function getAnswerText(session, qId) {
  const raw = session?.answers?.[qId];
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw === 'object' && raw.skipped) return 'NA';
  const lbl = typeof raw === 'object' ? String(raw.label || raw.value || '') : String(raw);
  return lbl.trim();
}

export function getColorForLabel(label, idx = 0) {
  if (STATUS_COLORS[label]) return STATUS_COLORS[label];
  const low = String(label || '').toLowerCase();
  if (low.includes('yes - i consent') || low.includes('acknowledge') || low === 'consented' || low === 'clear') return '#10b981';
  if (low.includes('decline') || low.includes('flagged') || low === 'failed') return '#f43f5e';
  if (low === 'na' || low === 'unanswered') return '#52525b';
  return PALETTE[idx % PALETTE.length];
}

function storageKey(formId) {
  return `cf_dash_layout_v1_${formId}`;
}

export function buildDefaultLayout(questions) {
  const widgets = [
    { id: 'w_status', metric: 'status', chartType: 'donut', span: 1, title: 'Response Status' },
    { id: 'w_class', metric: 'status', chartType: 'by_class', span: 1, title: 'Progress by Class' }
  ];
  (questions || []).forEach((q, idx) => {
    const label = `Q${idx + 1}. ${q.shortLabel || q.prompt?.slice(0, 26) || `Question ${idx + 1}`}`;
    widgets.push({
      id: `w_q_${q.id}`,
      metric: `q:${q.id}`,
      chartType: 'bar',
      span: 1,
      title: label
    });
  });
  return {
    showKpis: true,
    showCharts: true,
    widgets
  };
}

export function loadDashboardLayout(formId, questions) {
  const fallback = buildDefaultLayout(questions);
  try {
    const raw = localStorage.getItem(storageKey(formId));
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.widgets)) return fallback;
    const validQIds = new Set((questions || []).map((q) => `q:${q.id}`));
    const cleaned = parsed.widgets.filter((w) => {
      if (!w || !w.metric) return false;
      if (w.metric.startsWith('q:')) return validQIds.has(w.metric);
      return ['status', 'alerts'].includes(w.metric);
    });
    return {
      showKpis: parsed.showKpis !== false,
      showCharts: parsed.showCharts !== false,
      widgets: cleaned.length ? cleaned : fallback.widgets
    };
  } catch {
    return fallback;
  }
}

export function saveDashboardLayout(formId, layout) {
  try {
    localStorage.setItem(storageKey(formId), JSON.stringify(layout));
  } catch {
    // Ignore storage quota errors
  }
}

export function resetDashboardLayout(formId, questions) {
  try { localStorage.removeItem(storageKey(formId)); } catch {}
  return buildDefaultLayout(questions);
}

// Compute aggregated series for a widget
function computeSeries(widget, sessions, questions) {
  const qMap = new Map((questions || []).map((q) => [q.id, q]));
  const getValueForSession = (s) => {
    if (widget.metric === 'status') return normalizeStatusGroup(s.status);
    if (widget.metric === 'alerts') return s.has_alert_flag ? 'Flagged' : 'Clear';
    if (widget.metric.startsWith('q:')) {
      const qid = widget.metric.slice(2);
      const ans = getAnswerText(s, qid);
      if (!ans) return 'Unanswered';
      return ans;
    }
    return '';
  };

  if (widget.chartType === 'by_class' || widget.chartType === 'by_level') {
    const groupByLevel = widget.chartType === 'by_level';
    const buckets = new Map();
    const seriesKeys = new Set();

    for (const s of sessions) {
      const bucketKey = groupByLevel
        ? deriveStudentLevel({ grade: s.grade, class_name: s.class_name })
        : (s.class_name || 'Unassigned');
      const val = getValueForSession(s);
      if (!buckets.has(bucketKey)) buckets.set(bucketKey, { total: 0, counts: {} });
      const b = buckets.get(bucketKey);
      b.total++;
      b.counts[val] = (b.counts[val] || 0) + 1;
      seriesKeys.add(val);
    }

    const keys = [...seriesKeys];
    const rows = [...buckets.entries()]
      .sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }))
      .map(([bucket, data]) => ({ bucket, total: data.total, counts: data.counts }));

    return { mode: 'stacked', groupDim: groupByLevel ? 'level' : 'class', keys, rows, total: sessions.length };
  }

  // Flat distribution (Bar, Donut, Column)
  const counts = new Map();
  let total = 0;
  const isQuestion = widget.metric.startsWith('q:');
  const qObj = isQuestion ? qMap.get(widget.metric.slice(2)) : null;

  for (const s of sessions) {
    const val = getValueForSession(s);
    // For question charts, keep real answers (skip empty & NA so charts focus on actual responses; show NA if only NA exists)
    if (isQuestion && (val === 'Unanswered' || val === 'NA')) continue;
    counts.set(val, (counts.get(val) || 0) + 1);
    total++;
  }

  const items = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([label, count], idx) => ({
      label,
      count,
      pct: total ? Math.round((count / total) * 100) : 0,
      color: getColorForLabel(label, idx)
    }));

  return { mode: 'flat', items, total, qObj };
}

function renderDonutSvg(items, total, metric, activeFilter) {
  if (!total || !items.length) {
    return `<div class="py-6 text-center text-[11px] text-slate-400">No responses yet.</div>`;
  }
  const size = 128;
  const r = 46;
  const cx = size / 2;
  const cy = size / 2;
  const circ = 2 * Math.PI * r;
  let offset = 0;

  const segments = items.map((item) => {
    const frac = item.count / total;
    const dash = Math.max(0.5, frac * circ);
    const isActive = activeFilter && activeFilter.metric === metric && activeFilter.value === item.label;
    const seg = `
      <circle cx="${cx}" cy="${cy}" r="${r}" fill="none"
        stroke="${item.color}" stroke-width="${isActive ? 19 : 16}"
        stroke-dasharray="${dash.toFixed(2)} ${(circ - dash).toFixed(2)}"
        stroke-dashoffset="${(-offset).toFixed(2)}"
        data-chart-filter-metric="${escapeHtml(metric)}" data-chart-filter-val="${escapeHtml(item.label)}"
        class="cursor-pointer transition-all hover:opacity-85">
        <title>${escapeHtml(item.label)}: ${item.count} (${item.pct}%)</title>
      </circle>
    `;
    offset += dash;
    return seg;
  }).join('');

  return `
    <div class="flex flex-col sm:flex-row items-center gap-4 pt-1">
      <div class="relative shrink-0" style="width:${size}px;height:${size}px">
        <svg viewBox="0 0 ${size} ${size}" class="w-full h-full -rotate-90">
          <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="currentColor" stroke-width="16" class="text-slate-100 dark:text-neutral-900" />
          ${segments}
        </svg>
        <div class="absolute inset-0 flex flex-col items-center justify-center pointer-events-none">
          <span class="text-lg font-extrabold leading-none">${total}</span>
          <span class="text-[9px] font-bold uppercase text-slate-400 mt-0.5">Total</span>
        </div>
      </div>
      <div class="flex-1 w-full space-y-1.5 min-w-0">
        ${items.slice(0, 6).map((item) => {
          const isActive = activeFilter && activeFilter.metric === metric && activeFilter.value === item.label;
          return `
            <button type="button" data-chart-filter-metric="${escapeHtml(metric)}" data-chart-filter-val="${escapeHtml(item.label)}"
              class="w-full flex items-start justify-between gap-2 px-2 py-1.5 rounded-lg text-[11px] transition-colors text-left ${isActive ? 'bg-emerald-50 dark:bg-emerald-950/60 ring-1 ring-emerald-500 font-bold' : 'hover:bg-slate-50 dark:hover:bg-neutral-900/70'}">
              <span class="flex items-start gap-1.5 min-w-0">
                <span class="w-2.5 h-2.5 mt-1 rounded-full shrink-0" style="background:${item.color}"></span>
                <span class="break-words font-semibold leading-snug">${escapeHtml(item.label)}</span>
              </span>
              <span class="shrink-0 font-bold text-slate-500 dark:text-neutral-400">${item.count} · ${item.pct}%</span>
            </button>
          `;
        }).join('')}
      </div>
    </div>
  `;
}

function renderBarChart(items, total, metric, activeFilter) {
  if (!total || !items.length) {
    return `<div class="py-5 text-center text-[11px] text-slate-400">No responses yet.</div>`;
  }
  return `
    <div class="space-y-2 pt-1">
      ${items.slice(0, 8).map((item) => {
        const isActive = activeFilter && activeFilter.metric === metric && activeFilter.value === item.label;
        return `
          <button type="button" data-chart-filter-metric="${escapeHtml(metric)}" data-chart-filter-val="${escapeHtml(item.label)}"
            class="w-full text-left p-1.5 -mx-1.5 rounded-xl transition-colors ${isActive ? 'bg-emerald-50 dark:bg-emerald-950/50 ring-1 ring-emerald-500' : 'hover:bg-slate-50 dark:hover:bg-neutral-900/60'}">
            <div class="flex justify-between text-[11px] font-semibold mb-1 gap-2">
              <span class="break-words leading-snug">${escapeHtml(item.label)}</span>
              <span class="shrink-0 font-bold text-slate-500 dark:text-neutral-400">${item.count} · ${item.pct}%</span>
            </div>
            <div class="h-2 rounded-full bg-slate-100 dark:bg-neutral-900 overflow-hidden">
              <div class="h-full rounded-full transition-all" style="width:${item.pct}%;background:${item.color}"></div>
            </div>
          </button>
        `;
      }).join('')}
    </div>
  `;
}

function renderColumnChart(items, total, metric, activeFilter) {
  if (!total || !items.length) {
    return `<div class="py-6 text-center text-[11px] text-slate-400">No responses yet.</div>`;
  }
  const top = items.slice(0, 6);
  const maxVal = Math.max(...top.map((i) => i.count), 1);
  return `
    <div class="pt-3">
      <div class="flex items-end justify-around gap-2 h-36 px-1 border-b border-slate-100 dark:border-neutral-800">
        ${top.map((item) => {
          const hPct = Math.max(10, Math.round((item.count / maxVal) * 100));
          const isActive = activeFilter && activeFilter.metric === metric && activeFilter.value === item.label;
          return `
            <button type="button" data-chart-filter-metric="${escapeHtml(metric)}" data-chart-filter-val="${escapeHtml(item.label)}"
              title="${escapeHtml(item.label)}: ${item.count} (${item.pct}%)"
              class="flex-1 max-w-[68px] h-full flex flex-col items-center justify-end gap-1 group cursor-pointer">
              <span class="text-[10px] font-extrabold text-slate-600 dark:text-neutral-300">${item.count}</span>
              <div class="w-full rounded-t-lg transition-all ${isActive ? 'ring-2 ring-emerald-400' : 'group-hover:opacity-85'}"
                style="height:${hPct}%;background:${item.color}"></div>
            </button>
          `;
        }).join('')}
      </div>
      <div class="flex justify-around gap-2 mt-2 px-1">
        ${top.map((item) => `
          <div class="flex-1 max-w-[80px] text-center text-[10px] font-semibold text-slate-500 dark:text-neutral-400 break-words leading-tight" title="${escapeHtml(item.label)}">
            ${escapeHtml(item.label)}
          </div>
        `).join('')}
      </div>
    </div>
  `;
}

function renderStackedChart(series, widget, activeFilter) {
  if (!series.rows.length) {
    return `<div class="py-5 text-center text-[11px] text-slate-400">No recipients yet.</div>`;
  }
  const keyColorMap = new Map(series.keys.map((k, i) => [k, getColorForLabel(k, i)]));
  return `
    <div class="space-y-2.5 pt-1">
      <div class="flex flex-wrap items-center gap-2 text-[10px] font-semibold text-slate-500 dark:text-neutral-400">
        ${series.keys.slice(0, 6).map((k) => `
          <span class="inline-flex items-center gap-1">
            <span class="w-2 h-2 rounded-full" style="background:${keyColorMap.get(k)}"></span>
            <span>${escapeHtml(k)}</span>
          </span>
        `).join('')}
      </div>
      <div class="space-y-2">
        ${series.rows.map((r) => {
          const filterMetric = series.groupDim === 'level' ? 'level' : 'class';
          const isActive = activeFilter && activeFilter.metric === filterMetric && activeFilter.value === r.bucket;
          return `
            <button type="button" data-chart-filter-metric="${filterMetric}" data-chart-filter-val="${escapeHtml(r.bucket)}"
              class="w-full text-left p-1.5 -mx-1.5 rounded-xl transition-colors ${isActive ? 'bg-emerald-50 dark:bg-emerald-950/50 ring-1 ring-emerald-500' : 'hover:bg-slate-50 dark:hover:bg-neutral-900/60'}">
              <div class="flex items-center justify-between text-[11px] font-bold mb-1">
                <span>${escapeHtml(r.bucket)}</span>
                <span class="text-slate-400">${r.total}</span>
              </div>
              <div class="h-2.5 rounded-full bg-slate-100 dark:bg-neutral-900 overflow-hidden flex">
                ${series.keys.map((k) => {
                  const cnt = r.counts[k] || 0;
                  if (!cnt) return '';
                  const pct = (cnt / r.total) * 100;
                  return `<div style="width:${pct.toFixed(1)}%;background:${keyColorMap.get(k)}" title="${escapeHtml(r.bucket)} · ${escapeHtml(k)}: ${cnt}"></div>`;
                }).join('')}
              </div>
            </button>
          `;
        }).join('')}
      </div>
    </div>
  `;
}

export function openAddWidgetModal(questions, onAdd) {
  const metricOptions = [
    { value: 'status', label: 'Response Status (Completed / Pending / Declined / Failed)' },
    { value: 'alerts', label: 'Alert Flags (Flagged vs Clear)' },
    ...(questions || []).map((q, i) => ({
      value: `q:${q.id}`,
      label: `Q${i + 1}. ${q.shortLabel || q.prompt?.slice(0, 35) || `Question ${i + 1}`}`
    }))
  ];

  openCustomModal({
    id: 'addWidgetModal',
    title: 'Add Visualization Widget',
    maxWidth: 'max-w-md',
    bodyHtml: `
      <div class="space-y-3.5 text-xs">
        <div>
          <label class="block text-[11px] font-bold uppercase text-slate-400 mb-1">Data Metric / Question</label>
          <select id="aw-metric" class="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-neutral-700 bg-slate-50 dark:bg-black text-xs font-semibold">
            ${metricOptions.map((m) => `<option value="${escapeHtml(m.value)}">${escapeHtml(m.label)}</option>`).join('')}
          </select>
        </div>

        <div>
          <label class="block text-[11px] font-bold uppercase text-slate-400 mb-1.5">Chart Type</label>
          <div class="grid grid-cols-2 sm:grid-cols-3 gap-1.5" id="aw-type-grid">
            ${[
              ['bar', 'Horizontal Bar'],
              ['donut', 'Donut Ring'],
              ['column', 'Vertical Column'],
              ['by_class', 'By Class'],
              ['by_level', 'By Level']
            ].map(([val, lbl], idx) => `
              <button type="button" data-aw-type="${val}"
                class="px-2.5 py-2 rounded-xl border text-[11px] font-bold transition-colors ${idx === 0 ? 'border-emerald-500 bg-emerald-600 text-white' : 'border-slate-200 dark:border-neutral-800 bg-slate-50 dark:bg-black text-slate-700 dark:text-neutral-200 hover:border-emerald-400'}">
                ${lbl}
              </button>
            `).join('')}
          </div>
        </div>

        <div>
          <label class="block text-[11px] font-bold uppercase text-slate-400 mb-1">Custom Title (Optional)</label>
          <input id="aw-title" type="text" placeholder="Auto-generated from metric"
            class="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-neutral-700 bg-slate-50 dark:bg-black text-xs" />
        </div>

        <div>
          <label class="block text-[11px] font-bold uppercase text-slate-400 mb-1.5">Card Width</label>
          <div class="inline-flex rounded-xl bg-slate-100 dark:bg-neutral-900 p-0.5 font-bold" id="aw-span-toggle">
            <button type="button" data-aw-span="1" class="px-3 py-1 rounded-lg bg-white dark:bg-neutral-950 shadow-xs text-emerald-700 dark:text-emerald-400">Half Width</button>
            <button type="button" data-aw-span="2" class="px-3 py-1 rounded-lg text-slate-500">Full Width</button>
          </div>
        </div>
      </div>
    `,
    footerHtml: `
      <button type="button" data-close-modal class="px-3.5 py-2 rounded-xl border border-slate-300 dark:border-neutral-700 text-xs font-semibold">Cancel</button>
      <button type="button" id="aw-confirm-btn" class="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold inline-flex items-center gap-1.5">${icon('plus', 'w-3.5 h-3.5')} Add Chart</button>
    `,
    onMount: (overlay, close) => {
      let selectedType = 'bar';
      let selectedSpan = 1;

      overlay.querySelectorAll('[data-aw-type]').forEach((b) => b.addEventListener('click', () => {
        selectedType = b.getAttribute('data-aw-type');
        overlay.querySelectorAll('[data-aw-type]').forEach((x) => {
          x.className = x === b
            ? 'px-2.5 py-2 rounded-xl border text-[11px] font-bold transition-colors border-emerald-500 bg-emerald-600 text-white'
            : 'px-2.5 py-2 rounded-xl border text-[11px] font-bold transition-colors border-slate-200 dark:border-neutral-800 bg-slate-50 dark:bg-black text-slate-700 dark:text-neutral-200 hover:border-emerald-400';
        });
      }));

      overlay.querySelectorAll('[data-aw-span]').forEach((b) => b.addEventListener('click', () => {
        selectedSpan = Number(b.getAttribute('data-aw-span')) || 1;
        overlay.querySelectorAll('[data-aw-span]').forEach((x) => {
          x.className = x === b
            ? 'px-3 py-1 rounded-lg bg-white dark:bg-neutral-950 shadow-xs text-emerald-700 dark:text-emerald-400'
            : 'px-3 py-1 rounded-lg text-slate-500';
        });
      }));

      overlay.querySelector('#aw-confirm-btn')?.addEventListener('click', () => {
        const metric = overlay.querySelector('#aw-metric').value;
        const customTitle = overlay.querySelector('#aw-title').value.trim();
        const optText = metricOptions.find((m) => m.value === metric)?.label || 'Chart';
        const suffix = selectedType === 'by_class' ? ' by Class' : (selectedType === 'by_level' ? ' by Level' : '');
        const baseTitle = metric === 'status' ? 'Response Status' : (metric === 'alerts' ? 'Alert Flags' : optText);
        const widget = {
          id: `w_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
          metric,
          chartType: selectedType,
          span: selectedSpan,
          title: customTitle || `${baseTitle}${suffix}`
        };
        close();
        if (typeof onAdd === 'function') onAdd(widget);
      });
    }
  });
}

export function renderVisualizationStudio(containerEl, { formId, sessions, questions, layout, customizeMode, activeFilter, onLayoutChange, onFilterToggle }) {
  if (!containerEl) return;

  if (!layout.showCharts && !customizeMode) {
    containerEl.innerHTML = '';
    return;
  }

  const typeChips = [
    ['bar', 'Bar'],
    ['donut', 'Donut'],
    ['column', 'Col'],
    ['by_class', 'Class'],
    ['by_level', 'Level']
  ];

  containerEl.innerHTML = `
    ${customizeMode ? `
      <div class="mb-3 p-3 rounded-2xl bg-emerald-50/70 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-900/70 flex flex-wrap items-center justify-between gap-2 text-xs">
        <div class="flex flex-wrap items-center gap-3">
          <span class="font-extrabold text-emerald-800 dark:text-emerald-300 inline-flex items-center gap-1.5">
            ${icon('sliders', 'w-4 h-4')} Customize Dashboard
          </span>
          <label class="inline-flex items-center gap-1.5 font-semibold cursor-pointer">
            <input type="checkbox" data-toggle-section="showKpis" ${layout.showKpis ? 'checked' : ''} class="rounded text-emerald-600 focus:ring-emerald-500" />
            <span>KPIs</span>
          </label>
          <label class="inline-flex items-center gap-1.5 font-semibold cursor-pointer">
            <input type="checkbox" data-toggle-section="showCharts" ${layout.showCharts ? 'checked' : ''} class="rounded text-emerald-600 focus:ring-emerald-500" />
            <span>Charts (${layout.widgets.length})</span>
          </label>
        </div>
        <div class="flex items-center gap-1.5">
          <button type="button" data-add-widget class="px-2.5 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-bold inline-flex items-center gap-1">
            ${icon('plus', 'w-3.5 h-3.5')} Add Chart
          </button>
          <button type="button" data-reset-layout class="px-2.5 py-1.5 rounded-xl border border-slate-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 text-[11px] font-bold hover:bg-slate-100 dark:hover:bg-neutral-800">
            Reset
          </button>
        </div>
      </div>
    ` : ''}

    ${layout.showCharts ? `
      ${layout.widgets.length === 0 ? `
        <div class="mb-4 p-6 rounded-2xl border border-dashed border-slate-300 dark:border-neutral-800 text-center space-y-2">
          <div class="text-xs text-slate-400 font-semibold">No charts added yet.</div>
          <button type="button" data-add-widget class="px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold inline-flex items-center gap-1">
            ${icon('plus', 'w-3.5 h-3.5')} Add Visualization
          </button>
        </div>
      ` : `
        <div class="mb-4 grid grid-cols-1 md:grid-cols-2 gap-3" id="viz-widgets-grid">
          ${layout.widgets.map((w, idx) => {
            const series = computeSeries(w, sessions, questions);
            let bodyHtml = '';
            if (series.mode === 'stacked') {
              bodyHtml = renderStackedChart(series, w, activeFilter);
            } else if (w.chartType === 'donut') {
              bodyHtml = renderDonutSvg(series.items, series.total, w.metric, activeFilter);
            } else if (w.chartType === 'column') {
              bodyHtml = renderColumnChart(series.items, series.total, w.metric, activeFilter);
            } else {
              bodyHtml = renderBarChart(series.items, series.total, w.metric, activeFilter);
            }

            return `
              <div data-widget-card="${idx}" class="p-4 rounded-2xl bg-white dark:bg-neutral-950 border ${customizeMode ? 'border-emerald-400/60 dark:border-emerald-800/80' : 'border-slate-200/80 dark:border-neutral-800'} ${w.span === 2 ? 'md:col-span-2' : ''} transition-all">
                <div class="flex flex-wrap items-center justify-between gap-2 mb-2.5">
                  <div class="flex items-center gap-1.5 min-w-0">
                    ${customizeMode ? `
                      <button type="button" draggable="true" data-w-drag="${idx}" title="Drag to reorder" aria-label="Drag widget"
                        class="p-0.5 -ml-1 rounded text-slate-400 hover:text-emerald-500 cursor-grab active:cursor-grabbing shrink-0">
                        ${icon('grip', 'w-4 h-4')}
                      </button>
                    ` : ''}
                    <h3 class="text-xs font-extrabold break-words leading-snug" title="${escapeHtml(w.title)}">${escapeHtml(w.title)}</h3>
                  </div>

                  <div class="flex items-center gap-1 shrink-0">
                    <!-- Inline 1-Click Chart Type Switcher -->
                    <div class="inline-flex rounded-lg bg-slate-100 dark:bg-neutral-900 p-0.5 text-[10px] font-bold">
                      ${typeChips.map(([tKey, tLbl]) => `
                        <button type="button" data-w-type-idx="${idx}" data-w-type-val="${tKey}" title="View as ${tLbl}"
                          class="px-1.5 py-0.5 rounded-md transition-colors ${w.chartType === tKey ? 'bg-white dark:bg-neutral-950 text-emerald-600 dark:text-emerald-400 shadow-xs' : 'text-slate-400 hover:text-slate-700 dark:hover:text-neutral-200'}">
                          ${tLbl}
                        </button>
                      `).join('')}
                    </div>

                    ${customizeMode ? `
                      <button type="button" data-w-move="${idx}" data-w-dir="-1" title="Move earlier" aria-label="Move earlier" ${idx === 0 ? 'disabled' : ''}
                        class="p-1 rounded-lg text-slate-400 hover:bg-slate-100 dark:hover:bg-neutral-800 disabled:opacity-30">
                        ${icon('chevLeft', 'w-3.5 h-3.5')}
                      </button>
                      <button type="button" data-w-move="${idx}" data-w-dir="1" title="Move later" aria-label="Move later" ${idx === layout.widgets.length - 1 ? 'disabled' : ''}
                        class="p-1 rounded-lg text-slate-400 hover:bg-slate-100 dark:hover:bg-neutral-800 disabled:opacity-30">
                        ${icon('chevRight', 'w-3.5 h-3.5')}
                      </button>
                      <button type="button" data-w-span="${idx}" title="${w.span === 2 ? 'Switch to Half Width' : 'Switch to Full Width'}"
                        class="hidden md:inline-flex px-1.5 py-0.5 rounded-lg border border-slate-200 dark:border-neutral-700 text-[10px] font-bold text-slate-500 hover:text-emerald-500">
                        ${w.span === 2 ? '1/2' : 'Full'}
                      </button>
                      <button type="button" data-w-del="${idx}" title="Remove chart" aria-label="Remove chart"
                        class="p-1 rounded-lg text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/50">
                        ${icon('x', 'w-3.5 h-3.5')}
                      </button>
                    ` : ''}
                  </div>
                </div>
                ${bodyHtml}
              </div>
            `;
          }).join('')}
        </div>
      `}
    ` : ''}
  `;

  // Bind Customize Controls
  containerEl.querySelectorAll('[data-toggle-section]').forEach((cb) => {
    cb.addEventListener('change', () => {
      const key = cb.getAttribute('data-toggle-section');
      layout[key] = cb.checked;
      saveDashboardLayout(formId, layout);
      onLayoutChange(layout);
    });
  });

  containerEl.querySelectorAll('[data-add-widget]').forEach((btn) => {
    btn.addEventListener('click', () => {
      openAddWidgetModal(questions, (widget) => {
        layout.showCharts = true;
        layout.widgets.push(widget);
        saveDashboardLayout(formId, layout);
        showToast(`Added "${widget.title}".`, 'success', 2000);
        onLayoutChange(layout);
      });
    });
  });

  containerEl.querySelector('[data-reset-layout]')?.addEventListener('click', () => {
    const fresh = resetDashboardLayout(formId, questions);
    showToast('Dashboard layout reset.', 'info', 2000);
    onLayoutChange(fresh);
  });

  // Inline 1-Click Chart Type Switcher
  containerEl.querySelectorAll('[data-w-type-idx]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.getAttribute('data-w-type-idx'));
      const val = btn.getAttribute('data-w-type-val');
      if (!layout.widgets[idx]) return;
      layout.widgets[idx].chartType = val;
      saveDashboardLayout(formId, layout);
      onLayoutChange(layout);
    });
  });

  // Width toggle, move, delete
  containerEl.querySelectorAll('[data-w-span]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.getAttribute('data-w-span'));
      if (!layout.widgets[idx]) return;
      layout.widgets[idx].span = layout.widgets[idx].span === 2 ? 1 : 2;
      saveDashboardLayout(formId, layout);
      onLayoutChange(layout);
    });
  });

  containerEl.querySelectorAll('[data-w-move]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.getAttribute('data-w-move'));
      const dir = Number(btn.getAttribute('data-w-dir'));
      const target = idx + dir;
      if (target < 0 || target >= layout.widgets.length) return;
      const [moved] = layout.widgets.splice(idx, 1);
      layout.widgets.splice(target, 0, moved);
      saveDashboardLayout(formId, layout);
      onLayoutChange(layout);
    });
  });

  containerEl.querySelectorAll('[data-w-del]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.getAttribute('data-w-del'));
      layout.widgets.splice(idx, 1);
      saveDashboardLayout(formId, layout);
      onLayoutChange(layout);
    });
  });

  // Drag & Drop Widget Reordering in Customize mode
  let dragIdx = -1;
  containerEl.querySelectorAll('[data-w-drag]').forEach((handle) => {
    const idx = Number(handle.getAttribute('data-w-drag'));
    handle.addEventListener('dragstart', (e) => {
      dragIdx = idx;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', String(idx));
      containerEl.querySelector(`[data-widget-card="${idx}"]`)?.classList.add('opacity-40');
    });
    handle.addEventListener('dragend', () => {
      dragIdx = -1;
      containerEl.querySelectorAll('[data-widget-card]').forEach((c) => c.classList.remove('opacity-40', 'ring-2', 'ring-emerald-500'));
    });
  });

  containerEl.querySelectorAll('[data-widget-card]').forEach((card) => {
    const targetIdx = Number(card.getAttribute('data-widget-card'));
    card.addEventListener('dragover', (e) => {
      if (dragIdx < 0 || dragIdx === targetIdx) return;
      e.preventDefault();
      card.classList.add('ring-2', 'ring-emerald-500');
    });
    card.addEventListener('dragleave', () => card.classList.remove('ring-2', 'ring-emerald-500'));
    card.addEventListener('drop', (e) => {
      e.preventDefault();
      const from = dragIdx >= 0 ? dragIdx : Number(e.dataTransfer.getData('text/plain'));
      dragIdx = -1;
      card.classList.remove('ring-2', 'ring-emerald-500');
      if (!Number.isNaN(from) && from !== targetIdx && layout.widgets[from]) {
        const [moved] = layout.widgets.splice(from, 1);
        layout.widgets.splice(targetIdx, 0, moved);
        saveDashboardLayout(formId, layout);
        onLayoutChange(layout);
      }
    });
  });

  // Cross-filtering: click any bar / donut slice / column / stacked row to filter Student Matrix
  containerEl.querySelectorAll('[data-chart-filter-metric]').forEach((el) => {
    el.addEventListener('click', () => {
      const metric = el.getAttribute('data-chart-filter-metric');
      const value = el.getAttribute('data-chart-filter-val');
      if (typeof onFilterToggle === 'function') {
        onFilterToggle(metric, value);
      }
    });
  });
}
