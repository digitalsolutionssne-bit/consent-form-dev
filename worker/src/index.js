/**
 * School WhatsApp Consent Form Platform — Cloudflare Worker (Free Tier, Zero Credit Card)
 *
 * Responsibilities:
 * 1. Single-Origin Reverse Proxy & Transparent Failover:
 *    Primary -> Google AI Studio (HTTP + WebSocket); Failover -> GitHub Pages static assets
 *    on 2 consecutive failed health checks (zero URL change, same-origin HttpOnly auth cookie).
 * 2. Meta WhatsApp Cloud API Webhook Endpoint:
 *    X-Hub-Signature-256 HMAC verification, instant 200 OK, D1 wamid deduplication,
 *    One-Question-at-a-Time Conversational FSM, sibling/multi-form queueing, dual-caregiver rules.
 * 3. Teacher & Admin REST API (D1 SQLite hot system-of-record, GIS OAuth + PBKDF2 bootstrap -> JWT).
 * 4. Cron Trigger (* * * * *):
 *    - Drains D1 dispatch_queue (<=35 msgs/tick, well within 50 subrequest Free Tier cap).
 *    - Flushes D1 sync_outbox batches (HMAC-signed) to Google Apps Script -> Sheets & Drive.
 */

const HEALTH_CACHE_TTL_MS = 12000;
const FAILOVER_STRIKES = 2;
const FAILBACK_STRIKES = 2;
const HEALTH_TIMEOUT_MS = 3500;
const MAX_CRON_DISPATCH_BATCH = 35;
const MAX_CRON_SYNC_BATCH = 50;

// Per-isolate health state for reverse-proxy failover
const proxyHealth = {
  mode: 'primary', // 'primary' | 'failover'
  checkedAt: 0,
  consecutiveFailures: 0,
  consecutiveSuccesses: 0,
  lastError: ''
};

// =========================================================
// UTILITY HELPERS (WEB CRYPTO, JWT, PBKDF2, E.164, IDS)
// =========================================================

const enc = new TextEncoder();

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function isoFromSec(sec) {
  if (!sec) return '';
  return new Date(Number(sec) * 1000).toISOString();
}

function genId(prefix) {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return `${prefix}_${toHex(bytes)}`;
}

function genShortCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let out = '';
  for (const b of bytes) out += chars[b % chars.length];
  return out;
}

function toHex(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += bytes[i].toString(16).padStart(2, '0');
  return s;
}

function b64urlEncode(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : enc.encode(String(bytes));
  let bin = '';
  for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecodeToBytes(str) {
  const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/') + pad;
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(String(text)));
  return toHex(digest);
}

async function hmacSha256Hex(secret, message) {
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(String(secret)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(String(message)));
  return toHex(sig);
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function hashPassword(password) {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const keyMat = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' },
    keyMat,
    256
  );
  return `pbkdf2$100000$${toHex(salt)}$${toHex(bits)}`;
}

async function verifyPassword(password, stored) {
  if (!stored || !stored.startsWith('pbkdf2$')) return false;
  const parts = stored.split('$');
  if (parts.length !== 4) return false;
  const iterations = Number(parts[1]);
  const saltHex = parts[2];
  const expectedHex = parts[3];
  const salt = new Uint8Array(saltHex.length / 2);
  for (let i = 0; i < salt.length; i++) salt[i] = parseInt(saltHex.slice(i * 2, i * 2 + 2), 16);
  const keyMat = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    keyMat,
    256
  );
  return timingSafeEqualStr(toHex(bits), expectedHex);
}

async function signJwt(payload, secret, ttlSec = 86400 * 7) {
  const header = b64urlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const now = nowSec();
  const body = b64urlEncode(JSON.stringify({ ...payload, iat: now, exp: now + ttlSec }));
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(`${header}.${body}`));
  return `${header}.${body}.${b64urlEncode(new Uint8Array(sig))}`;
}

async function verifyJwt(token, secret) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const sigBytes = b64urlDecodeToBytes(parts[2]);
  const valid = await crypto.subtle.verify('HMAC', key, sigBytes, enc.encode(`${parts[0]}.${parts[1]}`));
  if (!valid) return null;
  const payload = JSON.parse(new TextDecoder().decode(b64urlDecodeToBytes(parts[1])));
  if (!payload.exp || payload.exp < nowSec()) return null;
  return payload;
}

function normalizePhoneE164(raw, defaultCountry = '65') {
  const cleaned = String(raw || '').trim().replace(/[\s\-().]/g, '');
  if (!cleaned) return '';
  if (cleaned.startsWith('+')) {
    const digits = cleaned.slice(1).replace(/\D/g, '');
    return digits.length >= 8 && digits.length <= 15 ? `+${digits}` : '';
  }
  const digits = cleaned.replace(/\D/g, '');
  if (digits.length === 8 && defaultCountry === '65') return `+65${digits}`;
  if (digits.startsWith(defaultCountry) && digits.length >= 10 && digits.length <= 15) return `+${digits}`;
  if (digits.length >= 8 && digits.length <= 15) return `+${defaultCountry}${digits}`;
  return '';
}

function getCorsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allowed = [
    env.PRIMARY_ORIGIN || '',
    env.SECONDARY_ORIGIN || '',
    'https://digitalsolutionssne-bit.github.io',
    'http://localhost:3000'
  ].filter(Boolean);
  let allowOrigin = origin;
  if (origin && !allowed.some((a) => origin.startsWith(a)) && !origin.endsWith('.ai.studio') && !origin.endsWith('.workers.dev') && !origin.endsWith('.github.io')) {
    allowOrigin = allowed[0] || '*';
  }
  return {
    'Access-Control-Allow-Origin': allowOrigin || '*',
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Client-Id'
  };
}

function jsonResp(data, status = 200, request = null, env = {}, extraHeaders = {}) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...(request ? getCorsHeaders(request, env) : {}),
    ...extraHeaders
  };
  return new Response(JSON.stringify(data), { status, headers });
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return out;
}

// =========================================================
// SETTINGS & BOOTSTRAP
// =========================================================

const DEFAULT_SHARE_MESSAGE =
  'Dear Parents,\n\n' +
  'Please receive the consent form for {{title}}. Please complete the consent form "{{title}}" by {{deadline}} via WhatsApp by tapping this link and sending the pre-filled message:\n' +
  '{{link}}\n\n' +
  '(Or message: START {{code}})';

async function getSetting(env, key, fallback = '') {
  const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first();
  return row ? row.value : fallback;
}

async function setSetting(env, key, value) {
  await env.DB.prepare(
    'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
  ).bind(key, String(value ?? ''), nowSec()).run();
}

async function deleteSetting(env, key) {
  await env.DB.prepare('DELETE FROM settings WHERE key = ?').bind(key).run();
}

async function getFormShareMessage(env, formId) {
  return getSetting(env, `form_share_msg:${formId}`, '');
}

async function getAllFormShareMessages(env) {
  const { results } = await env.DB.prepare(`SELECT key, value FROM settings WHERE key LIKE 'form_share_msg:%'`).all();
  const map = {};
  for (const r of results || []) {
    map[r.key.slice('form_share_msg:'.length)] = r.value;
  }
  return map;
}

async function enforceAutoCloseForms(env, specificFormId = null) {
  const ts = nowSec();
  const query = specificFormId
    ? `SELECT * FROM forms WHERE id = ? AND status = 'active' AND deadline_at IS NOT NULL AND deadline_at > 0 AND deadline_at <= ?`
    : `SELECT * FROM forms WHERE status = 'active' AND deadline_at IS NOT NULL AND deadline_at > 0 AND deadline_at <= ?`;
  const stmt = specificFormId ? env.DB.prepare(query).bind(specificFormId, ts) : env.DB.prepare(query).bind(ts);
  const { results: expired } = await stmt.all();
  if (!expired || expired.length === 0) return 0;

  let closedCount = 0;
  for (const f of expired) {
    const upd = await env.DB.prepare(
      `UPDATE forms SET status = 'closed', updated_at = ? WHERE id = ? AND status = 'active'`
    ).bind(ts, f.id).run();
    if (!upd?.meta?.changes) continue;
    closedCount++;
    await recordAuditEvent(env, {
      form_id: f.id,
      action: 'FORM_AUTO_CLOSED',
      value_text: `Auto-closed at scheduled deadline (${isoFromSec(f.deadline_at)}) for "${f.title}"`
    });
    const questions = safeJsonParse(f.questions_json, []);
    await enqueueOutbox(env, 'Forms', 'upsert', f.id, {
      form_id: f.id,
      short_code: f.short_code,
      title: f.title,
      sender_label: f.sender_label,
      created_by: f.created_by,
      deadline_utc: isoFromSec(f.deadline_at),
      dual_caregiver_mode: 'either',
      dispatch_mode: f.dispatch_mode || 'caregiver_link',
      drive_file_name: f.drive_file_name || '',
      drive_file_url: f.drive_file_url || '',
      file_sha256: f.file_sha256 || '',
      wa_media_id: f.wa_media_id || '',
      status: 'closed',
      question_count: questions.length,
      updated_utc: new Date().toISOString()
    });
  }
  return closedCount;
}

async function getAllSettings(env) {
  const { results } = await env.DB.prepare('SELECT key, value FROM settings').all();
  const map = {};
  for (const r of results || []) map[r.key] = r.value;
  return {
    school_name: map.school_name || 'Consent Form Platform',
    default_country_code: map.default_country_code || '65',
    wa_display_phone: map.wa_display_phone || '',
    wa_template_invite_doc: map.wa_template_invite_doc || 'consent_invite_doc',
    wa_template_invite_text: map.wa_template_invite_text || 'consent_invite_text',
    wa_template_reminder: map.wa_template_reminder || 'consent_reminder',
    wa_template_lang: map.wa_template_lang || 'en',
    default_share_message: map.default_share_message || DEFAULT_SHARE_MESSAGE,
    google_client_id: map.google_client_id || env.GOOGLE_CLIENT_ID || '',
    gas_spreadsheet_url: map.gas_spreadsheet_url || '',
    gas_last_sync_at: map.gas_last_sync_at || '',
    wa_configured: Boolean(env.WA_PHONE_NUMBER_ID && env.WA_ACCESS_TOKEN),
    system_admin_password_set: Boolean(map.system_admin_password_hash || map.archive_delete_password_hash || env.SYSTEM_ADMIN_PASSWORD),
    archive_password_set: Boolean(map.system_admin_password_hash || map.archive_delete_password_hash || env.SYSTEM_ADMIN_PASSWORD),
    app_password_set: true
  };
}

async function getPrimaryAdminUser(env) {
  return env.DB.prepare(
    `SELECT * FROM users WHERE active = 1 ORDER BY CASE WHEN role = 'admin' THEN 0 ELSE 1 END, created_at ASC LIMIT 1`
  ).first();
}

async function getAppPasswordHash(env) {
  const existing = await getSetting(env, 'app_password_hash', '');
  if (existing) return existing;
  const admin = await getPrimaryAdminUser(env);
  if (admin && admin.password_hash) {
    await setSetting(env, 'app_password_hash', admin.password_hash);
    return admin.password_hash;
  }
  const fallbackPass = env.BOOTSTRAP_ADMIN_PASSWORD || 'ConsentAdmin2026!';
  const pwHash = await hashPassword(fallbackPass);
  await setSetting(env, 'app_password_hash', pwHash);
  return pwHash;
}

async function getSystemAdminPasswordHash(env) {
  const existing = await getSetting(env, 'system_admin_password_hash', '');
  if (existing) return existing;
  const legacy = await getSetting(env, 'archive_delete_password_hash', '');
  if (legacy) {
    await setSetting(env, 'system_admin_password_hash', legacy);
    await deleteSetting(env, 'archive_delete_password_hash');
    return legacy;
  }
  if (env.SYSTEM_ADMIN_PASSWORD) {
    const pwHash = await hashPassword(String(env.SYSTEM_ADMIN_PASSWORD));
    await setSetting(env, 'system_admin_password_hash', pwHash);
    return pwHash;
  }
  return '';
}

async function ensureBootstrapAdmin(env) {
  const countRow = await env.DB.prepare('SELECT COUNT(*) AS cnt FROM users').first();
  if (countRow && Number(countRow.cnt) > 0) return;

  const adminEmail = (env.BOOTSTRAP_ADMIN_EMAIL || 'digitalsolutionssne@gmail.com').toLowerCase();
  const adminPass = env.BOOTSTRAP_ADMIN_PASSWORD || 'ConsentAdmin2026!';
  const pwHash = await hashPassword(adminPass);
  const ts = nowSec();
  await env.DB.prepare(
    `INSERT OR IGNORE INTO users (id, email, name, role, department, assigned_groups_json, password_hash, active, created_at, updated_at)
     VALUES (?, ?, ?, 'admin', 'Administration', '[]', ?, 1, ?, ?)`
  ).bind(genId('usr'), adminEmail, 'School Admin', pwHash, ts, ts).run();

  await setSetting(env, 'app_password_hash', pwHash);
  await setSetting(env, 'school_name', env.SCHOOL_NAME || 'Consent Form Platform');
}

async function getAuthUser(request, env) {
  const secret = env.JWT_SECRET || env.WORKER_HMAC_SECRET || 'dev-fallback-jwt-secret-change-me';
  const cookies = parseCookies(request.headers.get('Cookie') || '');
  let token = cookies.cf_consent_jwt || '';
  if (!token) {
    const authHeader = request.headers.get('Authorization') || '';
    if (authHeader.startsWith('Bearer ')) token = authHeader.slice(7).trim();
  }
  if (!token) return null;
  const payload = await verifyJwt(token, secret);
  if (!payload || !payload.sub) return null;
  const user = await env.DB.prepare('SELECT id, email, name, role, department, assigned_groups_json, active FROM users WHERE id = ?')
    .bind(payload.sub)
    .first();
  if (!user || !user.active) return null;
  return {
    ...user,
    assigned_groups: safeJsonParse(user.assigned_groups_json, [])
  };
}

function safeJsonParse(str, fallback) {
  try {
    return str ? JSON.parse(str) : fallback;
  } catch {
    return fallback;
  }
}

// =========================================================
// HASH-CHAINED AUDIT LOG + ASYNC GAS SYNC OUTBOX
// =========================================================

async function recordAuditEvent(env, evt) {
  const prev = await env.DB.prepare('SELECT entry_hash FROM audit_events ORDER BY seq DESC LIMIT 1').first();
  const prevHash = prev ? prev.entry_hash : 'GENESIS';
  const id = genId('aud');
  const ts = evt.event_ts || nowSec();
  const canonical = JSON.stringify({
    id,
    ts,
    wamid: evt.wamid || '',
    phone: evt.caregiver_phone || '',
    student_id: evt.student_id || '',
    form_id: evt.form_id || '',
    session_id: evt.session_id || '',
    action: evt.action,
    question_id: evt.question_id || '',
    value_text: evt.value_text || '',
    file_sha256: evt.file_sha256 || '',
    prevHash
  });
  const entryHash = await sha256Hex(canonical);

  const res = await env.DB.prepare(
    `INSERT INTO audit_events (id, event_ts, wamid, caregiver_phone, student_id, form_id, session_id, action, question_id, value_text, file_sha256, prev_hash, entry_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    id, ts, evt.wamid || '', evt.caregiver_phone || '', evt.student_id || '',
    evt.form_id || '', evt.session_id || '', evt.action, evt.question_id || '',
    String(evt.value_text || ''), evt.file_sha256 || '', prevHash, entryHash
  ).run();

  const seq = res.meta?.last_row_id || 0;
  await enqueueOutbox(env, 'AuditLog', 'upsert', id, {
    audit_id: id,
    seq,
    event_utc: isoFromSec(ts),
    form_id: evt.form_id || '',
    student_id: evt.student_id || '',
    session_id: evt.session_id || '',
    caregiver_phone: evt.caregiver_phone || '',
    wamid: evt.wamid || '',
    action: evt.action,
    question_id: evt.question_id || '',
    value_text: String(evt.value_text || ''),
    file_sha256: evt.file_sha256 || '',
    prev_hash: prevHash,
    entry_hash: entryHash
  });

  return { id, entryHash, seq };
}

async function enqueueOutbox(env, tableName, op, rowId, payload) {
  const ts = nowSec();
  await env.DB.prepare(
    `INSERT INTO sync_outbox (table_name, op, row_id, payload_json, status, attempts, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'pending', 0, ?, ?)`
  ).bind(tableName, op, String(rowId), JSON.stringify(payload || {}), ts, ts).run();
}

async function callSignedGas(env, action, data = {}, bootstrap = false) {
  if (!env.GAS_URL) {
    return { ok: false, error: 'GAS_URL not configured on Worker' };
  }
  const secret = env.WORKER_HMAC_SECRET || '';
  const payloadObj = { action, data };
  const payloadJson = JSON.stringify(payloadObj);
  const ts = nowSec();
  const sig = secret ? await hmacSha256Hex(secret, `${ts}.${payloadJson}`) : '';
  const body = bootstrap
    ? JSON.stringify({ bootstrapSecret: secret, payload: payloadObj })
    : JSON.stringify({ payloadJson, ts, sig });

  // GAS returns 302 redirect to script.googleusercontent.com; fetch('follow') handles it cleanly
  const res = await fetch(env.GAS_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body,
    redirect: 'follow'
  });
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { ok: false, error: `GAS non-JSON response (${res.status}): ${text.slice(0, 200)}` };
  }
}

async function syncSessionToOutbox(env, sessionId) {
  const row = await env.DB.prepare(
    `SELECT s.*, f.title AS form_title, f.short_code AS form_short_code, f.questions_json AS form_questions_json,
            st.full_name AS student_name, st.class_name,
            cg.full_name AS caregiver_name
     FROM sessions s
     LEFT JOIN forms f ON f.id = s.form_id
     LEFT JOIN students st ON st.id = s.student_id
     LEFT JOIN caregivers cg ON cg.id = s.caregiver_id
     WHERE s.id = ?`
  ).bind(sessionId).first();
  if (!row) return;

  const answers = safeJsonParse(row.answers_json, {});
  const questions = safeJsonParse(row.form_questions_json, []);
  const questionColumns = questions.map((q, idx) => ({
    id: q.id,
    header: `Q${idx + 1}. ${q.shortLabel || (q.prompt || '').slice(0, 30) || q.id}`,
    value: (() => {
      const a = answers[q.id];
      if (a === undefined || a === null) return '';
      return typeof a === 'object' ? (a.label || a.value || a.driveFileUrl || '') : String(a);
    })()
  }));
  const summary = Object.entries(answers).map(([k, v]) => `${k}: ${typeof v === 'object' ? (v.label || v.text || JSON.stringify(v)) : v}`).join(' | ');

  await enqueueOutbox(env, 'Sessions', 'upsert', row.id, {
    session_id: row.id,
    form_id: row.form_id,
    form_short_code: row.form_short_code || '',
    form_title: row.form_title || '',
    student_id: row.student_id,
    student_name: row.student_name || '',
    class_name: row.class_name || '',
    caregiver_name: row.caregiver_name || '',
    caregiver_phone: row.caregiver_phone,
    status: row.status,
    consent_outcome: row.consent_outcome || '',
    has_alert_flag: row.has_alert_flag ? 'YES' : 'NO',
    alert_summary: row.alert_summary || '',
    current_q_idx: row.current_q_idx,
    answers_summary: summary,
    answers_json: row.answers_json,
    question_columns: questionColumns,
    last_wamid: row.last_wamid || '',
    error_code: row.error_code || '',
    confirmed_utc: isoFromSec(row.confirmed_at),
    updated_utc: isoFromSec(row.updated_at)
  });
}

// =========================================================
// META WHATSAPP CLOUD API SENDER
// =========================================================

async function sendWhatsAppMessage(env, payload) {
  if (!env.WA_PHONE_NUMBER_ID || !env.WA_ACCESS_TOKEN) {
    return { ok: false, errorCode: 'WA_NOT_CONFIGURED', errorMessage: 'WhatsApp Cloud API credentials not configured yet' };
  }
  const url = `https://graph.facebook.com/v21.0/${encodeURIComponent(env.WA_PHONE_NUMBER_ID)}/messages`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.WA_ACCESS_TOKEN}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      ...payload
    })
  });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch {}
  if (res.ok && parsed && parsed.messages && parsed.messages[0]?.id) {
    return { ok: true, wamid: String(parsed.messages[0].id) };
  }
  const errObj = parsed?.error || {};
  console.error('[WA send failed]', res.status, errObj.code || '', errObj.message || text.slice(0, 200));
  return {
    ok: false,
    errorCode: String(errObj.code || res.status),
    errorMessage: String(errObj.message || text.slice(0, 200))
  };
}

function buildInviteTemplatePayload(settings, form, studentName, caregiverName, session) {
  const to = session.caregiver_phone.replace(/^\+/, '');
  const hasDoc = Boolean(form.wa_media_id || form.drive_file_url);
  const templateName = hasDoc ? settings.wa_template_invite_doc : settings.wa_template_invite_text;
  const deadlineText = form.deadline_at ? new Date(form.deadline_at * 1000).toLocaleDateString('en-SG', { dateStyle: 'medium' }) : 'As soon as possible';

  const components = [];
  if (hasDoc && form.wa_media_id) {
    const isImage = (form.drive_file_mime || '').startsWith('image/');
    components.push({
      type: 'header',
      parameters: [
        isImage
          ? { type: 'image', image: { id: form.wa_media_id } }
          : { type: 'document', document: { id: form.wa_media_id, filename: form.drive_file_name || 'Reference.pdf' } }
      ]
    });
  }
  components.push({
    type: 'body',
    parameters: [
      { type: 'text', text: caregiverName || 'Parent/Guardian' },
      { type: 'text', text: studentName || 'Student' },
      { type: 'text', text: form.title },
      { type: 'text', text: form.sender_label },
      { type: 'text', text: deadlineText }
    ]
  });
  components.push({
    type: 'button',
    sub_type: 'quick_reply',
    index: '0',
    parameters: [{ type: 'payload', payload: `cmd:start:${session.id}` }]
  });

  return {
    to,
    type: 'template',
    template: {
      name: templateName,
      language: { code: settings.wa_template_lang || 'en' },
      components
    }
  };
}

function buildReminderTemplatePayload(settings, form, studentName, caregiverName, session) {
  const to = session.caregiver_phone.replace(/^\+/, '');
  return {
    to,
    type: 'template',
    template: {
      name: settings.wa_template_reminder || 'consent_reminder',
      language: { code: settings.wa_template_lang || 'en' },
      components: [
        {
          type: 'body',
          parameters: [
            { type: 'text', text: caregiverName || 'Parent/Guardian' },
            { type: 'text', text: studentName || 'Student' },
            { type: 'text', text: form.title },
            { type: 'text', text: form.sender_label }
          ]
        },
        {
          type: 'button',
          sub_type: 'quick_reply',
          index: '0',
          parameters: [{ type: 'payload', payload: `cmd:start:${session.id}` }]
        }
      ]
    }
  };
}

// =========================================================
// CONVERSATIONAL ONE-QUESTION-AT-A-TIME FSM
// =========================================================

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
    return {
      match: raw.match === 'any' ? 'any' : 'all',
      rules
    };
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

function sanitizeQuestionsShowIf(questions) {
  const list = Array.isArray(questions) ? questions : [];
  const posById = new Map();
  list.forEach((q, i) => { if (q && q.id) posById.set(String(q.id), i); });

  return list.map((q, i) => {
    const norm = normalizeShowIf(q?.showIf);
    if (!norm) return { ...q, showIf: null };
    const validRules = norm.rules.filter((r) => {
      const depIdx = posById.get(r.questionId);
      return depIdx !== undefined && depIdx < i;
    });
    if (!validRules.length) return { ...q, showIf: null };
    return {
      ...q,
      showIf: { match: norm.match, rules: validRules }
    };
  });
}

function evaluateSingleRule(rule, answers) {
  const prevVal = answers ? answers[rule.questionId] : undefined;
  if (prevVal === undefined || prevVal === null || prevVal === '') return false;
  if (typeof prevVal === 'object' && prevVal.skipped) return false;
  const actual = (typeof prevVal === 'object' ? String(prevVal.value ?? prevVal.label ?? '') : String(prevVal)).trim();
  if (!actual) return false;
  if (rule.operator === 'not_empty') return true;
  const target = String(rule.value ?? '').trim().toLowerCase();
  const actualLow = actual.toLowerCase();
  if (rule.operator === 'not_equals') return actualLow !== target;
  if (rule.operator === 'contains') return target.length > 0 && actualLow.includes(target);
  return actualLow === target;
}

function evaluateQuestionShowIf(q, answers) {
  const cond = normalizeShowIf(q?.showIf);
  if (!cond) return true;
  if (cond.match === 'any') {
    return cond.rules.some((r) => evaluateSingleRule(r, answers));
  }
  return cond.rules.every((r) => evaluateSingleRule(r, answers));
}

