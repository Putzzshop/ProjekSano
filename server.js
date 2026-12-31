'use strict';
/* ============================================================
   Pterodactyl Web Panel - Backend Proxy (tanpa dependency eksternal)
   Menyimpan Application API Key di sisi server (tidak pernah ke browser),
   memanggil Pterodactyl Application API, dan menyajikan frontend.
   Jalankan: node server.js  lalu buka http://localhost:3000
   ============================================================ */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 3000);
const ROOT = __dirname;
const CONFIG_PATH = path.join(ROOT, 'config.json');
const INDEX_HTML = path.join(ROOT, 'public', 'index.html');

/* ---------------- Konfigurasi ---------------- */

function hashPw(p) {
  return crypto.createHash('sha256').update('pteroweb::' + String(p)).digest('hex');
}

function loadConfig() {
  let cfg = {
    panelUrl: '', apiKey: '', clientKey: '', accessPasswordHash: '',
    maintenance: false, maintenanceMsg: '',
    ui: { theme: 'paper', wallpaper: 'plain', image: '' },
    telegram: { botToken: '', channelId: '', groupId: '', ownerChatId: '', notify: true }
  };
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    cfg = Object.assign(cfg, raw || {});
    cfg.ui = Object.assign({ theme: 'paper', wallpaper: 'plain', image: '' }, raw.ui || {});
    cfg.telegram = Object.assign(
      { botToken: '', channelId: '', groupId: '', ownerChatId: '', notify: true },
      raw.telegram || {}
    );
  } catch (_) { /* belum ada config.json */ }
  if (!cfg.panelUrl && process.env.PTERO_URL) cfg.panelUrl = process.env.PTERO_URL.trim();
  if (!cfg.apiKey && process.env.PTERO_KEY) cfg.apiKey = process.env.PTERO_KEY.trim();
  if (!cfg.clientKey && process.env.PTERO_CLIENT_KEY) cfg.clientKey = process.env.PTERO_CLIENT_KEY.trim();
  if (!cfg.accessPasswordHash && process.env.ACCESS_PASSWORD) {
    cfg.accessPasswordHash = hashPw(process.env.ACCESS_PASSWORD);
  }
  return cfg;
}

let config = loadConfig();
const tokens = new Set(); // token sesi di memori (akses password)

function saveConfig() {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
}

/* ---------------- Log aktivitas (JSONL lokal) ---------------- */
const LOG_FILE = path.join(ROOT, 'logs', 'activity.log');
function logAction(action, detail) {
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.appendFileSync(LOG_FILE, JSON.stringify({ ts: new Date().toISOString(), action, detail: detail || '' }) + '\n');
  } catch (_) { /* log tidak menghalangi operasi utama */ }
  void notifyAction(action, detail);
}

