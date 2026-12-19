import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test from 'node:test'
import { sync } from './transport.mjs'
import { remove } from './cleanup.mjs'
import { symlinkSync, existsSync } from 'node:fs'
import { basename } from 'node:path'

test('sync uses verified gzip blobs and isolated workspace copies', { skip: process.platform !== 'win32' }, async t => {
  const temp = mkdtempSync(join(tmpdir(), 'herd-sync-'))
  const root = join(temp, 'source')
  const remote = join(temp, 'remote')
  const env = { PATH: process.env.PATH, HERD_HOST: process.env.HERD_HOST, HERD_REMOTE_ROOT: process.env.HERD_REMOTE_ROOT,
    HERD_TEST_CHANGE_FILE: process.env.HERD_TEST_CHANGE_FILE }
  t.after(() => {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(temp, { recursive: true, force: true })
  })
  // Windows spawn requires an executable; forward the encoded command with inherited pipes.
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
    Add-Type -OutputAssembly '${join(temp, 'ssh.exe').replaceAll("'", "''")}' -OutputType ConsoleApplication -TypeDefinition @'
using System;
using System.Diagnostics;
using System.IO;
class MockSSH {
    static int Main(string[] args) {
        var changed = Environment.GetEnvironmentVariable("HERD_TEST_CHANGE_FILE");
        if (changed != null) File.WriteAllText(changed, "bad");
        var p = Process.Start(new ProcessStartInfo("powershell.exe", args[args.Length-1].Substring("powershell.exe ".Length)) { UseShellExecute = false });
        p.WaitForExit(); return p.ExitCode;
    }
}
'@`])
  Object.assign(process.env, { PATH: `${temp}${delimiter}${env.PATH}`, HERD_HOST: 'mock', HERD_REMOTE_ROOT: remote })
  mkdirSync(join(root, 'nested'), { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: root })
  const bytes = Buffer.alloc(100_000, 0xff)
  const digest = createHash('sha256').update(bytes).digest('hex')
  writeFileSync(join(root, 'a.bin'), bytes)
  writeFileSync(join(root, 'nested', 'b file'), bytes)
  writeFileSync(join(root, 'empty'), '')
  writeFileSync(join(root, '.env'), 'secret')
  const first = await sync(root, randomUUID())
  assert.equal(first.uploadedFiles, 2)
  assert.equal(first.totalFiles, 3)
  assert.ok(first.uploadedBytes < bytes.length)
  assert.deepEqual(readFileSync(join(first.directory, 'nested', 'b file')), bytes)
  assert.equal(readFileSync(join(first.directory, 'empty')).length, 0)
  assert.equal(readdirSync(join(remote, '.blobs')).length, 2)
  assert.ok(!readdirSync(first.directory).includes('.env'))

  writeFileSync(join(first.directory, 'a.bin'), 'worker edit')
  const second = await sync(root, randomUUID())
  assert.equal(second.uploadedFiles, 0)
  assert.equal(second.uploadedBytes, 0)
  assert.deepEqual(readFileSync(join(second.directory, 'a.bin')), bytes)
  writeFileSync(join(root, 'empty'), 'new')
  const third = await sync(root, randomUUID())
  assert.equal(third.uploadedFiles, 1)
  assert.equal(readFileSync(join(third.directory, 'empty'), 'utf8'), 'new')
  symlinkSync(first.directory, join(third.directory, 'linked'), 'junction')
  await remove(basename(third.directory))
  assert.equal(existsSync(third.directory), false)
  assert.equal(readFileSync(join(first.directory, 'a.bin'), 'utf8'), 'worker edit')

  const changed = join(root, 'changed')
  writeFileSync(changed, 'old')
  const interrupted = randomUUID()
  process.env.HERD_TEST_CHANGE_FILE = changed
  await assert.rejects(sync(root, interrupted))
  delete process.env.HERD_TEST_CHANGE_FILE
  assert.ok(!readdirSync(remote).includes(interrupted))
  assert.equal(readdirSync(join(remote, '.blobs')).length, 3)

  writeFileSync(join(remote, '.blobs', digest), 'corrupt')
  const id = randomUUID()
  await assert.rejects(sync(root, id))
  assert.ok(!readdirSync(remote).includes(id))
})
