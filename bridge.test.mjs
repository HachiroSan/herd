import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { files } from './transport.mjs'

test('stdio exposes both modes, artifact and cleanup tools and rejects invalid task IDs', async t => {
  const c = new Client({ name: 'test', version: '1' })
  await c.connect(new StdioClientTransport({ command: process.execPath, args: ['index.mjs'] }))
  t.after(() => c.close())
  assert.deepEqual((await c.listTools()).tools.map(t => t.name).sort(),
    ['remote_artifact', 'remote_cancel', 'remote_cleanup', 'remote_continue', 'remote_delegate', 'remote_execute', 'remote_result', 'remote_status', 'remote_sync'])
  assert.equal((await c.callTool({ name: 'remote_status', arguments: { taskId: 'invalid' } })).isError, true)
})

test('snapshot selects edited and new files but not deleted, ignored or .env files', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'herd-git-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd })
  git('init', '-q')
  for (const file of ['edited', 'deleted', '.env.local']) writeFileSync(join(cwd, file), 'old')
  git('add', '-f', '.')
  rmSync(join(cwd, 'deleted'))
  for (const file of ['edited', 'new file', 'ignored']) writeFileSync(join(cwd, file), 'new')
  writeFileSync(join(cwd, '.gitignore'), 'ignored\n')
  assert.deepEqual(files(cwd).sort(), ['.gitignore', 'edited', 'new file'])
})

test('V2 client reads only the requested turn and does not return reasoning', async t => {
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (specifier === './transport.mjs') return { shortCircuit: true, url: 'data:text/javascript,export const tunnel=()=>"http://localhost"' }
    return next(specifier, context)
  } })
  t.after(() => hooks.deregister())
  process.env.HERD_PASSWORD = 'test'
  const worker = await import('./worker.mjs')
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(new Headers(options.headers).get('authorization'), 'Basic b3BlbmNvZGU6dGVzdA==')
    if (url.pathname.endsWith('/shell')) {
      assert.deepEqual(JSON.parse(options.body), { command: 'npm test', id: 'msg_shell' })
      return new Response(null, { status: 204 })
    }
    if (url.pathname.endsWith('/prompt')) return Response.json({ data: { id: JSON.parse(options.body).id } })
    assert.equal(url.pathname, '/api/session/ses_test/message')
    return Response.json({ data: [
      { id: 'msg_a', type: 'user' },
      { type: 'assistant', content: [{ type: 'reasoning', text: 'hidden' }, { type: 'text', text: 'built' }] },
      { type: 'idle', outcome: 'succeeded' }, { type: 'user', id: 'msg_b' },
      { type: 'idle', outcome: 'failed' },
      { type: 'shell', id: 'msg_shell', status: 'exited', exit: 1, output: { output: 'x'.repeat(3000) } }
    ], cursor: {} })
  })
  await worker.prompt('.', 'ses_test', 'build', 'msg_a')
  const result = await worker.result('.', 'ses_test', 'msg_a')
  assert.equal(result.state, 'completed')
  assert.equal(result.text, 'built')
  assert.equal('logs' in result, false)
  assert.deepEqual((await worker.result('.', 'ses_test', 'msg_a', true)).logs, [])
  assert.equal((await worker.status('.', 'ses_test', 'msg_b')).state, 'failed')
  await worker.execute('.', 'ses_test', 'npm test', 'msg_shell')
  const command = await worker.result('.', 'ses_test', 'msg_shell')
  assert.equal(command.state, 'failed')
  assert.equal(command.exitCode, 1)
  assert.equal(command.output.length, 2000)
  assert.equal(command.truncated, true)
  assert.equal((await worker.result('.', 'ses_test', 'msg_shell', true)).output.length, 3000)
})