function getApplicableQuestions(questions, answers) {
  const result = [];
  const visibleIds = new Set();
  for (const q of questions || []) {
    // Only evaluate rules against earlier questions that are themselves visible in the current flow
    const visibleAnswers = {};
    for (const vid of visibleIds) {
      if (answers && Object.prototype.hasOwnProperty.call(answers, vid)) {
        visibleAnswers[vid] = answers[vid];
      }
    }
    if (evaluateQuestionShowIf(q, visibleAnswers)) {
      result.push(q);
      if (q.id) visibleIds.add(q.id);
    }
  }
  return result;
}

function buildQuestionWhatsAppPayload(toPhone, form, studentName, session, qIdx, applicableQuestions, allQuestions = null, introNote = '') {
  const q = applicableQuestions[qIdx];
  const to = toPhone.replace(/^\+/, '');
  const list = Array.isArray(allQuestions) ? allQuestions : null;
  const maxTotal = list ? Math.max(list.length, applicableQuestions.length) : Math.max(Number(allQuestions || 0), applicableQuestions.length);
  const posInForm = list ? list.findIndex((x) => x.id === q.id) : -1;
  const displayNum = posInForm >= 0 ? posInForm + 1 : qIdx + 1;
  const notePrefix = introNote ? `${introNote}\n\n` : '';
  const header = `${notePrefix}*(${displayNum}/${maxTotal}) ${form.title}*\n_${form.sender_label} • For: ${studentName}_\n\n`;
  const helpHint = q.helpText ? `\n_${q.helpText}_` : '';
  const bodyText = `${header}${q.prompt}${helpHint}`.slice(0, 1020);
  const options = Array.isArray(q.options) && q.options.length
    ? q.options
    : (q.type === 'acknowledgement' ? ['Yes - I Acknowledge'] : []);

  if ((q.type === 'buttons' || q.type === 'consent' || q.type === 'acknowledgement') && options.length > 0 && options.length <= 3) {
    return {
      to,
      type: 'interactive',
      interactive: {
        type: 'button',
        body: { text: bodyText },
        footer: { text: form.wa_media_id ? 'Reply FILE anytime to view attachment' : 'Tap an option below' },
        action: {
          buttons: options.map((opt, idx) => ({
            type: 'reply',
            reply: {
              id: `s:${session.id}|q:${q.id}|v:${idx}`,
              title: String(opt.label || opt).slice(0, 20)
            }
          }))
        }
      }
    };
  }

  if (q.type === 'list' || (options.length > 3 && options.length <= 10)) {
    return {
      to,
      type: 'interactive',
      interactive: {
        type: 'list',
        body: { text: bodyText },
        footer: { text: 'Select one option from the list' },
        action: {
          button: 'Choose Option',
          sections: [{
            title: 'Options',
            rows: options.slice(0, 10).map((opt, idx) => ({
              id: `s:${session.id}|q:${q.id}|v:${idx}`,
              title: String(opt.label || opt).slice(0, 24),
              description: String(opt.description || '').slice(0, 72)
            }))
          }]
        }
      }
    };
  }

  let promptSuffix = '\n\n✏️ _Reply with your answer below._';
  if (q.type === 'number') promptSuffix = '\n\n🔢 _Reply with a number._';
  if (q.type === 'date') promptSuffix = '\n\n📅 _Reply with a date (e.g. 2026-05-18 or 18/05/2026)._';
  if (q.type === 'media') promptSuffix = '\n\n📎 _Send a photo or PDF document in this chat._';

  return {
    to,
    type: 'text',
    text: { body: `${bodyText}${promptSuffix}`.slice(0, 4000) }
  };
}

function sanitizeAnswersForFlow(questions, rawAnswers) {
  const raw = rawAnswers && typeof rawAnswers === 'object' ? rawAnswers : {};
  const base = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k.startsWith('__')) continue;
    if (v === undefined || v === null || v === '') continue;
    if (typeof v === 'object' && v.skipped) continue;
    base[k] = v;
  }
  // Iteratively prune any answer whose conditional showIf is no longer satisfied
  let changed = true;
  while (changed) {
    changed = false;
    const appIds = new Set(getApplicableQuestions(questions, base).map((q) => q.id));
    for (const k of Object.keys(base)) {
      if (!appIds.has(k)) {
        delete base[k];
        changed = true;
      }
    }
  }
  return base;
}

function fillSkippedAnswersWithNA(questions, rawAnswers) {
  const answers = sanitizeAnswersForFlow(questions, rawAnswers);
  const applicableIds = new Set(getApplicableQuestions(questions, answers).map((q) => q.id));
  const filled = {};
  for (const q of questions) {
    const a = answers[q.id];
    if (applicableIds.has(q.id) && a !== undefined && a !== null && a !== '') {
      filled[q.id] = a;
    } else {
      filled[q.id] = { label: 'NA', value: 'NA', skipped: true };
    }
  }
  return filled;
}

function buildConsentSummaryLines(questions, answers) {
  const applicableIds = new Set(getApplicableQuestions(questions, answers).map((q) => q.id));
  return questions.map((q, i) => {
    const a = answers[q.id];
    const isSkipped = !applicableIds.has(q.id) || a === undefined || a === null || a === '' || (typeof a === 'object' && a.skipped);
    const label = q.shortLabel || q.prompt.slice(0, 36);
    if (isSkipped) {
      return `➖ _${i + 1}. ${label}: NA (skipped)_`;
    }
    const valStr = typeof a === 'object' ? (a.label || a.fileName || a.text || '') : String(a);
    return `✅ ${i + 1}. *${label}:* ${valStr}`;
  });
}

function buildConfirmSummaryPayload(toPhone, form, studentName, session, questions, answers) {
  const to = toPhone.replace(/^\+/, '');
  const lines = buildConsentSummaryLines(questions, answers);
  const bodyText =
    `📋 *Please Review Your Consent (${questions.length}/${questions.length})*\n` +
    `*${form.title}* (${form.sender_label})\n` +
    `Student: *${studentName}*\n\n` +
    lines.join('\n') +
    `\n\nTap *Confirm & Submit* to record your official response.`;

  return {
    to,
    type: 'interactive',
    interactive: {
      type: 'button',
      body: { text: bodyText.slice(0, 1020) },
      action: {
        buttons: [
          { type: 'reply', reply: { id: `cmd:confirm:${session.id}`, title: 'Confirm & Submit' } },
          { type: 'reply', reply: { id: `cmd:edit:${session.id}`, title: 'Edit Answers' } }
        ]
      }
    }
  };
}

function formatSgtShortDate(epochSec) {
  if (!epochSec) return '';
  try {
    return new Date(Number(epochSec) * 1000).toLocaleDateString('en-SG', {
      timeZone: 'Asia/Singapore',
      day: '2-digit',
      month: 'short',
      year: 'numeric'
    });
  } catch {
    return '';
  }
}

function formatSgtShortDateTime(epochSec) {
  if (!epochSec) return '';
  try {
    return new Date(Number(epochSec) * 1000).toLocaleString('en-SG', {
      timeZone: 'Asia/Singapore',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true
    });
  } catch {
    return '';
  }
}

async function sendPastSubmittedFormsList(env, caregiverPhone, offset = 0, searchKeyword = '') {
  const to = caregiverPhone.replace(/^\+/, '');
  const kw = String(searchKeyword || '').trim().toLowerCase();
  const { results: allRows } = await env.DB.prepare(
    `SELECT s.id, s.status, s.confirmed_at, s.updated_at,
            f.title AS form_title, f.short_code, st.full_name AS student_name
     FROM sessions s
     JOIN forms f ON f.id = s.form_id
     JOIN students st ON st.id = s.student_id
     WHERE s.caregiver_phone = ? AND s.status IN ('completed', 'declined')
     ORDER BY COALESCE(s.confirmed_at, s.updated_at) DESC`
  ).bind(caregiverPhone).all();

  let rows = allRows || [];
  if (kw) {
    rows = rows.filter((r) =>
      `${r.form_title || ''} ${r.student_name || ''} ${r.short_code || ''}`.toLowerCase().includes(kw)
    );
  }

  if (!rows.length) {
    await sendWhatsAppMessage(env, {
      to,
      type: 'text',
      text: {
        body: kw
          ? `ℹ️ No submitted forms matched "${searchKeyword}". Reply *HISTORY* to see all your submitted forms.`
          : 'ℹ️ You have not submitted any consent forms yet.'
      }
    });
    return;
  }

  const start = Math.max(0, Number(offset || 0));
  const hasMore = rows.length > start + 10;
  const pageLimit = hasMore ? 9 : 10;
  const pageRows = rows.slice(start, start + pageLimit);

  const listRows = pageRows.map((r) => {
    const statusLabel = 'Completed';
    const dtStr = formatSgtShortDate(r.confirmed_at || r.updated_at);
    const descParts = [r.student_name, statusLabel, dtStr].filter(Boolean);
    return {
      id: `cmd:view_past:${r.id}`,
      title: String(r.form_title || 'Consent Form').slice(0, 24),
      description: descParts.join(' • ').slice(0, 72)
    };
  });

  if (hasMore) {
    listRows.push({
      id: `cmd:past_forms:${start + pageLimit}`,
      title: 'More Forms →',
      description: `Show next forms (${start + pageLimit + 1}–${Math.min(rows.length, start + pageLimit + 9)} of ${rows.length})`.slice(0, 72)
    });
  }

  const headerLine = kw
    ? `📋 *Submitted Forms matching "${searchKeyword}"*`
    : '📋 *Previously Submitted Forms*';
  const countLine = rows.length > 10
    ? `\nShowing ${start + 1}–${start + pageRows.length} of ${rows.length}.`
    : '';
  const searchHint = rows.length > 3
    ? '\n\n_Tip: Reply *FIND <name>* to search (e.g. FIND Excursion)._'
    : '';

  await sendWhatsAppMessage(env, {
    to,
    type: 'interactive',
    interactive: {
      type: 'list',
      body: { text: `${headerLine}${countLine}\nTap a form below to view your submitted response.${searchHint}`.slice(0, 1020) },
      action: {
        button: 'Select Form',
        sections: [{
          title: 'Submitted Forms',
          rows: listRows
        }]
      }
    }
  });
}

function extractPastFormFiles(row, questions, answers) {
  const teacherFile = (row.drive_file_url || row.drive_file_id || row.wa_media_id)
    ? {
        name: row.drive_file_name || `${row.title || 'Form'} (Reference)`,
        url: row.drive_file_url || ''
      }
    : null;

  const caregiverFiles = [];
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i];
    const a = answers[q.id];
    if (a && typeof a === 'object' && !a.skipped && (a.driveFileUrl || a.driveFileId)) {
      caregiverFiles.push({
        label: q.shortLabel || q.prompt.slice(0, 32),
        name: a.label || a.fileName || `Upload Q${i + 1}`,
        url: a.driveFileUrl || ''
      });
    }
  }
  return { teacherFile, caregiverFiles };
}

function buildPastFormFilesText(row, questions, answers) {
  const { teacherFile, caregiverFiles } = extractPastFormFiles(row, questions, answers);
  const lines = [];
  if (teacherFile) {
    lines.push(`• *School Attachment:* ${teacherFile.name}${teacherFile.url ? `\n  ${teacherFile.url}` : ''}`);
  }
  for (const f of caregiverFiles) {
    lines.push(`• *Your Upload (${f.label}):* ${f.name}${f.url ? `\n  ${f.url}` : ''}`);
  }
  return lines.length ? `📎 *Attached Files*\n${lines.join('\n')}` : '';
}

function buildPastFormViewPayload(toPhone, row) {
  const to = toPhone.replace(/^\+/, '');
  const questions = safeJsonParse(row.questions_json, []);
  const answers = fillSkippedAnswersWithNA(questions, safeJsonParse(row.answers_json, {}));
  const lines = buildConsentSummaryLines(questions, answers);
  const filesText = buildPastFormFilesText(row, questions, answers);
  const submittedStr = formatSgtShortDateTime(row.confirmed_at || row.updated_at);
  const coreText =
    `📋 *${row.title}*\n` +
    `(${row.sender_label})\n` +
    `Student: *${row.student_name}*\n` +
    (submittedStr ? `Submitted: *${submittedStr}*\n\n` : '\n') +
    lines.join('\n');
  const footerText = row.form_status === 'active'
    ? `\n\nTap *Edit Answers* if you need to update this form.`
    : `\n\n_This form is closed for edits._`;

  const withFiles = filesText ? `${coreText}\n\n${filesText}${footerText}` : `${coreText}${footerText}`;
  const filesOverflow = Boolean(filesText && withFiles.length > 1020);
  const bodyText = filesOverflow ? `${coreText}${footerText}` : withFiles;

  const buttons = [
    { type: 'reply', reply: { id: 'cmd:past_forms:0', title: 'View Past Forms' } }
  ];
  if (row.form_status === 'active') {
    buttons.unshift({ type: 'reply', reply: { id: `cmd:edit:${row.id}`, title: 'Edit Answers' } });
  }

  return {
    payload: {
      to,
      type: 'interactive',
      interactive: {
        type: 'button',
        body: { text: bodyText.slice(0, 1020) },
        action: { buttons }
      }
    },
    filesOverflowText: filesOverflow ? filesText : ''
  };
}

function evaluateConsentAndAlerts(questions, answers) {
  let consentOutcome = 'submitted';
  const alertParts = [];
  for (const q of questions) {
    const raw = answers[q.id];
    if (raw === undefined || raw === null) continue;
    if (typeof raw === 'object' && raw.skipped) continue;
    const val = typeof raw === 'object' ? String(raw.label || raw.value || '') : String(raw);
    const lowerTrim = val.trim().toLowerCase();
    if (!lowerTrim || lowerTrim === 'na' || lowerTrim === 'n/a') continue;
    if (q.type === 'consent') {
      if (lowerTrim.includes('no') || lowerTrim.includes('decline') || lowerTrim.includes('do not')) {
        consentOutcome = 'declined';
      } else if (lowerTrim.includes('yes') || lowerTrim.includes('consent') || lowerTrim.includes('agree')) {
        consentOutcome = 'consented';
      }
    } else if (q.type === 'acknowledgement') {
      consentOutcome = 'consented';
    }
    if (q.flagOnValues && Array.isArray(q.flagOnValues)) {
      if (q.flagOnValues.some((fv) => lowerTrim.includes(String(fv).toLowerCase()))) {
        alertParts.push(`${q.shortLabel || q.id}: ${val}`);
      }
    } else if (q.flagIfNonEmpty && !['none', 'no', 'nil', 'na', 'n/a'].includes(lowerTrim)) {
      alertParts.push(`${q.shortLabel || q.id}: ${val.trim()}`);
    }
  }
  return {
    consentOutcome,
    hasAlertFlag: alertParts.length > 0 ? 1 : 0,
    alertSummary: alertParts.join('; ').slice(0, 400)
  };
}

async function ensureFreshWaMediaId(env, form, forceRefresh = false) {
  const formId = form.form_id || form.id;
  const ts = nowSec();
  const existingId = String(form.wa_media_id || '').trim();
  const uploadedAt = Number(form.wa_media_uploaded_at || 0);
  const isFresh = existingId && uploadedAt > ts - 25 * 86400;
  if (!forceRefresh && isFresh) return existingId;
  if (!form.drive_file_id || !env.WA_PHONE_NUMBER_ID || !env.WA_ACCESS_TOKEN) {
    return existingId;
  }
  try {
    const res = await callSignedGas(env, 'refreshWaMedia', {
      driveFileId: form.drive_file_id,
      waPhoneNumberId: env.WA_PHONE_NUMBER_ID,
      waAccessToken: env.WA_ACCESS_TOKEN
    });
    if (res?.ok && res.waMediaId) {
      const nextTs = Number(res.waMediaUploadedAt || ts);
      form.wa_media_id = res.waMediaId;
      form.wa_media_uploaded_at = nextTs;
      if (formId) {
        await env.DB.prepare('UPDATE forms SET wa_media_id = ?, wa_media_uploaded_at = ?, updated_at = ? WHERE id = ?')
          .bind(res.waMediaId, nextTs, ts, formId).run();
      }
      return res.waMediaId;
    }
  } catch {
    // Fall back to existing ID or Drive link below
  }
  return existingId;
}

async function sendReferenceDocIfPresent(env, toPhone, form) {
  if (!form.wa_media_id && !form.drive_file_id && !form.drive_file_url) return { skipped: true };
  const to = toPhone.replace(/^\+/, '');
  const isImage = (form.drive_file_mime || '').startsWith('image/');
  let mediaId = await ensureFreshWaMediaId(env, form, false);

  const sendMedia = (id) => sendWhatsAppMessage(env, isImage
    ? { to, type: 'image', image: { id, caption: `Reference: ${form.title}` } }
    : { to, type: 'document', document: { id, filename: form.drive_file_name || 'Reference.pdf', caption: `Reference document for ${form.title}` } }
  );

  if (mediaId) {
    let res = await sendMedia(mediaId);
    if (!res.ok && form.drive_file_id) {
      // Retry once with a force-refreshed Meta media_id in case the cached media expired
      const refreshed = await ensureFreshWaMediaId(env, form, true);
      if (refreshed && refreshed !== mediaId) {
        res = await sendMedia(refreshed);
      }
    }
    if (res.ok) return res;
  }

  // Fallback: always deliver clickable Google Drive reference link if Meta media upload failed
  if (form.drive_file_url) {
    return sendWhatsAppMessage(env, {
      to,
      type: 'text',
      text: { body: `📎 *Reference Document:* ${form.drive_file_name || form.title}\n${form.drive_file_url}` }
    });
  }
  return { skipped: true };
}

function deriveStudentLevel(student) {
  const g = String(student?.grade || '').trim();
  if (g) return g;
  const cls = String(student?.class_name || '').trim();
  const pref = cls.match(/^(P\d+|S\d+|Sec\s*\d+|K\d+|JC\d+)/i);
  if (pref) return pref[1].replace(/\s+/g, ' ').toUpperCase().replace(/^SEC/, 'Sec');
  const num = cls.match(/^(\d+)/);
  if (num) return `Level ${num[1]}`;
  return 'Unassigned';
}

function parseTargetConfig(raw) {
  const empty = {
    include: { allStudents: false, levels: [], classes: [], groups: [], students: [] },
    exclude: { levels: [], classes: [], groups: [], students: [] }
  };
  if (!raw) return empty;
  const obj = typeof raw === 'string' ? safeJsonParse(raw, null) : raw;
  if (!obj || typeof obj !== 'object') return empty;
  const inc = obj.include || {};
  const exc = obj.exclude || {};
  return {
    include: {
      allStudents: Boolean(inc.allStudents || obj.all_students),
      levels: Array.isArray(inc.levels) ? [...new Set(inc.levels.map(String))] : (Array.isArray(obj.levels) ? [...new Set(obj.levels.map(String))] : []),
      classes: Array.isArray(inc.classes) ? [...new Set(inc.classes.map(String))] : (Array.isArray(obj.class_names) ? [...new Set(obj.class_names.map(String))] : []),
      groups: Array.isArray(inc.groups) ? [...new Set(inc.groups.map(String))] : (Array.isArray(obj.group_ids) ? [...new Set(obj.group_ids.map(String))] : []),
      students: Array.isArray(inc.students) ? [...new Set(inc.students.map(String))] : (Array.isArray(obj.student_ids) ? [...new Set(obj.student_ids.map(String))] : [])
    },
    exclude: {
      levels: Array.isArray(exc.levels) ? [...new Set(exc.levels.map(String))] : (Array.isArray(obj.exclude_levels) ? [...new Set(obj.exclude_levels.map(String))] : []),
      classes: Array.isArray(exc.classes) ? [...new Set(exc.classes.map(String))] : (Array.isArray(obj.exclude_class_names) ? [...new Set(obj.exclude_class_names.map(String))] : []),
      groups: Array.isArray(exc.groups) ? [...new Set(exc.groups.map(String))] : (Array.isArray(obj.exclude_group_ids) ? [...new Set(obj.exclude_group_ids.map(String))] : []),
      students: Array.isArray(exc.students) ? [...new Set(exc.students.map(String))] : (Array.isArray(obj.exclude_student_ids) ? [...new Set(obj.exclude_student_ids.map(String))] : [])
    }
  };
}

function hasConfiguredTargets(cfg) {
  return Boolean(
    cfg.include.allStudents ||
    cfg.include.levels.length > 0 ||
    cfg.include.classes.length > 0 ||
    cfg.include.groups.length > 0 ||
    cfg.include.students.length > 0
  );
}

async function resolveTargetStudentIds(env, rawConfig) {
  const cfg = parseTargetConfig(rawConfig);
  const { results: activeStudents } = await env.DB.prepare(
    `SELECT id, full_name, class_name, grade FROM students WHERE status = 'active'`
  ).all();
  const { results: allGroupMembers } = await env.DB.prepare(`SELECT group_id, student_id FROM group_members`).all();

  const groupMemberMap = {};
  for (const gm of allGroupMembers || []) {
    if (!groupMemberMap[gm.group_id]) groupMemberMap[gm.group_id] = new Set();
    groupMemberMap[gm.group_id].add(gm.student_id);
  }

  const activeById = new Map((activeStudents || []).map((s) => [s.id, { ...s, level: deriveStudentLevel(s) }]));
  const incLevels = new Set(cfg.include.levels);
  const incClasses = new Set(cfg.include.classes);
  const excLevels = new Set(cfg.exclude.levels);
  const excClasses = new Set(cfg.exclude.classes);

  const includedSet = new Set();
  for (const s of activeById.values()) {
    if (cfg.include.allStudents || incLevels.has(s.level) || incClasses.has(s.class_name)) {
      includedSet.add(s.id);
    }
  }
  for (const gid of cfg.include.groups) {
    for (const sid of groupMemberMap[gid] || []) {
      if (activeById.has(sid)) includedSet.add(sid);
    }
  }
  for (const sid of cfg.include.students) {
    if (activeById.has(sid)) includedSet.add(sid);
  }

  const excludedSet = new Set();
  for (const s of activeById.values()) {
    if (excLevels.has(s.level) || excClasses.has(s.class_name)) {
      excludedSet.add(s.id);
    }
  }
  for (const gid of cfg.exclude.groups) {
    for (const sid of groupMemberMap[gid] || []) {
      excludedSet.add(sid);
    }
  }
  for (const sid of cfg.exclude.students) {
    excludedSet.add(sid);
  }

  const eligibleIds = new Set([...includedSet].filter((sid) => !excludedSet.has(sid)));
  return { cfg, activeById, includedSet, excludedSet, eligibleIds };
}

async function findCompletedSiblingSession(env, formId, studentId, excludeSessionId = '') {
  return env.DB.prepare(
    `SELECT id, status, confirmed_at FROM sessions
     WHERE form_id = ? AND student_id = ? AND id != ? AND status IN ('completed', 'declined')
     LIMIT 1`
  ).bind(formId, studentId, excludeSessionId || '').first();
}

function formClosedMessage(title, senderLabel) {
  return `🔒 *${title}* is currently closed and is no longer accepting new responses or edits. Please contact ${senderLabel || 'the school office'} if you need assistance.`;
}

async function sendEditPickerMenu(env, caregiverPhone, session) {
  const questions = safeJsonParse(session.questions_json, []);
  const cleanAnswers = sanitizeAnswersForFlow(questions, safeJsonParse(session.answers_json, {}));
  const applicable = getApplicableQuestions(questions, cleanAnswers);
  const to = caregiverPhone.replace(/^\+/, '');

  if (applicable.length === 0) {
    await sendWhatsAppMessage(env, {
      to,
      type: 'interactive',
      interactive: {
        type: 'button',
        body: { text: `✏️ *${session.title}* (${session.student_name})\n\nTap *Restart Form* to answer from Question 1.` },
        action: {
          buttons: [{ type: 'reply', reply: { id: `cmd:restart:${session.id}`, title: 'Restart Form' } }]
        }
      }
    });
    return;
  }

  // Senior-friendly 1–2 question flow: direct buttons (no dropdown menu needed!)
  if (applicable.length <= 2) {
    const lines = applicable.map((q) => {
      const num = questions.findIndex((x) => x.id === q.id) + 1;
      const a = cleanAnswers[q.id];
      const val = a ? (typeof a === 'object' ? (a.label || a.value || '') : String(a)) : 'Not answered';
      return `${num}. *${q.shortLabel || q.prompt.slice(0, 26)}:* ${val}`;
    });
    const buttons = applicable.map((q) => {
      const num = questions.findIndex((x) => x.id === q.id) + 1;
      return {
        type: 'reply',
        reply: { id: `cmd:editq:${session.id}:${q.id}`, title: `Change Q${num}` }
      };
    });
    buttons.push({
      type: 'reply',
      reply: { id: `cmd:restart:${session.id}`, title: 'Restart Form' }
    });

    await sendWhatsAppMessage(env, {
      to,
      type: 'interactive',
      interactive: {
        type: 'button',
        body: {
          text: `✏️ *Which answer do you want to change?*\n*${session.title}* (${session.student_name})\n\n${lines.join('\n')}`.slice(0, 1020)
        },
        action: { buttons }
      }
    });
    return;
  }

  // 3+ applicable questions: clean WhatsApp interactive list showing current answer + Restart option
  const rows = applicable.slice(0, 9).map((q) => {
    const num = questions.findIndex((x) => x.id === q.id) + 1;
    const a = cleanAnswers[q.id];
    const val = a ? (typeof a === 'object' ? (a.label || a.value || '') : String(a)) : 'Not answered';
    return {
      id: `cmd:editq:${session.id}:${q.id}`,
      title: `Q${num}. ${String(q.shortLabel || q.prompt || '').slice(0, 19)}`.slice(0, 24),
      description: `Now: ${String(val).slice(0, 65)}`
    };
  });
  rows.push({
    id: `cmd:restart:${session.id}`,
    title: 'Restart Whole Form',
    description: 'Start again from Question 1'
  });

  await sendWhatsAppMessage(env, {
    to,
    type: 'interactive',
    interactive: {
      type: 'list',
      body: {
        text: `✏️ *Which answer do you want to change?*\n*${session.title}* (${session.student_name})\n\nTap *Choose Question* below.`
      },
      action: {
        button: 'Choose Question',
        sections: [{ title: 'Questions You Can Edit', rows }]
      }
    }
  });
}

