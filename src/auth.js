import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { HttpError, bad } from './http.js';

const scryptAsync = promisify(scrypt);
const COOKIE = 'de_session';
const SESSION_DAYS = 30;
const MAX_FAILURES = 10;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

export const cleanUsername = (value) => (typeof value === 'string' ? value.trim().toLowerCase() : '');

export function checkNewPassword(password) {
  if (typeof password !== 'string' || password.length < 10) throw bad('Use a password of at least 10 characters');
  if (password.length > 200) throw bad('That password is too long');
  return password;
}

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = await scryptAsync(password, salt, 64);
  return `${salt.toString('hex')}:${hash.toString('hex')}`;
}

async function passwordMatches(password, stored) {
  const [salt, hash] = stored.split(':');
  const actual = await scryptAsync(password, Buffer.from(salt, 'hex'), 64);
  return timingSafeEqual(actual, Buffer.from(hash, 'hex'));
}

// Compared against when the username is unknown, so both cases take the same time.
const DUMMY_HASH = `${'00'.repeat(16)}:${'00'.repeat(64)}`;

const isHttps = (req) => req.headers['x-forwarded-proto'] === 'https' || Boolean(process.env.VERCEL);

function setCookie(req, res, value, maxAge) {
  const secure = isHttps(req) ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`);
}

function readToken(req) {
  const match = (req.headers.cookie ?? '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([0-9a-f]{64})(?:;|$)`));
  return match?.[1] ?? null;
}

export async function login(db, req, res, body) {
  const username = cleanUsername(body.username);
  const password = typeof body.password === 'string' ? body.password.slice(0, 200) : '';
  // Vercel overwrites x-real-ip, so a visitor cannot fake it there.
  const ip = (process.env.VERCEL && req.headers['x-real-ip']) || req.socket?.remoteAddress || 'unknown';
  const key = sha256(`${username}|${ip}`);

  const recent = await db.collection('loginFailures').countDocuments({ key, at: { $gt: new Date(Date.now() - FAILURE_WINDOW_MS) } });
  if (recent >= MAX_FAILURES) throw new HttpError(429, 'Too many attempts. Wait 15 minutes and try again.');

  const user = username ? await db.collection('users').findOne({ username }) : null;
  const ok = await passwordMatches(password, user?.passwordHash ?? DUMMY_HASH);
  if (!user || !ok) {
    await db.collection('loginFailures').insertOne({ key, at: new Date() });
    throw new HttpError(401, 'Wrong username or password');
  }

  const token = randomBytes(32).toString('hex');
  await db.collection('sessions').insertOne({
    _id: sha256(token),
    userId: user._id,
    expiresAt: new Date(Date.now() + SESSION_DAYS * 86400000),
  });
  setCookie(req, res, token, SESSION_DAYS * 86400);
  return user;
}

export async function currentUser(db, req) {
  const token = readToken(req);
  if (!token) return null;
  const [found] = await db.collection('sessions').aggregate([
    { $match: { _id: sha256(token), expiresAt: { $gt: new Date() } } },
    { $lookup: { from: 'users', localField: 'userId', foreignField: '_id', as: 'user' } },
  ]).toArray();
  return found?.user[0] ?? null;
}

export async function logout(db, req, res) {
  const token = readToken(req);
  if (token) await db.collection('sessions').deleteOne({ _id: sha256(token) });
  setCookie(req, res, '', 0);
}

export async function changePassword(db, req, user, body) {
  const current = typeof body.current === 'string' ? body.current.slice(0, 200) : '';
  if (!(await passwordMatches(current, user.passwordHash))) throw bad('Your current password is wrong');
  const passwordHash = await hashPassword(checkNewPassword(body.next));
  await db.collection('users').updateOne({ _id: user._id }, { $set: { passwordHash } });
  // Sign out every other device.
  await db.collection('sessions').deleteMany({ userId: user._id, _id: { $ne: sha256(readToken(req)) } });
}
