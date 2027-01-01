const http = require('http');
const fs = require('fs');
const path = require('path');

const { settings } = require('./lib/config');
const { getStore } = require('./lib/store');
const { validateInitData } = require('./lib/utils');
const { createServer, ServiceError } = require('./lib/service');

const ROOT = __dirname;
const INDEX_FILE = path.join(ROOT, 'index.html');

let dbInstance = null;

function db() {
  if (!dbInstance) {
    dbInstance = getStore();
  }
  return dbInstance;
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,X-Telegram-Init-Data'
  });
  res.end(JSON.stringify(data));
}

function sendHtml(res) {
  fs.readFile(INDEX_FILE, (err, content) => {
    if (err) {
      sendJson(res, 500, {
        ok: false,
        error: 'index.html tidak ditemukan'
      });
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Access-Control-Allow-Origin': '*'
    });
    res.end(content);
  });
}

async function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;

    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1_000_000) {
        reject(new Error('Body terlalu besar'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('JSON tidak valid'));
      }
    });

    req.on('error', reject);
  });
}

function getPath(req) {
  try {
    const url = new URL(req.url, 'https://example.com');
    return url.pathname;
  } catch {
    return req.url || '/';
  }
}

async function authenticate(req) {
  const initData = req.headers['x-telegram-init-data'];
  if (!initData) {
    throw new ServiceError('Init data tidak ditemukan', 401);
  }

  const result = validateInitData(initData, 86400);
  const telegram = result.user;

  const user = db().upsertUser(telegram.id, {
    username: telegram.username || null,
    first_name: telegram.first_name || null
  });

  return { user, telegram };
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type,X-Telegram-Init-Data'
    });
    res.end();
    return;
  }

  const pathname = getPath(req);

  try {
    if (req.method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, {
        ok: true,
        service: 'PutzzPedia',
        time: new Date().toISOString()
      });
    }

    if (req.method === 'GET' && pathname === '/api/config') {
      return sendJson(res, 200, {
        ok: true,
        botName: settings.botName,
        panelName: settings.panelName,
        webappUrl: settings.webappUrl,
        notice: db().getSetting('notice', ''),
        maintenance: Boolean(db().getSetting('maintenance', false)),
        maintenanceText: db().getSetting('maintenance_text', 'Sedang perbaikan')
      });
    }

    if (req.method === 'POST' && pathname === '/api/auth') {
      const auth = await authenticate(req);
      return sendJson(res, 200, { ok: true, user: auth.user });
    }

    if (req.method === 'GET' && pathname === '/api/plans') {
      const plans = db().getPlans(true);
      return sendJson(res, 200, { ok: true, plans });
    }

    const protectedRoutes = ['/api/me', '/api/panels', '/api/create'];

    if (protectedRoutes.includes(pathname)) {
      const auth = await authenticate(req);

      if (req.method === 'GET' && pathname === '/api/me') {
        return sendJson(res, 200, { ok: true, user: auth.user });
      }

      if (req.method === 'GET' && pathname === '/api/panels') {
        const panels = db().userPanels(auth.user.tg_id);
        return sendJson(res, 200, { ok: true, panels });
      }

      if (req.method === 'POST' && pathname === '/api/create') {
        const body = await readBody(req);
        const result = await createServer({
          db: db(),
          user: auth.user,
          planId: body.planId || body.plan_id,
          serverName: body.name
        });
        return sendJson(res, 201, result);
      }
    }

    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      return sendHtml(res);
    }

    return sendJson(res, 404, {
      ok: false,
      error: 'Endpoint tidak ditemukan'
    });
  } catch (error) {
    const status = error.status || 500;

    if (status >= 500) {
      console.error('SERVER ERROR:', error);
    } else {
      console.warn('REQUEST ERROR:', error.message);
    }

    return sendJson(res, status, {
      ok: false,
      error: error.message || 'Terjadi kesalahan server'
    });
  }
});

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

server.listen(PORT, HOST, () => {
  console.log(`PutzzPedia berjalan di http://${HOST}:${PORT}`);
});
