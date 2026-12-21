CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('student','driver','admin')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS routes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '#2563eb'
);

CREATE TABLE IF NOT EXISTS stops (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  route_id INTEGER NOT NULL REFERENCES routes(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  seq INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_stops_route ON stops(route_id, seq);

CREATE TABLE IF NOT EXISTS depots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  lat REAL NOT NULL,
  lng REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS buses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  plate TEXT NOT NULL UNIQUE,
  route_id INTEGER REFERENCES routes(id) ON DELETE SET NULL,
  driver_id INTEGER REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS stop_passes (
  bus_id INTEGER NOT NULL REFERENCES buses(id) ON DELETE CASCADE,
  route_id INTEGER NOT NULL REFERENCES routes(id) ON DELETE CASCADE,
  stop_id INTEGER NOT NULL REFERENCES stops(id) ON DELETE CASCADE,
  trip INTEGER NOT NULL,             -- trip start, epoch ms
  ts INTEGER NOT NULL                -- when the bus passed, epoch ms
);
CREATE INDEX IF NOT EXISTS idx_passes_route ON stop_passes(route_id, ts);

CREATE TABLE IF NOT EXISTS schedules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  route_id INTEGER NOT NULL REFERENCES routes(id) ON DELETE CASCADE,
  departure TEXT NOT NULL,           -- 'HH:MM' from first stop
  direction TEXT NOT NULL DEFAULT 'outbound'
);

CREATE TABLE IF NOT EXISTS last_locations (
  bus_id INTEGER PRIMARY KEY REFERENCES buses(id) ON DELETE CASCADE,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  speed REAL,                        -- m/s
  heading REAL,
  ts INTEGER NOT NULL                -- epoch ms
);

CREATE TABLE IF NOT EXISTS trip_log (
  bus_id INTEGER NOT NULL,
  started INTEGER NOT NULL,             -- epoch ms
  last_seen INTEGER NOT NULL,
  ended INTEGER,                        -- set when the driver presses "End trip"
  driver_id INTEGER,
  driver_name TEXT,
  bus_name TEXT NOT NULL,
  plate TEXT NOT NULL,
  route_name TEXT,
  PRIMARY KEY (bus_id, started)
);
CREATE INDEX IF NOT EXISTS idx_trip_log_started ON trip_log(started);
CREATE TABLE IF NOT EXISTS stop_log (
  bus_id INTEGER NOT NULL,
  started INTEGER NOT NULL,
  stop_name TEXT NOT NULL,
  seq INTEGER NOT NULL,
  ts INTEGER NOT NULL,                  -- departure for the first stop, arrival for the others
  delay_sec INTEGER
);
CREATE INDEX IF NOT EXISTS idx_stop_log_trip ON stop_log(started, bus_id);

-- The university: one end of every incoming or outgoing route.
CREATE TABLE IF NOT EXISTS campus (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  name TEXT NOT NULL,
  lat REAL NOT NULL,
  lng REAL NOT NULL
);
-- Trips an admin has started. ended_at is NULL while the trip is active. Times are epoch ms.
CREATE TABLE IF NOT EXISTS dispatches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  route_id INTEGER NOT NULL REFERENCES routes(id) ON DELETE CASCADE,
  bus_id INTEGER NOT NULL REFERENCES buses(id) ON DELETE CASCADE,
  driver_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  start_at INTEGER NOT NULL,
  expected_end INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_dispatch_bus ON dispatches(bus_id) WHERE ended_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_dispatch_driver ON dispatches(driver_id) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_dispatch_start ON dispatches(start_at);
-- Where a trip went: one point per 150 m or 5 minutes, deleted after 30 days. speed: m/s.
CREATE TABLE IF NOT EXISTS trip_path (
  trip_id INTEGER NOT NULL, bus_id INTEGER NOT NULL,
  phone_ts INTEGER NOT NULL, ts INTEGER NOT NULL,          -- phone's clock; corrected to the server's
  lat REAL NOT NULL, lng REAL NOT NULL, speed REAL,
  PRIMARY KEY (trip_id, phone_ts)
);
CREATE INDEX IF NOT EXISTS idx_path_bus ON trip_path(bus_id, ts);
-- What happened on a trip: pause, status, end, internet or GPS lost and back.
CREATE TABLE IF NOT EXISTS trip_events (
  trip_id INTEGER NOT NULL, bus_id INTEGER NOT NULL, driver_id INTEGER NOT NULL,
  phone_ts INTEGER NOT NULL, ts INTEGER NOT NULL,
  type TEXT NOT NULL, value TEXT,
  PRIMARY KEY (driver_id, phone_ts, type)
);
CREATE INDEX IF NOT EXISTS idx_events_ts ON trip_events(ts);
-- Announcements on everyone's dashboard.
CREATE TABLE IF NOT EXISTS notices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  text TEXT NOT NULL,
  route_id INTEGER REFERENCES routes(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);