async function sendSubmittedWithEditOption(env, caregiverPhone, session) {
  const questions = safeJsonParse(session.questions_json, []);
  const answers = safeJsonParse(session.answers_json, {});
  const summaryLines = questions.map((q, i) => {
    const a = answers[q.id];
    const isSkipped = a === undefined || a === null || a === '' || (typeof a === 'object' && a.skipped);
    const lbl = q.shortLabel || q.prompt.slice(0, 32);
    if (isSkipped) return `➖ _${i + 1}. ${lbl}: NA (skipped)_`;
    const valStr = typeof a === 'object' ? (a.label || a.value || a.fileName || '') : String(a);
    return `✅ ${i + 1}. *${lbl}:* ${valStr}`;
  });
  const dateStr = session.confirmed_at ? ` on ${isoFromSec(session.confirmed_at).slice(0, 16).replace('T', ' ')} UTC` : '';
  const body =
    `✅ *Response Submitted*\n` +
    `*${session.title}* (${session.student_name})${dateStr}\n\n` +
    summaryLines.join('\n') +
    `\n\nThis form is still open. Tap *Edit Response* below if you want to update your answers.`;

  await sendWhatsAppMessage(env, {
    to: caregiverPhone.replace(/^\+/, ''),
    type: 'interactive',
    interactive: {
      type: 'button',
      body: { text: body.slice(0, 1020) },
      action: {
        buttons: [
          { type: 'reply', reply: { id: `cmd:reedit:${session.id}`, title: 'Edit Response' } }
        ]
      }
    }
  });
}

async function startOrResumeSession(env, sessionId, caregiverPhone, sendDocFirst = false) {
  const session = await env.DB.prepare(
    `SELECT s.*, st.full_name AS student_name, f.title, f.sender_label, f.status AS form_status, f.questions_json,
            f.wa_media_id, f.wa_media_uploaded_at, f.drive_file_id, f.drive_file_url,
            f.drive_file_name, f.drive_file_mime, f.file_sha256, f.dual_caregiver_mode
     FROM sessions s
     JOIN students st ON st.id = s.student_id
     JOIN forms f ON f.id = s.form_id
     WHERE s.id = ?`
  ).bind(sessionId).first();
  if (!session) return;

  if (session.form_status !== 'active') {
    await sendWhatsAppMessage(env, {
      to: caregiverPhone.replace(/^\+/, ''),
      type: 'text',
      text: { body: formClosedMessage(session.title, session.sender_label) }
    });
    return;
  }

  if (session.status === 'completed' || session.status === 'declined') {
    await sendSubmittedWithEditOption(env, caregiverPhone, session);
    return;
  }

  // Either Parent rule: if already superseded OR another caregiver completed/declined this student's form, stop cleanly
  const siblingDone = session.status === 'superseded'
    ? { id: 'superseded' }
    : await findCompletedSiblingSession(env, session.form_id, session.student_id, session.id);
  if (siblingDone) {
    if (session.status !== 'superseded') {
      await env.DB.prepare(
        `UPDATE sessions SET status = 'superseded', updated_at = ? WHERE id = ? AND status NOT IN ('completed', 'declined', 'superseded')`
      ).bind(nowSec(), session.id).run();
      await syncSessionToOutbox(env, session.id);
    }
    await sendWhatsAppMessage(env, {
      to: caregiverPhone.replace(/^\+/, ''),
      type: 'text',
      text: { body: `ℹ️ Consent for *${session.title}* (${session.student_name}) has already been completed by another registered caregiver for this student.` }
    });
    await promptNextQueuedFormIfAny(env, caregiverPhone);
    return;
  }

  // Pause any other in_progress session for this caregiver phone so questions never interleave
  await env.DB.prepare(
    `UPDATE sessions SET status = 'queued', updated_at = ?
     WHERE caregiver_phone = ? AND id != ? AND status IN ('in_progress', 'awaiting_confirmation')`
  ).bind(nowSec(), caregiverPhone, sessionId).run();

  const ts = nowSec();
  await env.DB.prepare(
    `UPDATE sessions SET status = 'in_progress', window_expires_at = ?, updated_at = ? WHERE id = ?`
  ).bind(ts + 86400, ts, sessionId).run();

  let docRes = null;
  if (sendDocFirst && (session.wa_media_id || session.drive_file_id || session.drive_file_url)) {
    docRes = await sendReferenceDocIfPresent(env, caregiverPhone, session);
  }

  const questions = safeJsonParse(session.questions_json, []);
  const answers = safeJsonParse(session.answers_json, {});
  const applicable = getApplicableQuestions(questions, answers);

  if (applicable.length === 0) {
    const emptyRes = await sendWhatsAppMessage(env, {
      to: caregiverPhone.replace(/^\+/, ''),
      type: 'text',
      text: { body: `This form (${session.title}) currently has no questions configured.` }
    });
    return { docRes, qRes: emptyRes };
  }

  const qIdx = Math.min(session.current_q_idx || 0, applicable.length - 1);
  const payload = buildQuestionWhatsAppPayload(caregiverPhone, session, session.student_name, session, qIdx, applicable, questions);
  const qRes = await sendWhatsAppMessage(env, payload);
  await syncSessionToOutbox(env, sessionId);
  return { docRes, qRes };
}

async function promptNextQueuedFormIfAny(env, caregiverPhone) {
  const { results } = await env.DB.prepare(
    `SELECT s.id, f.title, f.sender_label, st.full_name AS student_name
     FROM sessions s
     JOIN forms f ON f.id = s.form_id
     JOIN students st ON st.id = s.student_id
     WHERE s.caregiver_phone = ? AND f.status = 'active' AND s.status IN ('queued', 'sent', 'delivered', 'read')
     ORDER BY s.queue_rank ASC, s.created_at ASC
     LIMIT 10`
  ).bind(caregiverPhone).all();

  if (!results || results.length === 0) return;

  const to = caregiverPhone.replace(/^\+/, '');
  if (results.length === 1) {
    const next = results[0];
    await sendWhatsAppMessage(env, {
      to,
      type: 'interactive',
      interactive: {
        type: 'button',
        body: { text: `📌 You have 1 more pending consent form:\n*${next.title}* (${next.sender_label}) — For: *${next.student_name}*` },
        action: {
          buttons: [{ type: 'reply', reply: { id: `cmd:start:${next.id}`, title: 'Start Next Form' } }]
        }
      }
    });
  } else {
    await sendWhatsAppMessage(env, {
      to,
      type: 'interactive',
      interactive: {
        type: 'list',
        body: { text: `📌 You have *${results.length}* more pending consent forms. Select one below to continue:` },
        action: {
          button: 'View Pending Forms',
          sections: [{
            title: 'Pending Forms',
            rows: results.map((r) => ({
              id: `cmd:start:${r.id}`,
              title: `${r.student_name}`.slice(0, 24),
              description: `${r.title} (${r.sender_label})`.slice(0, 72)
            }))
          }]
        }
      }
    });
  }
}

async function processWebhookPayload(env, rawBody) {
  const body = safeJsonParse(rawBody, null);
  if (!body || !Array.isArray(body.entry)) return;

  for (const entry of body.entry) {
    for (const change of entry.changes || []) {
      const value = change.value || {};

      // 1. Handle delivery & read statuses
      for (const st of value.statuses || []) {
        const wamid = String(st.id || '');
        const status = String(st.status || '');
        if (!wamid || !status) continue;

        const dedupeKey = `st:${wamid}:${status}`;
        const ins = await env.DB.prepare(
          'INSERT OR IGNORE INTO processed_wamids (wamid, event_kind, received_at) VALUES (?, ?, ?)'
        ).bind(dedupeKey, 'status', nowSec()).run();
        if (!ins.meta?.changes) continue;

        const job = await env.DB.prepare('SELECT id, session_id FROM dispatch_queue WHERE wamid = ?').bind(wamid).first();
        const errInfo = (st.errors && st.errors[0]) ? st.errors[0] : null;
        console.log('[WA status]', status, st.recipient_id || '', wamid, errInfo ? JSON.stringify(errInfo) : '');
        if (job) {
          if (status === 'failed') {
            await env.DB.prepare(
              `UPDATE dispatch_queue SET status = 'failed', error_code = ?, error_message = ?, updated_at = ? WHERE id = ?`
            ).bind(String(errInfo?.code || 'FAILED'), String(errInfo?.title || errInfo?.message || 'Undeliverable'), nowSec(), job.id).run();

            await env.DB.prepare(
              `UPDATE sessions SET status = 'failed', error_code = ?, error_message = ?, updated_at = ?
               WHERE id = ? AND status NOT IN ('completed', 'declined', 'superseded')`
            ).bind(String(errInfo?.code || 'FAILED'), String(errInfo?.title || errInfo?.message || 'Undeliverable'), nowSec(), job.session_id).run();
            await syncSessionToOutbox(env, job.session_id);
          } else if (status === 'delivered' || status === 'read') {
            await env.DB.prepare(
              `UPDATE sessions SET status = ?, updated_at = ?
               WHERE id = ? AND status IN ('queued', 'sent', 'delivered')`
            ).bind(status, nowSec(), job.session_id).run();
            await syncSessionToOutbox(env, job.session_id);
          }
        }
      }

      // 2. Handle inbound caregiver messages
      for (const msg of value.messages || []) {
        const wamid = String(msg.id || '');
        const fromDigits = String(msg.from || '').replace(/\D/g, '');
        if (!wamid || !fromDigits) continue;
        const caregiverPhone = `+${fromDigits}`;

        const ins = await env.DB.prepare(
          'INSERT OR IGNORE INTO processed_wamids (wamid, event_kind, received_at) VALUES (?, ?, ?)'
        ).bind(wamid, 'message', nowSec()).run();
        if (!ins.meta?.changes) continue; // Duplicate Meta retry

        // Archive immutable raw webhook event to Drive JSONL outbox
        await enqueueOutbox(env, 'RawWebhook', 'append', wamid, {
          received_utc: new Date().toISOString(),
          wamid,
          from: caregiverPhone,
          type: msg.type,
          msg
        });

        await handleCaregiverInbound(env, caregiverPhone, wamid, msg);
      }
    }
  }
}

