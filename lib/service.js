const { settings } = require('./config');
const {
  createPteroUser,
  createPteroServer
} = require('./ptero');
const {
  cleanName,
  genEmail,
  genUsername,
  randomPassword
} = require('./utils');

class ServiceError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'ServiceError';
    this.status = status;
  }
}

async function ensurePteroUser(db, user) {
  if (!user) throw new ServiceError('User tidak ditemukan', 401);
  if (user.banned) throw new ServiceError('Akun diblokir', 403);

  if (user.ptero_user_id) {
    return {
      id: user.ptero_user_id,
      email: user.ptero_email,
      password: user.ptero_password
    };
  }

  const username = genUsername(user.tg_id);
  const email = genEmail(user.tg_id, settings.emailDomain);
  const password = randomPassword();

  const result = await createPteroUser({
    email,
    username,
    first_name: user.first_name || 'User',
    last_name: '',
    password
  });

  const account = result.attributes || result;
  const id = Number(account.id);

  if (!id) {
    throw new ServiceError('Ptero tidak mengembalikan ID user
