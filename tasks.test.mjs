import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

test('lost acknowledgement survives a bridge restart without a second build', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'herd-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  copyFileSync(new URL('./tasks.mjs', import.meta.url), join(cwd, 'tasks.mjs'))
  writeFileSync(join(cwd, 'transport.mjs'), `export const sync = () => ({directory:'C:/worker'})`)
  writeFileSync(join(cwd, 'cleanup.mjs'), `export const remove = () => {}`)
  writeFileSync(join(cwd, 'worker.mjs'), `
    import { appendFileSync, readFileSync } from 'node:fs'
    export const create = () => 'session1'
    export function prompt(dir, session, text, message) {
      appendFileSync('jobs', JSON.stringify({dir, session, text, message}) + '\\n')
      throw Error('connection lost')
    }
    export const status = () => ({state:'completed'})
    export const execute = (dir, session, command, id) => prompt(dir, session, 'shell:' + command, id)
    export const result = (dir, session, message) => ({
      job: readFileSync('jobs','utf8').trim().split('\\n').map(JSON.parse).find(j => j.message === message)
    })
    export const cancel = () => ({state:'cancelled'})
  `)
  function run(expression, host = 'pc') {
    return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
      import * as tasks from './tasks.mjs'
      try { console.log(JSON.stringify(await tasks.${expression})) }
      catch (err) { console.log(JSON.stringify({error:err.message})) }
    `], { cwd, env: { ...process.env, HOME: cwd, USERPROFILE: cwd, HERD_HOST: host,
      HERD_REMOTE_ROOT: 'C:/worker', HERD_PASSWORD: 'test', NODE_NO_WARNINGS: '1' } }))
  }
  const { snapshotId } = run(`sync('.')`)
  const submit = `delegate('${snapshotId}', 'build')`
  const { state, taskId } = run(submit)
  assert.equal(state, 'unknown')
  assert.equal(run(submit).taskId, taskId)
  assert.match(run(`status('${taskId}')`, 'other').error, /Unknown task/)
  const next = run(`followUp('${taskId}', 'debug')`)
  assert.equal(next.sessionId, 'session1')
  assert.notEqual(next.taskId, taskId)
  assert.equal(run(`result('${taskId}')`).job.text, 'build')
  assert.equal(run(`result('${next.taskId}')`).job.text, 'debug')
  assert.match(run(`cancel('${taskId}')`).error, /previous turn/)
  assert.equal(readFileSync(join(cwd, 'jobs'), 'utf8').trim().split('\n').length, 2)
  const shell = run(`followUp('${next.taskId}', 'npm test', 'executor')`)
  assert.equal(run(`result('${shell.taskId}')`).job.text, 'shell:npm test')
  assert.deepEqual(run('cleanup(14, false)').snapshots, [])
  const db = new DatabaseSync(join(cwd, '.herd', 'tasks.sqlite'))
  db.exec('UPDATE lifecycle SET touched=0')
  db.close()
  assert.deepEqual(run('cleanup(14, false)').snapshots, [snapshotId])
  assert.deepEqual(run('cleanup(14, true)').snapshots, [snapshotId])
  assert.deepEqual(run('cleanup(14, false)').snapshots, [])
  assert.match(run(`followUp('${shell.taskId}', 'debug')`).error, /retired/)
})
