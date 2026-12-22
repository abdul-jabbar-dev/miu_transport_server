// The debug driver: one static account with the `developer` flag, made when the server starts.
// It exists only when DEBUG_DRIVER_EMAIL and DEBUG_DRIVER_PASSWORD are set in the server's own environment (.env or Render),
// so no password is ever in the code or the repository. Remove the two variables and nobody can sign in as it any more
// (also set developer = false for that row to take its rights away).
import bcrypt from 'bcryptjs';
import { get, run } from './db.js';
import { useSupabase, createAccount } from './auth.js';

export async function ensureDebugDriver() {
  const email = (process.env.DEBUG_DRIVER_EMAIL || '').trim().toLowerCase();
  const password = process.env.DEBUG_DRIVER_PASSWORD || '';
  if (!email || !password) return;
  if (password.length < 8) return console.warn('[debug-driver] DEBUG_DRIVER_PASSWORD must have at least 8 characters. Not created.');
  try {
    const row = await get('SELECT id FROM users WHERE email = ?', email);
    if (row) {
      await run("UPDATE users SET role = 'driver', developer = ? WHERE id = ?", useSupabase ? true : 1, row.id);
    } else if (useSupabase) {
      const authId = await createAccount('Debug Driver', email, password);
      if (!authId) return console.warn('[debug-driver] Supabase would not create that account (is the email valid and unused?).');
      await run("INSERT INTO users (name,email,password_hash,role,auth_id,developer) VALUES (?,?,'','driver',?,?)", 'Debug Driver', email, authId, true);
    } else {
      await run("INSERT INTO users (name,email,password_hash,role,developer) VALUES (?,?,?,'driver',1)", 'Debug Driver', email, bcrypt.hashSync(password, 10));
    }
    console.log(`[debug-driver] ${email} is ready (driver with the developer flag).`);
  } catch (e) {
    console.warn(`[debug-driver] not created: ${e.message}. If the column "developer" is missing, run: npm run db:setup`);
  }
}
