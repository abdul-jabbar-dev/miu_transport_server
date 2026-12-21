// Creates sample data for local development. Refuses to run in production.
import bcrypt from 'bcryptjs';
import { get, run, isPg } from './db.js';

if (process.env.NODE_ENV === 'production' || isPg) {
  console.error('Refusing to seed in production or on a Postgres database.');
  process.exit(1);
}

const has = (await get('SELECT COUNT(*) AS c FROM users')).c;
if (has > 0) {
  console.log('Database already has users; skipping seed.');
  process.exit(0);
}

const pw = bcrypt.hashSync('password123', 10); // DEV ONLY
const insert = async (sql, ...params) => (await get(`${sql} RETURNING id`, ...params)).id;
const addUser = (...p) => insert('INSERT INTO users (name,email,password_hash,role) VALUES (?,?,?,?)', ...p);
await addUser('Admin', 'admin@uni.test', pw, 'admin');
const driverId = await addUser('Karim (Driver)', 'driver@uni.test', pw, 'driver');
await addUser('Student One', 'student@uni.test', pw, 'student');

// SAMPLE route around Dhaka. Replace with your campus stops from the admin panel.
const routeId = await insert('INSERT INTO routes (name,color) VALUES (?,?)', 'Mirpur - Campus', '#16a34a');
const stops = [
  ['Mirpur 10', 23.8069, 90.3687],
  ['Mirpur 1', 23.7956, 90.3537],
  ['Technical', 23.7826, 90.3472],
  ['Shyamoli', 23.7745, 90.3655],
  ['Campus Gate', 23.7650, 90.3590],
];
for (const [i, [n, lat, lng]] of stops.entries()) {
  await run('INSERT INTO stops (route_id,name,lat,lng,seq) VALUES (?,?,?,?,?)', routeId, n, lat, lng, i + 1);
}
for (const t of ['07:00', '08:00', '09:30', '13:00', '16:30']) {
  await run('INSERT INTO schedules (route_id,departure) VALUES (?,?)', routeId, t);
}
await run('INSERT INTO buses (name,plate,route_id,driver_id) VALUES (?,?,?,?)', 'Bus 1', 'DHAKA-METRO-01', routeId, driverId);

console.log('Seeded. Dev logins (password: password123): admin@uni.test, driver@uni.test, student@uni.test');
