// src/skills-store.js
// better-sqlite3 wrapper for the `skills` table.
//
// Implements:
//   - TEACH-03 — action_log shape contract (validated on POST).
//   - TEACH-05 — SQLite persistence at /data/skills.db (durable across restarts).
//   - TEACH-06 — delete + per-WebApp scoping (UNIQUE(webapp_id, name) index).
//
// Schema is created lazily on the first call to any exported CRUD function via
// init(). Callers (server.js) may also call init() at boot to preflight the DB.
//
// DB_PATH guard: when /data exists (the Dockerfile provisions it), we open
// /data/skills.db; otherwise we fall back to <repo-root>/skills.db so a host-
// side dev can `node --check` and unit-smoke without docker.
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';

const DB_PATH = existsSync('/data')
  ? '/data/skills.db'
  : new URL('../skills.db', import.meta.url).pathname;

let db = null;

export function init() {
  if (db) return db;
  // Ensure parent dir for the host-fallback path.
  const dir = DB_PATH.replace(/\/[^/]+$/, '');
  if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true });
  db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS skills (
      id          TEXT PRIMARY KEY,
      webapp_id   TEXT NOT NULL,
      name        TEXT NOT NULL,
      action_log  TEXT NOT NULL,
      created_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_skills_webapp ON skills(webapp_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_skills_name_per_webapp ON skills(webapp_id, name);
  `);
  return db;
}

const NAME_RE = /^[a-z0-9-]{1,64}$/;
const KEY_RE = /^[A-Za-z0-9_+\-]{1,64}$/;

/**
 * Validate an action_log JSON object. Returns null on success, or an Error
 * with .code = 'invalid_action_log' on failure (caller stamps the .code).
 */
export function validateActionLog(log) {
  if (!log || typeof log !== 'object') return new Error('invalid_action_log: not an object');
  if (log.version !== 1) return new Error('invalid_action_log: version must be 1');
  if (typeof log.webappId !== 'string' || !log.webappId) {
    return new Error('invalid_action_log: webappId required');
  }
  if (!Array.isArray(log.events) || log.events.length === 0) {
    return new Error('invalid_action_log: events must be a non-empty array');
  }
  for (let i = 0; i < log.events.length; i++) {
    const ev = log.events[i];
    if (!ev || typeof ev !== 'object') return new Error(`invalid_action_log: event[${i}] not an object`);
    if (typeof ev.ts !== 'number') return new Error(`invalid_action_log: event[${i}].ts must be a number`);
    if (ev.type === 'click') {
      if (![1, 2, 3].includes(ev.button)) return new Error(`invalid_action_log: event[${i}].button must be 1|2|3`);
      if (!Number.isInteger(ev.x) || ev.x < 0) return new Error(`invalid_action_log: event[${i}].x must be a non-negative integer`);
      if (!Number.isInteger(ev.y) || ev.y < 0) return new Error(`invalid_action_log: event[${i}].y must be a non-negative integer`);
    } else if (ev.type === 'key') {
      if (typeof ev.key !== 'string' || !KEY_RE.test(ev.key)) {
        return new Error(`invalid_action_log: event[${i}].key fails /^[A-Za-z0-9_+\\-]{1,64}$/`);
      }
    } else if (ev.type === 'type') {
      if (typeof ev.text !== 'string' || ev.text.length === 0 || ev.text.length > 4096) {
        return new Error(`invalid_action_log: event[${i}].text must be a 1..4096 char string`);
      }
    } else if (ev.type === 'note') {
      // Free-text instruction the user added during teach mode. Smart-replay
      // path reads notes as turn-by-turn guidance (see agent-chat SYSTEM_PROMPT).
      if (typeof ev.text !== 'string' || ev.text.length === 0 || ev.text.length > 512) {
        return new Error(`invalid_action_log: event[${i}].text must be a 1..512 char string`);
      }
    } else {
      return new Error(`invalid_action_log: event[${i}].type must be click|key|type|note`);
    }
  }
  return null;
}

export function createSkill({ webappId, name, actionLog }) {
  const d = init();
  if (typeof webappId !== 'string' || !webappId) {
    const e = new Error('webappId required'); e.code = 'invalid_request'; throw e;
  }
  if (typeof name !== 'string' || !NAME_RE.test(name)) {
    const e = new Error('name must match /^[a-z0-9-]{1,64}$/'); e.code = 'invalid_name'; throw e;
  }
  const valErr = validateActionLog(actionLog);
  if (valErr) { valErr.code = 'invalid_action_log'; throw valErr; }
  const id = randomUUID().replace(/-/g, '').slice(0, 8);
  const createdAt = Date.now();
  try {
    d.prepare(
      `INSERT INTO skills (id, webapp_id, name, action_log, created_at) VALUES (?, ?, ?, ?, ?)`
    ).run(id, webappId, name, JSON.stringify(actionLog), createdAt);
  } catch (e) {
    // better-sqlite3 surfaces UNIQUE-index violations with either the index name
    // (older versions) or the column list `skills.webapp_id, skills.name` (v11+).
    // Match both shapes so the 409 path stays robust across upgrades.
    const msg = String(e?.message || '');
    const isUniqueViolation =
      msg.includes('idx_skills_name_per_webapp') ||
      (msg.includes('UNIQUE constraint failed') && msg.includes('skills.webapp_id') && msg.includes('skills.name'));
    if (isUniqueViolation) {
      const dup = new Error(`A skill named "${name}" already exists for this WebApp.`);
      dup.code = 'duplicate_name';
      throw dup;
    }
    throw e;
  }
  return { id, webappId, name, createdAt, eventCount: actionLog.events.length };
}

export function listSkillsByWebapp(webappId) {
  const d = init();
  const rows = d.prepare(
    `SELECT id, webapp_id AS webappId, name, created_at AS createdAt
       FROM skills
      WHERE webapp_id = ?
      ORDER BY created_at ASC`
  ).all(webappId);
  return rows;
}

export function getSkill(id) {
  const d = init();
  const row = d.prepare(
    `SELECT id, webapp_id AS webappId, name, action_log AS actionLogJson, created_at AS createdAt
       FROM skills
      WHERE id = ?`
  ).get(id);
  if (!row) return null;
  return {
    id: row.id,
    webappId: row.webappId,
    name: row.name,
    createdAt: row.createdAt,
    actionLog: JSON.parse(row.actionLogJson),
  };
}

export function deleteSkill(id) {
  const d = init();
  const info = d.prepare(`DELETE FROM skills WHERE id = ?`).run(id);
  return info.changes > 0;
}