async function handleCaregiverInbound(env, caregiverPhone, wamid, msg) {
  await enforceAutoCloseForms(env);
  const ts = nowSec();
  // Extend 24h customer service window for all open sessions of this caregiver
  await env.DB.prepare(
    `UPDATE sessions SET window_expires_at = ?, last_wamid = ?, updated_at = ?
     WHERE caregiver_phone = ? AND status NOT IN ('completed', 'declined', 'superseded')`
  ).bind(ts + 86400, wamid, ts, caregiverPhone).run();

  const textBody = (msg.type === 'text' ? (msg.text?.body || '') : '').trim();
  const upperText = textBody.toUpperCase();
  const buttonPayload =
    msg.type === 'button' ? (msg.button?.payload || '') :
    msg.type === 'interactive' ? (msg.interactive?.button_reply?.id || msg.interactive?.list_reply?.id || '') : '';
  const buttonTitle =
    msg.type === 'button' ? (msg.button?.text || '') :
    msg.type === 'interactive' ? (msg.interactive?.button_reply?.title || msg.interactive?.list_reply?.title || '') : '';

  // 1. Global opt-out compliance
  if (upperText === 'STOP' || upperText === 'UNSUBSCRIBE' || upperText === 'OPT OUT') {
    await env.DB.prepare(`UPDATE caregivers SET opt_in_status = 'opted_out', updated_at = ? WHERE phone_e164 = ?`)
      .bind(ts, caregiverPhone).run();
    await recordAuditEvent(env, { wamid, caregiver_phone: caregiverPhone, action: 'CAREGIVER_OPT_OUT', value_text: textBody });
    await sendWhatsAppMessage(env, {
      to: caregiverPhone.replace(/^\+/, ''),
      type: 'text',
      text: { body: 'You have been opted out of automated school consent messages. Reply START anytime to re-enable.' }
    });
    return;
  }

  // 2. Caregiver-initiated START <SHORT_CODE> (zero-cost hybrid entry point with strict eligibility gate)
  if (upperText.startsWith('START ')) {
    const code = upperText.slice(6).trim().split(/\s+/)[0];
    const form = await env.DB.prepare(`SELECT id, title, sender_label, status, target_summary FROM forms WHERE UPPER(short_code) = ?`).bind(code).first();
    if (!form) {
      await sendWhatsAppMessage(env, {
        to: caregiverPhone.replace(/^\+/, ''),
        type: 'text',
        text: { body: `ℹ️ That consent form link (\`${code}\`) is invalid. Please contact the school office or form teacher if you need help.` }
      });
      return;
    }
    if (form.status === 'closed') {
      await sendWhatsAppMessage(env, {
        to: caregiverPhone.replace(/^\+/, ''),
        type: 'text',
        text: { body: formClosedMessage(form.title, form.sender_label) }
      });
      return;
    }
    if (form.status !== 'active') {
      await sendWhatsAppMessage(env, {
        to: caregiverPhone.replace(/^\+/, ''),
        type: 'text',
        text: { body: `ℹ️ *${form.title}* is not currently open for responses. Please contact ${form.sender_label || 'the school office'} if you need help.` }
      });
      return;
    }

    const cg = await env.DB.prepare('SELECT id FROM caregivers WHERE phone_e164 = ?').bind(caregiverPhone).first();
    if (!cg) {
      await recordAuditEvent(env, {
        wamid,
        caregiver_phone: caregiverPhone,
        form_id: form.id,
        action: 'UNAUTHORIZED_START_ATTEMPT',
        value_text: `Unregistered phone attempted START ${code}`
      });
      await sendWhatsAppMessage(env, {
        to: caregiverPhone.replace(/^\+/, ''),
        type: 'text',
        text: { body: `ℹ️ Your WhatsApp number is not registered for *${form.title}*. Please contact the school office or form teacher if you believe this is an error.` }
      });
      return;
    }

    await env.DB.prepare(`UPDATE caregivers SET opt_in_status = 'opted_in', updated_at = ? WHERE id = ?`)
      .bind(ts, cg.id).run();

    // Check existing open sessions explicitly dispatched to this caregiver
    const { results: openSessions } = await env.DB.prepare(
      `SELECT s.id, s.student_id, st.full_name AS student_name
       FROM sessions s
       JOIN students st ON st.id = s.student_id
       WHERE s.form_id = ? AND s.caregiver_phone = ? AND s.status NOT IN ('completed', 'declined', 'superseded')
       ORDER BY s.queue_rank ASC`
    ).bind(form.id, caregiverPhone).all();

    const skippedBySiblingNames = [];
    for (const os of openSessions || []) {
      const sibDone = await findCompletedSiblingSession(env, form.id, os.student_id, os.id);
      if (sibDone) {
        await env.DB.prepare(
          `UPDATE sessions SET status = 'superseded', updated_at = ? WHERE id = ? AND status NOT IN ('completed', 'declined', 'superseded')`
        ).bind(ts, os.id).run();
        await syncSessionToOutbox(env, os.id);
        skippedBySiblingNames.push(os.student_name);
        continue;
      }
      await startOrResumeSession(env, os.id, caregiverPhone, true);
      return;
    }

    // Strict eligibility check for on-the-fly session creation (e.g., late-added second caregiver of an eligible student)
    const { results: linkedStudents } = await env.DB.prepare(
      `SELECT s.id, s.full_name FROM students s JOIN student_caregivers sc ON sc.student_id = s.id WHERE sc.caregiver_id = ? AND s.status = 'active'`
    ).bind(cg.id).all();

    const parsedCfg = parseTargetConfig(form.target_summary);
    const usesTargetConfig = hasConfiguredTargets(parsedCfg);
    let eligibleSet = new Set();
    if (usesTargetConfig) {
      const resolved = await resolveTargetStudentIds(env, parsedCfg);
      eligibleSet = resolved.eligibleIds;
    }

    let createdAny = false;
    const alreadyCompletedBySelf = [];
    for (let idx = 0; idx < (linkedStudents || []).length; idx++) {
      const stu = linkedStudents[idx];
      const ownExisting = await env.DB.prepare(
        `SELECT id, status FROM sessions WHERE form_id = ? AND student_id = ? AND caregiver_id = ?`
      ).bind(form.id, stu.id, cg.id).first();
      if (ownExisting) {
        if (ownExisting.status === 'completed' || ownExisting.status === 'declined') {
          alreadyCompletedBySelf.push({ id: ownExisting.id, student_name: stu.full_name });
        } else if (ownExisting.status === 'superseded' && !skippedBySiblingNames.includes(stu.full_name)) {
          skippedBySiblingNames.push(stu.full_name);
        }
        continue;
      }

      // Verify student is actually eligible for this form (either in Include \ Exclude or already dispatched to another caregiver)
      let isEligible = usesTargetConfig && eligibleSet.has(stu.id);
      if (!isEligible) {
        const anyStuSession = await env.DB.prepare(
          `SELECT id FROM sessions WHERE form_id = ? AND student_id = ? LIMIT 1`
        ).bind(form.id, stu.id).first();
        isEligible = Boolean(anyStuSession);
      }
      if (!isEligible) {
        continue;
      }

      const sibDone = await findCompletedSiblingSession(env, form.id, stu.id, '');
      if (sibDone) {
        if (!skippedBySiblingNames.includes(stu.full_name)) skippedBySiblingNames.push(stu.full_name);
        continue;
      }

      const sid = genId('ses');
      await env.DB.prepare(
        `INSERT OR IGNORE INTO sessions (id, form_id, student_id, caregiver_id, caregiver_phone, fallback_token, status, queue_rank, current_q_idx, answers_json, window_expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, 0, '{}', ?, ?, ?)`
      ).bind(sid, form.id, stu.id, cg.id, caregiverPhone, genId('fb') + genShortCode(), idx, ts + 86400, ts, ts).run();
      await syncSessionToOutbox(env, sid);
      createdAny = true;
    }

    if (createdAny) {
      const created = await env.DB.prepare(
        `SELECT id FROM sessions WHERE form_id = ? AND caregiver_phone = ? AND status NOT IN ('completed', 'declined', 'superseded') ORDER BY queue_rank ASC LIMIT 1`
      ).bind(form.id, caregiverPhone).first();
      if (created) {
        await startOrResumeSession(env, created.id, caregiverPhone, true);
        return;
      }
    }
    if (skippedBySiblingNames.length > 0) {
      await sendWhatsAppMessage(env, {
        to: caregiverPhone.replace(/^\+/, ''),
        type: 'text',
        text: { body: `ℹ️ Consent for *${form.title}* (${skippedBySiblingNames.join(', ')}) has already been completed by another registered caregiver.` }
      });
      return;
    }
    if (alreadyCompletedBySelf.length > 0) {
      if (alreadyCompletedBySelf.length === 1) {
        const fullSess = await env.DB.prepare(
          `SELECT s.*, st.full_name AS student_name, f.title, f.sender_label, f.questions_json
           FROM sessions s JOIN students st ON st.id = s.student_id JOIN forms f ON f.id = s.form_id
           WHERE s.id = ?`
        ).bind(alreadyCompletedBySelf[0].id).first();
        if (fullSess) {
          await sendSubmittedWithEditOption(env, caregiverPhone, fullSess);
          return;
        }
      } else {
        await sendWhatsAppMessage(env, {
          to: caregiverPhone.replace(/^\+/, ''),
          type: 'interactive',
          interactive: {
            type: 'list',
            body: { text: `✅ You have already submitted *${form.title}* for ${alreadyCompletedBySelf.length} student(s). Since this form is still open, select a student below if you want to edit a response.` },
            action: {
              button: 'Edit a Response',
              sections: [{
                title: 'Submitted Responses',
                rows: alreadyCompletedBySelf.slice(0, 10).map((item) => ({
                  id: `cmd:reedit:${item.id}`,
                  title: String(item.student_name).slice(0, 24),
                  description: 'Tap to edit submitted answers'
                }))
              }]
            }
          }
        });
        return;
      }
    }

    await recordAuditEvent(env, {
      wamid,
      caregiver_phone: caregiverPhone,
      form_id: form.id,
      action: 'UNAUTHORIZED_START_ATTEMPT',
      value_text: `Caregiver not in target list (or excluded) attempted START ${code}`
    });
    await sendWhatsAppMessage(env, {
      to: caregiverPhone.replace(/^\+/, ''),
      type: 'text',
      text: { body: `ℹ️ *${form.title}* is not assigned to your child(ren). No action is needed. Please contact the form teacher if you think this is an error.` }
    });
    return;
  }

  // 3. Explicit command payloads (past forms / view past / start / confirm / edit / doc)
  if (buttonPayload.startsWith('cmd:past_forms:') || ['HISTORY', 'PAST FORMS', 'MY FORMS'].includes(upperText)) {
    const offset = buttonPayload.startsWith('cmd:past_forms:')
      ? Math.max(0, Number(buttonPayload.slice('cmd:past_forms:'.length)) || 0)
      : 0;
    await sendPastSubmittedFormsList(env, caregiverPhone, offset, '');
    return;
  }

  if (upperText.startsWith('FIND ') && textBody.slice(5).trim()) {
    await sendPastSubmittedFormsList(env, caregiverPhone, 0, textBody.slice(5).trim());
    return;
  }

  if (buttonPayload.startsWith('cmd:view_past:')) {
    const sid = buttonPayload.slice('cmd:view_past:'.length);
    const sRow = await env.DB.prepare(
      `SELECT s.*, st.full_name AS student_name,
              f.status AS form_status, f.title, f.sender_label, f.questions_json,
              f.wa_media_id, f.wa_media_uploaded_at, f.drive_file_id, f.drive_file_url,
              f.drive_file_name, f.drive_file_mime
       FROM sessions s
       JOIN students st ON st.id = s.student_id
       JOIN forms f ON f.id = s.form_id
       WHERE s.id = ? AND s.caregiver_phone = ? AND s.status IN ('completed', 'declined')`
    ).bind(sid, caregiverPhone).first();
    if (!sRow) {
      await sendWhatsAppMessage(env, {
        to: caregiverPhone.replace(/^\+/, ''),
        type: 'text',
        text: { body: 'ℹ️ Could not find that submitted form record.' }
      });
      return;
    }
    const { payload, filesOverflowText } = buildPastFormViewPayload(caregiverPhone, sRow);
    await sendWhatsAppMessage(env, payload);
    if (filesOverflowText) {
      await sendWhatsAppMessage(env, {
        to: caregiverPhone.replace(/^\+/, ''),
        type: 'text',
        text: { body: filesOverflowText.slice(0, 4000) }
      });
    }
    if (sRow.wa_media_id || sRow.drive_file_id || sRow.drive_file_url) {
      await sendReferenceDocIfPresent(env, caregiverPhone, { ...sRow, id: sRow.form_id });
    }
    return;
  }

  if (buttonPayload.startsWith('cmd:start:')) {
    const sid = buttonPayload.slice('cmd:start:'.length);
    const sRow = await env.DB.prepare('SELECT current_q_idx FROM sessions WHERE id = ?').bind(sid).first();
    await startOrResumeSession(env, sid, caregiverPhone, !sRow || Number(sRow.current_q_idx || 0) === 0);
    return;
  }

  if (buttonPayload.startsWith('cmd:edit:') || buttonPayload.startsWith('cmd:reedit:')) {
    const isReedit = buttonPayload.startsWith('cmd:reedit:');
    const sid = buttonPayload.slice(isReedit ? 'cmd:reedit:'.length : 'cmd:edit:'.length);
    const sRow = await env.DB.prepare(
      `SELECT s.*, st.full_name AS student_name, f.status AS form_status, f.title, f.sender_label, f.questions_json
       FROM sessions s JOIN students st ON st.id = s.student_id JOIN forms f ON f.id = s.form_id
       WHERE s.id = ? AND s.caregiver_phone = ?`
    ).bind(sid, caregiverPhone).first();
    if (!sRow) return;
    if (sRow.form_status !== 'active') {
      await sendWhatsAppMessage(env, {
        to: caregiverPhone.replace(/^\+/, ''),
        type: 'text',
        text: { body: formClosedMessage(sRow.title, sRow.sender_label) }
      });
      return;
    }
    if (sRow.status === 'superseded' || await findCompletedSiblingSession(env, sRow.form_id, sRow.student_id, sRow.id)) {
      await startOrResumeSession(env, sid, caregiverPhone, false);
      return;
    }
    // Show senior-friendly question picker WITHOUT erasing saved answers yet
    await sendEditPickerMenu(env, caregiverPhone, sRow);
    return;
  }

  if (buttonPayload.startsWith('cmd:restart:')) {
    const sid = buttonPayload.slice('cmd:restart:'.length);
    const sRow = await env.DB.prepare(
      `SELECT s.id, s.form_id, s.student_id, s.status, s.answers_json, f.status AS form_status, f.title, f.sender_label
       FROM sessions s JOIN forms f ON f.id = s.form_id
       WHERE s.id = ? AND s.caregiver_phone = ?`
    ).bind(sid, caregiverPhone).first();
    if (!sRow) return;
    if (sRow.form_status !== 'active') {
      await sendWhatsAppMessage(env, {
        to: caregiverPhone.replace(/^\+/, ''),
        type: 'text',
        text: { body: formClosedMessage(sRow.title, sRow.sender_label) }
      });
      return;
    }
    if (sRow.status === 'superseded' || await findCompletedSiblingSession(env, sRow.form_id, sRow.student_id, sRow.id)) {
      await startOrResumeSession(env, sid, caregiverPhone, false);
      return;
    }
    if (sRow.status === 'completed' || sRow.status === 'declined') {
      await recordAuditEvent(env, {
        wamid,
        caregiver_phone: caregiverPhone,
        student_id: sRow.student_id,
        form_id: sRow.form_id,
        session_id: sRow.id,
        action: 'RESPONSE_EDIT_STARTED',
        value_text: `Restarted whole form. Previous answers: ${sRow.answers_json || '{}'}`
      });
    }
    await env.DB.prepare(
      `UPDATE sessions
       SET current_q_idx = 0, answers_json = '{}', status = 'in_progress',
           consent_outcome = '', has_alert_flag = 0, alert_summary = '', updated_at = ?
       WHERE id = ? AND caregiver_phone = ? AND status != 'superseded'`
    ).bind(ts, sid, caregiverPhone).run();
    await syncSessionToOutbox(env, sid);
    await startOrResumeSession(env, sid, caregiverPhone, false);
    return;
  }

  if (buttonPayload.startsWith('cmd:editq:')) {
    const rest = buttonPayload.slice('cmd:editq:'.length);
    const sepIdx = rest.indexOf(':');
    const sid = sepIdx >= 0 ? rest.slice(0, sepIdx) : rest;
    const targetQId = sepIdx >= 0 ? rest.slice(sepIdx + 1) : '';
    const sRow = await env.DB.prepare(
      `SELECT s.*, st.full_name AS student_name, f.status AS form_status, f.title, f.sender_label, f.questions_json
       FROM sessions s JOIN students st ON st.id = s.student_id JOIN forms f ON f.id = s.form_id
       WHERE s.id = ? AND s.caregiver_phone = ?`
    ).bind(sid, caregiverPhone).first();
    if (!sRow) return;
    if (sRow.form_status !== 'active') {
      await sendWhatsAppMessage(env, {
        to: caregiverPhone.replace(/^\+/, ''),
        type: 'text',
        text: { body: formClosedMessage(sRow.title, sRow.sender_label) }
      });
      return;
    }
    if (sRow.status === 'superseded' || await findCompletedSiblingSession(env, sRow.form_id, sRow.student_id, sRow.id)) {
      await startOrResumeSession(env, sid, caregiverPhone, false);
      return;
    }

    const qs = safeJsonParse(sRow.questions_json, []);
    const clean = sanitizeAnswersForFlow(qs, safeJsonParse(sRow.answers_json, {}));
    const app = getApplicableQuestions(qs, clean);
    const targetIdx = app.findIndex((q) => q.id === targetQId);
    if (targetIdx < 0) {
      await sendEditPickerMenu(env, caregiverPhone, sRow);
      return;
    }

    if (sRow.status === 'completed' || sRow.status === 'declined') {
      await recordAuditEvent(env, {
        wamid,
        caregiver_phone: caregiverPhone,
        student_id: sRow.student_id,
        form_id: sRow.form_id,
        session_id: sRow.id,
        action: 'RESPONSE_EDIT_STARTED',
        question_id: targetQId,
        value_text: `Single-question edit (${targetQId}). Previous answers: ${sRow.answers_json || '{}'}`
      });
    }

    // Pause any other active session for this caregiver so replies route cleanly
    await env.DB.prepare(
      `UPDATE sessions SET status = 'queued', updated_at = ?
       WHERE caregiver_phone = ? AND id != ? AND status IN ('in_progress', 'awaiting_confirmation')`
    ).bind(ts, caregiverPhone, sid).run();

    const nextAnswers = { ...clean, __editSingle: true };
    await env.DB.prepare(
      `UPDATE sessions
       SET current_q_idx = ?, answers_json = ?, status = 'in_progress', window_expires_at = ?, updated_at = ?
       WHERE id = ? AND caregiver_phone = ? AND status != 'superseded'`
    ).bind(targetIdx, JSON.stringify(nextAnswers), ts + 86400, ts, sid, caregiverPhone).run();
    await syncSessionToOutbox(env, sid);

    await sendWhatsAppMessage(
      env,
      buildQuestionWhatsAppPayload(caregiverPhone, sRow, sRow.student_name, sRow, targetIdx, app, qs, '✏️ *Updating your answer:*')
    );
    return;
  }

  if (buttonPayload.startsWith('cmd:confirm:')) {
    const sid = buttonPayload.slice('cmd:confirm:'.length);
    await finalizeSession(env, sid, caregiverPhone, wamid);
    return;
  }

  // 4. MENU / PENDING command
  if (upperText === 'MENU' || upperText === 'PENDING') {
    await promptNextQueuedFormIfAny(env, caregiverPhone);
    return;
  }

  // 5. Look up active session for this caregiver (or targeted by button payload s:<sid>|q:<qid>|v:<idx>)
  let targetSessionId = '';
  let payloadQId = '';
  let payloadOptIdx = -1;
  if (buttonPayload.startsWith('s:')) {
    const parts = Object.fromEntries(buttonPayload.split('|').map((p) => p.split(':')));
    targetSessionId = parts.s || '';
    payloadQId = parts.q || '';
    payloadOptIdx = parts.v !== undefined ? Number(parts.v) : -1;
  }

  const activeSession = targetSessionId
    ? await env.DB.prepare(
        `SELECT s.*, st.full_name AS student_name, f.title, f.sender_label, f.status AS form_status, f.questions_json,
                f.wa_media_id, f.drive_file_name, f.drive_file_mime, f.file_sha256, f.dual_caregiver_mode
         FROM sessions s JOIN students st ON st.id = s.student_id JOIN forms f ON f.id = s.form_id
         WHERE s.id = ? AND s.caregiver_phone = ?`
      ).bind(targetSessionId, caregiverPhone).first()
    : await env.DB.prepare(
        `SELECT s.*, st.full_name AS student_name, f.title, f.sender_label, f.status AS form_status, f.questions_json,
                f.wa_media_id, f.drive_file_name, f.drive_file_mime, f.file_sha256, f.dual_caregiver_mode
         FROM sessions s JOIN students st ON st.id = s.student_id JOIN forms f ON f.id = s.form_id
         WHERE s.caregiver_phone = ? AND s.status IN ('in_progress', 'awaiting_confirmation')
         ORDER BY s.updated_at DESC LIMIT 1`
      ).bind(caregiverPhone).first();

  if (!activeSession) {
    // Check if they have any pending/queued form on an ACTIVE form and prompt them cleanly
    const anyPending = await env.DB.prepare(
      `SELECT s.id FROM sessions s JOIN forms f ON f.id = s.form_id
       WHERE s.caregiver_phone = ? AND f.status = 'active' AND s.status IN ('queued', 'sent', 'delivered', 'read') LIMIT 1`
    ).bind(caregiverPhone).first();
    if (anyPending) {
      await promptNextQueuedFormIfAny(env, caregiverPhone);
    } else {
      await sendWhatsAppMessage(env, {
        to: caregiverPhone.replace(/^\+/, ''),
        type: 'text',
        text: { body: 'You have no pending consent forms at the moment. Thank you!' }
      });
    }
    return;
  }

  if (activeSession.form_status !== 'active') {
    await sendWhatsAppMessage(env, {
      to: caregiverPhone.replace(/^\+/, ''),
      type: 'text',
      text: { body: formClosedMessage(activeSession.title, activeSession.sender_label) }
    });
    return;
  }

  // Re-send attachment if caregiver asks for FILE / DOC
  if (upperText === 'FILE' || upperText === 'DOC' || upperText === 'PDF') {
    if (activeSession.wa_media_id) {
      await sendReferenceDocIfPresent(env, caregiverPhone, activeSession);
    } else {
      await sendWhatsAppMessage(env, {
        to: caregiverPhone.replace(/^\+/, ''),
        type: 'text',
        text: { body: 'No attachment is linked to this consent form.' }
      });
    }
    return;
  }

  if (activeSession.status === 'completed' || activeSession.status === 'declined' || activeSession.status === 'superseded') {
    await sendWhatsAppMessage(env, {
      to: caregiverPhone.replace(/^\+/, ''),
      type: 'text',
      text: { body: `ℹ️ That consent form (*${activeSession.title}* for ${activeSession.student_name}) is already closed.` }
    });
    return;
  }

  const questions = safeJsonParse(activeSession.questions_json, []);
  const answers = safeJsonParse(activeSession.answers_json, {});
  const applicable = getApplicableQuestions(questions, answers);
  const currentQ = applicable[activeSession.current_q_idx || 0];

  if (!currentQ) {
    // Already at confirmation gate
    await sendWhatsAppMessage(env, buildConfirmSummaryPayload(caregiverPhone, activeSession, activeSession.student_name, activeSession, questions, answers));
    return;
  }

  // Guard against tapping stale buttons from an earlier question
  if (payloadQId && payloadQId !== currentQ.id) {
    await sendWhatsAppMessage(env, {
      to: caregiverPhone.replace(/^\+/, ''),
      type: 'text',
      text: { body: '⚠️ That button is from an earlier question. Please answer the current question below:' }
    });
    await sendWhatsAppMessage(env, buildQuestionWhatsAppPayload(caregiverPhone, activeSession, activeSession.student_name, activeSession, activeSession.current_q_idx, applicable, questions));
    return;
  }

  // Validate and extract answer based on question type
  let answerRecord = null;
  const options = Array.isArray(currentQ.options) && currentQ.options.length
    ? currentQ.options
    : (currentQ.type === 'acknowledgement' ? ['Yes - I Acknowledge'] : []);

  if (currentQ.type === 'buttons' || currentQ.type === 'consent' || currentQ.type === 'acknowledgement' || currentQ.type === 'list') {
    if (payloadOptIdx >= 0 && options[payloadOptIdx] !== undefined) {
      const opt = options[payloadOptIdx];
      answerRecord = { label: String(opt.label || opt), value: String(opt.value || opt.label || opt) };
    } else if (buttonTitle) {
      answerRecord = { label: buttonTitle, value: buttonTitle };
    } else if (textBody) {
      const matched = options.find((o) => String(o.label || o).toLowerCase() === textBody.toLowerCase());
      if (matched) {
        answerRecord = { label: String(matched.label || matched), value: String(matched.value || matched.label || matched) };
      }
    }
    if (!answerRecord) {
      await sendWhatsAppMessage(env, {
        to: caregiverPhone.replace(/^\+/, ''),
        type: 'text',
        text: { body: 'Please tap one of the options provided below (or reply FILE to view the reference document).' }
      });
      await sendWhatsAppMessage(env, buildQuestionWhatsAppPayload(caregiverPhone, activeSession, activeSession.student_name, activeSession, activeSession.current_q_idx, applicable, questions));
      return;
    }
  } else if (currentQ.type === 'number') {
    if (!textBody || isNaN(Number(textBody))) {
      await sendWhatsAppMessage(env, {
        to: caregiverPhone.replace(/^\+/, ''),
        type: 'text',
        text: { body: '🔢 Please enter a valid number for this question.' }
      });
      return;
    }
    answerRecord = { label: textBody, value: Number(textBody) };
  } else if (currentQ.type === 'date') {
    if (!/^\d{4}-\d{2}-\d{2}$|^\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}$/.test(textBody)) {
      await sendWhatsAppMessage(env, {
        to: caregiverPhone.replace(/^\+/, ''),
        type: 'text',
        text: { body: '📅 Please enter a valid date (e.g. `2026-05-18` or `18/05/2026`).' }
      });
      return;
    }
    answerRecord = { label: textBody, value: textBody };
  } else if (currentQ.type === 'media') {
    const mediaObj = msg.image || msg.document;
    if (!mediaObj || !mediaObj.id) {
      await sendWhatsAppMessage(env, {
        to: caregiverPhone.replace(/^\+/, ''),
        type: 'text',
        text: { body: '📎 Please attach a photo or PDF document directly in WhatsApp.' }
      });
      return;
    }
    const savedMedia = await downloadMetaMediaToDrive(
      env,
      mediaObj.id,
      activeSession.form_id,
      activeSession.student_id,
      mediaObj.filename || '',
      activeSession.student_name || ''
    );
    answerRecord = {
      label: savedMedia.fileName || 'File',
      driveFileId: savedMedia.driveFileId || '',
      driveFileUrl: savedMedia.driveFileUrl || '',
      fileSha256: savedMedia.fileSha256 || ''
    };
  } else {
    if (!textBody) {
      await sendWhatsAppMessage(env, {
        to: caregiverPhone.replace(/^\+/, ''),
        type: 'text',
        text: { body: '✏️ Please reply with text for this question.' }
      });
      return;
    }
    answerRecord = { label: textBody, value: textBody };
  }

  // Save answer and advance FSM (with conditional-branching support for targeted single-question edits)
  const isSingleEdit = Boolean(answers.__editSingle);
  answers[currentQ.id] = answerRecord;
  const cleanAnswers = sanitizeAnswersForFlow(questions, answers);

  await recordAuditEvent(env, {
    wamid,
    caregiver_phone: caregiverPhone,
    student_id: activeSession.student_id,
    form_id: activeSession.form_id,
    session_id: activeSession.id,
    action: 'ANSWER_RECORDED',
    question_id: currentQ.id,
    value_text: answerRecord.label || String(answerRecord.value || ''),
    file_sha256: activeSession.file_sha256 || ''
  });

  // Recompute applicable questions (branching may reveal new follow-ups or prune now-hidden answers)
  const nextApplicable = getApplicableQuestions(questions, cleanAnswers);
  const currentPosInNew = nextApplicable.findIndex((q) => q.id === currentQ.id);

  if (isSingleEdit) {
    // Find first newly revealed / unanswered applicable question (preferring those after currentQ)
    let missingIdx = -1;
    for (let i = Math.max(0, currentPosInNew + 1); i < nextApplicable.length; i++) {
      if (!cleanAnswers[nextApplicable[i].id]) { missingIdx = i; break; }
    }
    if (missingIdx < 0) {
      missingIdx = nextApplicable.findIndex((q) => !cleanAnswers[q.id]);
    }
    if (missingIdx >= 0) {
      const nextStored = { ...cleanAnswers, __editSingle: true };
      await env.DB.prepare(
        `UPDATE sessions SET answers_json = ?, current_q_idx = ?, status = 'in_progress', last_wamid = ?, updated_at = ? WHERE id = ?`
      ).bind(JSON.stringify(nextStored), missingIdx, wamid, ts, activeSession.id).run();
      await sendWhatsAppMessage(
        env,
        buildQuestionWhatsAppPayload(
          caregiverPhone,
          activeSession,
          activeSession.student_name,
          activeSession,
          missingIdx,
          nextApplicable,
          questions,
          '👉 *Based on your new answer, please answer this question too:*'
        )
      );
    } else {
      const filledAnswers = fillSkippedAnswersWithNA(questions, cleanAnswers);
      await env.DB.prepare(
        `UPDATE sessions SET answers_json = ?, current_q_idx = ?, status = 'awaiting_confirmation', last_wamid = ?, updated_at = ? WHERE id = ?`
      ).bind(JSON.stringify(filledAnswers), nextApplicable.length, wamid, ts, activeSession.id).run();
      await sendWhatsAppMessage(env, buildConfirmSummaryPayload(caregiverPhone, activeSession, activeSession.student_name, activeSession, questions, filledAnswers));
    }
  } else {
    const nextIdx = currentPosInNew >= 0 ? currentPosInNew + 1 : (activeSession.current_q_idx + 1);
    if (nextIdx < nextApplicable.length) {
      await env.DB.prepare(
        `UPDATE sessions SET answers_json = ?, current_q_idx = ?, status = 'in_progress', last_wamid = ?, updated_at = ? WHERE id = ?`
      ).bind(JSON.stringify(cleanAnswers), nextIdx, wamid, ts, activeSession.id).run();
      await sendWhatsAppMessage(env, buildQuestionWhatsAppPayload(caregiverPhone, activeSession, activeSession.student_name, activeSession, nextIdx, nextApplicable, questions));
    } else {
      const filledAnswers = fillSkippedAnswersWithNA(questions, cleanAnswers);
      await env.DB.prepare(
        `UPDATE sessions SET answers_json = ?, current_q_idx = ?, status = 'awaiting_confirmation', last_wamid = ?, updated_at = ? WHERE id = ?`
      ).bind(JSON.stringify(filledAnswers), nextIdx, wamid, ts, activeSession.id).run();
      await sendWhatsAppMessage(env, buildConfirmSummaryPayload(caregiverPhone, activeSession, activeSession.student_name, activeSession, questions, filledAnswers));
    }
  }

  await syncSessionToOutbox(env, activeSession.id);
}

async function finalizeSession(env, sessionId, caregiverPhone, wamid) {
  const ts = nowSec();
  const session = await env.DB.prepare(
    `SELECT s.*, st.full_name AS student_name, f.title, f.sender_label, f.status AS form_status, f.questions_json, f.file_sha256, f.dual_caregiver_mode
     FROM sessions s JOIN students st ON st.id = s.student_id JOIN forms f ON f.id = s.form_id
     WHERE s.id = ?`
  ).bind(sessionId).first();
  if (!session) return { ok: false, reason: 'not_found' };

  if (session.form_status !== 'active') {
    if (caregiverPhone) {
      await sendWhatsAppMessage(env, {
        to: caregiverPhone.replace(/^\+/, ''),
        type: 'text',
        text: { body: formClosedMessage(session.title, session.sender_label) }
      });
    }
    return { ok: false, reason: 'form_closed' };
  }

  if (session.status === 'completed' || session.status === 'declined') {
    if (caregiverPhone) {
      await sendWhatsAppMessage(env, {
        to: caregiverPhone.replace(/^\+/, ''),
        type: 'text',
        text: { body: `✅ Your response for *${session.title}* (${session.student_name}) was already submitted.` }
      });
    }
    return { ok: false, reason: 'already_submitted' };
  }

  // Edge Case #1 Guard: Reject superseded sessions AND check for simultaneous confirm race from another caregiver
  const siblingDone = session.status === 'superseded'
    ? { id: 'superseded' }
    : await findCompletedSiblingSession(env, session.form_id, session.student_id, session.id);
  if (siblingDone) {
    if (session.status !== 'superseded') {
      await env.DB.prepare(
        `UPDATE sessions SET status = 'superseded', updated_at = ? WHERE id = ? AND status NOT IN ('completed', 'declined', 'superseded')`
      ).bind(ts, sessionId).run();
      await syncSessionToOutbox(env, session.id);
    }
    if (caregiverPhone) {
      await sendWhatsAppMessage(env, {
        to: caregiverPhone.replace(/^\+/, ''),
        type: 'text',
        text: { body: `ℹ️ Consent for *${session.title}* (${session.student_name}) has already been completed by another registered caregiver for this student.` }
      });
      await promptNextQueuedFormIfAny(env, caregiverPhone);
    }
    return { ok: false, reason: 'superseded' };
  }

  const questions = safeJsonParse(session.questions_json, []);
  const answers = fillSkippedAnswersWithNA(questions, safeJsonParse(session.answers_json, {}));
  const evalRes = evaluateConsentAndAlerts(questions, answers);
  // Every confirmed submission counts as 'completed'; specific answers (consent/decline/acknowledge) live in per-question columns & consent_outcome
  const finalStatus = 'completed';

  const upd = await env.DB.prepare(
    `UPDATE sessions
     SET answers_json = ?, status = ?, consent_outcome = ?, has_alert_flag = ?, alert_summary = ?, error_code = '', error_message = '', confirmed_at = ?, last_wamid = ?, updated_at = ?
     WHERE id = ? AND status NOT IN ('completed', 'declined', 'superseded')`
  ).bind(JSON.stringify(answers), finalStatus, evalRes.consentOutcome, evalRes.hasAlertFlag, evalRes.alertSummary, ts, wamid || session.last_wamid || '', ts, sessionId).run();

  if (!upd.meta?.changes) {
    return { ok: false, reason: 'race_lost' };
  }

  await recordAuditEvent(env, {
    wamid: wamid || '',
    caregiver_phone: caregiverPhone || session.caregiver_phone,
    student_id: session.student_id,
    form_id: session.form_id,
    session_id: session.id,
    action: evalRes.consentOutcome === 'declined' ? 'CONSENT_DECLINED_CONFIRMED' : 'CONSENT_CONFIRMED',
    value_text: JSON.stringify(answers),
    file_sha256: session.file_sha256 || ''
  });

  // Always enforce Either Parent rule: supersede all other caregivers' open sessions for this student
  const { results: others } = await env.DB.prepare(
    `SELECT id FROM sessions WHERE form_id = ? AND student_id = ? AND id != ? AND status NOT IN ('completed', 'declined', 'superseded')`
  ).bind(session.form_id, session.student_id, session.id).all();
  for (const o of others || []) {
    await env.DB.prepare(`UPDATE sessions SET status = 'superseded', updated_at = ? WHERE id = ? AND status NOT IN ('completed', 'declined', 'superseded')`).bind(ts, o.id).run();
    await syncSessionToOutbox(env, o.id);
  }

  await syncSessionToOutbox(env, session.id);

  if (caregiverPhone) {
    await sendWhatsAppMessage(env, {
      to: caregiverPhone.replace(/^\+/, ''),
      type: 'interactive',
      interactive: {
        type: 'button',
        body: {
          text:
            `✅ *Thank you! Your response has been recorded.*\n` +
            `Form: *${session.title}*\n` +
            `Student: *${session.student_name}*\n` +
            `Status: *${finalStatus.toUpperCase()}*\n` +
            `Ref: \`${session.id}\`\n\n` +
            `Tap below to list previous forms that were submitted.`
        },
        action: {
          buttons: [
            { type: 'reply', reply: { id: 'cmd:past_forms:0', title: 'View Past Forms' } }
          ]
        }
      }
    });
    await promptNextQueuedFormIfAny(env, caregiverPhone);
  }
  return { ok: true, status: finalStatus };
}

function shortCaregiverUploadName(studentName, origName, mimeType) {
  const m = String(mimeType || '').toLowerCase();
  let ext = '';
  if (m.includes('pdf')) ext = '.pdf';
  else if (m.includes('jpeg') || m.includes('jpg')) ext = '.jpg';
  else if (m.includes('png')) ext = '.png';
  else if (m.includes('webp')) ext = '.webp';
  else if (m.includes('heic')) ext = '.heic';
  else {
    const match = String(origName || '').match(/(\.[a-zA-Z0-9]{2,5})$/);
    if (match) ext = match[1].toLowerCase();
  }
  const slug = String(studentName || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 12);
  const tag = genShortCode().slice(0, 4).toLowerCase();
  return `${slug || 'file'}_${tag}${ext}`;
}