/* -------- Notifikasi Telegram (opsional, tanpa dependency) -------- */
async function tgRequest(method, payload) {
  const token = config.telegram && config.telegram.botToken;
  if (!token) return null;
  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {})
    });
    return await r.json();
  } catch (_) { return null; }
}
async function notifyOwner(text) {
  const t = config.telegram || {};
  if (!t.notify || !t.ownerChatId || !t.botToken) return;
  await tgRequest('sendMessage', {
    chat_id: t.ownerChatId,
    text: String(text).slice(0, 3500),
    disable_web_page_preview: true
  });
}
async function tgMembership(chatId, userId) {
  if (!chatId || !userId) return { ok: false, member: false, status: 'kosong' };
  const j = await tgRequest('getChatMember', { chat_id: chatId, user_id: Number(userId) });
  if (!j || !j.ok) return { ok: false, member: false, status: (j && j.description) || 'bot tidak dapat memeriksa' };
  const s = j.result.status;
  return { ok: true, member: ['creator', 'administrator', 'member'].includes(s), status: s };
}
function htmlEscape(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
async function notifyAction(action, detail) {
  const watched = new Set([
    'server_create', 'server_delete', 'power', 'user_create', 'user_delete', 'user_update',
    'backup_create', 'login_blocked', 'join_blocked', 'maintenance_toggle'
  ]);
  if (!watched.has(action)) return;
  await notifyOwner(`<b>PutzzPedia</b>\n${htmlEscape(action)}\n${htmlEscape(detail || '')}`);
}
async function requireTelegramGate(body) {
  const t = config.telegram || {};
  if (!t.channelId || !t.groupId) return;
  const id = body && body.tgId;
  if (!id) {
    const e = new Error('Gabung channel dan grup Telegram terlebih dahulu, lalu verifikasi ID Telegram di halaman Buat Server.');
    e.status = 403; throw e;
  }
  const c = await tgMembership(t.channelId, id);
  const g = await tgMembership(t.groupId, id);
  if (!(c.member && g.member)) {
    void notifyOwner(`Pengguna Telegram ID ${htmlEscape(id)} belum memenuhi join: channel=${c.status}, group=${g.status}; mencoba membuat server.`);
    logAction('join_blocked', `tgId=${id} channel=${c.status} group=${g.status}`);
    const e = new Error(`Belum memenuhi syarat gabung. Channel: ${c.status}; Grup: ${g.status}. Bergabunglah keduanya lalu verifikasi ulang.`);
    e.status = 403; throw e;
  }
}

/* -------- Snapshot statistik berkala -------- */
const HIST_FILE = path.join(ROOT, 'data', 'stats.jsonl');
async function snapshotStats() {
  if (!config.panelUrl || !config.apiKey) return;
  try {
    const servers = await panelAll('/servers');
    let running = 0, memMb = 0;
    try {
      const c = await clientApi('GET', '/servers');
      (c.data || []).forEach((s) => {
        const a = s.attributes;
        if (a.state === 'running') running += 1;
        memMb += Number((a.usage || {}).memory_bytes || 0) / 1048576;
      });
    } catch (_) { /* tanpa Client API, snapshot tetap menyimpan jumlah server */ }
    fs.mkdirSync(path.dirname(HIST_FILE), { recursive: true });
    fs.appendFileSync(HIST_FILE, JSON.stringify({
      ts: new Date().toISOString(),
      servers: servers.total,
      running,
      memMb: Math.round(memMb)
    }) + '\n');
  } catch (_) { /* snapshot tidak boleh menghentikan layanan */ }
}
setInterval(snapshotStats, 300000);

/* ---------------- Klien Pterodactyl Application API ---------------- */

async function panel(method, relPath, body) {
  if (!config.panelUrl || !config.apiKey) {
    const e = new Error('Panel belum dikonfigurasi: isi URL Panel dan Application API Key di halaman Settings.');
    e.status = 428;
    throw e;
  }
  const base = config.panelUrl.replace(/\/+$/, '') + '/api/application';
  const res = await fetch(base + relPath, {
    method,
    headers: {
      'Authorization': 'Bearer ' + config.apiKey,
      'Accept': 'application/json',
      'Content-Type': 'application/json'
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (_) { data = { raw: text.slice(0, 500) }; }
  if (!res.ok) {
    const msgs = data && data.errors
      ? Object.values(data.errors).flat().map(String)
      : [];
    if (res.status === 404) {
      msgs.push('Panel membalas 404: URL harus berupa origin panel saja (mis. https://panel.domainmu.com, tanpa akhiran /api atau /api/application), dan endpoint Application API versi 1.11/1.12 harus tersedia.');
    } else if (res.status === 401) {
      msgs.push('HTTP 401 Unauthorized: Application API Key salah, kurang izin, atau sudah dicabut di panel.');
    } else if (res.status === 403) {
      msgs.push('HTTP 403 Forbidden: akun pembuat key tidak memiliki izin Application API yang cukup.');
    } else if (res.status >= 500) {
      msgs.push(`HTTP ${res.status} dari panel Pterodactyl — cek kesehatan panel dan database di sisi server panel.`);
    }
    const err = new Error(msgs.join(' ') || ('HTTP ' + res.status));
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

// Ambil semua halaman dari endpoint ber-paginasi
async function panelAll(relPath) {
  let page = 1;
  const out = [];
  let total = 0;
  while (true) {
    const sep = relPath.includes('?') ? '&' : '?';
    const d = await panel('GET', `${relPath}${sep}per_page=100&page=${page}`);
    out.push(...(d.data || []));
    const pg = d.meta && d.meta.pagination;
    total = pg ? pg.total : out.length;
    if (!pg || page >= pg.total_pages) break;
    page += 1;
    if (page > 100) break;
  }
  return { data: out, total };
}

/* -------- Normalisasi metrik runtime Wings/Client API -------- */
function num(v) { const n = Number(v); return Number.isFinite(n) ? n : 0; }
function resourceShape(raw) {
  raw = raw || {};
  const r = raw.resources || (raw.attributes && raw.attributes.resources) || {};
  const net = r.network || {};
  return {
    state: raw.current_state || raw.state || null,
    cpu_absolute: num(r.cpu_absolute != null ? r.cpu_absolute : raw.cpu_absolute),
    memory_bytes: num(r.memory_bytes != null ? r.memory_bytes : raw.memory_bytes),
    disk_bytes: num(r.disk_bytes != null ? r.disk_bytes : raw.disk_bytes),
    inbound_bytes: num(net.inbound_bytes != null ? net.inbound_bytes : (r.inbound_bytes != null ? r.inbound_bytes : raw.inbound_bytes)),
    outbound_bytes: num(net.outbound_bytes != null ? net.outbound_bytes : (r.outbound_bytes != null ? r.outbound_bytes : raw.outbound_bytes)),
    uptime_ms: num(r.uptime_ms != null ? r.uptime_ms : raw.uptime_ms),
    limits: r.limits || raw.limits || {}
  };
}

/* -------- Klien Pterodactyl Client API (kontrol daya server) -------- */
async function clientApi(method, relPath, body) {
  if (!config.clientKey) {
    const e = new Error('Client API Key belum diatur di Pengaturan (opsional) untuk kontrol nyala/mati server.');
    e.status = 428;
    throw e;
  }
  const base = config.panelUrl.replace(/\/+$/, '') + '/api/client';
  const res = await fetch(base + relPath, {
    method,
    headers: {
      'Authorization': 'Bearer ' + config.clientKey,
      'Accept': 'application/json',
      'Content-Type': 'application/json'
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (_) { data = {}; }
  if (!res.ok) {
    const msgs = data.errors ? Object.values(data.errors).flat().map(String) : [];
    if (res.status === 401) msgs.push('Client API Key salah, kedaluwarsa, atau dicabut. Buat baru di panel: menu akun kanan atas → API Credentials.');
    if (res.status === 403) msgs.push('Akun pemegang Client API Key bukan pemilik server tersebut, sehingga daya server tidak dapat dikontrol dari sini.');
    const err = new Error(msgs.join(' ') || ('HTTP ' + res.status));
    err.status = res.status;
    throw err;
  }
  return data;
}

/* ---------------- Util HTTP ---------------- */

function sendJson(res, status, obj) {
  const buf = Buffer.from(JSON.stringify(obj));
  securityHeaders(res);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(buf);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 2_000_000) {
        reject(new Error('Payload terlalu besar'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch (_) {
        reject(new Error('JSON tidak valid'));
      }
    });
    req.on('error', reject);
  });
}

function parseCookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach((kv) => {
    const i = kv.indexOf('=');
    if (i > -1) out[kv.slice(0, i).trim()] = decodeURIComponent(kv.slice(i + 1).trim());
  });
  return out;
}

function authed(req) {
  if (!config.accessPasswordHash) return true;
  const t = parseCookies(req).pwt;
  return t && tokens.has(t);
}

/* ---------------- Keamanan header & proteksi tulis ---------------- */
// Catatan jujur: kode frontend di browser tetap dapat dibuka di tab sumber;
// yang diamankan adalah kunci API (hanya di backend), sesi password,
// permintaan tulis lintas situs (CSRF/Origin), dan jalur HTTPS saat produksi.
function securityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data:",
    "connect-src 'self' wss: ws:",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'"
  ].join('; '));
}

function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // curl / server-side / non-browser request
  try {
    const o = new URL(origin);
    return o.host === req.headers.host;
  } catch (_) { return false; }
}

// Pembatasan percobaan login (mencegah percobaan password otomatis)
const loginAttempts = new Map();
function loginBlocked(ip) {
  const a = loginAttempts.get(ip);
  if (!a) return false;
  if (a.lockedUntil && Date.now() < a.lockedUntil) return true;
  return false;
}
function recordLoginFail(ip) {
  const a = loginAttempts.get(ip) || { count: 0, lockedUntil: 0 };
  a.count += 1;
  if (a.count >= 8) { a.lockedUntil = Date.now() + 5 * 60 * 1000; a.count = 0; }
  loginAttempts.set(ip, a);
}
function recordLoginOk(ip) { loginAttempts.delete(ip); }

/* ---------------- Chat internal (JSON lokal) ---------------- */
const CHAT_FILE = path.join(ROOT, 'data', 'chat.json');
const chatTimers = new Map(); // anti spam per IP
function loadChat() {
  try { return JSON.parse(fs.readFileSync(CHAT_FILE, 'utf8')); }
  catch (_) { return []; }
}
function saveChat(list) {
  fs.mkdirSync(path.dirname(CHAT_FILE), { recursive: true });
  fs.writeFileSync(CHAT_FILE, JSON.stringify(list.slice(-200), null, 2));
}
function clientIp(req) {
  const xf = (req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xf || req.socket.remoteAddress || 'local';
}

/* ---------------- Mapping data Pterodactyl ---------------- */

function flatServer(s) {
  const a = s.attributes || s;
  const rel = a.relationships || {};
  const u = rel.user && rel.user.attributes;
  const n = rel.node && rel.node.attributes;
  const e = rel.egg && rel.egg.attributes;
  return {
    id: a.id,
    uuid: a.uuid,
    name: a.name,
    suspended: !!a.suspended,
    owner: u ? `${u.username} (${u.email})` : (a.owner || '-'),
    userId: u ? u.id : null,
    node: n ? n.name : '-',
    egg: e ? e.name : '-',
    memory: a.limits && a.limits.memory,
    swap: a.limits && a.limits.swap,
    disk: a.limits && a.limits.disk,
    cpu: a.limits && a.limits.cpu,
    databases: a.feature_limits && a.feature_limits.databases,
    backups: a.feature_limits && a.feature_limits.backups,
    allocations: a.feature_limits && a.feature_limits.allocations
  };
}

/* ---------------- Rute API ---------------- */

const routes = [];
function route(method, pattern, handler) {
  routes.push({ method, pattern, handler });
}

// GET /api/health — pengecekan cepat backend hidup
route('GET', '/api/health', async (req, res) => {
  sendJson(res, 200, { ok: true, configured: !!(config.panelUrl && config.apiKey), panelUrl: config.panelUrl || '' });
});

// GET /api/config — status konfigurasi (tanpa membocorkan key)
route('GET', '/api/config', async (req, res) => {
  sendJson(res, 200, {
    configured: !!(config.panelUrl && config.apiKey),
    panelUrl: config.panelUrl || '',
    keyHint: config.apiKey ? 'ptla…' + config.apiKey.slice(-4) : '',
    clientKeySet: !!config.clientKey,
    clientHint: config.clientKey ? 'ptlc…' + config.clientKey.slice(-4) : '',
    protected: !!config.accessPasswordHash,
    maintenance: !!config.maintenance,
    maintenanceMsg: config.maintenanceMsg || '',
    ui: config.ui || { theme: 'paper', wallpaper: 'plain', image: '' },
    telegram: {
      configured: !!(config.telegram && config.telegram.botToken && config.telegram.channelId && config.telegram.groupId),
      botSet: !!(config.telegram && config.telegram.botToken),
      channelId: (config.telegram && config.telegram.channelId) || '',
      groupId: (config.telegram && config.telegram.groupId) || '',
      ownerChatId: (config.telegram && config.telegram.ownerChatId) || '',
      notify: config.telegram ? config.telegram.notify !== false : true
    }
  });
});

route('POST', '/api/login', async (req, res, body) => {
  if (!config.accessPasswordHash) return sendJson(res, 200, { ok: true, protected: false });
  const ip = clientIp(req);
  if (loginBlocked(ip)) {
    logAction('login_blocked', `IP ${ip} diblokir sementara`);
    return sendJson(res, 429, { error: 'Terlalu banyak percobaan gagal. Coba lagi setelah 5 menit.' });
  }
  if (hashPw(body.password || '') !== config.accessPasswordHash) {
    recordLoginFail(ip);
    return sendJson(res, 401, { error: 'Password salah.' });
  }
  recordLoginOk(ip);
  const t = crypto.randomBytes(24).toString('hex');
  tokens.add(t);
  res.setHeader('Set-Cookie', `pwt=${t}; HttpOnly; Path=/; SameSite=Lax`);
  logAction('login_ok', `IP ${ip}`);
  sendJson(res, 200, { ok: true });
});

route('POST', '/api/logout', async (req, res) => {
  const t = parseCookies(req).pwt;
  if (t) tokens.delete(t);
  res.setHeader('Set-Cookie', 'pwt=; HttpOnly; Path=/; Max-Age=0');
  sendJson(res, 200, { ok: true });
});

// POST /api/reset — kosongkan konfigurasi (kembali ke mode pratinjau)
route('POST', '/api/reset', async (req, res) => {
  config.panelUrl = '';
  config.apiKey = '';
  config.clientKey = '';
  config.accessPasswordHash = '';
  config.maintenance = false;
  config.maintenanceMsg = '';
  tokens.clear();
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
  res.setHeader('Set-Cookie', 'pwt=; HttpOnly; Path=/; Max-Age=0');
  sendJson(res, 200, { ok: true });
});

route('GET', '/api/me', async (req, res) => {
  sendJson(res, 200, { authed: authed(req), protected: !!config.accessPasswordHash });
});

// POST /api/config — simpan & uji koneksi ke panel
route('POST', '/api/config', async (req, res, body) => {
  const panelUrl = String(body.panelUrl || '').trim();
  const apiKey = String(body.apiKey || '').trim();
  const clientKey = String(body.clientKey || '').trim();
  const newPw = String(body.accessPassword || '');
  const keepPw = body.keepPassword !== false;

  if (!panelUrl) {
    return sendJson(res, 400, { error: 'URL Panel wajib diisi.' });
  }
  if (!apiKey && !config.apiKey) {
    return sendJson(res, 400, { error: 'API Key wajib diisi (kosongkan hanya jika mengganti password dan key lama sudah tersimpan).' });
  }
  const old = { panelUrl: config.panelUrl, apiKey: config.apiKey, clientKey: config.clientKey };
  config.panelUrl = panelUrl;
  config.apiKey = apiKey || config.apiKey;
  config.clientKey = clientKey || config.clientKey;
  try {
    const nodes = await panelAll('/nodes');
    if (newPw) config.accessPasswordHash = hashPw(newPw);
    else if (!keepPw) config.accessPasswordHash = '';
    saveConfig();
    logAction('settings_save', `panel=${panelUrl} node=${nodes.total}`);
    sendJson(res, 200, { ok: true, nodeCount: nodes.total });
  } catch (e) {
    config.panelUrl = old.panelUrl;
    config.apiKey = old.apiKey;
    config.clientKey = old.clientKey;
    sendJson(res, 422, { error: 'Koneksi gagal: ' + e.message });
  }
});

route('GET', '/api/stats', async (req, res) => {
  const [users, nests, nodes, servers] = await Promise.all([
    panelAll('/users'),
    panelAll('/nests'),
    panelAll('/nodes'),
    panelAll('/servers?include=user,node,egg')
  ]);
  let allocTotal = 0, allocUsed = 0;
  await Promise.all(nodes.data.map(async (n) => {
    const a = await panelAll(`/nodes/${n.attributes.id}/allocations`);
    allocTotal += a.total;
    allocUsed += a.data.filter((x) => x.attributes && x.attributes.assigned).length;
  }));
  sendJson(res, 200, {
    users: users.total,
    nests: nests.total,
    nodes: nodes.total,
    servers: servers.total,
    allocTotal,
    allocUsed
  });
});

route('GET', '/api/users', async (req, res) => {
  const { data } = await panelAll('/users');
  sendJson(res, 200, {
    data: data.map((u) => {
      const a = u.attributes;
      return { id: a.id, username: a.username, email: a.email, firstName: a.first_name, lastName: a.last_name, admin: a.root_admin };
    })
  });
});

route('GET', '/api/nests', async (req, res) => {
  const { data } = await panelAll('/nests');
  sendJson(res, 200, {
    data: data.map((n) => ({ id: n.attributes.id, name: n.attributes.name, description: n.attributes.description || '' }))
  });
});

route('GET', '/api/eggs/:nestId', async (req, res, body, params) => {
  const { data } = await panelAll(`/nests/${params.nestId}/eggs?include=variables`);
  sendJson(res, 200, {
    data: data.map((e) => {
      const a = e.attributes;
      const vars = ((a.relationships && a.relationships.variables && a.relationships.variables.data) || [])
        .map((v) => v.attributes);
      return {
        id: a.id,
        name: a.name,
        description: a.description || '',
        startup: a.startup,
        dockerImages: a.docker_images || {},
        variables: vars.map((v) => ({
          name: v.name,
          envAttribute: v.env_attribute,
          description: v.description || '',
          defaultValue: v.default_value,
          rules: v.rules || '',
          fieldType: v.field_type || 'text',
          options: v.options || {}
        }))
      };
    })
  });
});

route('GET', '/api/nodes', async (req, res) => {
  const { data } = await panelAll('/nodes');
  const nodes = await Promise.all(data.map(async (n) => {
    const a = n.attributes;
    let allocTotal = 0, allocUsed = 0;
    try {
      const al = await panelAll(`/nodes/${a.id}/allocations`);
      allocTotal = al.total;
      allocUsed = al.data.filter((x) => x.attributes && x.attributes.assigned).length;
    } catch (_) {}
    return {
      id: a.id,
      name: a.name,
      fqdn: a.fqdn,
      scheme: a.scheme,
      memory: a.memory,
      disk: a.disk,
      uploadSize: a.upload_size,
      allocTotal,
      allocUsed
    };
  }));
  sendJson(res, 200, { data: nodes });
});

route('GET', '/api/nodes/:id/allocations', async (req, res, body, params) => {
  const { data } = await panelAll(`/nodes/${params.id}/allocations`);
  sendJson(res, 200, {
    data: data.map((a) => ({
      id: a.attributes.id,
      ip: a.attributes.ip,
      port: a.attributes.port,
      assigned: !!a.attributes.assigned
    }))
  });
});

route('GET', '/api/servers', async (req, res) => {
  const { data } = await panelAll('/servers?include=user,node,egg');
  sendJson(res, 200, { data: data.map(flatServer) });
});

route('POST', '/api/users', async (req, res, body) => {
  const payload = {
    email: body.email,
    username: body.username,
    first_name: body.firstName || body.username,
    last_name: body.lastName || body.username
  };
  const d = await panel('POST', '/users', payload);
  logAction('user_create', `user #${d.data.attributes.id} ${d.data.attributes.username}`);
  sendJson(res, 201, { id: d.data.attributes.id, username: d.data.attributes.username, email: d.data.attributes.email });
});

route('POST', '/api/servers', async (req, res, body) => {
  await requireTelegramGate(body);
  let userId;
  if (body.mode === 'new') {
    const nu = await panel('POST', '/users', {
      email: body.newUser.email,
      username: body.newUser.username,
      first_name: body.newUser.firstName || body.newUser.username,
      last_name: body.newUser.lastName || body.newUser.username
    });
    userId = nu.data.attributes.id;
  } else {
    userId = Number(body.user);
  }

  const payload = {
    name: body.name,
    user: userId,
    egg: Number(body.egg),
    nest: Number(body.nest),
    docker_image: body.dockerImage,
    startup: body.startup,
    environment: body.environment || {},
    limits: {
      memory: Number(body.limits && body.limits.memory) || 0,
      swap: Number(body.limits && body.limits.swap) || 0,
      disk: Number(body.limits && body.limits.disk) || 0,
      io: Number(body.limits && body.limits.io) || 500,
      cpu: Number(body.limits && body.limits.cpu) || 0
    },
    feature_limits: {
      databases: Number(body.featureLimits && body.featureLimits.databases) || 0,
      backups: Number(body.featureLimits && body.featureLimits.backups) || 0,
      allocations: Number(body.featureLimits && body.featureLimits.allocations) || 1
    },
    allocation: { default: Number(body.allocation) }
  };
  const d = await panel('POST', '/servers', payload);
  logAction('server_create', `server #${d.data.attributes.id} ${d.data.attributes.name}`);
  sendJson(res, 201, {
    id: d.data.attributes.id,
    uuid: d.data.attributes.uuid,
    name: d.data.attributes.name
  });
});

route('POST', '/api/servers/:id/suspend', async (req, res, body, params) => {
  await panel('POST', `/servers/${params.id}/suspend`);
  logAction('server_suspend', `server #${params.id} ditangguhkan`);
  sendJson(res, 200, { ok: true });
});

route('POST', '/api/servers/:id/unsuspend', async (req, res, body, params) => {
  await panel('POST', `/servers/${params.id}/unsuspend`);
  logAction('server_unsuspend', `server #${params.id} dipulihkan`);
  sendJson(res, 200, { ok: true });
});

route('DELETE', '/api/servers/:id', async (req, res, body, params) => {
  await panel('DELETE', `/servers/${params.id}`);
  logAction('server_delete', `server #${params.id}`);
  sendJson(res, 200, { ok: true });
});

/* -------- Client API: status proses & daya server -------- */
route('GET', '/api/client/servers', async (req, res) => {
  const d = await clientApi('GET', '/servers');
  sendJson(res, 200, {
    data: (d.data || []).map((s) => {
      const a = s.attributes;
      return {
        uuid: a.uuid,
        name: a.name,
        state: a.state,
        limits: a.limits || {},
        usage: resourceShape(a.resources || a.usage || {})
      };
    })
  });
});

route('GET', '/api/client/servers/:uuid/resources', async (req, res, body, params) => {
  const d = await clientApi('GET', `/servers/${params.uuid}/resources`);
  sendJson(res, 200, { data: resourceShape(d.attributes || d.data || d) });
});

route('POST', '/api/client/servers/:uuid/power', async (req, res, body, params) => {
  const signal = ['start', 'restart', 'stop', 'kill'].includes(body.signal) ? body.signal : 'start';
  await clientApi('POST', `/servers/${params.uuid}/power`, { signal });
  logAction('power', `server ${params.uuid} → ${signal}`);
  sendJson(res, 200, { ok: true, signal });
});

// Token singkat untuk konsol WebSocket wings (browser membuka langsung ke node;
// kunci Client API tidak pernah dikirim ke browser, hanya token sekali pakai ini).
route('GET', '/api/client/servers/:uuid/console-token', async (req, res, body, params) => {
  const d = await clientApi('GET', `/servers/${params.uuid}/websocket`);
  const a = d.attributes || d.data || {};
  sendJson(res, 200, { token: a.token, socket: a.socket });
});

/* -------- Manajemen pengguna -------- */
route('DELETE', '/api/users/:id', async (req, res, body, params) => {
  await panel('DELETE', `/users/${params.id}`);
  logAction('user_delete', `user #${params.id}`);
  sendJson(res, 200, { ok: true });
});

/* -------- Alokasi IP:Port per node -------- */
route('POST', '/api/nodes/:id/allocations', async (req, res, body, params) => {
  const ports = (Array.isArray(body.ports) ? body.ports : String(body.ports || '').split(','))
    .map((p) => String(p).trim()).filter(Boolean);
  if (!body.ip || !ports.length) {
    return sendJson(res, 400, { error: 'IP dan minimal satu port wajib diisi.' });
  }
  const d = await panel('POST', `/nodes/${params.id}/allocations`, { ip: String(body.ip).trim(), ports });
  const count = Array.isArray(d.data) ? d.data.length : 1;
  logAction('alloc_add', `node #${params.id} ${body.ip} ports=${ports.join(',')}`);
  sendJson(res, 201, { ok: true, count });
});

route('DELETE', '/api/allocations/:id', async (req, res, body, params) => {
  await panel('DELETE', `/allocations/${params.id}`);
  logAction('alloc_delete', `alokasi #${params.id}`);
  sendJson(res, 200, { ok: true });
});

/* -------- Log aktivitas lokal -------- */
route('GET', '/api/logs', async (req, res) => {
  let lines = [];
  try {
    lines = fs.readFileSync(LOG_FILE, 'utf8').trim().split('\n').filter(Boolean).slice(-120).reverse();
  } catch (_) { lines = []; }
  sendJson(res, 200, { data: lines.map((l) => { try { return JSON.parse(l); } catch (_) { return { raw: l }; } }) });
});

route('DELETE', '/api/logs', async (req, res) => {
  try { fs.writeFileSync(LOG_FILE, ''); } catch (_) {}
  sendJson(res, 200, { ok: true });
});

/* -------- Mode perawatan (memblokir seluruh tindakan tulis ke panel) -------- */
route('POST', '/api/maintenance', async (req, res, body) => {
  config.maintenance = !!bodyEnabled(body);
  config.maintenanceMsg = String((body && body.message) || '').slice(0, 200);
  saveConfig();
  logAction('maintenance_toggle', `enabled=${config.maintenance}`);
  sendJson(res, 200, { ok: true, maintenance: config.maintenance, maintenanceMsg: config.maintenanceMsg });
});
function bodyEnabled(b) { return b && (b.enabled === true || b.enabled === 'true' || b.enabled === 1); }

/* -------- Pengaturan tampilan: tema & wallpaper (monokrom, tanpa gambar) -------- */
const THEMES = ['paper', 'ink'];
const WALLS = ['plain', 'lines', 'grid', 'dots'];
route('POST', '/api/ui', async (req, res, body) => {
  const ui = config.ui || { theme: 'paper', wallpaper: 'plain' };
  if (THEMES.includes(body.theme)) ui.theme = body.theme;
  if (WALLS.includes(body.wallpaper)) ui.wallpaper = body.wallpaper;
  config.ui = ui;
  saveConfig();
  logAction('ui_save', `theme=${ui.theme} wallpaper=${ui.wallpaper}`);
  sendJson(res, 200, { ok: true, ui });
});

/* -------- Chat internal tim -------- */
route('GET', '/api/chat', async (req, res) => {
  sendJson(res, 200, { data: loadChat() });
});
route('POST', '/api/chat', async (req, res, body) => {
  const ip = clientIp(req);
  const last = chatTimers.get(ip) || 0;
  if (Date.now() - last < 6000) return sendJson(res, 429, { error: 'Terlalu cepat. Tunggu beberapa detik antar pesan.' });
  const name = String(body.name || 'Operator').trim().slice(0, 24) || 'Operator';
  const message = String(body.message || '').trim().slice(0, 280);
  if (!message) return sendJson(res, 400, { error: 'Pesan kosong.' });
  chatTimers.set(ip, Date.now());
  const list = loadChat();
  list.push({ ts: new Date().toISOString(), name, message });
  saveChat(list);
  sendJson(res, 201, { ok: true, data: list[list.length - 1] });
});

/* -------- Pengguna: ubah data & reset password (Application API PATCH) -------- */
route('PATCH', '/api/users/:id', async (req, res, body, params) => {
  const payload = {};
  if (body.email !== undefined) payload.email = String(body.email).trim();
  if (body.username !== undefined) payload.username = String(body.username).trim();
  if (body.firstName !== undefined) payload.first_name = String(body.firstName).trim();
  if (body.lastName !== undefined) payload.last_name = String(body.lastName).trim();
  if (body.admin !== undefined) payload.root_admin = !!body.admin;
  if (body.password) payload.password = String(body.password);
  const d = await panel('PATCH', `/users/${params.id}`, payload);
  logAction('user_update', `user #${params.id} ${d.data.attributes.username}`);
  sendJson(res, 200, { ok: true });
});

/* -------- Database server (Client API) -------- */
route('GET', '/api/client/servers/:uuid/databases', async (req, res, body, params) => {
  const d = await clientApi('GET', `/servers/${params.uuid}/databases`);
  sendJson(res, 200, { data: (d.data || []).map((db) => {
    const a = db.attributes;
    return {
      id: a.id, name: a.name, username: a.username,
      host: a.relationships && a.relationships.host && a.relationships.host.attributes
        ? `${a.relationships.host.attributes.address}:${a.relationships.host.attributes.port}` : '',
      connections: a.connections || ''
    };
  }) });
});
route('POST', '/api/client/servers/:uuid/databases', async (req, res, body, params) => {
  const d = await clientApi('POST', `/servers/${params.uuid}/databases`, {
    database: String(body.name || '').trim(),
    remote: String(body.remote || '%').trim() || '%'
  });
  const a = d.data.attributes;
  logAction('db_create', `server ${params.uuid} db ${a.name}`);
  sendJson(res, 201, { ok: true, data: { id: a.id, name: a.name, username: a.username, password: a.password, connections: a.connections } });
});
route('DELETE', '/api/client/servers/:uuid/databases/:id', async (req, res, body, params) => {
  await clientApi('DELETE', `/servers/${params.uuid}/databases/${params.id}`);
  logAction('db_delete', `server ${params.uuid} db #${params.id}`);
  sendJson(res, 200, { ok: true });
});

/* -------- Backup server (Client API) -------- */
route('GET', '/api/client/servers/:uuid/backups', async (req, res, body, params) => {
  const d = await clientApi('GET', `/servers/${params.uuid}/backups`);
  sendJson(res, 200, { data: (d.data || []).map((b) => {
    const a = b.attributes;
    return {
      uuid: a.uuid, name: a.name, size: a.size_bytes || 0,
      successful: !!a.is_successful, locked: !!a.is_locked,
      createdAt: a.created_at, completedAt: a.completed_at
    };
  }) });
});
route('POST', '/api/client/servers/:uuid/backups', async (req, res, body, params) => {
  const d = await clientApi('POST', `/servers/${params.uuid}/backups`, {});
  const a = d.data.attributes;
  logAction('backup_create', `server ${params.uuid} backup ${a.name}`);
  sendJson(res, 201, { ok: true, uuid: a.uuid, name: a.name });
});
route('POST', '/api/client/servers/:uuid/backups/:backup/restore', async (req, res, body, params) => {
  await clientApi('POST', `/servers/${params.uuid}/backups/${params.backup}/restore`, {});
  logAction('backup_restore', `server ${params.uuid} ${params.backup}`);
  sendJson(res, 200, { ok: true });
});
route('DELETE', '/api/client/servers/:uuid/backups/:backup', async (req, res, body, params) => {
  await clientApi('DELETE', `/servers/${params.uuid}/backups/${params.backup}`);
  logAction('backup_delete', `server ${params.uuid} ${params.backup}`);
  sendJson(res, 200, { ok: true });
});

/* -------- Telegram konfigurasi, verifikasi join, notifikasi -------- */
route('GET', '/api/telegram', async (req, res) => {
  const t = config.telegram || {};
  sendJson(res, 200, {
    configured: !!(t.botToken && t.channelId && t.groupId),
    botSet: !!t.botToken,
    channelId: t.channelId || '',
    groupId: t.groupId || '',
    ownerChatId: t.ownerChatId || '',
    notify: t.notify !== false
  });
});
route('POST', '/api/telegram/config', async (req, res, body) => {
  config.telegram.botToken = String(body.botToken || '').trim();
  config.telegram.channelId = String(body.channelId || '').trim();
  config.telegram.groupId = String(body.groupId || '').trim();
  config.telegram.ownerChatId = String(body.ownerChatId || '').trim();
  config.telegram.notify = body.notify !== false;
  saveConfig();
  logAction('telegram_config', `channel=${config.telegram.channelId} group=${config.telegram.groupId}`);
  if (body.test && config.telegram.ownerChatId) {
    const r = await tgRequest('sendMessage', { chat_id: config.telegram.ownerChatId, text: 'PutzzPedia: notifikasi Telegram aktif.', disable_web_page_preview: true });
    return sendJson(res, 200, { ok: true, test: r && r.ok });
  }
  sendJson(res, 200, { ok: true });
});
route('POST', '/api/telegram/check', async (req, res, body) => {
  const t = config.telegram || {};
  if (!t.channelId || !t.groupId) return sendJson(res, 400, { error: 'Channel dan grup Telegram belum diatur di Pengaturan.' });
  const id = String(body.tgId || '').trim();
  if (!/^\d{4,15}$/.test(id)) return sendJson(res, 400, { error: 'Masukkan ID numerik Telegram (bukan username @). ID bisa diminta lewat bot seperti @username_to_id_bot.' });
  const channel = await tgMembership(t.channelId, id);
  const group = await tgMembership(t.groupId, id);
  sendJson(res, 200, { joined: channel.member && group.member, channel, group, tgId: id });
});

/* -------- Wallpaper gambar unggahan sendiri (bukan gambar AI) -------- */
const WALL_DIR = path.join(ROOT, 'data');
const WALL_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
route('POST', '/api/ui-image', async (req, res, body) => {
  if (body.clear) {
    if (config.ui.image) { try { fs.unlinkSync(path.join(ROOT, config.ui.image)); } catch (_) {} }
    config.ui.image = '';
    saveConfig();
    return sendJson(res, 200, { ok: true, image: '' });
  }
  const mime = String(body.mime || '');
  const ext = WALL_EXT[mime];
  if (!ext) return sendJson(res, 400, { error: 'Format didukung: PNG, JPG, WebP, GIF.' });
  const data = String(body.data || '').replace(/^data:image\/(png|jpeg|webp|gif);base64,/, '');
  const buf = Buffer.from(data, 'base64');
  if (buf.length > 2_500_000) return sendJson(res, 400, { error: 'Gambar maksimal sekitar 2,5 MB.' });
  fs.mkdirSync(WALL_DIR, { recursive: true });
  const rel = `data/wallpaper.${ext}`;
  fs.writeFileSync(path.join(ROOT, rel), buf);
  config.ui.wallpaper = 'image';
  config.ui.image = `/uploads/wallpaper.${ext}`;
  saveConfig();
  sendJson(res, 200, { ok: true, image: config.ui.image });
});

/* -------- File manager server (Client API) -------- */
function fileUrl(uuid, extra) { return `/servers/${uuid}/files${extra}`; }
route('GET', '/api/files/:uuid/list', async (req, res, body, params) => {
  const dir = new URL(req.url, 'http://localhost').searchParams.get('directory') || '/';
  const d = await clientApi('GET', fileUrl(params.uuid, `/list?directory=${encodeURIComponent(dir)}`));
  sendJson(res, 200, { directory: dir, data: (d.data || []).map((f) => {
    const a = f.attributes;
    return { name: a.name, mode: a.mode, size: a.size, isFile: !!a.is_file, isSymlink: !!a.is_symlink, modified: a.modified_at, mimetype: a.mimetype || '' };
  }) });
});
route('GET', '/api/files/:uuid/contents', async (req, res, body, params) => {
  const file = new URL(req.url, 'http://localhost').searchParams.get('file') || '';
  const text = await clientApi('GET', fileUrl(params.uuid, `/contents?file=${encodeURIComponent(file)}`));
  sendJson(res, 200, { data: typeof text === 'string' ? text : JSON.stringify(text) });
});
route('POST', '/api/files/:uuid/write', async (req, res, body, params) => {
  await clientApi('POST', fileUrl(params.uuid, '/write'), { file: body.file, content: body.content || '' });
  logAction('file_write', `server ${params.uuid} ${body.file}`);
  sendJson(res, 200, { ok: true });
});
route('POST', '/api/files/:uuid/folder', async (req, res, body, params) => {
  await clientApi('POST', fileUrl(params.uuid, '/create-folder'), { root: body.root || '/', name: body.name });
  logAction('file_folder', `server ${params.uuid} ${body.root}${body.name}`);
  sendJson(res, 201, { ok: true });
});
route('POST', '/api/files/:uuid/rename', async (req, res, body, params) => {
  await clientApi('POST', fileUrl(params.uuid, '/rename'), { root: body.root || '/', files: [{ from: body.from, to: body.to }] });
  logAction('file_rename', `server ${params.uuid} ${body.from} -> ${body.to}`);
  sendJson(res, 200, { ok: true });
});
route('POST', '/api/files/:uuid/delete', async (req, res, body, params) => {
  await clientApi('POST', fileUrl(params.uuid, '/delete'), {
    root: body.root || '/',
    files: Array.isArray(body.files) ? body.files : [],
    folders: Array.isArray(body.folders) ? body.folders : []
  });
  logAction('file_delete', `server ${params.uuid} root=${body.root || '/'}`);
  sendJson(res, 200, { ok: true });
});

/* -------- Subuser server (Client API) -------- */
route('GET', '/api/client/servers/:uuid/subusers', async (req, res, body, params) => {
  const d = await clientApi('GET', `/servers/${params.uuid}/subusers`);
  sendJson(res, 200, { data: (d.data || []).map((u) => {
    const a = u.attributes;
    const rel = a.relationships && a.relationships.user && a.relationships.user.attributes;
    return { id: a.id, email: a.email || (rel && rel.email) || '', username: a.username || (rel && rel.username) || '', permissions: a.permissions || [] };
  }) });
});
route('POST', '/api/client/servers/:uuid/subusers', async (req, res, body, params) => {
  const payload = { user_id: Number(body.userId), permissions: body.permissions || [] };
  const d = await clientApi('POST', `/servers/${params.uuid}/subusers`, payload);
  logAction('subuser_add', `server ${params.uuid} user_id=${body.userId}`);
  sendJson(res, 201, { ok: true, id: d.data.attributes.id });
});
route('DELETE', '/api/client/servers/:uuid/subusers/:subId', async (req, res, body, params) => {
  await clientApi('DELETE', `/servers/${params.uuid}/subusers/${params.subId}`);
  logAction('subuser_delete', `server ${params.uuid} subuser #${params.subId}`);
  sendJson(res, 200, { ok: true });
});

/* -------- Jadwal tugas server (Client API) -------- */
route('GET', '/api/client/servers/:uuid/schedules', async (req, res, body, params) => {
  const d = await clientApi('GET', `/servers/${params.uuid}/schedules`);
  sendJson(res, 200, { data: (d.data || []).map((s) => {
    const a = s.attributes, c = a.cron || {};
    return {
      id: a.id, name: a.name, active: !!a.is_active, processing: !!a.is_processing,
      minute: c.minute, hour: c.hour, dayOfMonth: c.day_of_month, month: c.month, dayOfWeek: c.day_of_week,
      lastRun: a.last_run_at, nextRun: a.next_run_at
    };
  }) });
});
route('POST', '/api/client/servers/:uuid/schedules', async (req, res, body, params) => {
  const d = await clientApi('POST', `/servers/${params.uuid}/schedules`, {
    name: body.name,
    is_active: body.active !== false,
    cron: {
      minute: body.minute || '0', hour: body.hour || '*/6',
      day_of_month: body.dayOfMonth || '*', month: body.month || '*', day_of_week: body.dayOfWeek || '*'
    }
  });
  logAction('schedule_create', `server ${params.uuid} ${body.name}`);
  sendJson(res, 201, { ok: true, id: d.data.attributes.id });
});
route('POST', '/api/client/servers/:uuid/schedules/:id/run', async (req, res, body, params) => {
  await clientApi('POST', `/servers/${params.uuid}/schedules/${params.id}/run`);
  logAction('schedule_run', `server ${params.uuid} schedule #${params.id}`);
  sendJson(res, 200, { ok: true });
});
route('DELETE', '/api/client/servers/:uuid/schedules/:id', async (req, res, body, params) => {
  await clientApi('DELETE', `/servers/${params.uuid}/schedules/${params.id}`);
  logAction('schedule_delete', `server ${params.uuid} schedule #${params.id}`);
  sendJson(res, 200, { ok: true });
});

/* -------- Riwayat statistik lokal -------- */
route('GET', '/api/history', async (req, res) => {
  let lines = [];
  try { lines = fs.readFileSync(HIST_FILE, 'utf8').trim().split('\n').filter(Boolean).slice(-500); } catch (_) {}
  sendJson(res, 200, { data: lines.map((l) => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean) });
});

/* ---------------- Dispatcher ---------------- */

function matchRoute(method, pathname) {
  for (const r of routes) {
    if (r.method !== method) continue;
    const patternParts = r.pattern.split('/').filter(Boolean);
    const pathParts = pathname.split('/').filter(Boolean);
    if (patternParts.length !== pathParts.length) continue;
    const params = {};
    let ok = true;
    for (let i = 0; i < patternParts.length; i++) {
      if (patternParts[i].startsWith(':')) {
        params[patternParts[i].slice(1)] = decodeURIComponent(pathParts[i]);
      } else if (patternParts[i] !== pathParts[i]) {
        ok = false;
        break;
      }
    }
    if (ok) return { handler: r.handler, params };
  }
  return null;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;

  // File statis: halaman utama
  if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
    try {
      const html = fs.readFileSync(INDEX_HTML);
      securityHeaders(res);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
    } catch (e) {
      sendJson(res, 500, { error: 'index.html tidak ditemukan di folder public/' });
    }
    return;
  }

  if (req.method === 'GET' && pathname.startsWith('/uploads/')) {
    const safe = path.normalize(path.join(WALL_DIR, pathname.replace('/uploads/', '')));
    if (!safe.startsWith(WALL_DIR)) return sendJson(res, 403, { error: 'Akses berkas ditolak.' });
    try {
      const buf = fs.readFileSync(safe);
      const types = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
      securityHeaders(res);
      res.writeHead(200, { 'Content-Type': types[path.extname(safe).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'public, max-age=300' });
      res.end(buf);
    } catch (_) { sendJson(res, 404, { error: 'Gambar tidak ditemukan.' }); }
    return;
  }

  if (!pathname.startsWith('/api/')) {
    sendJson(res, 404, { error: 'Not found' });
    return;
  }

  // Proteksi akses halaman API (kecuali login/config awal)
  const openRoutes = ['/api/login', '/api/config', '/api/me', '/api/health', '/api/reset'];
  if (!openRoutes.includes(pathname) && !authed(req)) {
    return sendJson(res, 401, { error: 'Tidak berwenang. Silakan login.' });
  }

  const match = matchRoute(req.method, pathname);
  if (!match) return sendJson(res, 404, { error: 'Rute tidak ditemukan: ' + req.method + ' ' + pathname });

  let body = {};
  if (req.method !== 'GET' && req.method !== 'DELETE') {
    try { body = await readBody(req); }
    catch (e) { return sendJson(res, 400, { error: e.message }); }
  }

  // Proteksi lintas situs: tolak mutasi dari Origin berbeda.
  if (req.method !== 'GET' && !originAllowed(req)) {
    logAction('blocked_origin', `${req.method} ${pathname} origin=${req.headers.origin || '-'}`);
    return sendJson(res, 403, { error: 'Permintaan ditolak: asal situs tidak cocok (proteksi lintas situs / CSRF).' });
  }

  // Mode perawatan: semua operasi tulis/hapus ke panel diblokir kecuali rute kontrol admin.
  const WRITE_WHITELIST = ['/api/maintenance', '/api/ui', '/api/config', '/api/reset', '/api/logout', '/api/login'];
  if (config.maintenance && req.method !== 'GET' && !WRITE_WHITELIST.includes(pathname)) {
    return sendJson(res, 503, { error: config.maintenanceMsg || 'Mode perawatan aktif: tindakan tulis dan hapus sementara dinonaktifkan.' });
  }

  try {
    await match.handler(req, res, body, match.params);
  } catch (e) {
    sendJson(res, e.status || 500, { error: e.message || 'Kesalahan internal server.' });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Pterodactyl Web Panel berjalan di http://localhost:${PORT}`);
  console.log(config.panelUrl ? `Tersambung ke panel: ${config.panelUrl}` : 'Belum ada konfigurasi panel — buka halaman Settings.');
});
