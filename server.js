import express from 'express';
import cors from 'cors';
import compression from 'compression';
import bodyParser from 'body-parser';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';
import vm from 'vm';
import crypto from 'crypto';
import { WebSocketServer } from 'ws';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const SERVER_BOOT_TS = new Date().toISOString();

// =========================================================
// MTIME-CACHED CONFIG LOADER (backend/config.js)
// =========================================================
let _cachedConfig = null;
let _cachedConfigMtime = 0;

function getConfig() {
  try {
    const configPath = path.join(__dirname, 'backend', 'config.js');
    if (fs.existsSync(configPath)) {
      const stat = fs.statSync(configPath);
      if (_cachedConfig && stat.mtimeMs === _cachedConfigMtime) return _cachedConfig;
      const configContent = fs.readFileSync(configPath, 'utf8');
      const script = new vm.Script(
        configContent +
          '\n;({GAS_URL, WORKER_URL, APP_ENV, APP_VERSION, ROOT_FOLDER_ID, PRIMARY_URL, SECONDARY_URL})'
      );
      const result = script.runInNewContext({});
      _cachedConfig = {
        GAS_URL: result.GAS_URL || '',
        WORKER_URL: result.WORKER_URL || '',
        APP_ENV: result.APP_ENV || 'Dev',
        APP_VERSION: result.APP_VERSION || '1.0.0',
        ROOT_FOLDER_ID: result.ROOT_FOLDER_ID || '',
        PRIMARY_URL: result.PRIMARY_URL || '',
        SECONDARY_URL: result.SECONDARY_URL || ''
      };
      _cachedConfigMtime = stat.mtimeMs;
      return _cachedConfig;
    }
  } catch (e) {
    console.error('[server] Could not load backend/config.js:', e);
  }
  return {
    GAS_URL: '',
    WORKER_URL: '',
    APP_ENV: 'Dev',
    APP_VERSION: '1.0.0',
    ROOT_FOLDER_ID: '',
    PRIMARY_URL: '',
    SECONDARY_URL: ''
  };
}

let _contentHash = null;
function computeContentHash() {
  if (_contentHash) return _contentHash;
  const hash = crypto.createHash('sha1');
  const walk = (dir) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) {
        hash.update(path.relative(__dirname, full));
        try {
          hash.update(fs.readFileSync(full));
        } catch {}
      }
    }
  };
  walk(path.join(__dirname, 'frontend'));
  try {
    hash.update(fs.readFileSync(path.join(__dirname, 'backend', 'config.js')));
  } catch {}
  _contentHash = hash.digest('hex').slice(0, 12);
  return _contentHash;
}

function getBuildVersionInfo() {
  const cfg = getConfig();
  try {
    const vPath = path.join(__dirname, 'frontend', 'version.json');
    if (fs.existsSync(vPath)) {
      const parsed = JSON.parse(fs.readFileSync(vPath, 'utf8'));
      if (parsed?.version) {
        return {
          version: String(parsed.version),
          env: cfg.APP_ENV,
          deployedAt: parsed.deployedAt || SERVER_BOOT_TS,
          source: 'ai-studio'
        };
      }
    }
  } catch {}
  return {
    version: `${cfg.APP_VERSION}-${computeContentHash()}`,
    env: cfg.APP_ENV,
    deployedAt: SERVER_BOOT_TS,
    source: 'ai-studio'
  };
}

// =========================================================
// EXPRESS APP + SECURITY ALLOWLIST
// =========================================================
const app = express();
app.disable('x-powered-by');
app.use(compression());
app.use(cors({ origin: true, credentials: true }));
app.use(bodyParser.json({ limit: '16mb' }));
app.use(bodyParser.text({ type: 'text/*', limit: '16mb' }));