async function downloadMetaMediaToDrive(env, mediaId, formId, studentId, fileName, studentName = '') {
  const fallbackName = shortCaregiverUploadName(studentName, fileName, '');
  if (!env.WA_ACCESS_TOKEN) return { fileName: fallbackName, driveFileId: '', driveFileUrl: '', fileSha256: '' };
  try {
    const metaRes = await fetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(mediaId)}`, {
      headers: { Authorization: `Bearer ${env.WA_ACCESS_TOKEN}` }
    });
    const metaJson = await metaRes.json();
    if (!metaJson.url) return { fileName: fallbackName, driveFileId: '', driveFileUrl: '', fileSha256: '' };

    const mimeType = metaJson.mime_type || 'application/octet-stream';
    const shortName = shortCaregiverUploadName(studentName, fileName, mimeType);
    const fileRes = await fetch(metaJson.url, {
      headers: { Authorization: `Bearer ${env.WA_ACCESS_TOKEN}` }
    });
    const buf = new Uint8Array(await fileRes.arrayBuffer());
    let bin = '';
    for (let i = 0; i < buf.length; i++) bin += String.fromCharCode(buf[i]);
    const base64Data = btoa(bin);
    const gasRes = await callSignedGas(env, 'uploadCaregiverMedia', {
      formId,
      studentId,
      studentName,
      fileName: shortName,
      shortFileName: shortName,
      mimeType,
      base64Data
    });
    return gasRes.ok ? gasRes : { fileName: shortName, driveFileId: '', driveFileUrl: '', fileSha256: '' };
  } catch {
    return { fileName: fallbackName, driveFileId: '', driveFileUrl: '', fileSha256: '' };
  }
}

// =========================================================
// DISPATCH QUEUE DRAINER & SYNC OUTBOX DRAINER (CRON)
// =========================================================

async function claimDispatchBatch(env, limit = MAX_CRON_DISPATCH_BATCH) {
  const ts = nowSec();
  // Reset any jobs stuck in 'sending' for >5 min
  await env.DB.prepare(
    `UPDATE dispatch_queue SET status = 'pending', updated_at = ?
     WHERE status = 'sending' AND claimed_at < ? AND attempts < 3`
  ).bind(ts, ts - 300).run();

  const { results: jobs } = await env.DB.prepare(
    `SELECT * FROM dispatch_queue WHERE status = 'pending' AND attempts < 3 ORDER BY created_at ASC LIMIT ?`
  ).bind(limit).all();

  if (!jobs || jobs.length === 0) return [];
  const ids = jobs.map((j) => j.id);
  const placeholders = ids.map(() => '?').join(',');
  await env.DB.prepare(
    `UPDATE dispatch_queue SET status = 'sending', claimed_at = ?, attempts = attempts + 1, updated_at = ? WHERE id IN (${placeholders})`
  ).bind(ts, ts, ...ids).run();

  return jobs;
}

async function drainDispatchQueue(env, limit = MAX_CRON_DISPATCH_BATCH) {
  const jobs = await claimDispatchBatch(env, limit);
  if (!jobs.length) return { claimed: 0, sent: 0, failed: 0 };

  let sent = 0;
  let failed = 0;
  const ts = nowSec();

  for (const job of jobs) {
    const payload = safeJsonParse(job.payload_json, null);
    if (!payload) continue;
    const res = await sendWhatsAppMessage(env, payload);
    if (res.ok) {
      sent++;
      await env.DB.prepare(
        `UPDATE dispatch_queue SET status = 'sent', wamid = ?, updated_at = ? WHERE id = ?`
      ).bind(res.wamid, ts, job.id).run();
      await env.DB.prepare(
        `UPDATE sessions SET status = CASE WHEN status = 'queued' THEN 'sent' ELSE status END, last_wamid = ?, updated_at = ? WHERE id = ?`
      ).bind(res.wamid, ts, job.session_id).run();
    } else {
      failed++;
      const terminal = job.attempts >= 2 || res.errorCode === 'WA_NOT_CONFIGURED';
      await env.DB.prepare(
        `UPDATE dispatch_queue SET status = ?, error_code = ?, error_message = ?, updated_at = ? WHERE id = ?`
      ).bind(terminal ? 'failed' : 'pending', res.errorCode, res.errorMessage, ts, job.id).run();
      if (terminal) {
        await env.DB.prepare(
          `UPDATE sessions SET status = 'failed', error_code = ?, error_message = ?, updated_at = ?
           WHERE id = ? AND status NOT IN ('completed', 'declined', 'superseded')`
        ).bind(res.errorCode, res.errorMessage, ts, job.session_id).run();
        await syncSessionToOutbox(env, job.session_id);
      }
    }
  }
  return { claimed: jobs.length, sent, failed };
}

async function drainSyncOutbox(env, limit = MAX_CRON_SYNC_BATCH) {
  if (!env.GAS_URL || !env.WORKER_HMAC_SECRET) return { skipped: true };
  const { results: items } = await env.DB.prepare(
    `SELECT * FROM sync_outbox WHERE status = 'pending' ORDER BY id ASC LIMIT ?`
  ).bind(limit).all();
  if (!items || items.length === 0) return { flushed: 0 };

  const batch = items.map((r) => ({
    table_name: r.table_name,
    op: r.op,
    row_id: r.row_id,
    payload: safeJsonParse(r.payload_json, {})
  }));

  const gasRes = await callSignedGas(env, 'sheetsSync', { items: batch });
  const ts = nowSec();
  const ids = items.map((r) => r.id);
  const placeholders = ids.map(() => '?').join(',');

  if (gasRes && gasRes.ok) {
    await env.DB.prepare(
      `UPDATE sync_outbox SET status = 'synced', updated_at = ? WHERE id IN (${placeholders})`
    ).bind(ts, ...ids).run();
    if (gasRes.spreadsheetUrl) await setSetting(env, 'gas_spreadsheet_url', gasRes.spreadsheetUrl);
    await setSetting(env, 'gas_last_sync_at', new Date().toISOString());
    return { flushed: items.length, ok: true };
  } else {
    const errText = String(gasRes?.error || 'GAS sync error').slice(0, 250);
    await env.DB.prepare(
      `UPDATE sync_outbox
       SET attempts = attempts + 1,
           status = CASE WHEN attempts + 1 >= 5 THEN 'dead_letter' ELSE 'pending' END,
           last_error = ?,
           updated_at = ?
       WHERE id IN (${placeholders})`
    ).bind(errText, ts, ...ids).run();
    return { flushed: 0, ok: false, error: errText };
  }
}

// =========================================================
// SINGLE-ORIGIN REVERSE PROXY (AI STUDIO PRIMARY -> GITHUB PAGES FAILOVER)
// =========================================================

async function checkPrimaryOriginHealth(env, forceCheck = false) {
  const primary = (env.PRIMARY_ORIGIN || '').replace(/\/+$/, '');
  if (!primary) {
    proxyHealth.mode = 'failover';
    proxyHealth.lastError = 'PRIMARY_ORIGIN not configured';
    return 'failover';
  }
  const now = Date.now();
  if (!forceCheck && now - proxyHealth.checkedAt < HEALTH_CACHE_TTL_MS) {
    return proxyHealth.mode;
  }
  proxyHealth.checkedAt = now;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
  try {
    const res = await fetch(`${primary}/api/health?_probe=${now}`, {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal
    });
    if (res.ok) {
      proxyHealth.consecutiveFailures = 0;
      proxyHealth.consecutiveSuccesses += 1;
      proxyHealth.lastError = '';
      if (proxyHealth.mode === 'failover' && proxyHealth.consecutiveSuccesses >= FAILBACK_STRIKES) {
        proxyHealth.mode = 'primary';
      }
    } else {
      throw new Error(`HTTP ${res.status}`);
    }
  } catch (err) {
    proxyHealth.consecutiveSuccesses = 0;
    proxyHealth.consecutiveFailures += 1;
    proxyHealth.lastError = String(err?.message || err);
    if (proxyHealth.consecutiveFailures >= FAILOVER_STRIKES) {
      proxyHealth.mode = 'failover';
    }
  } finally {
    clearTimeout(timer);
  }
  return proxyHealth.mode;
}

async function handleProxyRequest(request, env) {
  const url = new URL(request.url);
  const simulateFailover = env.APP_ENV === 'Dev' && url.searchParams.get('simulate_failover') === '1';

  // WebSocket upgrade passes directly to AI Studio primary when healthy
  if ((request.headers.get('Upgrade') || '').toLowerCase() === 'websocket') {
    const primary = (env.PRIMARY_ORIGIN || '').replace(/\/+$/, '');
    if (!primary || simulateFailover || proxyHealth.mode === 'failover') {
      return new Response('Realtime WebSocket temporarily unavailable (failover active)', { status: 503 });
    }
    const target = `${primary}${url.pathname}${url.search}`;
    return fetch(target, request);
  }

  let mode = simulateFailover ? 'failover' : await checkPrimaryOriginHealth(env, false);

  // Try AI Studio primary first
  if (mode === 'primary' && env.PRIMARY_ORIGIN) {
    const primary = env.PRIMARY_ORIGIN.replace(/\/+$/, '');
    const targetUrl = `${primary}${url.pathname}${url.search}`;
    try {
      const upstream = await fetch(targetUrl, {
        method: request.method,
        headers: request.headers,
        body: ['GET', 'HEAD'].includes(request.method) ? undefined : request.body,
        redirect: 'manual',
        cf: { cacheTtlByStatus: { '200-299': 30, '400-499': 0, '500-599': 0 } }
      });
      const isStaticAsset =
        url.pathname === '/' ||
        url.pathname.startsWith('/js/') ||
        url.pathname.startsWith('/css/') ||
        url.pathname.startsWith('/assets/') ||
        url.pathname.startsWith('/media/') ||
        url.pathname.startsWith('/icons/') ||
        url.pathname === '/manifest.webmanifest' ||
        url.pathname === '/sw.js' ||
        url.pathname === '/changelog.json' ||
        url.pathname === '/version.json' ||
        url.pathname === '/backend/config.js';
      if (upstream.status < 500 && upstream.status !== 429 && !(isStaticAsset && upstream.status === 404)) {
        const headers = new Headers(upstream.headers);
        headers.set('X-Consent-Backend', 'ai-studio');
        headers.set('X-Consent-Env', env.APP_ENV || 'Dev');
        if (url.pathname === '/sw.js') {
          headers.set('Cache-Control', 'no-cache');
          headers.set('Service-Worker-Allowed', '/');
        } else if (url.pathname === '/manifest.webmanifest') {
          headers.set('Content-Type', 'application/manifest+json; charset=utf-8');
          headers.set('Cache-Control', 'no-cache');
        }
        return new Response(upstream.body, { status: upstream.status, headers });
      }
      // Record failure & fall through immediately to GitHub Pages
      proxyHealth.consecutiveFailures += 1;
      if (proxyHealth.consecutiveFailures >= FAILOVER_STRIKES) proxyHealth.mode = 'failover';
      mode = 'failover';
    } catch (err) {
      proxyHealth.consecutiveFailures += 1;
      proxyHealth.lastError = String(err?.message || err);
      if (proxyHealth.consecutiveFailures >= FAILOVER_STRIKES) proxyHealth.mode = 'failover';
      mode = 'failover';
    }
  }

  // Transparent Failover: serve static assets from GitHub Pages on the SAME Worker origin
  const secondary = (env.SECONDARY_ORIGIN || '').replace(/\/+$/, '');
  if (!secondary) {
    return new Response('Both Primary (AI Studio) and Secondary (GitHub Pages) origins are unconfigured.', { status: 503 });
  }
  const cleanPath = url.pathname === '/' ? '/index.html' : url.pathname;
  const targetSecondary = `${secondary}${cleanPath}`;
  const ghRes = await fetch(targetSecondary, { method: request.method === 'HEAD' ? 'HEAD' : 'GET' });
  const headers = new Headers(ghRes.headers);
  headers.set('X-Consent-Backend', 'github-pages-failover');
  headers.set('X-Consent-Env', env.APP_ENV || 'Dev');
  if (url.pathname === '/sw.js') {
    headers.set('Cache-Control', 'no-cache');
    headers.set('Service-Worker-Allowed', '/');
  } else if (url.pathname === '/manifest.webmanifest') {
    headers.set('Content-Type', 'application/manifest+json; charset=utf-8');
    headers.set('Cache-Control', 'no-cache');
  }
  headers.delete('content-security-policy');
  return new Response(ghRes.body, { status: ghRes.status, headers });
}

// =========================================================
// REST API ROUTER
// =========================================================

async function handleApi(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();

  if (method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: getCorsHeaders(request, env) });
  }

  await ensureBootstrapAdmin(env);

  // Public health endpoint (always available even when AI Studio is down)
  if (path === '/api/health' && method === 'GET') {
    const dbCheck = await env.DB.prepare('SELECT 1 AS ok').first();
    return jsonResp({
      ok: Boolean(dbCheck?.ok),
      service: 'consent-form-worker',
      env: env.APP_ENV || 'Dev',
      proxyMode: proxyHealth.mode,
      proxyLastError: proxyHealth.lastError,
      primaryOrigin: env.PRIMARY_ORIGIN || '',
      secondaryOrigin: env.SECONDARY_ORIGIN || '',
      timestamp: new Date().toISOString()
    }, 200, request, env);
  }

  // Public auth config (tells frontend if GIS Google Client ID is enabled)
  if (path === '/api/auth/config' && method === 'GET') {
    const settings = await getAllSettings(env);
    return jsonResp({
      ok: true,
      env: env.APP_ENV || 'Dev',
      schoolName: settings.school_name,
      googleClientId: settings.google_client_id,
      waConfigured: settings.wa_configured
    }, 200, request, env);
  }

  // Auth: Google Identity Services OAuth
  if (path === '/api/auth/google' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const idToken = String(body.credential || body.id_token || '');
    if (!idToken) return jsonResp({ ok: false, error: 'Missing Google credential' }, 400, request, env);

    const verifyRes = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`);
    if (!verifyRes.ok) return jsonResp({ ok: false, error: 'Invalid Google ID token' }, 401, request, env);
    const info = await verifyRes.json();
    const expectedAud = await getSetting(env, 'google_client_id', env.GOOGLE_CLIENT_ID || '');
    if (expectedAud && info.aud !== expectedAud) {
      return jsonResp({ ok: false, error: 'Google token audience mismatch' }, 401, request, env);
    }
    const email = String(info.email || '').toLowerCase();
    if (!email || info.email_verified !== 'true') {
      return jsonResp({ ok: false, error: 'Google email not verified' }, 401, request, env);
    }

    const user = await env.DB.prepare('SELECT * FROM users WHERE LOWER(email) = ? AND active = 1').bind(email).first();
    if (!user) {
      return jsonResp({ ok: false, error: `Account ${email} is not authorized. Ask a School Admin to add you in Settings.` }, 403, request, env);
    }
    return issueSessionResponse(user, request, env);
  }

  // Auth: Unified App Password (PBKDF2-SHA256, password-only)
  if (path === '/api/auth/login' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const password = String(body.password || '');
    if (!password) return jsonResp({ ok: false, error: 'Password is required' }, 400, request, env);

    const appPwHash = await getAppPasswordHash(env);
    if (!appPwHash || !(await verifyPassword(password, appPwHash))) {
      return jsonResp({ ok: false, error: 'Invalid password' }, 401, request, env);
    }
    const user = await getPrimaryAdminUser(env);
    if (!user) {
      return jsonResp({ ok: false, error: 'No active admin account found' }, 500, request, env);
    }
    return issueSessionResponse(user, request, env);
  }

  if (path === '/api/auth/logout' && method === 'POST') {
    return jsonResp({ ok: true }, 200, request, env, {
      'Set-Cookie': 'cf_consent_jwt=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0'
    });
  }

  // Public tokenized fallback web form (for caregivers without WhatsApp)
  if (path.startsWith('/api/public/respond/')) {
    const token = decodeURIComponent(path.slice('/api/public/respond/'.length));
    return handlePublicFallbackForm(request, env, method, token);
  }

  // Internal HMAC-signed endpoints (AI Studio accelerator + GAS nightly reconcile)
  if (path.startsWith('/api/internal/')) {
    return handleInternalEndpoint(request, env, path, method);
  }

  // Everything below requires an authenticated Teacher or Admin session
  const user = await getAuthUser(request, env);
  if (!user) {
    return jsonResp({ ok: false, authError: true, error: 'Authentication required' }, 401, request, env);
  }

  if (path === '/api/auth/me' && method === 'GET') {
    const settings = await getAllSettings(env);
    return jsonResp({ ok: true, user, settings }, 200, request, env);
  }

  // ---------- DIRECTORY & GROUPS ----------
  if (path === '/api/directory' && method === 'GET') {
    const { results: students } = await env.DB.prepare(
      `SELECT * FROM students WHERE status = 'active' ORDER BY class_name ASC, full_name ASC`
    ).all();
    const { results: caregivers } = await env.DB.prepare(
      `SELECT * FROM caregivers ORDER BY full_name ASC`
    ).all();
    const { results: links } = await env.DB.prepare(`SELECT * FROM student_caregivers`).all();
    const { results: groups } = await env.DB.prepare(`SELECT * FROM groups ORDER BY type ASC, name ASC`).all();
    const { results: groupMembers } = await env.DB.prepare(`SELECT * FROM group_members`).all();
    return jsonResp({ ok: true, students, caregivers, links, groups, groupMembers }, 200, request, env);
  }

  if (path === '/api/directory/students' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const fullName = String(body.full_name || '').trim();
    const className = String(body.class_name || '').trim();
    if (!fullName || !className) {
      return jsonResp({ ok: false, error: 'Student full name and class are required' }, 400, request, env);
    }
    const ts = nowSec();
    const studentId = body.id || genId('stu');
    await env.DB.prepare(
      `INSERT INTO students (id, student_code, full_name, class_name, grade, academic_year, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         student_code = excluded.student_code, full_name = excluded.full_name,
         class_name = excluded.class_name, grade = excluded.grade,
         academic_year = excluded.academic_year, updated_at = excluded.updated_at`
    ).bind(
      studentId, String(body.student_code || ''), fullName, className,
      String(body.grade || ''), String(body.academic_year || new Date().getFullYear()), ts, ts
    ).run();

    const defaultCC = await getSetting(env, 'default_country_code', '65');
    const caregiverInputs = Array.isArray(body.caregivers) ? body.caregivers : [];
    const isEdit = Boolean(body.id);

    // Track previously linked caregivers so edits cleanly reflect removals & phone changes
    const prevLinks = isEdit
      ? (await env.DB.prepare('SELECT caregiver_id FROM student_caregivers WHERE student_id = ?').bind(studentId).all()).results || []
      : [];

    if (isEdit) {
      await env.DB.prepare('DELETE FROM student_caregivers WHERE student_id = ?').bind(studentId).run();
    }

    const linkedCgIds = new Set();
    for (let i = 0; i < caregiverInputs.length; i++) {
      const c = caregiverInputs[i];
      const phone = normalizePhoneE164(c.phone_e164 || c.phone, defaultCC);
      if (!phone) continue;
      const cgName = String(c.full_name || 'Parent/Guardian').trim();
      const cgRel = String(c.relationship || (i === 0 ? 'Primary' : 'Caregiver')).trim();
      const cgLang = String(c.preferred_lang || 'en').trim();

      // Check if an existing caregiver record matches this phone already
      let cgByPhone = await env.DB.prepare('SELECT id FROM caregivers WHERE phone_e164 = ?').bind(phone).first();
      let cgId = '';

      if (c.caregiver_id && !cgByPhone) {
        // User edited the phone number of an existing caregiver
        const existingCg = await env.DB.prepare('SELECT id FROM caregivers WHERE id = ?').bind(c.caregiver_id).first();
        if (existingCg) {
          const otherStudentCount = await env.DB.prepare(
            'SELECT COUNT(*) AS cnt FROM student_caregivers WHERE caregiver_id = ? AND student_id != ?'
          ).bind(existingCg.id, studentId).first();
          // Update phone in place if not shared by other students (or if explicitly editing this caregiver)
          if (!otherStudentCount || Number(otherStudentCount.cnt) === 0 || c.update_shared_caregiver) {
            await env.DB.prepare(
              'UPDATE caregivers SET full_name = ?, phone_e164 = ?, preferred_lang = ?, updated_at = ? WHERE id = ?'
            ).bind(cgName, phone, cgLang, ts, existingCg.id).run();
            cgId = existingCg.id;
          }
        }
      }

      if (!cgId) {
        if (cgByPhone) {
          cgId = cgByPhone.id;
          if (cgName) {
            await env.DB.prepare('UPDATE caregivers SET full_name = ?, updated_at = ? WHERE id = ?')
              .bind(cgName, ts, cgId).run();
          }
        } else {
          cgId = genId('cg');
          await env.DB.prepare(
            `INSERT INTO caregivers (id, full_name, phone_e164, email, preferred_lang, opt_in_status, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, 'opted_in', ?, ?)`
          ).bind(cgId, cgName, phone, String(c.email || ''), cgLang, ts, ts).run();
        }
      }

      if (linkedCgIds.has(cgId)) continue;
      linkedCgIds.add(cgId);

      await env.DB.prepare(
        `INSERT OR REPLACE INTO student_caregivers (student_id, caregiver_id, relationship, is_primary)
         VALUES (?, ?, ?, ?)`
      ).bind(studentId, cgId, cgRel, i === 0 ? 1 : 0).run();

      await enqueueOutbox(env, 'Directory', 'upsert', `${studentId}_${cgId}`, {
        student_id: studentId,
        student_code: String(body.student_code || ''),
        student_name: fullName,
        class_name: className,
        grade: String(body.grade || ''),
        caregiver_id: cgId,
        caregiver_name: cgName,
        phone_e164: phone,
        relationship: cgRel,
        preferred_lang: cgLang,
        opt_in_status: 'opted_in',
        updated_utc: new Date().toISOString()
      });
    }

    // Clean up orphaned caregivers that are no longer linked to any student and have no session audit rows
    for (const pl of prevLinks) {
      if (linkedCgIds.has(pl.caregiver_id)) continue;
      const stillLinked = await env.DB.prepare('SELECT COUNT(*) AS cnt FROM student_caregivers WHERE caregiver_id = ?').bind(pl.caregiver_id).first();
      const hasSessions = await env.DB.prepare('SELECT COUNT(*) AS cnt FROM sessions WHERE caregiver_id = ?').bind(pl.caregiver_id).first();
      if (Number(stillLinked?.cnt || 0) === 0 && Number(hasSessions?.cnt || 0) === 0) {
        await env.DB.prepare('DELETE FROM caregivers WHERE id = ?').bind(pl.caregiver_id).run();
      }
    }
    return jsonResp({ ok: true, id: studentId, caregiverCount: linkedCgIds.size }, 200, request, env);
  }

  if (path.startsWith('/api/directory/students/') && method === 'DELETE') {
    const sid = decodeURIComponent(path.slice('/api/directory/students/'.length));
    await env.DB.prepare(`UPDATE students SET status = 'archived', updated_at = ? WHERE id = ?`).bind(nowSec(), sid).run();
    return jsonResp({ ok: true }, 200, request, env);
  }

  if ((path === '/api/directory/import-csv' || path === '/api/directory/import') && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const rows = Array.isArray(body.rows) ? body.rows : [];
    const defaultCC = await getSetting(env, 'default_country_code', '65');
    const ts = nowSec();
    let importedStudents = 0;
    let updatedStudents = 0;
    let linkedCaregivers = 0;
    let linkedGroups = 0;
    const errors = [];

    // Preload existing groups by lowercase name for clean group assignment
    const { results: existingGroups } = await env.DB.prepare('SELECT id, name FROM groups').all();
    const groupByLower = new Map((existingGroups || []).map((g) => [String(g.name || '').trim().toLowerCase(), g.id]));

    for (let idx = 0; idx < rows.length; idx++) {
      const r = rows[idx] || {};
      const fullName = String(r.student_name || r.full_name || '').trim();
      const className = String(r.class_name || r.class || '').trim();
      if (!fullName || !className) {
        errors.push(`Row ${idx + 1}: Missing student name or class`);
        continue;
      }
      const gradeVal = String(r.grade || r.level || '').trim();
      const stuCode = String(r.student_code || '').trim();
      const acadYear = String(r.academic_year || new Date().getFullYear()).trim();

      // Upsert by (LOWER(full_name), LOWER(class_name)) among active students to prevent duplicate rows on re-import
      const existingStu = await env.DB.prepare(
        `SELECT id FROM students WHERE status = 'active' AND LOWER(full_name) = ? AND LOWER(class_name) = ? LIMIT 1`
      ).bind(fullName.toLowerCase(), className.toLowerCase()).first();

      let studentId = '';
      if (existingStu) {
        studentId = existingStu.id;
        await env.DB.prepare(
          `UPDATE students SET student_code = COALESCE(NULLIF(?, ''), student_code),
           grade = COALESCE(NULLIF(?, ''), grade), academic_year = ?, updated_at = ? WHERE id = ?`
        ).bind(stuCode, gradeVal, acadYear, ts, studentId).run();
        updatedStudents++;
      } else {
        studentId = genId('stu');
        await env.DB.prepare(
          `INSERT INTO students (id, student_code, full_name, class_name, grade, academic_year, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`
        ).bind(studentId, stuCode, fullName, className, gradeVal, acadYear, ts, ts).run();
        importedStudents++;
      }

      // Build unlimited caregivers list from either `r.caregivers` array or caregiver1/2/... flat fields
      const cgPairs = [];
      if (Array.isArray(r.caregivers) && r.caregivers.length > 0) {
        r.caregivers.forEach((c, cIdx) => {
          cgPairs.push({
            name: c.full_name || c.name || '',
            phone: c.phone_e164 || c.phone || '',
            rel: c.relationship || c.rel || 'Parent/Guardian',
            primary: cIdx === 0 ? 1 : 0
          });
        });
      } else {
        cgPairs.push(
          { name: r.caregiver1_name || r.caregiver_name, phone: r.caregiver1_phone || r.phone, rel: r.caregiver1_rel || 'Parent/Guardian', primary: 1 },
          { name: r.caregiver2_name, phone: r.caregiver2_phone, rel: r.caregiver2_rel || 'Parent/Guardian', primary: 0 }
        );
        for (let k = 3; k <= 10; k++) {
          if (r[`caregiver${k}_phone`] || r[`caregiver${k}_name`]) {
            cgPairs.push({
              name: r[`caregiver${k}_name`],
              phone: r[`caregiver${k}_phone`],
              rel: r[`caregiver${k}_rel`] || 'Caregiver',
              primary: 0
            });
          }
        }
      }

      for (const pair of cgPairs) {
        const phone = normalizePhoneE164(pair.phone, defaultCC);
        if (!phone) continue;
        let cg = await env.DB.prepare('SELECT id, full_name FROM caregivers WHERE phone_e164 = ?').bind(phone).first();
        const cgId = cg ? cg.id : genId('cg');
        const resolvedCgName = String(pair.name || cg?.full_name || 'Parent/Guardian').trim();
        if (!cg) {
          await env.DB.prepare(
            `INSERT INTO caregivers (id, full_name, phone_e164, preferred_lang, opt_in_status, created_at, updated_at)
             VALUES (?, ?, ?, 'en', 'opted_in', ?, ?)`
          ).bind(cgId, resolvedCgName, phone, ts, ts).run();
        } else if (pair.name && String(pair.name).trim()) {
          await env.DB.prepare('UPDATE caregivers SET full_name = ?, updated_at = ? WHERE id = ?')
            .bind(String(pair.name).trim(), ts, cgId).run();
        }
        await env.DB.prepare(
          `INSERT OR REPLACE INTO student_caregivers (student_id, caregiver_id, relationship, is_primary) VALUES (?, ?, ?, ?)`
        ).bind(studentId, cgId, String(pair.rel || 'Parent/Guardian').trim(), pair.primary).run();
        linkedCaregivers++;

        await enqueueOutbox(env, 'Directory', 'upsert', `${studentId}_${cgId}`, {
          student_id: studentId,
          student_code: stuCode,
          student_name: fullName,
          class_name: className,
          grade: gradeVal,
          caregiver_id: cgId,
          caregiver_name: resolvedCgName,
          phone_e164: phone,
          relationship: String(pair.rel || 'Parent/Guardian').trim(),
          preferred_lang: 'en',
          opt_in_status: 'opted_in',
          updated_utc: new Date().toISOString()
        });
      }

      // Optional comma/semicolon-separated groups
      const rawGroups = Array.isArray(r.groups)
        ? r.groups
        : String(r.groups || '').split(/[;,]/).map((g) => g.trim()).filter(Boolean);
      for (const gName of rawGroups) {
        const gKey = gName.toLowerCase();
        let gid = groupByLower.get(gKey);
        if (!gid) {
          gid = genId('grp');
          await env.DB.prepare(
            `INSERT INTO groups (id, name, type, owner_user_id, created_at, updated_at) VALUES (?, ?, 'custom', ?, ?, ?)`
          ).bind(gid, gName, user.id, ts, ts).run();
          groupByLower.set(gKey, gid);
        }
        await env.DB.prepare('INSERT OR IGNORE INTO group_members (group_id, student_id) VALUES (?, ?)').bind(gid, studentId).run();
        linkedGroups++;
      }
    }
    return jsonResp({ ok: true, importedStudents, updatedStudents, linkedCaregivers, linkedGroups, errors }, 200, request, env);
  }

  if (path === '/api/directory/groups' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const name = String(body.name || '').trim();
    if (!name) return jsonResp({ ok: false, error: 'Group name is required' }, 400, request, env);
    const gid = body.id || genId('grp');
    const ts = nowSec();
    await env.DB.prepare(
      `INSERT INTO groups (id, name, type, owner_user_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, type = excluded.type, updated_at = excluded.updated_at`
    ).bind(gid, name, ['class', 'cca', 'custom'].includes(body.type) ? body.type : 'custom', user.id, ts, ts).run();

    if (Array.isArray(body.student_ids)) {
      await env.DB.prepare('DELETE FROM group_members WHERE group_id = ?').bind(gid).run();
      for (const sid of body.student_ids) {
        await env.DB.prepare('INSERT OR IGNORE INTO group_members (group_id, student_id) VALUES (?, ?)').bind(gid, sid).run();
      }
    }
    return jsonResp({ ok: true, id: gid }, 200, request, env);
  }

  if (path.startsWith('/api/directory/groups/') && method === 'DELETE') {
    const gid = decodeURIComponent(path.slice('/api/directory/groups/'.length));
    await env.DB.prepare('DELETE FROM groups WHERE id = ?').bind(gid).run();
    return jsonResp({ ok: true }, 200, request, env);
  }

  // ---------- FORMS & DISPATCH ----------
  if (path === '/api/forms' && method === 'GET') {
    await enforceAutoCloseForms(env);
    const query = user.role === 'admin'
      ? `SELECT f.*, u.name AS creator_name FROM forms f LEFT JOIN users u ON u.id = f.created_by WHERE f.status != 'archived' ORDER BY f.updated_at DESC`
      : `SELECT f.*, u.name AS creator_name FROM forms f LEFT JOIN users u ON u.id = f.created_by WHERE f.created_by = ? AND f.status != 'archived' ORDER BY f.updated_at DESC`;
    const stmt = user.role === 'admin' ? env.DB.prepare(query) : env.DB.prepare(query).bind(user.id);
    const { results: forms } = await stmt.all();
    const shareMsgMap = await getAllFormShareMessages(env);
    const settings = await getAllSettings(env);

    const { results: stats } = await env.DB.prepare(
      `SELECT form_id,
              COUNT(*) AS total,
              SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
              SUM(CASE WHEN status = 'declined' THEN 1 ELSE 0 END) AS declined,
              SUM(CASE WHEN status IN ('in_progress', 'awaiting_confirmation') THEN 1 ELSE 0 END) AS in_progress,
              SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
              SUM(CASE WHEN has_alert_flag = 1 THEN 1 ELSE 0 END) AS alerts
       FROM sessions GROUP BY form_id`
    ).all();
    const statMap = Object.fromEntries((stats || []).map((s) => [s.form_id, s]));

    const archivedCountRow = user.role === 'admin'
      ? await env.DB.prepare(`SELECT COUNT(*) AS cnt FROM forms WHERE status = 'archived'`).first()
      : await env.DB.prepare(`SELECT COUNT(*) AS cnt FROM forms WHERE status = 'archived' AND created_by = ?`).bind(user.id).first();

    const enriched = (forms || []).map((f) => ({
      ...f,
      questions: safeJsonParse(f.questions_json, []),
      target_config: parseTargetConfig(f.target_summary),
      share_message: shareMsgMap[f.id] || '',
      stats: statMap[f.id] || { total: 0, completed: 0, declined: 0, in_progress: 0, failed: 0, alerts: 0 }
    }));
    return jsonResp({
      ok: true,
      forms: enriched,
      archivedCount: Number(archivedCountRow?.cnt || 0),
      defaultShareMessage: settings.default_share_message
    }, 200, request, env);
  }

  // List Archived Forms (Separate Archive Menu)
  if (path === '/api/forms/archived' && method === 'GET') {
    const query = user.role === 'admin'
      ? `SELECT f.*, u.name AS creator_name FROM forms f LEFT JOIN users u ON u.id = f.created_by WHERE f.status = 'archived' ORDER BY f.updated_at DESC`
      : `SELECT f.*, u.name AS creator_name FROM forms f LEFT JOIN users u ON u.id = f.created_by WHERE f.created_by = ? AND f.status = 'archived' ORDER BY f.updated_at DESC`;
    const stmt = user.role === 'admin' ? env.DB.prepare(query) : env.DB.prepare(query).bind(user.id);
    const { results: forms } = await stmt.all();

    const { results: stats } = await env.DB.prepare(
      `SELECT form_id,
              COUNT(*) AS total,
              SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
              SUM(CASE WHEN status = 'declined' THEN 1 ELSE 0 END) AS declined,
              SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
              SUM(CASE WHEN has_alert_flag = 1 THEN 1 ELSE 0 END) AS alerts
       FROM sessions GROUP BY form_id`
    ).all();
    const statMap = Object.fromEntries((stats || []).map((s) => [s.form_id, s]));

    const { results: metaRows } = await env.DB.prepare(
      `SELECT key, value FROM settings WHERE key LIKE 'form_archive_meta:%'`
    ).all();
    const metaMap = {};
    for (const r of metaRows || []) {
      metaMap[r.key.slice('form_archive_meta:'.length)] = safeJsonParse(r.value, {});
    }

    const sysPwHash = await getSystemAdminPasswordHash(env);
    const enriched = (forms || []).map((f) => {
      const m = metaMap[f.id] || {};
      return {
        ...f,
        questions: safeJsonParse(f.questions_json, []),
        target_config: parseTargetConfig(f.target_summary),
        archived_at: m.archived_at || f.updated_at,
        archived_by: m.archived_by || '',
        prev_status: m.prev_status || 'closed',
        stats: statMap[f.id] || { total: 0, completed: 0, declined: 0, failed: 0, alerts: 0 }
      };
    });
    return jsonResp({
      ok: true,
      forms: enriched,
      systemAdminPasswordSet: Boolean(sysPwHash),
      archivePasswordSet: Boolean(sysPwHash)
    }, 200, request, env);
  }

  if (path === '/api/forms/upload-reference' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    if (!body.base64Data || !body.fileName) {
      return jsonResp({ ok: false, error: 'Missing file data' }, 400, request, env);
    }
    const gasRes = await callSignedGas(env, 'uploadReferenceFile', {
      formId: body.formId || genId('frm'),
      fileName: body.fileName,
      mimeType: body.mimeType || 'application/pdf',
      base64Data: body.base64Data,
      waPhoneNumberId: env.WA_PHONE_NUMBER_ID || '',
      waAccessToken: env.WA_ACCESS_TOKEN || ''
    });
    if (!gasRes.ok) {
      return jsonResp({ ok: false, error: gasRes.error || 'Failed to upload reference file to Google Drive' }, 502, request, env);
    }
    return jsonResp(gasRes, 200, request, env);
  }

  if (path === '/api/forms' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const title = String(body.title || '').trim();
    const questions = sanitizeQuestionsShowIf(Array.isArray(body.questions) ? body.questions : []);
    if (!title || questions.length === 0) {
      return jsonResp({ ok: false, error: 'Form title and at least one question are required' }, 400, request, env);
    }
    const deadlineEpoch = Number(body.deadline_at || 0);
    if (!deadlineEpoch || Number.isNaN(deadlineEpoch) || deadlineEpoch <= 0) {
      return jsonResp({ ok: false, error: 'Auto-Close Date & Time is required.' }, 400, request, env);
    }
    const ts = nowSec();
    const id = body.id || genId('frm');
    const existing = body.id ? await env.DB.prepare('SELECT * FROM forms WHERE id = ?').bind(body.id).first() : null;
    if (existing && user.role !== 'admin' && existing.created_by !== user.id) {
      return jsonResp({ ok: false, error: 'Forbidden: you do not have permission to edit this form' }, 403, request, env);
    }

    const shortCode = existing?.short_code || genShortCode();
    const ownerId = existing?.created_by || user.id;
    const senderLabel = String(body.sender_label || `${user.name}${user.department ? ' (' + user.department + ')' : ''}`).trim();
    const nextStatus = existing?.status === 'active'
      ? (['closed', 'archived'].includes(body.status) ? body.status : 'active')
      : (body.status || existing?.status || 'draft');
    const targetSummaryStr = body.target_config
      ? JSON.stringify(parseTargetConfig(body.target_config))
      : (body.target_summary !== undefined ? String(body.target_summary || '') : String(existing?.target_summary || ''));

    await env.DB.prepare(
      `INSERT INTO forms (
         id, short_code, title, description, sender_label, created_by, deadline_at,
         dual_caregiver_mode, dispatch_mode, drive_file_id, drive_file_url, drive_file_name,
         drive_file_mime, file_sha256, wa_media_id, wa_media_uploaded_at, questions_json,
         target_summary, status, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         title = excluded.title, description = excluded.description, sender_label = excluded.sender_label,
         deadline_at = excluded.deadline_at, dual_caregiver_mode = excluded.dual_caregiver_mode,
         dispatch_mode = excluded.dispatch_mode, drive_file_id = excluded.drive_file_id,
         drive_file_url = excluded.drive_file_url, drive_file_name = excluded.drive_file_name,
         drive_file_mime = excluded.drive_file_mime, file_sha256 = excluded.file_sha256,
         wa_media_id = excluded.wa_media_id, wa_media_uploaded_at = excluded.wa_media_uploaded_at,
         questions_json = excluded.questions_json, target_summary = excluded.target_summary,
         status = excluded.status, updated_at = excluded.updated_at`
    ).bind(
      id, shortCode, title, String(body.description || ''), senderLabel, ownerId,
      body.deadline_at ? Number(body.deadline_at) : null,
      'either',
      body.dispatch_mode === 'template_push' ? 'template_push' : 'caregiver_link',
      String(body.drive_file_id || ''), String(body.drive_file_url || ''), String(body.drive_file_name || ''),
      String(body.drive_file_mime || ''), String(body.file_sha256 || ''),
      String(body.wa_media_id || ''), Number(body.wa_media_uploaded_at || 0),
      JSON.stringify(questions), targetSummaryStr,
      nextStatus, existing?.created_at || ts, ts
    ).run();

    if (existing && existing.status === 'active') {
      await recordAuditEvent(env, {
        form_id: id,
        action: 'form_edited',
        value_text: `Edited by ${user.email}: "${title}" (${questions.length} questions)`,
        file_sha256: String(body.file_sha256 || '')
      });
    }

    await enqueueOutbox(env, 'Forms', 'upsert', id, {
      form_id: id,
      short_code: shortCode,
      title,
      sender_label: senderLabel,
      created_by: user.email,
      deadline_utc: isoFromSec(body.deadline_at),
      dual_caregiver_mode: 'either',
      dispatch_mode: body.dispatch_mode === 'template_push' ? 'template_push' : 'caregiver_link',
      drive_file_name: String(body.drive_file_name || ''),
      drive_file_url: String(body.drive_file_url || ''),
      file_sha256: String(body.file_sha256 || ''),
      wa_media_id: String(body.wa_media_id || ''),
      status: nextStatus,
      question_count: questions.length,
      updated_utc: new Date().toISOString()
    });

    return jsonResp({ ok: true, id, short_code: shortCode, status: nextStatus }, 200, request, env);
  }

  // Toggle Form Open / Closed Status (Admin / Owner)
  const statusMatch = path.match(/^\/api\/forms\/([^/]+)\/status$/);
  if (statusMatch && method === 'POST') {
    const formId = decodeURIComponent(statusMatch[1]);
    const form = await env.DB.prepare('SELECT * FROM forms WHERE id = ?').bind(formId).first();
    if (!form) return jsonResp({ ok: false, error: 'Form not found' }, 404, request, env);
    if (user.role !== 'admin' && form.created_by !== user.id) {
      return jsonResp({ ok: false, error: 'Forbidden' }, 403, request, env);
    }

    const body = await request.json().catch(() => ({}));
    const nextStatus = body.status === 'closed' ? 'closed' : (body.status === 'active' ? 'active' : '');
    if (!nextStatus) {
      return jsonResp({ ok: false, error: 'Status must be "active" or "closed".' }, 400, request, env);
    }

    const ts = nowSec();
    let clearedPastDeadline = false;
    if (nextStatus === 'active' && form.deadline_at && Number(form.deadline_at) <= ts) {
      await env.DB.prepare(`UPDATE forms SET status = ?, deadline_at = NULL, updated_at = ? WHERE id = ?`).bind(nextStatus, ts, formId).run();
      clearedPastDeadline = true;
    } else {
      await env.DB.prepare(`UPDATE forms SET status = ?, updated_at = ? WHERE id = ?`).bind(nextStatus, ts, formId).run();
    }

    await recordAuditEvent(env, {
      form_id: formId,
      action: nextStatus === 'closed' ? 'FORM_CLOSED' : 'FORM_REOPENED',
      value_text: `By ${user.email}: "${form.title}" (${form.status} -> ${nextStatus})${clearedPastDeadline ? ' [cleared past auto-close time]' : ''}`
    });

    const questions = safeJsonParse(form.questions_json, []);
    await enqueueOutbox(env, 'Forms', 'upsert', formId, {
      form_id: formId,
      short_code: form.short_code,
      title: form.title,
      sender_label: form.sender_label,
      created_by: user.email,
      deadline_utc: clearedPastDeadline ? '' : isoFromSec(form.deadline_at),
      dual_caregiver_mode: 'either',
      dispatch_mode: form.dispatch_mode || 'caregiver_link',
      drive_file_name: form.drive_file_name || '',
      drive_file_url: form.drive_file_url || '',
      file_sha256: form.file_sha256 || '',
      wa_media_id: form.wa_media_id || '',
      status: nextStatus,
      question_count: questions.length,
      updated_utc: new Date().toISOString()
    });

    return jsonResp({ ok: true, id: formId, status: nextStatus, clearedPastDeadline }, 200, request, env);
  }

  // Auto-save Per-Form Custom Caregiver Share Message
  const shareMsgMatch = path.match(/^\/api\/forms\/([^/]+)\/share-message$/);
  if (shareMsgMatch && (method === 'PUT' || method === 'POST')) {
    const formId = decodeURIComponent(shareMsgMatch[1]);
    const form = await env.DB.prepare('SELECT id, created_by FROM forms WHERE id = ?').bind(formId).first();
    if (!form) return jsonResp({ ok: false, error: 'Form not found' }, 404, request, env);
    if (user.role !== 'admin' && form.created_by !== user.id) {
      return jsonResp({ ok: false, error: 'Forbidden' }, 403, request, env);
    }
    const body = await request.json().catch(() => ({}));
    const msg = String(body.message ?? '');
    if (body.reset || !msg.trim()) {
      await deleteSetting(env, `form_share_msg:${formId}`);
      return jsonResp({ ok: true, id: formId, message: '', reset: true }, 200, request, env);
    }
    await setSetting(env, `form_share_msg:${formId}`, msg);
    return jsonResp({ ok: true, id: formId, message: msg, savedAt: nowSec() }, 200, request, env);
  }

  // Soft-Delete (Move Form to Archive)
  const archiveMatch = path.match(/^\/api\/forms\/([^/]+)\/archive$/);
  if (archiveMatch && method === 'POST') {
    const formId = decodeURIComponent(archiveMatch[1]);
    const form = await env.DB.prepare('SELECT * FROM forms WHERE id = ?').bind(formId).first();
    if (!form) return jsonResp({ ok: false, error: 'Form not found' }, 404, request, env);
    if (user.role !== 'admin' && form.created_by !== user.id) {
      return jsonResp({ ok: false, error: 'Forbidden' }, 403, request, env);
    }
    if (form.status === 'archived') {
      return jsonResp({ ok: true, id: formId, status: 'archived' }, 200, request, env);
    }
    const ts = nowSec();
    const prevStatus = ['draft', 'active', 'closed'].includes(form.status) ? form.status : 'closed';
    await setSetting(env, `form_archive_meta:${formId}`, JSON.stringify({
      prev_status: prevStatus,
      archived_at: ts,
      archived_by: user.name || user.email
    }));
    await env.DB.prepare(`UPDATE forms SET status = 'archived', updated_at = ? WHERE id = ?`).bind(ts, formId).run();
    await recordAuditEvent(env, {
      form_id: formId,
      action: 'FORM_ARCHIVED',
      value_text: `By ${user.email}: "${form.title}" (was ${prevStatus})`
    });
    const questions = safeJsonParse(form.questions_json, []);
    await enqueueOutbox(env, 'Forms', 'upsert', formId, {
      form_id: formId,
      short_code: form.short_code,
      title: form.title,
      sender_label: form.sender_label,
      created_by: user.email,
      deadline_utc: isoFromSec(form.deadline_at),
      dual_caregiver_mode: 'either',
      dispatch_mode: form.dispatch_mode || 'caregiver_link',
      drive_file_name: form.drive_file_name || '',
      drive_file_url: form.drive_file_url || '',
      file_sha256: form.file_sha256 || '',
      wa_media_id: form.wa_media_id || '',
      status: 'archived',
      question_count: questions.length,
      updated_utc: new Date().toISOString()
    });
    return jsonResp({ ok: true, id: formId, status: 'archived', prevStatus }, 200, request, env);
  }

  // Restore Archived Form back to Main Forms List
  const restoreMatch = path.match(/^\/api\/forms\/([^/]+)\/restore$/);
  if (restoreMatch && method === 'POST') {
    const formId = decodeURIComponent(restoreMatch[1]);
    const form = await env.DB.prepare('SELECT * FROM forms WHERE id = ?').bind(formId).first();
    if (!form) return jsonResp({ ok: false, error: 'Form not found' }, 404, request, env);
    if (user.role !== 'admin' && form.created_by !== user.id) {
      return jsonResp({ ok: false, error: 'Forbidden' }, 403, request, env);
    }
    const ts = nowSec();
    const metaRaw = await getSetting(env, `form_archive_meta:${formId}`, '');
    const meta = safeJsonParse(metaRaw, {});
    let restoredStatus = ['draft', 'active', 'closed'].includes(meta.prev_status) ? meta.prev_status : 'closed';
    if (restoredStatus === 'active' && form.deadline_at && Number(form.deadline_at) <= ts) {
      restoredStatus = 'closed';
    }
    await env.DB.prepare(`UPDATE forms SET status = ?, updated_at = ? WHERE id = ?`).bind(restoredStatus, ts, formId).run();
    await deleteSetting(env, `form_archive_meta:${formId}`);
    await recordAuditEvent(env, {
      form_id: formId,
      action: 'FORM_RESTORED',
      value_text: `By ${user.email}: "${form.title}" (restored as ${restoredStatus})`
    });
    const questions = safeJsonParse(form.questions_json, []);
    await enqueueOutbox(env, 'Forms', 'upsert', formId, {
      form_id: formId,
      short_code: form.short_code,
      title: form.title,
      sender_label: form.sender_label,
      created_by: user.email,
      deadline_utc: isoFromSec(form.deadline_at),
      dual_caregiver_mode: 'either',
      dispatch_mode: form.dispatch_mode || 'caregiver_link',
      drive_file_name: form.drive_file_name || '',
      drive_file_url: form.drive_file_url || '',
      file_sha256: form.file_sha256 || '',
      wa_media_id: form.wa_media_id || '',
      status: restoredStatus,
      question_count: questions.length,
      updated_utc: new Date().toISOString()
    });
    return jsonResp({ ok: true, id: formId, status: restoredStatus }, 200, request, env);
  }

  // Permanently Delete an Archived Form (ADMIN ONLY + Separate Archive Password Required)
  const permDelMatch = path.match(/^\/api\/forms\/([^/]+)\/permanent-delete$/);
  if (permDelMatch && method === 'POST') {
    if (user.role !== 'admin') {
      return jsonResp({ ok: false, error: 'Only an Admin can permanently delete archived forms.' }, 403, request, env);
    }
    const formId = decodeURIComponent(permDelMatch[1]);
    const form = await env.DB.prepare('SELECT * FROM forms WHERE id = ?').bind(formId).first();
    if (!form) return jsonResp({ ok: false, error: 'Form not found' }, 404, request, env);
    if (form.status !== 'archived') {
      return jsonResp({ ok: false, error: 'Only forms in the Archive can be permanently deleted.' }, 409, request, env);
    }
    const pwHash = await getSystemAdminPasswordHash(env);
    if (!pwHash) {
      return jsonResp({ ok: false, error: 'System Admin Password is not set yet. Configure it under Settings first.' }, 400, request, env);
    }
    const body = await request.json().catch(() => ({}));
    const supplied = String(body.system_admin_password || body.password || body.archive_password || '');
    if (!supplied || !(await verifyPassword(supplied, pwHash))) {
      await recordAuditEvent(env, {
        form_id: formId,
        action: 'FORM_PERMANENT_DELETE_DENIED',
        value_text: `By ${user.email}: invalid System Admin Password for "${form.title}"`
      });
      return jsonResp({ ok: false, error: 'Incorrect System Admin Password.' }, 403, request, env);
    }

    await recordAuditEvent(env, {
      form_id: formId,
      action: 'FORM_PERMANENTLY_DELETED',
      value_text: `By ${user.email}: permanently deleted "${form.title}" (${form.short_code})`
    });
    await env.DB.prepare('DELETE FROM dispatch_queue WHERE form_id = ?').bind(formId).run();
    await env.DB.prepare('DELETE FROM sessions WHERE form_id = ?').bind(formId).run();
    await env.DB.prepare('DELETE FROM forms WHERE id = ?').bind(formId).run();
    await deleteSetting(env, `form_archive_meta:${formId}`);
    await deleteSetting(env, `form_share_msg:${formId}`);
    await enqueueOutbox(env, 'Forms', 'delete', formId, { form_id: formId, status: 'deleted' });

    return jsonResp({ ok: true, id: formId, deleted: true }, 200, request, env);
  }

  // Send Form in 1 Click (Supports Levels, Classes, Groups, Students + Exclusions)
  const sendMatch = path.match(/^\/api\/forms\/([^/]+)\/send$/);
  if (sendMatch && method === 'POST') {
    const formId = decodeURIComponent(sendMatch[1]);
    await enforceAutoCloseForms(env, formId);
    const form = await env.DB.prepare('SELECT * FROM forms WHERE id = ?').bind(formId).first();
    if (!form) return jsonResp({ ok: false, error: 'Form not found' }, 404, request, env);
    if (user.role !== 'admin' && form.created_by !== user.id) {
      return jsonResp({ ok: false, error: 'Forbidden' }, 403, request, env);
    }
    if (form.status === 'closed') {
      return jsonResp({ ok: false, error: 'This form is closed. Reopen it first before sending to recipients.' }, 409, request, env);
    }

    const body = await request.json().catch(() => ({}));
    const { cfg, activeById, includedSet, eligibleIds } = await resolveTargetStudentIds(env, body.target_config || body);

    if (includedSet.size === 0) {
      return jsonResp({ ok: false, error: 'Select at least one level, class, group, or student to send to.' }, 400, request, env);
    }

    const studentIds = [...eligibleIds];
    const excludedCount = includedSet.size - studentIds.length;
    if (studentIds.length === 0) {
      return jsonResp({ ok: false, error: 'All included students were removed by your exclusion list (0 final recipients).' }, 400, request, env);
    }

    const settings = await getAllSettings(env);
    const ts = nowSec();
    await env.DB.prepare(`UPDATE forms SET status = 'active', target_summary = ?, updated_at = ? WHERE id = ?`)
      .bind(JSON.stringify(cfg), ts, formId).run();

    // Pre-warm Meta media_id from Drive if missing or older than 25 days
    if (form.drive_file_id) {
      await ensureFreshWaMediaId(env, form, false);
    }

    let queuedSessions = 0;
    let retriedSessions = 0;
    let queuedMessages = 0;
    let skippedAlreadySent = 0;
    const phoneRankCounter = {};

    for (const sid of studentIds) {
      const stu = activeById.get(sid);
      if (!stu) continue;
      // Either Parent rule: skip creating/retrying sessions if another caregiver already completed this student's form
      const stuAlreadyDone = await findCompletedSiblingSession(env, formId, sid, '');
      if (stuAlreadyDone) {
        skippedAlreadySent++;
        continue;
      }
      const { results: cgs } = await env.DB.prepare(
        `SELECT cg.*, sc.is_primary FROM caregivers cg
         JOIN student_caregivers sc ON sc.caregiver_id = cg.id
         WHERE sc.student_id = ? AND cg.opt_in_status != 'opted_out'
         ORDER BY sc.is_primary DESC`
      ).bind(sid).all();

      for (const cg of cgs || []) {
        const existing = await env.DB.prepare(
          'SELECT id, status, window_expires_at FROM sessions WHERE form_id = ? AND student_id = ? AND caregiver_id = ?'
        ).bind(formId, sid, cg.id).first();

        if (existing && existing.status !== 'failed') {
          skippedAlreadySent++;
          continue;
        }

        let sessionId = existing ? existing.id : genId('ses');
        if (existing && existing.status === 'failed') {
          await env.DB.prepare(
            `UPDATE sessions SET status = 'queued', error_code = '', error_message = '', updated_at = ? WHERE id = ?`
          ).bind(ts, sessionId).run();
          retriedSessions++;
          queuedSessions++;
        } else {
          const rank = phoneRankCounter[cg.phone_e164] || 0;
          phoneRankCounter[cg.phone_e164] = rank + 1;
          const fallbackToken = genId('fb') + genShortCode();
          await env.DB.prepare(
            `INSERT INTO sessions (id, form_id, student_id, caregiver_id, caregiver_phone, fallback_token, status, queue_rank, current_q_idx, answers_json, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, 0, '{}', ?, ?)`
          ).bind(sessionId, formId, sid, cg.id, cg.phone_e164, fallbackToken, rank, ts, ts).run();
          queuedSessions++;
        }

        const inWindow = existing?.window_expires_at && existing.window_expires_at > ts + 300;
        if (inWindow) {
          const payload = {
            to: cg.phone_e164.replace(/^\+/, ''),
            type: 'interactive',
            interactive: {
              type: 'button',
              body: { text: `📋 *${form.title}* (${form.sender_label}) for *${stu.full_name}*. Tap below to start.` },
              action: { buttons: [{ type: 'reply', reply: { id: `cmd:start:${sessionId}`, title: 'Start Form' } }] }
            }
          };
          await env.DB.prepare(
            `INSERT INTO dispatch_queue (id, form_id, session_id, to_phone, kind, payload_json, status, attempts, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'invite', ?, 'pending', 0, ?, ?)`
          ).bind(genId('job'), formId, sessionId, cg.phone_e164, JSON.stringify(payload), ts, ts).run();
          queuedMessages++;
        } else if (form.dispatch_mode !== 'caregiver_link') {
          const payload = buildInviteTemplatePayload(settings, form, stu.full_name, cg.full_name, {
            id: sessionId,
            caregiver_phone: cg.phone_e164
          });
          await env.DB.prepare(
            `INSERT INTO dispatch_queue (id, form_id, session_id, to_phone, kind, payload_json, status, attempts, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'invite', ?, 'pending', 0, ?, ?)`
          ).bind(genId('job'), formId, sessionId, cg.phone_e164, JSON.stringify(payload), ts, ts).run();
          queuedMessages++;
        }

        await syncSessionToOutbox(env, sessionId);
      }
    }

    await recordAuditEvent(env, {
      form_id: formId,
      action: 'form_dispatched',
      value_text: `By ${user.email}: included=${includedSet.size}, excluded=${excludedCount}, final=${studentIds.length}, queued=${queuedSessions}, retried=${retriedSessions}, skipped_existing=${skippedAlreadySent}`
    });

    // Opportunistically drain first micro-batch immediately
    if (queuedMessages > 0 && env.WA_PHONE_NUMBER_ID && env.WA_ACCESS_TOKEN) {
      if (queuedMessages <= 15) await drainDispatchQueue(env, 25);
      else ctx.waitUntil(drainDispatchQueue(env, 25));
    }

    const savedShareMsg = await getFormShareMessage(env, formId);
    return jsonResp({
      ok: true,
      queuedSessions,
      retriedSessions,
      queuedMessages,
      skippedAlreadySent,
      excludedCount,
      finalStudentCount: studentIds.length,
      dispatchMode: form.dispatch_mode,
      shortCode: form.short_code,
      formTitle: form.title,
      senderLabel: form.sender_label,
      deadlineAt: form.deadline_at || null,
      shareMessage: savedShareMsg,
      defaultShareMessage: settings.default_share_message,
      waConfigured: Boolean(env.WA_PHONE_NUMBER_ID && env.WA_ACCESS_TOKEN),
      caregiverStartLink: settings.wa_display_phone
        ? `https://wa.me/${settings.wa_display_phone.replace(/\D/g, '')}?text=${encodeURIComponent('START ' + form.short_code)}`
        : ''
    }, 200, request, env);
  }

  // Retry Failed Delivery Attempts (Single Session or All Failed Sessions on a Form)
  const retryMatch = path.match(/^\/api\/forms\/([^/]+)\/retry-failed$/);
  if (retryMatch && method === 'POST') {
    const formId = decodeURIComponent(retryMatch[1]);
    await enforceAutoCloseForms(env, formId);
    const form = await env.DB.prepare('SELECT * FROM forms WHERE id = ?').bind(formId).first();
    if (!form) return jsonResp({ ok: false, error: 'Form not found' }, 404, request, env);
    if (user.role !== 'admin' && form.created_by !== user.id) {
      return jsonResp({ ok: false, error: 'Forbidden' }, 403, request, env);
    }
    if (form.status === 'closed') {
      return jsonResp({ ok: false, error: 'This form is closed. Reopen it first before retrying failed deliveries.' }, 409, request, env);
    }

    const body = await request.json().catch(() => ({}));
    const singleSessionId = String(body.session_id || '').trim();
    const settings = await getAllSettings(env);
    const ts = nowSec();
    if (form.drive_file_id) {
      await ensureFreshWaMediaId(env, form, false);
    }

    const query = singleSessionId
      ? `SELECT s.*, st.full_name AS student_name, cg.full_name AS caregiver_name, cg.opt_in_status
         FROM sessions s
         JOIN students st ON st.id = s.student_id
         JOIN caregivers cg ON cg.id = s.caregiver_id
         WHERE s.form_id = ? AND s.id = ? AND s.status = 'failed'`
      : `SELECT s.*, st.full_name AS student_name, cg.full_name AS caregiver_name, cg.opt_in_status
         FROM sessions s
         JOIN students st ON st.id = s.student_id
         JOIN caregivers cg ON cg.id = s.caregiver_id
         WHERE s.form_id = ? AND s.status = 'failed'`;
    const stmt = singleSessionId ? env.DB.prepare(query).bind(formId, singleSessionId) : env.DB.prepare(query).bind(formId);
    const { results: failedSessions } = await stmt.all();

    if (!failedSessions || failedSessions.length === 0) {
      return jsonResp({ ok: true, retriedCount: 0, queuedMessages: 0, drainResult: null }, 200, request, env);
    }

    let retriedCount = 0;
    let queuedMessages = 0;
    let skippedOptedOut = 0;

    for (const s of failedSessions) {
      if (s.opt_in_status === 'opted_out') {
        skippedOptedOut++;
        continue;
      }
      const sibDone = await findCompletedSiblingSession(env, formId, s.student_id, s.id);
      if (sibDone) {
        await env.DB.prepare(
          `UPDATE sessions SET status = 'superseded', error_code = '', error_message = '', updated_at = ? WHERE id = ?`
        ).bind(ts, s.id).run();
        await syncSessionToOutbox(env, s.id);
        continue;
      }

      await env.DB.prepare(
        `UPDATE sessions SET status = 'queued', error_code = '', error_message = '', updated_at = ? WHERE id = ?`
      ).bind(ts, s.id).run();
      retriedCount++;

      const inWindow = s.window_expires_at && s.window_expires_at > ts + 300;
      if (inWindow) {
        const payload = {
          to: s.caregiver_phone.replace(/^\+/, ''),
          type: 'interactive',
          interactive: {
            type: 'button',
            body: { text: `📋 *${form.title}* (${form.sender_label}) for *${s.student_name}*. Tap below to start.` },
            action: { buttons: [{ type: 'reply', reply: { id: `cmd:start:${s.id}`, title: 'Start Form' } }] }
          }
        };
        await env.DB.prepare(
          `INSERT INTO dispatch_queue (id, form_id, session_id, to_phone, kind, payload_json, status, attempts, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'invite', ?, 'pending', 0, ?, ?)`
        ).bind(genId('job'), formId, s.id, s.caregiver_phone, JSON.stringify(payload), ts, ts).run();
        queuedMessages++;
      } else if (form.dispatch_mode !== 'caregiver_link') {
        const payload = buildInviteTemplatePayload(settings, form, s.student_name, s.caregiver_name, s);
        await env.DB.prepare(
          `INSERT INTO dispatch_queue (id, form_id, session_id, to_phone, kind, payload_json, status, attempts, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'invite', ?, 'pending', 0, ?, ?)`
        ).bind(genId('job'), formId, s.id, s.caregiver_phone, JSON.stringify(payload), ts, ts).run();
        queuedMessages++;
      }

      await syncSessionToOutbox(env, s.id);
    }

    await recordAuditEvent(env, {
      form_id: formId,
      session_id: singleSessionId || '',
      action: 'sessions_retried',
      value_text: `By ${user.email}: retried=${retriedCount}, queued_msgs=${queuedMessages}, skipped_opted_out=${skippedOptedOut}`
    });

    let drainResult = null;
    if (queuedMessages > 0 && env.WA_PHONE_NUMBER_ID && env.WA_ACCESS_TOKEN) {
      if (queuedMessages <= 15) {
        drainResult = await drainDispatchQueue(env, 25);
      } else {
        ctx.waitUntil(drainDispatchQueue(env, 25));
      }
    }

    return jsonResp({
      ok: true,
      retriedCount,
      queuedMessages,
      skippedOptedOut,
      drainResult,
      waConfigured: Boolean(env.WA_PHONE_NUMBER_ID && env.WA_ACCESS_TOKEN)
    }, 200, request, env);
  }

  // 1-Click Remind Non-Responders
  const remindMatch = path.match(/^\/api\/forms\/([^/]+)\/remind$/);
  if (remindMatch && method === 'POST') {
    const formId = decodeURIComponent(remindMatch[1]);
    await enforceAutoCloseForms(env, formId);
    const form = await env.DB.prepare('SELECT * FROM forms WHERE id = ?').bind(formId).first();
    if (!form) return jsonResp({ ok: false, error: 'Form not found' }, 404, request, env);
    if (user.role !== 'admin' && form.created_by !== user.id) {
      return jsonResp({ ok: false, error: 'Forbidden' }, 403, request, env);
    }
    if (form.status === 'closed') {
      return jsonResp({ ok: false, error: 'This form is closed. Reopen it first before sending reminders.' }, 409, request, env);
    }

    const settings = await getAllSettings(env);
    const ts = nowSec();
    const { results: pending } = await env.DB.prepare(
      `SELECT s.*, st.full_name AS student_name, cg.full_name AS caregiver_name
       FROM sessions s
       JOIN students st ON st.id = s.student_id
       JOIN caregivers cg ON cg.id = s.caregiver_id
       WHERE s.form_id = ? AND s.status IN ('queued', 'sent', 'delivered', 'read', 'in_progress', 'awaiting_confirmation')
         AND (s.last_reminded_at = 0 OR s.last_reminded_at < ?)`
    ).bind(formId, ts - 1800).all();

    let queued = 0;
    let skippedOutOfWindow = 0;
    for (const s of pending || []) {
      const inWindow = s.window_expires_at && s.window_expires_at > ts + 300;
      if (!inWindow && form.dispatch_mode === 'caregiver_link') {
        skippedOutOfWindow++;
        continue;
      }
      const payload = inWindow
        ? {
            to: s.caregiver_phone.replace(/^\+/, ''),
            type: 'interactive',
            interactive: {
              type: 'button',
              body: { text: `⏰ Friendly Reminder: Please complete *${form.title}* (${form.sender_label}) for *${s.student_name}*.` },
              action: { buttons: [{ type: 'reply', reply: { id: `cmd:start:${s.id}`, title: 'Resume Form' } }] }
            }
          }
        : buildReminderTemplatePayload(settings, form, s.student_name, s.caregiver_name, s);

      await env.DB.prepare(
        `INSERT INTO dispatch_queue (id, form_id, session_id, to_phone, kind, payload_json, status, attempts, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'reminder', ?, 'pending', 0, ?, ?)`
      ).bind(genId('job'), formId, s.id, s.caregiver_phone, JSON.stringify(payload), ts, ts).run();
      await env.DB.prepare(`UPDATE sessions SET last_reminded_at = ?, updated_at = ? WHERE id = ?`).bind(ts, ts, s.id).run();
      queued++;
    }

    if (queued > 0 && env.WA_PHONE_NUMBER_ID && env.WA_ACCESS_TOKEN) {
      ctx.waitUntil(drainDispatchQueue(env, 25));
    }
    const caregiverStartLink = settings.wa_display_phone
      ? `https://wa.me/${settings.wa_display_phone.replace(/\D/g, '')}?text=${encodeURIComponent('START ' + form.short_code)}`
      : '';
    return jsonResp({ ok: true, remindedCount: queued, skippedOutOfWindow, caregiverStartLink }, 200, request, env);
  }

  // Form Dashboard & Analytics
  const dashMatch = path.match(/^\/api\/forms\/([^/]+)\/dashboard$/);
  if (dashMatch && method === 'GET') {
    const formId = decodeURIComponent(dashMatch[1]);
    await enforceAutoCloseForms(env, formId);
    const form = await env.DB.prepare('SELECT * FROM forms WHERE id = ?').bind(formId).first();
    if (!form) return jsonResp({ ok: false, error: 'Form not found' }, 404, request, env);
    if (user.role !== 'admin' && form.created_by !== user.id) {
      return jsonResp({ ok: false, error: 'Forbidden' }, 403, request, env);
    }

    const { results: sessions } = await env.DB.prepare(
      `SELECT s.*, st.full_name AS student_name, st.class_name, st.grade, cg.full_name AS caregiver_name
       FROM sessions s
       JOIN students st ON st.id = s.student_id
       JOIN caregivers cg ON cg.id = s.caregiver_id
       WHERE s.form_id = ?
       ORDER BY st.class_name ASC, st.full_name ASC`
    ).bind(formId).all();

    const questions = safeJsonParse(form.questions_json, []);
    const funnel = { total: 0, queued: 0, sent: 0, delivered: 0, read: 0, in_progress: 0, completed: 0, declined: 0, superseded: 0, failed: 0, alerts: 0 };
    const questionStats = {};
    for (const q of questions) {
      questionStats[q.id] = { id: q.id, prompt: q.prompt, shortLabel: q.shortLabel || q.prompt.slice(0, 40), type: q.type, counts: {}, totalAnswered: 0 };
    }

    for (const s of sessions || []) {
      funnel.total++;
      if (s.status === 'awaiting_confirmation') funnel.in_progress++;
      else if (funnel[s.status] !== undefined) funnel[s.status]++;
      if (s.has_alert_flag) funnel.alerts++;

      const ans = safeJsonParse(s.answers_json, {});
      for (const [qid, valObj] of Object.entries(ans)) {
        if (!questionStats[qid]) continue;
        if (valObj && typeof valObj === 'object' && valObj.skipped) continue;
        const lbl = typeof valObj === 'object' ? String(valObj.label || valObj.value || '') : String(valObj);
        if (!lbl.trim() || lbl.trim().toUpperCase() === 'NA') continue;
        questionStats[qid].totalAnswered++;
        if (['buttons', 'consent', 'list'].includes(questionStats[qid].type)) {
          questionStats[qid].counts[lbl] = (questionStats[qid].counts[lbl] || 0) + 1;
        }
      }
    }

    const tip = await env.DB.prepare('SELECT entry_hash FROM audit_events WHERE form_id = ? ORDER BY seq DESC LIMIT 1').bind(formId).first();
    const settings = await getAllSettings(env);
    const savedShareMsg = await getFormShareMessage(env, formId);

    return jsonResp({
      ok: true,
      form: { ...form, questions, target_config: parseTargetConfig(form.target_summary), share_message: savedShareMsg },
      funnel,
      questionStats: Object.values(questionStats),
      sessions: (sessions || []).map((s) => ({
        ...s,
        answers: safeJsonParse(s.answers_json, {}),
        confirmed_utc: isoFromSec(s.confirmed_at)
      })),
      chainTipHash: tip?.entry_hash || '',
      defaultShareMessage: settings.default_share_message,
      caregiverStartLink: settings.wa_display_phone
        ? `https://wa.me/${settings.wa_display_phone.replace(/\D/g, '')}?text=${encodeURIComponent('START ' + form.short_code)}`
        : ''
    }, 200, request, env);
  }

  // Export CSV
  const csvMatch = path.match(/^\/api\/forms\/([^/]+)\/export-csv$/);
  if (csvMatch && method === 'GET') {
    const formId = decodeURIComponent(csvMatch[1]);
    const form = await env.DB.prepare('SELECT * FROM forms WHERE id = ?').bind(formId).first();
    if (!form) return jsonResp({ ok: false, error: 'Form not found' }, 404, request, env);
    const questions = safeJsonParse(form.questions_json, []);
    const { results: sessions } = await env.DB.prepare(
      `SELECT s.*, st.full_name AS student_name, st.class_name, cg.full_name AS caregiver_name
       FROM sessions s JOIN students st ON st.id = s.student_id JOIN caregivers cg ON cg.id = s.caregiver_id
       WHERE s.form_id = ? ORDER BY st.class_name ASC, st.full_name ASC`
    ).bind(formId).all();

    const csvEsc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const headers = ['Student', 'Class', 'Caregiver', 'Phone', 'Status', 'Outcome', 'Alert', 'Confirmed UTC', 'WAMID', ...questions.map((q) => q.shortLabel || q.prompt)];
    const lines = [headers.map(csvEsc).join(',')];
    for (const s of sessions || []) {
      const ans = safeJsonParse(s.answers_json, {});
      const normalizedStatus = s.status === 'declined' ? 'completed' : s.status;
      const row = [
        s.student_name, s.class_name, s.caregiver_name, s.caregiver_phone, normalizedStatus,
        s.consent_outcome, s.alert_summary, isoFromSec(s.confirmed_at), s.last_wamid,
        ...questions.map((q) => {
          const a = ans[q.id];
          return typeof a === 'object' ? (a.label || a.value || '') : (a ?? '');
        })
      ];
      lines.push(row.map(csvEsc).join(','));
    }
    return new Response(lines.join('\n'), {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="consent_${form.short_code}.csv"`,
        ...getCorsHeaders(request, env)
      }
    });
  }

  // Export Printable SHA-256 PDF Audit Report to Drive
  const pdfMatch = path.match(/^\/api\/forms\/([^/]+)\/export-pdf$/);
  if (pdfMatch && method === 'POST') {
    const formId = decodeURIComponent(pdfMatch[1]);
    const form = await env.DB.prepare('SELECT * FROM forms WHERE id = ?').bind(formId).first();
    if (!form) return jsonResp({ ok: false, error: 'Form not found' }, 404, request, env);
    const { results: sessions } = await env.DB.prepare(
      `SELECT s.*, st.full_name AS student_name, st.class_name, cg.full_name AS caregiver_name
       FROM sessions s JOIN students st ON st.id = s.student_id JOIN caregivers cg ON cg.id = s.caregiver_id
       WHERE s.form_id = ? ORDER BY st.class_name ASC, st.full_name ASC`
    ).bind(formId).all();
    const tip = await env.DB.prepare('SELECT entry_hash FROM audit_events WHERE form_id = ? ORDER BY seq DESC LIMIT 1').bind(formId).first();

    const mapped = (sessions || []).map((s) => {
      const ans = safeJsonParse(s.answers_json, {});
      const summary = Object.entries(ans).map(([k, v]) => `${k}: ${typeof v === 'object' ? (v.label || v.value || '') : v}`).join(' | ');
      return { ...s, answers_summary: summary, confirmed_utc: isoFromSec(s.confirmed_at) };
    });

    const gasRes = await callSignedGas(env, 'exportAuditPdf', {
      form,
      sessions: mapped,
      chainTipHash: tip?.entry_hash || ''
    });
    return jsonResp(gasRes, gasRes.ok ? 200 : 502, request, env);
  }

  // ---------- ADMIN SETTINGS, USERS & SYNC ----------
  if (path === '/api/admin/settings' && method === 'GET') {
    const settings = await getAllSettings(env);
    const outbox = await env.DB.prepare(
      `SELECT SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
              SUM(CASE WHEN status = 'dead_letter' THEN 1 ELSE 0 END) AS dead_letter,
              SUM(CASE WHEN status = 'synced' THEN 1 ELSE 0 END) AS synced
       FROM sync_outbox`
    ).first();
    const { results: users } = await env.DB.prepare(
      `SELECT id, email, name, role, department, active, created_at FROM users ORDER BY role ASC, name ASC`
    ).all();
    return jsonResp({
      ok: true,
      settings,
      outbox: outbox || { pending: 0, dead_letter: 0, synced: 0 },
      users: user.role === 'admin' ? users : [],
      webhookUrl: `${url.origin}/webhook/whatsapp`,
      proxyHealth
    }, 200, request, env);
  }

  if (path === '/api/admin/settings' && method === 'POST') {
    if (user.role !== 'admin') return jsonResp({ ok: false, error: 'Admin role required' }, 403, request, env);
    const body = await request.json().catch(() => ({}));
    const allowedKeys = [
      'school_name', 'default_country_code', 'wa_display_phone',
      'wa_template_invite_doc', 'wa_template_invite_text', 'wa_template_reminder',
      'wa_template_lang', 'default_share_message', 'google_client_id'
    ];
    for (const k of allowedKeys) {
      if (body[k] !== undefined) await setSetting(env, k, body[k]);
    }
    return jsonResp({ ok: true, settings: await getAllSettings(env) }, 200, request, env);
  }

  // Change general App Password (authorised by System Admin Password)
  if (path === '/api/admin/app-password' && method === 'POST') {
    if (user.role !== 'admin') return jsonResp({ ok: false, error: 'Admin role required' }, 403, request, env);
    const body = await request.json().catch(() => ({}));
    const newPw = String(body.new_password || '');
    const sysAdminPw = String(body.system_admin_password || body.current_password || '');
    const sysHash = await getSystemAdminPasswordHash(env);
    if (!sysHash) {
      return jsonResp({ ok: false, error: 'System Admin Password is not set yet. Set it under Settings → System Admin Password first.' }, 400, request, env);
    }
    if (!sysAdminPw) {
      return jsonResp({ ok: false, error: 'Enter the System Admin Password to authorise changing the App Password.' }, 400, request, env);
    }
    if (newPw.length < 6) {
      return jsonResp({ ok: false, error: 'New App Password must be at least 6 characters.' }, 400, request, env);
    }
    if (!(await verifyPassword(sysAdminPw, sysHash))) {
      return jsonResp({ ok: false, error: 'Incorrect System Admin Password.' }, 403, request, env);
    }
    const nextHash = await hashPassword(newPw);
    const ts = nowSec();
    await setSetting(env, 'app_password_hash', nextHash);
    const primaryAdmin = await getPrimaryAdminUser(env);
    if (primaryAdmin) {
      await env.DB.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?')
        .bind(nextHash, ts, primaryAdmin.id).run();
    }
    await recordAuditEvent(env, {
      action: 'APP_PASSWORD_CHANGED',
      value_text: `By ${user.email} (authorised with System Admin Password)`
    });
    return jsonResp({ ok: true, app_password_set: true }, 200, request, env);
  }

  // Set or change System Admin Password (used to authorise App Password changes & Archive permanent delete)
  if ((path === '/api/admin/system-admin-password' || path === '/api/admin/archive-password') && method === 'POST') {
    if (user.role !== 'admin') return jsonResp({ ok: false, error: 'Admin role required' }, 403, request, env);
    const body = await request.json().catch(() => ({}));
    const newPw = String(body.new_password || '');
    const currentPw = String(body.current_password || '');
    if (newPw.length < 6) {
      return jsonResp({ ok: false, error: 'System Admin Password must be at least 6 characters.' }, 400, request, env);
    }
    const existingHash = await getSystemAdminPasswordHash(env);
    if (existingHash && currentPw) {
      if (!(await verifyPassword(currentPw, existingHash))) {
        return jsonResp({ ok: false, error: 'Current System Admin Password is incorrect.' }, 403, request, env);
      }
    } else if (existingHash && !currentPw) {
      return jsonResp({ ok: false, error: 'Enter the current System Admin Password to change it.' }, 400, request, env);
    }
    const nextHash = await hashPassword(newPw);
    await setSetting(env, 'system_admin_password_hash', nextHash);
    await deleteSetting(env, 'archive_delete_password_hash');
    await recordAuditEvent(env, {
      action: existingHash ? 'SYSTEM_ADMIN_PASSWORD_CHANGED' : 'SYSTEM_ADMIN_PASSWORD_SET',
      value_text: `By ${user.email}`
    });
    return jsonResp({ ok: true, system_admin_password_set: true, archive_password_set: true }, 200, request, env);
  }

  if (path === '/api/admin/fix-file-permissions' && method === 'POST') {
    if (user.role !== 'admin') return jsonResp({ ok: false, error: 'Admin role required' }, 403, request, env);
    const gasRes = await callSignedGas(env, 'ensureReferenceFilesPublic', {});
    if (!gasRes.ok) return jsonResp({ ok: false, error: gasRes.error || 'Failed to update Drive permissions' }, 502, request, env);
    const { results: formsWithFiles } = await env.DB.prepare(
      `SELECT id, drive_file_id FROM forms WHERE drive_file_id IS NOT NULL AND drive_file_id != ''`
    ).all();
    const ts = nowSec();
    for (const f of formsWithFiles || []) {
      const publicUrl = `https://drive.google.com/file/d/${f.drive_file_id}/view?usp=sharing`;
      await env.DB.prepare('UPDATE forms SET drive_file_url = ?, updated_at = ? WHERE id = ?').bind(publicUrl, ts, f.id).run();
    }
    const driveFileMap = new Map((gasRes.files || []).map((f) => [f.id, f]));
    const { results: mediaSessions } = await env.DB.prepare(
      `SELECT s.id, s.answers_json, st.full_name AS student_name
       FROM sessions s
       LEFT JOIN students st ON st.id = s.student_id
       WHERE s.answers_json LIKE '%driveFileUrl%' OR s.answers_json LIKE '%driveFileId%'`
    ).all();
    let sessionsUpdated = 0;
    for (const s of mediaSessions || []) {
      const ans = safeJsonParse(s.answers_json, {});
      let changed = false;
      for (const val of Object.values(ans)) {
        if (!val || typeof val !== 'object') continue;
        let fid = val.driveFileId || '';
        if (!fid && val.driveFileUrl) {
          const m = String(val.driveFileUrl).match(/\/d\/([^/?]+)/);
          if (m) fid = m[1];
        }
        if (fid) {
          const publicUrl = `https://drive.google.com/file/d/${fid}/view?usp=sharing`;
          if (val.driveFileId !== fid) { val.driveFileId = fid; changed = true; }
          if (val.driveFileUrl !== publicUrl) { val.driveFileUrl = publicUrl; changed = true; }
          const driveMeta = driveFileMap.get(fid);
          if (driveMeta && driveMeta.name && /^stu_[a-zA-Z0-9]+_\d+_upload_\d+/.test(String(val.label || ''))) {
            val.label = driveMeta.name;
            changed = true;
          }
        }
      }
      if (changed) {
        await env.DB.prepare('UPDATE sessions SET answers_json = ?, updated_at = ? WHERE id = ?')
          .bind(JSON.stringify(ans), ts, s.id).run();
        await syncSessionToOutbox(env, s.id);
        sessionsUpdated++;
      }
    }
    return jsonResp({
      ok: true,
      driveUpdated: gasRes.updatedCount || 0,
      formsUpdated: (formsWithFiles || []).length,
      sessionsUpdated,
      files: gasRes.files || []
    }, 200, request, env);
  }

  if (path === '/api/admin/users' && method === 'POST') {
    if (user.role !== 'admin') return jsonResp({ ok: false, error: 'Admin role required' }, 403, request, env);
    const body = await request.json().catch(() => ({}));
    const email = String(body.email || '').trim().toLowerCase();
    const name = String(body.name || '').trim();
    if (!email || !name) return jsonResp({ ok: false, error: 'Email and name are required' }, 400, request, env);
    const ts = nowSec();
    const id = body.id || genId('usr');
    const pwHash = body.password ? await hashPassword(String(body.password)) : '';
    const existing = await env.DB.prepare('SELECT id, password_hash FROM users WHERE LOWER(email) = ?').bind(email).first();
    if (existing) {
      await env.DB.prepare(
        `UPDATE users SET name = ?, role = ?, department = ?, password_hash = COALESCE(NULLIF(?, ''), password_hash), active = ?, updated_at = ? WHERE id = ?`
      ).bind(name, body.role === 'admin' ? 'admin' : 'teacher', String(body.department || ''), pwHash, body.active === false ? 0 : 1, ts, existing.id).run();
      return jsonResp({ ok: true, id: existing.id }, 200, request, env);
    }
    await env.DB.prepare(
      `INSERT INTO users (id, email, name, role, department, assigned_groups_json, password_hash, active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, '[]', ?, 1, ?, ?)`
    ).bind(id, email, name, body.role === 'admin' ? 'admin' : 'teacher', String(body.department || ''), pwHash, ts, ts).run();
    return jsonResp({ ok: true, id }, 200, request, env);
  }

  if (path === '/api/admin/sync-now' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    if (body.backfillSessions !== false) {
      const { results: recentSessions } = await env.DB.prepare(
        `SELECT id FROM sessions ORDER BY updated_at DESC LIMIT 60`
      ).all();
      for (const s of recentSessions || []) {
        await syncSessionToOutbox(env, s.id);
      }
    }
    const res = await drainSyncOutbox(env, Math.max(MAX_CRON_SYNC_BATCH, 100));
    return jsonResp({ ok: true, syncResult: res }, 200, request, env);
  }

  if (path === '/api/admin/init-gas' && method === 'POST') {
    if (user.role !== 'admin') return jsonResp({ ok: false, error: 'Admin role required' }, 403, request, env);
    let res = await callSignedGas(env, 'initWorkspace', {}, false);
    if (!res.ok && String(res.error || '').includes('WORKER_HMAC_SECRET')) {
      res = await callSignedGas(env, 'initWorkspace', {}, true);
    }
    if (res.ok && res.spreadsheetUrl) {
      await setSetting(env, 'gas_spreadsheet_url', res.spreadsheetUrl);
    }
    return jsonResp(res, res.ok ? 200 : 502, request, env);
  }

  if (path === '/api/admin/test-whatsapp' && method === 'POST') {
    if (user.role !== 'admin') return jsonResp({ ok: false, error: 'Admin role required' }, 403, request, env);
    const body = await request.json().catch(() => ({}));
    const defaultCC = await getSetting(env, 'default_country_code', '65');
    const phone = normalizePhoneE164(body.phone, defaultCC);
    if (!phone) return jsonResp({ ok: false, error: 'Valid phone number required' }, 400, request, env);
    const res = await sendWhatsAppMessage(env, {
      to: phone.replace(/^\+/, ''),
      type: 'template',
      template: { name: body.templateName || 'hello_world', language: { code: 'en_US' } }
    });
    return jsonResp(res, res.ok ? 200 : 502, request, env);
  }

  if (path === '/api/admin/subscribe-waba' && method === 'POST') {
    if (user.role !== 'admin') return jsonResp({ ok: false, error: 'Admin role required' }, 403, request, env);
    if (!env.WA_ACCESS_TOKEN) return jsonResp({ ok: false, error: 'WA_ACCESS_TOKEN not configured' }, 400, request, env);
    const body = await request.json().catch(() => ({}));
    const wabaId = String(body.wabaId || '').replace(/\D/g, '');
    if (!wabaId) return jsonResp({ ok: false, error: 'wabaId required' }, 400, request, env);
    const base = `https://graph.facebook.com/v21.0/${wabaId}/subscribed_apps`;
    const headers = { Authorization: `Bearer ${env.WA_ACCESS_TOKEN}` };
    const beforeRes = await fetch(base, { method: 'GET', headers });
    const beforeJson = await beforeRes.json().catch(() => ({}));
    const subRes = await fetch(base, { method: 'POST', headers });
    const subJson = await subRes.json().catch(() => ({}));
    const afterRes = await fetch(base, { method: 'GET', headers });
    const afterJson = await afterRes.json().catch(() => ({}));
    return jsonResp({ ok: subRes.ok, status: subRes.status, before: beforeJson, subscribe: subJson, after: afterJson }, subRes.ok ? 200 : 502, request, env);
  }

  if (path === '/api/admin/trigger-session' && method === 'POST') {
    if (user.role !== 'admin') return jsonResp({ ok: false, error: 'Admin role required' }, 403, request, env);
    const body = await request.json().catch(() => ({}));
    const sessionId = String(body.sessionId || '');
    const sess = await env.DB.prepare('SELECT id, caregiver_phone FROM sessions WHERE id = ?').bind(sessionId).first();
    if (!sess) return jsonResp({ ok: false, error: 'Session not found' }, 404, request, env);
    const out = await startOrResumeSession(env, sess.id, sess.caregiver_phone, body.sendDoc !== false);
    return jsonResp({ ok: true, sessionId: sess.id, result: out }, 200, request, env);
  }

  if (path === '/api/admin/wa-diagnostics' && method === 'GET') {
    if (user.role !== 'admin') return jsonResp({ ok: false, error: 'Admin role required' }, 403, request, env);
    if (!env.WA_ACCESS_TOKEN || !env.WA_PHONE_NUMBER_ID) return jsonResp({ ok: false, error: 'Missing WA secrets' }, 400, request, env);
    const headers = { Authorization: `Bearer ${env.WA_ACCESS_TOKEN}` };
    const wabaId = url.searchParams.get('wabaId') || '1768367641285912';
    const [phoneRes, wabaRes, permsRes, plainTestRes] = await Promise.all([
      fetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(env.WA_PHONE_NUMBER_ID)}?fields=id,display_phone_number,verified_name,status,quality_rating,health_status,code_verification_status`, { headers }).then((r) => r.json()).catch((e) => ({ err: String(e) })),
      fetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(wabaId)}?fields=id,name,account_review_status,business_verification_status,health_status`, { headers }).then((r) => r.json()).catch((e) => ({ err: String(e) })),
      fetch(`https://graph.facebook.com/v21.0/me/permissions`, { headers }).then((r) => r.json()).catch((e) => ({ err: String(e) })),
      url.searchParams.get('testTextPhone')
        ? sendWhatsAppMessage(env, { to: String(url.searchParams.get('testTextPhone')).replace(/\D/g, ''), type: 'text', text: { body: 'ConsentHub Dev diagnostic text test' } })
        : Promise.resolve(null)
    ]);
    return jsonResp({ ok: true, phone: phoneRes, waba: wabaRes, permissions: permsRes, plainTextTest: plainTestRes }, 200, request, env);
  }

  return jsonResp({ ok: false, error: `Route not found: ${method} ${path}` }, 404, request, env);
}

