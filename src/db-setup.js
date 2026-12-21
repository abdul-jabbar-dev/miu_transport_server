// Creates the tables in Supabase and copies routes, stops, timetables, depots and buses from data.sqlite.
// Safe to run again: tables are only created if missing, and data is only copied into an empty database.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPg, pgOptions } from './db.pgutil.js';

const dir = path.dirname(fileURLToPath(import.meta.url));
const url = process.env.DIRECT_URL || process.env.DATABASE_URL;
const quiet = process.argv.includes('--if-configured'); // run by "npm run dev": update the tables, copy nothing
if (!url && quiet) process.exit(0); // SQLite updates itself
if (!url) {
  console.error('Put DIRECT_URL in server/.env first (see .env.example).');
  process.exit(1);
}

const pg = await loadPg();
const client = new pg.Client(pgOptions(url));
await client.connect();
try {
  await client.query('BEGIN');
  await client.query(fs.readFileSync(path.join(dir, 'schema.pg.sql'), 'utf8'));
  await client.query('COMMIT'); // keep the tables even if copying the data fails
  console.log('Tables ready.');
  await client.query('BEGIN');

  const file = process.env.DB_FILE || path.join(dir, '..', 'data.sqlite');
  // Only a brand new database gets the local data: deleting every route must not bring old ones back.
  const empty = !(await client.query('SELECT 1 FROM routes UNION ALL SELECT 1 FROM buses UNION ALL SELECT 1 FROM depots LIMIT 1')).rows.length;
  if (quiet) {
    // tables only
  } else if (empty && fs.existsSync(file)) {
    const { default: Database } = await import('better-sqlite3');
    const lite = new Database(file, { readonly: true });
    const exists = (t) => lite.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t);
    for (const table of ['routes', 'stops', 'schedules', 'depots', 'buses']) {
      if (!exists(table)) continue;
      const rows = lite.prepare(`SELECT * FROM ${table}`).all();
      for (const row of rows) {
        if (table === 'buses') row.driver_id = null; // accounts are new; assign drivers again
        const cols = Object.keys(row);
        await client.query(`INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(',')})`, Object.values(row));
      }
      await client.query(`SELECT setval(pg_get_serial_sequence('${table}','id'), COALESCE(MAX(id),0)+1, false) FROM ${table}`);
      console.log(`Copied ${rows.length} ${table}.`);
    }
  } else {
    console.log('Data not copied (database already has data, or no data.sqlite).');
  }
  await client.query('COMMIT');
} catch (e) {
  await client.query('ROLLBACK');
  console.error('Setup failed:', e.message);
  process.exitCode = 1;
} finally {
  await client.end();
}
