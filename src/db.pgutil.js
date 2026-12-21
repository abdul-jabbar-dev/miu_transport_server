import fs from 'node:fs';

/** TLS settings for Supabase. Set DATABASE_CA to its certificate file to also verify the server. */
export const pgSsl = () => (process.env.DATABASE_CA
  ? { ca: fs.readFileSync(process.env.DATABASE_CA, 'utf8') }
  : { rejectUnauthorized: false });

export const pgOptions = (url) => ({ connectionString: url, ssl: pgSsl() });

/** Postgres returns BIGINT as text; all of ours (ids, epoch ms, counts) fit in a JS number. */
export async function loadPg() {
  const { default: pg } = await import('pg');
  pg.types.setTypeParser(20, Number);
  return pg;
}