async function issueSessionResponse(user, request, env) {
  const secret = env.JWT_SECRET || env.WORKER_HMAC_SECRET || 'dev-fallback-jwt-secret-change-me';
  const token = await signJwt({ sub: user.id, email: user.email, role: user.role }, secret);
  const safeUser = {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    department: user.department || ''
  };
  return jsonResp({ ok: true, user: safeUser, token }, 200, request, env, {
    'Set-Cookie': `cf_consent_jwt=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${86400 * 7}`
  });
}

async function handlePublicFallbackForm(request, env, method, token) {
  await enforceAutoCloseForms(env);
  const session = await env.DB.prepare(
    `SELECT s.*, st.full_name AS student_name, st.class_name, cg.full_name AS caregiver_name,
            f.title, f.description, f.sender_label, f.status AS form_status, f.drive_file_name, f.drive_file_url,
            f.file_sha256, f.questions_json, f.deadline_at
     FROM sessions s
     JOIN students st ON st.id = s.student_id
     JOIN caregivers cg ON cg.id = s.caregiver_id
     JOIN forms f ON f.id = s.form_id
     WHERE s.fallback_token = ?`
  ).bind(token).first();

  if (!session) return jsonResp({ ok: false, error: 'Invalid or expired consent link' }, 404, request, env);

  if (method === 'GET') {
    let effectiveStatus = session.status;
    if (!['completed', 'declined', 'superseded'].includes(session.status)) {
      const sibDone = await findCompletedSiblingSession(env, session.form_id, session.student_id, session.id);
      if (sibDone) {
        effectiveStatus = 'superseded';
        await env.DB.prepare(`UPDATE sessions SET status = 'superseded', updated_at = ? WHERE id = ? AND status NOT IN ('completed', 'declined', 'superseded')`).bind(nowSec(), session.id).run();
        await syncSessionToOutbox(env, session.id);
      }
    }
    return jsonResp({
      ok: true,
      session: {
        id: session.id,
        status: effectiveStatus,
        student_name: session.student_name,
        class_name: session.class_name,
        caregiver_name: session.caregiver_name,
        answers: safeJsonParse(session.answers_json, {}),
        confirmed_utc: isoFromSec(session.confirmed_at)
      },
      form: {
        id: session.form_id,
        title: session.title,
        description: session.description,
        sender_label: session.sender_label,
        status: session.form_status || 'active',
        drive_file_name: session.drive_file_name,
        drive_file_url: session.drive_file_url,
        questions: safeJsonParse(session.questions_json, [])
      }
    }, 200, request, env);
  }

  if (method === 'POST') {
    if (session.form_status !== 'active') {
      return jsonResp({ ok: false, error: 'This consent form is closed and is no longer accepting new responses or edits.' }, 403, request, env);
    }
    if (session.status === 'superseded') {
      return jsonResp({ ok: false, error: 'Consent for this student has already been completed by another registered caregiver.' }, 409, request, env);
    }
    const body = await request.json().catch(() => ({}));
    const wasSubmitted = session.status === 'completed' || session.status === 'declined';
    if (wasSubmitted && !body.allow_edit) {
      return jsonResp({ ok: false, error: 'This consent form has already been submitted.' }, 409, request, env);
    }
    const sibDone = await findCompletedSiblingSession(env, session.form_id, session.student_id, session.id);
    if (sibDone) {
      await env.DB.prepare(`UPDATE sessions SET status = 'superseded', updated_at = ? WHERE id = ? AND status NOT IN ('completed', 'declined', 'superseded')`).bind(nowSec(), session.id).run();
      await syncSessionToOutbox(env, session.id);
      return jsonResp({ ok: false, error: 'Consent for this student has already been completed by another registered caregiver.' }, 409, request, env);
    }
    const answers = body.answers && typeof body.answers === 'object' ? body.answers : {};
    const ts = nowSec();
    if (wasSubmitted) {
      await recordAuditEvent(env, {
        wamid: `web:${token}`,
        caregiver_phone: session.caregiver_phone,
        student_id: session.student_id,
        form_id: session.form_id,
        session_id: session.id,
        action: 'RESPONSE_EDIT_STARTED',
        value_text: `Web edit — previous answers: ${session.answers_json || '{}'}`
      });
    }
    await env.DB.prepare(`UPDATE sessions SET answers_json = ?, status = 'awaiting_confirmation', updated_at = ? WHERE id = ? AND status != 'superseded'`)
      .bind(JSON.stringify(answers), ts, session.id).run();
    const fin = await finalizeSession(env, session.id, '', `web:${token}`);
    if (!fin?.ok) {
      return jsonResp({ ok: false, error: fin?.reason === 'form_closed' ? 'This consent form is closed and is no longer accepting new responses or edits.' : (fin?.reason === 'superseded' ? 'Consent for this student has already been completed by another registered caregiver.' : 'This consent form has already been submitted.') }, fin?.reason === 'form_closed' ? 403 : 409, request, env);
    }
    return jsonResp({ ok: true, status: fin.status || 'completed', updated: wasSubmitted }, 200, request, env);
  }

  return jsonResp({ ok: false, error: 'Method not allowed' }, 405, request, env);
}

