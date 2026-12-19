import { randomUUID } from 'node:crypto'
import { mkdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import * as transport from './transport.mjs'
import * as worker from './worker.mjs'

const store = join(homedir(), '.herd')
mkdirSync(store, { recursive: true, mode: 0o700 })
const db = new DatabaseSync(join(store, 'tasks.sqlite'), { timeout: 5000 })
db.exec(`
  CREATE TABLE IF NOT EXISTS snapshots (
    snapshotId TEXT PRIMARY KEY, project TEXT NOT NULL, directory TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS tasks (
    taskId TEXT PRIMARY KEY, snapshotId TEXT REFERENCES snapshots,
    sessionId TEXT NOT NULL, predecessor TEXT UNIQUE NOT NULL
  );
  CREATE TABLE IF NOT EXISTS lifecycle (
    snapshotId TEXT PRIMARY KEY REFERENCES snapshots, touched INTEGER NOT NULL,
    retired INTEGER NOT NULL DEFAULT 0
  );
  INSERT OR IGNORE INTO lifecycle(snapshotId,touched) SELECT snapshotId,unixepoch() FROM snapshots;
  CREATE TRIGGER IF NOT EXISTS track_sync AFTER INSERT ON snapshots BEGIN
    INSERT INTO lifecycle(snapshotId,touched) VALUES (new.snapshotId,unixepoch());
  END;
  CREATE TRIGGER IF NOT EXISTS track_turn AFTER INSERT ON tasks BEGIN
    SELECT CASE WHEN (SELECT retired FROM lifecycle WHERE snapshotId=new.snapshotId)
      THEN RAISE(ABORT,'Snapshot retired') END;
    UPDATE lifecycle SET touched=unixepoch() WHERE snapshotId=new.snapshotId;
  END;
`)

function project(root = process.cwd()) {
  const { HERD_HOST, HERD_REMOTE_ROOT, HERD_PASSWORD } = process.env
  if (!HERD_HOST || !HERD_REMOTE_ROOT || !HERD_PASSWORD) throw Error('Set HERD_HOST, HERD_REMOTE_ROOT and HERD_PASSWORD')
  return JSON.stringify([realpathSync(root), HERD_HOST, HERD_REMOTE_ROOT])
}

export async function sync(root) {
  const scope = project(root)
  const snapshotId = randomUUID()
  const uploaded = await transport.sync(root, snapshotId)
  db.prepare('INSERT INTO snapshots VALUES (?, ?, ?)').run(snapshotId, scope, uploaded.directory)
  return { snapshotId, ...uploaded }
}

function lookup(taskId) {
  const task = db.prepare(`SELECT taskId, snapshotId, sessionId, directory FROM tasks
    JOIN snapshots USING(snapshotId) WHERE taskId = ? AND project = ?`).get(taskId, project())
  if (!task) throw Error('Unknown task for this project and host')
  return task
}

function args({ directory, sessionId, taskId }) {
  return [directory, sessionId, 'msg_' + taskId.replaceAll('-', '')]
}

async function dispatch({ snapshotId, directory, sessionId }, predecessor, text, mode) {
  const task = { taskId: randomUUID(), snapshotId, directory, sessionId }
  // Claim the turn before sending. A lost HTTP response must never replay a prompt.
  const inserted = db.prepare(`INSERT INTO tasks VALUES (?, ?, ?, ?)
    ON CONFLICT(predecessor) DO NOTHING`).run(task.taskId, snapshotId, sessionId, predecessor)
  if (!inserted.changes) {
    const { taskId } = db.prepare('SELECT taskId FROM tasks WHERE predecessor = ?').get(predecessor)
    return { ...lookup(taskId), submitted: false, reason: 'Already assigned; check this task instead' }
  }
  const [dir, session, message] = args(task)
  try {
    const send = mode === 'executor' ? worker.execute : worker.prompt
    await send(dir, session, text, message)
    return { ...task, mode, submitted: true }
  } catch (error) {
    return { ...task, state: 'unknown', error: error.message, advice: 'Check remote_status; do not resubmit' }
  }
}

export async function delegate(snapshotId, text, mode = 'agent') {
  const snapshot = db.prepare('SELECT * FROM snapshots JOIN lifecycle USING(snapshotId) WHERE snapshotId = ? AND project = ? AND retired=0').get(snapshotId, project())
  if (!snapshot) throw Error('Unknown snapshot for this project and host')
  const existing = db.prepare('SELECT sessionId FROM tasks WHERE predecessor = ?').get(snapshotId)
  const sessionId = existing?.sessionId ?? await worker.create(snapshot.directory)
  return dispatch({ ...snapshot, sessionId }, snapshotId, text, mode)
}

export async function followUp(taskId, text, mode = 'agent') {
  const task = lookup(taskId)
  const { state } = await worker.status(...args(task))
  if (!['completed', 'failed', 'cancelled'].includes(state)) throw Error(`Task is ${state}; wait for a terminal state`)
  return dispatch(task, taskId, text, mode)
}

async function query(taskId, operation, full) {
  const task = lookup(taskId)
  if (operation === worker.cancel && db.prepare('SELECT 1 FROM tasks WHERE predecessor = ?').get(taskId)) {
    throw Error('Cannot cancel a previous turn')
  }
  return { ...await operation(...args(task), full), ...task }
}

export const status = id => query(id, worker.status)
export const result = (id, full) => query(id, worker.result, full)
export const cancel = id => query(id, worker.cancel)

export async function artifact(taskId, path) {
  const task = lookup(taskId)
  const { download } = await import('./artifact.mjs')
  return download(task.directory, taskId, path)
}

export async function cleanup(days, apply) {
  const { remove } = await import('./cleanup.mjs')
  const cutoff = Math.floor(Date.now() / 1000) - days * 86400
  const rows = db.prepare(`SELECT snapshotId, retired, taskId FROM snapshots JOIN lifecycle USING(snapshotId)
    LEFT JOIN tasks USING(snapshotId) WHERE project=? AND touched < ? AND retired != 2
    AND NOT EXISTS (SELECT 1 FROM tasks child WHERE child.predecessor=tasks.taskId)`).all(project(), cutoff)
  const snapshots = [], skipped = []
  for (const { snapshotId, taskId, retired } of rows) {
    if (taskId && !retired && !['completed','failed','cancelled'].includes((await status(taskId)).state)) {
      skipped.push(snapshotId)
      continue
    }
    if (apply) {
      // Reserve before deleting so a concurrent follow-up cannot start in this workspace.
      const reserved = db.prepare('UPDATE lifecycle SET retired=1 WHERE snapshotId=? AND touched < ? AND retired != 2').run(snapshotId, cutoff)
      if (!reserved.changes) { skipped.push(snapshotId); continue }
      await remove(snapshotId)
      db.prepare('UPDATE lifecycle SET retired=2 WHERE snapshotId=?').run(snapshotId)
    }
    snapshots.push(snapshotId)
  }
  return { dryRun: !apply, snapshots, skipped }
}
