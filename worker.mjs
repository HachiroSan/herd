import { OpenCode } from '@opencode/client'
import { tunnel } from './transport.mjs'
import { setTimeout as delay } from 'node:timers/promises'

async function client() {
  const token = Buffer.from(`opencode:${process.env.HERD_PASSWORD}`).toString('base64')
  return OpenCode.make({ baseUrl: await tunnel(), headers: { authorization: `Basic ${token}` },
    fetch: (request, options) => fetch(request, { ...options, redirect: 'error', signal: AbortSignal.timeout(30000) }) })
}

export async function create(directory) {
  return (await (await client()).session.create({ location: { directory } })).id
}

export async function prompt(directory, sessionID, text, id) {
  const accepted = await (await client()).session.prompt({ sessionID, text, id })
  if (accepted.id !== id) throw Error('Unexpected worker message ID')
}

export async function execute(_, sessionID, command, id) {
  const api = await client()
  // session.shell waits for exit. The server owns the process once its message exists.
  const finished = api.session.shell({ sessionID, command, id }).then(() => true)
  if (!await Promise.race([finished, delay(2500, false, { ref: false })])) {
    const message = await api.session.message.get({ sessionID, messageID: id })
    if (message.type !== 'shell') throw Error('Shell not acknowledged')
  }
}

async function inspect(api, sessionID, id, details, full = false) {
  const input = { sessionID }
  const messages = []
  let cursor
  do {
    const page = await api.message.list({ sessionID, order: 'asc', cursor })
    messages.push(...page.data)
    cursor = page.data.length ? page.cursor.next : null
    if (messages.some(m => m.id === id && m.type === 'shell')) break
  } while (cursor)
  const start = messages.findIndex(m => m.id === id)
  if (start < 0) {
    const queued = (await api.session.inbox.list(input)).some(m => m.id === id)
    return { state: queued ? 'pending' : 'unknown' }
  }
  const job = messages[start]
  if (job.type === 'shell') {
    const state = job.status === 'running' ? 'running' : job.status === 'killed' ? 'cancelled'
      : job.status === 'exited' && job.exit === 0 ? 'completed' : 'failed'
    const result = { state, shellId: job.shellID, exitCode: job.exit, status: job.status }
    if (details) {
      const log = job.output?.output ?? ''
      result.output = full ? log : log.slice(-2000)
      result.truncated = Boolean(job.output?.truncated || result.output.length < log.length)
    }
    return result
  }
  const end = messages.findIndex((m, i) => i > start && ['user', 'shell'].includes(m.type))
  const turn = messages.slice(start, end < 0 ? undefined : end)
  const idle = turn.findLast(m => m.type === 'idle')
  const permissions = idle || end >= 0 ? [] : await api.permission.list(input)
  const state = idle ? { succeeded: 'completed', failed: 'failed', interrupted: 'cancelled' }[idle.outcome]
    : end >= 0 ? 'unknown' : permissions.length ? 'permission' : 'running'
  const outcome = { state, permissions, error: idle?.error }
  if (!details) return outcome
  const replies = turn.filter(m => m.type === 'assistant')
  const content = replies.flatMap(m => m.content)
  const text = content.filter(c => c.type === 'text').map(c => c.text).join('\n')
  const tools = content.filter(c => c.type === 'tool')
  const artifacts = tools.flatMap(c => c.state.content ?? [])
    .filter(c => c.type === 'file' && !c.uri.startsWith('data:'))
  if (!full) {
    const limit = 4000
    if (outcome.error) {
      const { response, message, ...error } = outcome.error
      outcome.error = { ...error, message: message.slice(0, limit) }
    }
    return { ...outcome, text: text.slice(0, limit), textTruncated: text.length > limit,
      artifacts: artifacts.map(({ type, uri, mime, name }) => ({ type, uri, mime, name })),
      counts: { assistantMessages: replies.length, toolCalls: tools.length, artifacts: artifacts.length } }
  }
  outcome.text = text
  outcome.artifacts = artifacts
  outcome.logs = tools.map(({ name, state }) => ({ name,
    status: state.status, error: state.error, output: state.content?.filter(c => c.type === 'text') }))
  const from = replies.find(m => m.snapshot?.start)?.snapshot.start
  const to = replies.findLast(m => m.snapshot?.end)?.snapshot.end
  if (from && to && from !== to) {
    try { outcome.patch = await api.session.diff({ sessionID, from, to }) }
    catch (error) { outcome.patchError = error.message }
  }
  return outcome
}

export const status = async (_, session, id) => inspect(await client(), session, id, false)
export const result = async (_, session, id, full = false) => inspect(await client(), session, id, true, full)

export async function cancel(directory, sessionID, id) {
  const api = await client()
  const before = await inspect(api, sessionID, id, false)
  if (before.shellId && before.state === 'running') await api.shell.remove({ id: before.shellId, location: { directory } })
  else if (before.state === 'pending') await api.session.inbox.cancel({ sessionID, inboxID: id })
  else if (['running', 'permission'].includes(before.state)) await api.session.interrupt({ sessionID })
  else return { ...before, requested: false }
  return { ...await inspect(api, sessionID, id, false), requested: true }
}
