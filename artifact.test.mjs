import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import test from 'node:test'

test('artifact download validates paths, streams bytes and never overwrites', { skip: process.platform !== 'win32' }, t => {
  const root = mkdtempSync(join(tmpdir(), 'herd-artifact-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const workspace = join(root, 'workspace')
  mkdirSync(workspace)
  const outside = join(root, 'outside')
  mkdirSync(outside)
  const name = "a'b.bin"
  const bytes = Buffer.from([0, 255, 10, 13, 0, 128])
  writeFileSync(join(workspace, name), bytes)
  writeFileSync(join(workspace, 'empty'), '')
  writeFileSync(join(outside, name), bytes)
  symlinkSync(outside, join(workspace, 'junction'), 'junction')
  copyFileSync(new URL('./artifact.mjs', import.meta.url), join(root, 'artifact.mjs'))
  writeFileSync(join(root, 'transport.mjs'), `
    import { spawn } from 'node:child_process'
    import { once } from 'node:events'
    export function ssh(script) {
      if (process.env.TRUNCATE === 'yes') return spawn(process.execPath, ['-e', 'process.stdout.write(Buffer.from([5,0,0,0,0,0,0,0,255]))'])
      return spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script,'utf16le').toString('base64')], {stdio:['ignore','pipe','ignore']})
    }
    export async function check(child) {
      const [code] = await once(child, 'close')
      if (code !== 0) throw Error('Remote exit ' + code)
    }
  `)
  const taskId = '12345678-1234-1234-1234-123456789abc'
  const destination = join(root, '.herd', 'artifacts', taskId)
  function run(path, truncate = false, task = taskId) {
    return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { download } from './artifact.mjs'
      try { console.log(JSON.stringify(await download(${JSON.stringify(workspace)}, ${JSON.stringify(task)}, ${JSON.stringify(path)}))) }
      catch (error) { console.log(JSON.stringify({error: error.message})) }
    `], { cwd: root, env: { ...process.env, USERPROFILE: root, HOME: root, TRUNCATE: truncate ? 'yes' : 'no' } }))
  }
  for (const path of ['../outside/a.bin', 'C:/secret', '/secret', '\\secret', 'x:stream', 'nested/../a.bin', 'nested/. /a.bin', 'NUL.txt', 'nested//a.bin']) {
    assert.match(run(path).error, /safe relative/)
  }
  assert.match(run(name, false, '../outside').error, /Invalid task ID/)
  const first = run(name)
  assert.equal(first.error, undefined)
  assert.equal(first.bytes, bytes.length)
  assert.deepEqual(readFileSync(first.path), bytes)
  assert.match(relative(destination, first.path), /^download-/)
  const second = run(name)
  assert.notEqual(second.path, first.path)
  assert.deepEqual(readFileSync(second.path), bytes)
  assert.equal(run('empty').bytes, 0)
  assert.match(run(`junction/${name}`).error, /Remote exit/)
  assert.match(run('junction').error, /Remote exit/)
  assert.match(run(name, true).error, /length mismatch/)
  assert.equal(readdirSync(destination).length, 3)
  const linkedTask = 'abcdef12-1234-1234-1234-123456789abc'
  symlinkSync(outside, join(destination, '..', linkedTask), 'junction')
  assert.match(run(name, false, linkedTask).error, /destination crosses/)
})