async function handleInternalEndpoint(request, env, path, method) {
  const secret = env.WORKER_HMAC_SECRET || '';
  if (!secret) return jsonResp({ ok: false, error: 'Internal HMAC not configured' }, 503, request, env);

  const url = new URL(request.url);
  if (path === '/api/internal/reconcile' && method === 'GET') {
    const ts = url.searchParams.get('ts') || '';
    const sig = url.searchParams.get('sig') || '';
    if (Math.abs(nowSec() - Number(ts)) > 300) return jsonResp({ ok: false, error: 'Expired' }, 401, request, env);
    const expected = await hmacSha256Hex(secret, `${ts}.reconcile`);
    if (!timingSafeEqualStr(expected, sig)) return jsonResp({ ok: false, error: 'Invalid sig' }, 401, request, env);

    const { results } = await env.DB.prepare(
      `SELECT table_name, op, row_id, payload_json FROM sync_outbox WHERE created_at > ? ORDER BY id ASC LIMIT 200`
    ).bind(nowSec() - 86400).all();
    return jsonResp({
      ok: true,
      items: (results || []).map((r) => ({
        table_name: r.table_name,
        op: r.op,
        row_id: r.row_id,
        payload: safeJsonParse(r.payload_json, {})
      }))
    }, 200, request, env);
  }

  // AI Studio fast broadcast accelerator endpoints
  const raw = await request.text();
  const reqTs = request.headers.get('X-Internal-Ts') || '';
  const reqSig = request.headers.get('X-Internal-Sig') || '';
  if (Math.abs(nowSec() - Number(reqTs)) > 300) return jsonResp({ ok: false, error: 'Expired' }, 401, request, env);
  const expected = await hmacSha256Hex(secret, `${reqTs}.${raw}`);
  if (!timingSafeEqualStr(expected, reqSig)) return jsonResp({ ok: false, error: 'Invalid sig' }, 401, request, env);

  if (path === '/api/internal/claim-dispatch' && method === 'POST') {
    const parsed = safeJsonParse(raw, {});
    const jobs = await claimDispatchBatch(env, Math.min(Number(parsed.limit || 40), 100));
    return jsonResp({ ok: true, jobs }, 200, request, env);
  }

  if (path === '/api/internal/report-dispatch' && method === 'POST') {
    const parsed = safeJsonParse(raw, {});
    const results = Array.isArray(parsed.results) ? parsed.results : [];
    const ts = nowSec();
    for (const r of results) {
      if (r.ok) {
        await env.DB.prepare(`UPDATE dispatch_queue SET status = 'sent', wamid = ?, updated_at = ? WHERE id = ?`)
          .bind(r.wamid || '', ts, r.jobId).run();
        await env.DB.prepare(`UPDATE sessions SET status = CASE WHEN status = 'queued' THEN 'sent' ELSE status END, last_wamid = ?, updated_at = ? WHERE id = ?`)
          .bind(r.wamid || '', ts, r.sessionId).run();
      } else {
        await env.DB.prepare(`UPDATE dispatch_queue SET status = 'failed', error_code = ?, error_message = ?, updated_at = ? WHERE id = ?`)
          .bind(r.errorCode || 'ERR', r.errorMessage || '', ts, r.jobId).run();
      }
    }
    return jsonResp({ ok: true, updated: results.length }, 200, request, env);
  }

  return jsonResp({ ok: false, error: 'Unknown internal route' }, 404, request, env);
}

