import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import * as tasks from './tasks.mjs'
import { closeTunnel } from './transport.mjs'

const server = new McpServer({ name: 'herd', version: '0.2.0' }, { instructions:
  'For trusted projects with permission to offload, sync before expensive builds/tests. Prefer remote_execute for exact shell commands; use remote_delegate for reasoning. Continue independent work, then check compact results before reporting success. Never replay an uncertain submission. Ask before cleanup or applying patches.' })
const taskId = z.uuid()
const prompt = z.string().trim().min(1)
function tool(name, description, inputSchema, run) {
  server.registerTool('remote_' + name, { description, inputSchema }, async input => ({
    content: [{ type: 'text', text: JSON.stringify(await run(input)) }]
  }))
}
tool('sync', 'Upload this Git working copy including nonignored new files to a fresh PC directory.', {}, () => tasks.sync(process.cwd()))
tool('delegate', 'Assign one task per snapshot. Include commands and ask for artifact paths.', { snapshotId: z.uuid(), prompt }, a => tasks.delegate(a.snapshotId, a.prompt))
tool('execute', 'Run an authorized shell command on the PC without model inference. Use a fresh snapshot.', { snapshotId: z.uuid(), command: prompt }, a => tasks.delegate(a.snapshotId, a.command, 'executor'))
tool('continue', 'After the latest task finishes, pass either an agent prompt or an exact executor command, never both.',
  { taskId, prompt: prompt.optional(), command: prompt.optional() }, a => {
    if (Boolean(a.prompt) === Boolean(a.command)) throw Error('Supply exactly one prompt or command')
    return tasks.followUp(a.taskId, a.command ?? a.prompt, a.command ? 'executor' : 'agent')
  })
tool('status', 'Check worker progress and pending permissions.', { taskId }, a => tasks.status(a.taskId))
tool('result', 'Read compact outcome; request full only for detailed logs or patches.', { taskId, full: z.boolean().default(false) }, a => tasks.result(a.taskId, a.full))
tool('artifact', 'Download one workspace-relative file to local Herd storage.', { taskId, path: z.string().min(1) }, a => tasks.artifact(a.taskId, a.path))
tool('cleanup', 'Preview stale project snapshots. Set apply only after approval to delete workspaces and artifacts.', { days: z.number().int().min(1).max(3650).default(14), apply: z.boolean().default(false) }, a => tasks.cleanup(a.days, a.apply))
tool('cancel', 'Request cancellation and check worker state.', { taskId }, a => tasks.cancel(a.taskId))
const stdio = new StdioServerTransport()
await server.connect(stdio)
process.stdin.once('end', closeTunnel)
process.once('exit', closeTunnel)