// Block sensitive server/backend/worker files explicitly
app.use((req, res, next) => {
  const p = (req.path || '').toLowerCase();
  if (
    p === '/server.js' ||
    p === '/package.json' ||
    p === '/package-lock.json' ||
    p === '/metadata.json' ||
    p === '/agents.md' ||
    p === '/tailwind.config.js' ||
    p.startsWith('/worker/') ||
    p.startsWith('/.git') ||
    p === '/backend/code.js' ||
    p === '/backend/appsscript.json'
  ) {
    return res.status(404).send('Not found');
  }
  next();
});

app.get('/version.json', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(getBuildVersionInfo());
});

app.get('/api/health', (_req, res) => {
  const cfg = getConfig();
  const v = getBuildVersionInfo();
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    ok: true,
    service: 'consent-form-ai-studio',
    env: cfg.APP_ENV,
    version: v.version,
    primaryUrl: cfg.PRIMARY_URL,
    secondaryUrl: cfg.SECONDARY_URL,
    workerUrl: cfg.WORKER_URL,
    wsClients: clients.size,
    timestamp: new Date().toISOString()
  });
});

// =========================================================
// WEBSOCKET LIVE PRESENCE & SUB-50ms DELTA PUSH
// =========================================================
const server = http.createServer(app);
const wss = new WebSocketServer({ server });
const clients = new Map(); // ws -> { clientId, view, role, userEmail, lastPong }

function broadcastPresence() {
  const uniqueClientIds = new Set();
  for (const meta of clients.values()) {
    if (meta.clientId) uniqueClientIds.add(meta.clientId);
  }
  const msg = JSON.stringify({
    type: 'presence:update',
    count: uniqueClientIds.size || clients.size,
    ts: Date.now()
  });
  for (const [ws] of clients.entries()) {
    if (ws.readyState === 1) {
      try {
        ws.send(msg);
      } catch {}
    }
  }
}

function broadcastDelta(domain, payload, senderClientId = '') {
  const msg = JSON.stringify({
    type: `delta:${domain}`,
    payload,
    senderClientId,
    ts: Date.now()
  });
  for (const [ws, meta] of clients.entries()) {
    if (ws.readyState !== 1) continue;
    if (senderClientId && meta.clientId === senderClientId) continue;
    try {
      ws.send(msg);
    } catch {}
  }
}

wss.on('connection', (ws) => {
  const meta = { clientId: '', view: 'dashboard', role: 'guest', userEmail: '', lastPong: Date.now() };
  clients.set(ws, meta);

  ws.on('pong', () => {
    meta.lastPong = Date.now();
  });

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(String(raw));
      if (msg.type === 'presence:join') {
        const cid = String(msg.clientId || '');
        if (cid) {
          // Evict duplicate clientId sockets
          for (const [otherWs, otherMeta] of clients.entries()) {
            if (otherWs !== ws && otherMeta.clientId === cid) {
              try {
                otherWs.terminate();
              } catch {}
              clients.delete(otherWs);
            }
          }
          meta.clientId = cid;
        }
        meta.view = String(msg.view || 'dashboard');
        meta.role = String(msg.role || 'teacher');
        broadcastPresence();
      } else if (msg.type === 'presence:view') {
        meta.view = String(msg.view || 'dashboard');
      } else if (msg.type === 'live:emit' && msg.domain) {
        broadcastDelta(String(msg.domain), msg.payload || {}, meta.clientId);
      }
    } catch {}
  });

  ws.on('close', () => {
    clients.delete(ws);
    broadcastPresence();
  });
});

// 15s heartbeat + 45s stale socket sweeper
const heartbeatInterval = setInterval(() => {
  const now = Date.now();
  for (const [ws, meta] of clients.entries()) {
    if (now - meta.lastPong > 45000) {
      try {
        ws.terminate();
      } catch {}
      clients.delete(ws);
      broadcastPresence();
      continue;
    }
    try {
      ws.ping();
    } catch {}
  }
}, 15000);