// =========================================================
// WORKER EXPORT (FETCH + SCHEDULED CRON)
// =========================================================

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // 1. Meta WhatsApp Webhook Endpoint
    if (url.pathname === '/webhook/whatsapp') {
      if (request.method === 'GET') {
        const mode = url.searchParams.get('hub.mode');
        const token = url.searchParams.get('hub.verify_token');
        const challenge = url.searchParams.get('hub.challenge') || '';
        if (mode === 'subscribe' && token && token === env.WA_VERIFY_TOKEN) {
          return new Response(challenge, { status: 200, headers: { 'Content-Type': 'text/plain' } });
        }
        return new Response('Forbidden', { status: 403 });
      }

      if (request.method === 'POST') {
        const rawBody = await request.text();
        if (env.WA_APP_SECRET) {
          const sigHeader = request.headers.get('X-Hub-Signature-256') || '';
          const expected = 'sha256=' + await hmacSha256Hex(env.WA_APP_SECRET, rawBody);
          if (!timingSafeEqualStr(sigHeader.toLowerCase(), expected.toLowerCase())) {
            console.error('[WA webhook] Invalid X-Hub-Signature-256');
            return new Response('Invalid signature', { status: 401 });
          }
        }
        console.log('[WA webhook] Accepted POST len=' + rawBody.length);
        ctx.waitUntil(processWebhookPayload(env, rawBody));
        return new Response('EVENT_RECEIVED', { status: 200 });
      }

      return new Response('Method Not Allowed', { status: 405 });
    }

    // 2. REST API Routes
    if (url.pathname.startsWith('/api/')) {
      return handleApi(request, env, ctx);
    }

    // 3. Single-Origin Reverse Proxy (AI Studio Primary <-> GitHub Pages Failover)
    return handleProxyRequest(request, env);
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      await enforceAutoCloseForms(env);
      await drainDispatchQueue(env, MAX_CRON_DISPATCH_BATCH);
      await drainSyncOutbox(env, MAX_CRON_SYNC_BATCH);
      // Prune processed_wamids older than 7 days
      await env.DB.prepare('DELETE FROM processed_wamids WHERE received_at < ?').bind(nowSec() - 7 * 86400).run();
    })());
  }
};
