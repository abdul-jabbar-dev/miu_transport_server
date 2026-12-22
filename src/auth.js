// Two sign-in modes. With SUPABASE_URL set, Supabase Auth checks who you are and OUR users table says what
// you may do. Without it, the server's own email/password login is used.
import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';
import { get, run } from './db.js';

export const SUPABASE_URL = process.env.SUPABASE_URL || '';
export const SUPABASE_KEY = process.env.SUPABASE_PUBLISHABLE_KEY || '';
export const useSupabase = !!(SUPABASE_URL && SUPABASE_KEY);

const JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex');
if (!useSupabase && !process.env.JWT_SECRET) console.warn('[auth] JWT_SECRET not set: using a random secret (sessions reset on restart)');

export function signToken(user) {
  return jwt.sign({ sub: user.id, role: user.role, name: user.name, developer: !!user.developer }, JWT_SECRET, { expiresIn: '7d' });
}

const supabase = useSupabase
  ? (await import('@supabase/supabase-js')).createClient(SUPABASE_URL, SUPABASE_KEY, { auth: { persistSession: false, autoRefreshToken: false } })
  : null;

// GPS arrives every second, so remember a checked token for a minute.
const cache = new Map(); // token -> { user, until }
export const forgetSessions = () => cache.clear();

/**
 * Create a Supabase account on someone's behalf and return its id, or null if the email is taken.
 * A separate client, so the new account's session is never held by the one that checks tokens.
 */
export async function createAccount(name, email, password) {
  const { createClient } = await import('@supabase/supabase-js');
  const client = createClient(SUPABASE_URL, SUPABASE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await client.auth.signUp({ email, password, options: { data: { name } } });
  if (error) {
    if (/already registered/i.test(error.message)) return null;
    throw Object.assign(new Error(error.message), { status: 400 });
  }
  // With email confirmation on, Supabase answers a taken address with a user that has no identities.
  if (!data.user || data.user.identities?.length === 0) return null;
  return data.user.id;
}

/** The profile for a Supabase account, created as a STUDENT on first sight. */
async function profileFor(claims) {
  // SELECT *: a database that has not got the `developer` column yet (run npm run db:setup) must still let everybody in.
  const find = async () => { const r = await get('SELECT * FROM users WHERE auth_id = ?', claims.sub); return r && { id: r.id, name: r.name, role: r.role, developer: !!r.developer }; };
  const existing = await find();
  if (existing) return existing;
  const email = String(claims.email || `${claims.sub}@no-email`).toLowerCase();
  const name = String(claims.user_metadata?.name || email.split('@')[0]).slice(0, 80);
  // Never link to an existing row by email: an unconfirmed sign-up could claim someone else's role.
  await run("INSERT INTO users (name, email, password_hash, role, auth_id) VALUES (?, ?, '', 'student', ?) ON CONFLICT DO NOTHING", name, email, claims.sub);
  const created = await find();
  if (created) return created;
  // The email is taken by an earlier account. A student row carries no rights, so it can move to this one.
  await run("UPDATE users SET auth_id = ?, name = ? WHERE email = ? AND role = 'student'", claims.sub, name, email);
  const relinked = await find();
  if (relinked) return relinked;
  throw Object.assign(new Error('This email has an older driver or admin profile. Delete its row in Supabase -> Table Editor -> users, then log in again.'), { expose: true });
}

/** Token -> {id, name, role}. Throws if the token is not valid. */
const badLogin = (message) => Object.assign(new Error(message), { badLogin: true });

export async function authenticate(token) {
  if (!token) throw badLogin('no token');
  if (!useSupabase) {
    let p;
    try { p = jwt.verify(token, JWT_SECRET); } catch (e) { throw badLogin(e.message); }
    return { id: p.sub, role: p.role, name: p.name, developer: !!p.developer };
  }
  const hit = cache.get(token);
  if (hit && hit.until > Date.now()) return hit.user;
  const { data, error } = await supabase.auth.getClaims(token);
  // Supabase being unreachable says nothing about the token.
  if (error && (error.name === 'AuthRetryableFetchError' || error.status >= 500)) throw new Error(error.message);
  if (error || !data?.claims?.sub) throw badLogin(error?.message || 'invalid token');
  const user = await profileFor(data.claims);
  if (cache.size > 2000) cache.clear();
  cache.set(token, { user, until: Math.min(Date.now() + 60_000, data.claims.exp * 1000) });
  return user;
}

export function requireAuth(roles) {
  return async (req, res, next) => {
    const h = req.headers.authorization || '';
    const token = h.startsWith('Bearer ') ? h.slice(7) : null;
    if (!token) return res.status(401).json({ error: 'Login required' });
    try {
      const user = await authenticate(token);
      if (roles && !roles.includes(user.role) && !user.developer) return res.status(403).json({ error: 'Not allowed' });
      req.user = user;
    } catch (e) {
      console.warn(`[auth] ${req.method} ${req.path} rejected: ${e.message}`);
      if (e.expose) return res.status(403).json({ error: e.message });
      if (e.badLogin) return res.status(401).json({ error: 'Invalid or expired token' });
      return res.status(503).json({ error: 'The server is busy. Please try again.' });
    }
    next();
  };
}
