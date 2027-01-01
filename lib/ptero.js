const { settings } = require('./config');

class PteroError extends Error {
  constructor(message, status = 500) {
    super(message);
    this.name = 'PteroError';
    this.status = status;
  }
}

function cleanUrl(url) {
  return String(url || '').replace(/\/+$/, '');
}

function authHeaders() {
  if (!settings.appKey) {
    throw new PteroError('PTERO_APP_KEY belum diisi', 500);
  }

  return {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    Authorization: `Bearer ${settings.appKey}`
  };
}

async function pteroRequest(endpoint, options = {}) {
  const base = cleanUrl(settings.panelUrl);
  if (!base) throw new PteroError('PTERO_URL belum diisi', 500);

  const url = `${base}${endpoint}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000);

  try {
    const response = await fetch(url, {
      ...options,
      headers: {
        ...authHeaders(),
        ...(options.headers || {})
      },
      signal: controller.signal
    });

    const text = await response.text();
    let json = null;

    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }

    if (!response.ok) {
      const detail =
        json?.errors?.map?.((e) => e.detail).join(', ') ||
        json?.message ||
        `HTTP ${response.status}`;

      throw new PteroError(detail, response.status || 502);
    }

    return json;
  } catch (error) {
    if (error instanceof PteroError) throw error;

    if (error.name === 'AbortError') {
      throw new PteroError('Ptero timeout', 504);
    }

    throw new PteroError(error.message || 'Gagal terhubung ke Ptero', 502);
  } finally {
    clearTimeout(timeout);
  }
}

function extractAttributes(data) {
  if (!data) return {};
  if (data.attributes) return data.attributes;
  return data;
}

async function getUsers() {
  const result = await pteroRequest('/api/application/users');
  return (result.data || []).map(extractAttributes);
}

async function createPteroUser(payload) {
  const result = await pteroRequest('/api/application/users', {
    method: 'POST',
    body: JSON.stringify(payload)
  });

  return result;
}

async function getNodes() {
  const result = await pteroRequest('/api/application/nodes');
  return (result.data || []).map(extractAttributes);
}

async function getEggs() {
  const result = await pteroRequest('/api/application/nests');
  return result;
}

async function getServers() {
  const result = await pteroRequest('/api/application/servers');
  return (result.data || []).map(extractAttributes);
}

async function createPteroServer(payload) {
  const body = {
    name: payload.name,
    user: payload.user,
    egg: payload.egg,
    docker_image: payload.dockerImage,
    startup: payload.startup,
    environment: payload.environment || {},
    limits: {
      memory: Number(payload.ram),
      cpu: Number(payload.cpu),
      disk: Number(payload.disk)
    },
    feature_limits: {
      databases: 4,
      allocations: 1,
      backups: 4
    }
  };

  if (payload.nodeId) {
    body.node_id = Number(payload.nodeId);
  }

  if (payload.nestId) {
    body.nest_id = Number(payload.nestId);
  }

  const result = await pteroRequest('/api/application/servers', {
    method: 'POST',
    body: JSON.stringify(body)
  });

  return result;
}

module.exports = {
  PteroError,
  pteroRequest,
  extractAttributes,
  getUsers,
  createPteroUser,
  getNodes,
  getEggs,
  getServers,
  createPteroServer
};
