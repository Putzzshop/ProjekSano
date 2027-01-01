const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.RENDER
  ? path.join('/tmp', 'putzzpedia')
  : path.join(process.cwd(), '.tmp', 'putzzpedia');

const FILE = path.join(DATA_DIR, 'data.json');

const DEFAULT_PLANS = [
  {
    id: '1gb',
    name: '1 GB',
    ram: 1024,
    cpu: 100,
    disk: 5120,
    enabled: true
  },
  {
    id: '2gb',
    name: '2 GB',
    ram: 2048,
    cpu: 200,
    disk: 10240,
    enabled: true
  },
  {
    id: '4gb',
    name: '4 GB',
    ram: 4096,
    cpu: 400,
    disk: 20480,
    enabled: true
  }
];

const DEFAULT_DATA = {
  users: {},
  plans: DEFAULT_PLANS,
  panels: [],
  settings: {
    notice: '',
    maintenance: false,
    maintenance_text: 'Sedang perbaikan'
  },
  logs: [],
  counters: {
    panel: 1
  }
};

class Store {
  constructor() {
    this.data = null;
    this._ensure();
    this._load();
  }

  _ensure() {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
  }

  _load() {
    try {
      if (fs.existsSync(FILE)) {
        const raw = fs.readFileSync(FILE, 'utf8');
        this.data = JSON.parse(raw);
      } else {
        this.data = structuredClone(DEFAULT_DATA);
        this._save();
      }
    } catch (error) {
      console.error('Gagal memuat data, memakai default:', error.message);
      this.data = structuredClone(DEFAULT_DATA);
    }

    this.data.users = this.data.users || {};
    this.data.plans = this.data.plans || DEFAULT_PLANS;
    this.data.panels = this.data.panels || [];
    this.data.settings = this.data.settings || {};
    this.data.logs = this.data.logs || [];
    this.data.counters = this.data.counters || { panel: 1 };
  }

  _save() {
    const temp = `${FILE}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(this.data, null, 2));
    fs.renameSync(temp, FILE);
  }

  upsertUser(tgId, info = {}) {
    const id = Number(tgId);
    const now = new Date().toISOString();

    if (!this.data.users[id]) {
      this.data.users[id] = {
        tg_id: id,
        username: info.username || null,
        first_name: info.first_name || null,
        banned: false,
        created_at: now
      };
    }

    const user = this.data.users[id];
    user.username = info.username ?? user.username;
    user.first_name = info.first_name ?? user.first_name;
    user.last_seen = now;

    this._save();
    return user;
  }

  getUser(tgId) {
    return this.data.users[Number(tgId)] || null;
  }

  setUserPtero(tgId, data = {}) {
    const user = this.getUser(tgId);
    if (!user) return null;

    Object.assign(user, data);
    this._save();
    return user;
  }

  setUserBanned(tgId, banned = true) {
    const user = this.getUser(tgId);
    if (!user) return null;

    user.banned = Boolean(banned);
    this._save();
    return user;
  }

  allUsers() {
    return Object.values(this.data.users);
  }

  getPlans(onlyEnabled = false) {
    const plans = Array.isArray(this.data.plans) ? this.data.plans : [];
    return onlyEnabled ? plans.filter((p) => p.enabled) : plans;
  }

  getPlan(planId) {
    return this.data.plans.find((p) => p.id === planId) || null;
  }

  addPanel(panel = {}) {
    const id = this.data.counters.panel++;
    const now = new Date().toISOString();

    const record = {
      id,
      tg_id: panel.tg_id,
      user_id: panel.user_id || null,
      server_id: panel.server_id || null,
      uuid: panel.uuid || null,
      name: panel.name || 'server',
      plan_id: panel.plan_id || null,
      status: panel.status || 'active',
      created_at: now
    };

    this.data.panels.push(record);
    this._save();
    return record;
  }

  getPanel(id) {
    return this.data.panels.find((p) => p.id === Number(id)) || null;
  }

  userPanels(tgId) {
    return this.data.panels.filter((p) => Number(p.tg_id) === Number(tgId));
  }

  countUserPanels(tgId) {
    return this.userPanels(tgId).length;
  }

  allPanels() {
    return this.data.panels;
  }

  getSetting(key, fallback = null) {
    const value = this.data.settings[key];
    return value === undefined ? fallback : value;
  }

  setSetting(key, value) {
    this.data.settings[key] = value;
    this._save();
    return value;
  }

  addLog(message, extra = {}) {
    const record = {
      time: new Date().toISOString(),
      message,
      ...extra
    };

    this.data.logs.push(record);
    if (this.data.logs.length > 500) {
      this.data.logs = this.data.logs.slice(-500);
    }

    this._save();
    return record;
  }
}

let instance = null;

function getStore() {
  if (!instance) {
    instance = new Store();
  }
  return instance;
}

module.exports = { Store, getStore };
