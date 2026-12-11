import { ObjectId } from 'mongodb';

const MAX_BODY = 4 * 1024 * 1024; // Vercel rejects anything above 4.5 MB

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const bad = (message) => new HttpError(400, message);

export function sendJson(res, status, data) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(data));
}

export async function readJson(req) {
  if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) {
    throw new HttpError(415, 'Expected JSON');
  }
  let body;
  try {
    if ('body' in req) {
      body = req.body; // already parsed by Vercel
      if (typeof body === 'string' || Buffer.isBuffer(body)) body = JSON.parse(body.toString());
    } else {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_BODY) throw new HttpError(413, 'That upload is too large');
        chunks.push(chunk);
      }
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    }
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw bad('Could not read the request');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('Could not read the request');
  return body;
}

export function text(value, label, { max = 200, required = false } = {}) {
  if (value === undefined || value === null) value = '';
  if (typeof value !== 'string') throw bad(`${label} must be text`);
  const clean = value.trim();
  if (required && !clean) throw bad(`${label} is required`);
  if (clean.length > max) throw bad(`${label} is too long`);
  return clean;
}

export function number(value, label, { min = 0, above = false } = {}) {
  const n = typeof value === 'string' && value.trim() ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) throw bad(`${label} must be a number`);
  if (above ? n <= min : n < min) throw bad(`${label} must be ${above ? 'more than' : 'at least'} ${min}`);
  if (n > 1e10) throw bad(`${label} is too large`);
  return n;
}

export const money = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
export const quantity = (n) => Math.round((n + Number.EPSILON) * 1000) / 1000;

export function day(value, label = 'Date') {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw bad(`${label} is not valid`);
  const parsed = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) throw bad(`${label} is not valid`);
  return value;
}

export function oneOf(value, options, label) {
  if (!options.includes(value)) throw bad(`${label} is not valid`);
  return value;
}

export function id(value, label = 'Id') {
  if (typeof value !== 'string' || !/^[0-9a-f]{24}$/i.test(value)) throw bad(`${label} is not valid`);
  return new ObjectId(value);
}

export function list(value, label, max = 300) {
  if (!Array.isArray(value)) throw bad(`${label} must be a list`);
  if (value.length > max) throw bad(`${label} has too many entries`);
  return value;
}
