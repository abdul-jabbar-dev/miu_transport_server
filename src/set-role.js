// Usage: npm run make-admin -- you@example.com   (log in once first, so the account exists here)
import { get, run } from './db.js';

const [role, email] = process.argv.slice(2);
if (!email) {
  console.error('Usage: npm run make-admin -- you@example.com');
  process.exit(1);
}
const user = await get('SELECT id FROM users WHERE email = ?', email.trim().toLowerCase());
if (!user) console.error('No such account. Register and log in once in the app, then run this again.');
else {
  await run('UPDATE users SET role = ? WHERE id = ?', role, user.id);
  console.log(`${email} is now ${role}. Log out and in again.`);
}
process.exit(user ? 0 : 1);