app.post('/api/presence/leave', (req, res) => {
  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    const cid = String(body.clientId || '');
    if (cid) {
      for (const [ws, meta] of clients.entries()) {
        if (meta.clientId === cid) {
          try {
            ws.terminate();
          } catch {}
          clients.delete(ws);
        }
      }
      broadcastPresence();
    }
  } catch {}
  res.status(204).end();
});

// =========================================================
// TRANSPARENT /api/* PROXY TO CLOUDFLARE WORKER (D1 HOT PATH)
// =========================================================
app.use('/api', async (req, res) => {
  const cfg = getConfig();
  const workerBase = (cfg.WORKER_URL || '').replace(/\/+$/, '');
  if (!workerBase) {
    return res.status(503).json({ ok: false, error: 'WORKER_URL not configured in backend/config.js' });
  }

  const targetUrl = `${workerBase}/api${req.url}`;
  const fwdHeaders = { 'Content-Type': req.headers['content-type'] || 'application/json' };
  if (req.headers.authorization) fwdHeaders.Authorization = req.headers.authorization;
  if (req.headers.cookie) fwdHeaders.Cookie = req.headers.cookie;
  if (req.headers['x-client-id']) fwdHeaders['X-Client-Id'] = req.headers['x-client-id'];

  try {
    const hasBody = !['GET', 'HEAD'].includes(req.method.toUpperCase());
    const body = hasBody
      ? (typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {}))
      : undefined;

    const upstream = await fetch(targetUrl, {
      method: req.method,
      headers: fwdHeaders,
      body
    });

    const contentType = upstream.headers.get('content-type') || 'application/json';
    const setCookie = upstream.headers.get('set-cookie');
    if (setCookie) res.setHeader('Set-Cookie', setCookie);
    const disp = upstream.headers.get('content-disposition');
    if (disp) res.setHeader('Content-Disposition', disp);
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'no-store');

    const buf = Buffer.from(await upstream.arrayBuffer());

    // Broadcast live delta to sibling teacher tabs on successful mutations
    if (upstream.ok && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method.toUpperCase())) {
      const clientId = String(req.headers['x-client-id'] || '');
      if (req.path.startsWith('/forms')) broadcastDelta('forms', { path: req.path }, clientId);
      else if (req.path.startsWith('/directory')) broadcastDelta('directory', { path: req.path }, clientId);
      else if (req.path.startsWith('/admin')) broadcastDelta('settings', { path: req.path }, clientId);
    }

    res.status(upstream.status).send(buf);
  } catch (err) {
    res.status(502).json({ ok: false, error: `Worker upstream error: ${err?.message || err}` });
  }
});

// =========================================================
// STATIC FRONTEND + backend/config.js
// =========================================================
app.get('/backend/config.js', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'backend', 'config.js'));
});

app.use(express.static(path.join(__dirname, 'frontend'), {
  index: 'index.html',
  setHeaders(res, filePath) {
    if (filePath.endsWith('sw.js')) {
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Service-Worker-Allowed', '/');
    } else if (filePath.endsWith('.webmanifest')) {
      res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
    } else if (filePath.endsWith('.html') || filePath.endsWith('config.js') || filePath.endsWith('version.json') || filePath.endsWith('changelog.json')) {
      res.setHeader('Cache-Control', 'no-store');
    } else {
      res.setHeader('Cache-Control', 'public, max-age=300');
    }
  }
}));

// SPA fallback (Express 5 / path-to-regexp v8 syntax)
app.get('/{*splat}', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'frontend', 'index.html'));
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[ConsentForm AI Studio Server] Listening on http://0.0.0.0:${PORT} (env=${getConfig().APP_ENV})`);
});

process.on('SIGTERM', () => {
  clearInterval(heartbeatInterval);
  server.close(() => process.exit(0));
});
process.on('SIGINT', () => {
  clearInterval(heartbeatInterval);
  server.close(() => process.exit(0));
});
