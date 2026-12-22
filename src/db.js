// One small interface over two databases: Postgres (Supabase) when DATABASE_URL is set, SQLite otherwise.
// Queries use `?` placeholders in both.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadPg, pgOptions } from './db.pgutil.js';

const dir = path.dirname(fileURLToPath(import.meta.url));
export const isPg = !!process.env.DATABASE_URL;

/** `a = ? AND b = ?` -> `a = $1 AND b = $2` */
export const toPg = (sql) => { let n = 0; return sql.replace(/\?/g, () => `$${++n}`); };

async function postgres() {
  const pg = await loadPg();
  const pool = new pg.Pool({ ...pgOptions(process.env.DATABASE_URL), max: 5, idleTimeoutMillis: 30_000 });
  pool.on('error', (e) => console.error('[db]', e.message));
  await pool.query('SELECT routes.direction, stops.via, users.phone, dispatches.plan, buses.status, buses.status_at, buses.icon, buses.audience, buses.default_route_id, buses.default_driver_id, dispatches.paused_at, dispatches.end_reason FROM routes, stops, users, buses, trip_log, stop_log, dispatches, notices, trip_path, trip_events LIMIT 0').catch((e) => {
    throw new Error(`Cannot use the Postgres database (${e.message}). Run "npm run db:setup", or start with "npm run dev", which does it for you.`);
  });
  // Columns added after the first release are added here, when the server starts, so that a new version does not wait for
  // someone to run "npm run db:setup". Each statement is safe to repeat; a failure is logged and the server goes on.
  for (const sql of [
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS developer BOOLEAN NOT NULL DEFAULT FALSE',
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS faculty BOOLEAN NOT NULL DEFAULT FALSE',
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS student_id TEXT',
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_url TEXT',
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_users_student_id ON users(student_id) WHERE student_id IS NOT NULL',
  ]) await pool.query(sql).catch((e) => console.error('[db] could not update the tables:', e.message));
  const query = (sql, params) => pool.query(toPg(sql), params);
  return {
    all: async (sql, ...p) => (await query(sql, p)).rows,
    run: async (sql, ...p) => { await query(sql, p); },
  };
}

async function sqlite() {
  const { default: Database } = await import('better-sqlite3');
  const lite = new Database(process.env.DB_FILE || path.join(dir, '..', 'data.sqlite'));
  lite.pragma('journal_mode = WAL');
  lite.pragma('foreign_keys = ON');
  lite.exec(fs.readFileSync(path.join(dir, 'schema.sqlite.sql'), 'utf8'));
  for (const [table, column, type = 'TEXT'] of [['users', 'auth_id'], ['routes', 'direction'], ['stops', 'via'], ['users', 'phone'], ['users', 'student_id'], ['users', 'avatar_url'], ['users', 'developer', 'INTEGER NOT NULL DEFAULT 0'], ['users', 'faculty', 'INTEGER NOT NULL DEFAULT 0'], ['dispatches', 'plan'], ['buses', 'status'], ['buses', 'status_at', 'INTEGER'], ['buses', 'icon'], ['buses', 'audience'], ['dispatches', 'paused_at', 'INTEGER'], ['dispatches', 'end_reason']]) {
    const exists = lite.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
    if (!exists) lite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
  if (!lite.prepare('PRAGMA table_info(dispatches)').all().some((c) => c.name === 'direction')) {
    lite.exec("ALTER TABLE dispatches ADD COLUMN direction TEXT NOT NULL DEFAULT 'incoming'");
  }
  // What a new trip with this bus starts with. The old fixed route and driver become the defaults, once.
  if (!lite.prepare('PRAGMA table_info(buses)').all().some((c) => c.name === 'default_route_id')) {
    lite.exec(`ALTER TABLE buses ADD COLUMN default_route_id INTEGER REFERENCES routes(id) ON DELETE SET NULL;
      ALTER TABLE buses ADD COLUMN default_driver_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
      UPDATE buses SET default_route_id = route_id, default_driver_id = driver_id`);
  }
  // Routes created as "outgoing" before were stored university-first; turn them round once.
  lite.exec(`UPDATE stops SET seq = 1000 - seq WHERE route_id IN (SELECT id FROM routes WHERE direction = 'outgoing');
    UPDATE routes SET direction = 'incoming' WHERE direction = 'outgoing'`);
  // The university has one fixed location: move the end of every depot -> university route onto it.
  lite.exec(`UPDATE stops SET lat = 23.87788, lng = 90.31235 WHERE id IN (
    SELECT s.id FROM stops s JOIN routes r ON r.id = s.route_id
    WHERE r.direction = 'incoming' AND s.seq = (SELECT MAX(seq) FROM stops WHERE route_id = r.id))`);
  lite.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_auth ON users(auth_id)');
  lite.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_student_id ON users(student_id) WHERE student_id IS NOT NULL');
  const statements = new Map();
  const prepare = (sql) => statements.get(sql) || statements.set(sql, lite.prepare(sql)).get(sql);
  return {
    all: async (sql, ...p) => prepare(sql).all(...p),
    run: async (sql, ...p) => { prepare(sql).run(...p); },
  };
}

const driver = await (isPg ? postgres() : sqlite());
export const all = driver.all;
export const run = driver.run;
export const get = async (sql, ...p) => (await driver.all(sql, ...p))[0];
export const isDuplicate = (e) => e.code === '23505' || String(e.message).includes('UNIQUE');
