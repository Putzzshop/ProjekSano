require('dotenv').config();

const _s = (key, fallback = '') => {
  const value = process.env[key];
  return value === undefined || value === null ? fallback : String(value);
};

const _i = (key, fallback = 0) => {
  const value = Number(process.env[key]);
  return Number.isFinite(value) ? value : fallback;
};

const _b = (key, fallback = false) => {
  const value = process.env[key];
  if (value === undefined || value === null) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
};

const _json = (key, fallback) => {
  const raw = process.env[key];
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
};

const ADMIN_IDS = (process.env.ADMIN_IDS || '')
  .split(',')
  .map((x) => Number(x.trim()))
  .filter((x) => Number.isInteger(x) && x > 0);

const settings = {
  botToken: _s('BOT_TOKEN'),
  botName: _s('BOT_NAME', 'PutzzPedia'),
  adminIds: ADMIN_IDS,
  logChannel: _s('LOG_CHANNEL'),
  webappUrl: _s('WEBAPP_URL'),
  panelUrl: _s('PTERO_URL').replace(/\/+$/, ''),
  appKey: _s('PTERO_APP_KEY'),
  panelName: _s('PANEL_NAME', 'PutzzPedia'),
  emailDomain: _s('PTERO_EMAIL_DOMAIN', 'putzzpedia.app'),
  eggId: _i('PTERO_EGG_ID'),
  nestId: _i('PTERO_NEST_ID'),
  nodeId: _i('PTERO_NODE_ID'),
  dockerImage: _s('PTERO_DOCKER_IMAGE'),
  startup: _s('PTERO_STARTUP'),
  environment: _json('PTERO_ENV', {}),
  panelDays: _i('PANEL_DAYS', 30),
  maxPanelPerUser: _i('MAX_PANEL_PER_USER', 1),
  forceJoin: _b('FORCE_JOIN', false),
  enableClientStats: _b('ENABLE_CLIENT_STATS', true),
  autoDeleteExpired: _b('AUTO_DELETE_EXPIRED', false)
};

function isAdmin(id) {
  return settings.adminIds.includes(Number(id));
}

module.exports = { settings, isAdmin };
