const crypto = require('crypto');

function validateInitData(initData, maxAge = 86400) {
  if (!initData || typeof initData !== 'string') {
    throw new Error('Init data kosong');
  }

  const params = new URLSearchParams(initData);
  const hash = params.get('hash');

  if (!hash) {
    throw new Error('Hash tidak ditemukan');
  }

  params.delete('hash');

  const pairs = [];
  for (const [key, value] of params.entries()) {
    pairs.push(`${key}=${value}`);
  }

  pairs.sort();
  const dataCheckString = pairs.join('\n');

  const secretKey = crypto
    .createHmac('sha256', 'WebAppData')
    .update(process.env.BOT_TOKEN || '')
    .digest();

  const calculatedHash = crypto
    .createHmac('sha256', secretKey)
    .update(dataCheckString)
    .digest('hex');

  const hashBufferA = Buffer.from(calculatedHash, 'hex');
  const hashBufferB = Buffer.from(hash, 'hex');

  if (
    hashBufferA.length !== hashBufferB.length ||
    !crypto.timingSafeEqual(hashBufferA, hashBufferB)
  ) {
    throw new Error('Init data tidak valid');
  }

  const authDate = Number(params.get('auth_date'));
  if (!Number.isInteger(authDate) || authDate <= 0) {
    throw new Error('Auth date tidak valid');
  }

  const now = Math.floor(Date.now() / 1000);
  if (now - authDate > maxAge) {
    throw new Error('Init data kadaluarsa');
  }

  const userRaw = params.get('user');
  if (!userRaw) {
    throw new Error('Data user tidak ditemukan');
  }

  let user;
  try {
    user = JSON.parse(userRaw);
  } catch {
    throw new Error('Data user rusak');
  }

  if (!user || !Number.isInteger(user.id)) {
    throw new Error('User tidak valid');
  }

  return {
    user,
    authDate
  };
}

function randomPassword(length = 14) {
  const chars = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let result = '';
  const bytes = crypto.randomBytes(length);

  for (let i = 0; i < length; i++) {
    result += chars[bytes[i] % chars.length];
  }

  return result;
}

function genUsername(tgId) {
  return `u${tgId}${String(Math.floor(Math.random() * 1000000)).padStart(6, '0')}`;
}

function genEmail(tgId, domain) {
  return `user${tgId}@${domain || 'putzzpedia.app'}`;
}

function cleanName(raw, fallback = 'server') {
  let name = String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');

  if (!name) name = fallback;
  return name.slice(0, 48);
}

module.exports = {
  validateInitData,
  randomPassword,
  genUsername,
  genEmail,
  cleanName
};
