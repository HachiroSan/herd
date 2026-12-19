// Run on the PC. --restart deliberately stops only the verified Herd child.
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { timingSafeEqual } from 'node:crypto'

const helper = join(process.env.LOCALAPPDATA, 'Herd', 'read-worker.ps1')
const endpoint = 'http://127.0.0.1:4096/api/info'
const options = { timeout: 18000, stdio: ['ignore', 'pipe', 'ignore'] }
function credential() {
  const data = execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', helper],
    { ...options, env: { ...process.env, SSH_CONNECTION: 'local-test-only' }, maxBuffer: 64 })
  if (data.length !== 32) throw Error('Invalid frame')
  return data
}
async function check(key, expected) {
  const headers = {}
  if (key) headers.authorization = 'Basic ' + Buffer.from('opencode:' + key.toString('base64')).toString('base64')
  const response = await fetch(endpoint, { headers, redirect: 'error', signal: AbortSignal.timeout(4000) })
  await response.body.cancel()
  if (response.status !== expected) throw Error('Unexpected response')
}
function listener(stop = false) {
  const script = `
    $ErrorActionPreference='Stop'
    $tcp=@(Get-NetTCPConnection -State Listen -LocalPort 4096)
    if ($tcp.Count -ne 1 -or $tcp[0].LocalAddress -ne '127.0.0.1') {exit 1}
    $proc=Get-Process -Id $tcp[0].OwningProcess
    $parent=$proc.Parent
    if ($proc.Name -ne 'opencode' -or $parent.Name -ne 'pwsh' -or
        !$parent.CommandLine.Contains("$env:LOCALAPPDATA\\Herd\\start-worker.ps1") -or
        (Get-ScheduledTask HerdWorkerV2).State -ne 'Running') {exit 1}
    $proc.Id
    ${stop ? '$proc.Kill()' : ''}`
  return Number(execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], options))
}
let first, second
try {
  const pid = listener()
  await check(null, 401)
  first = credential()
  await check(first, 200)
  console.log(`Herd PID ${pid}, loopback only, anonymous 401, local IPC authenticated 200`)
  if (process.argv.includes('--restart')) {
    listener(true)
    for (let i = 0; i < 10; i++) {
      await delay(1000)
      try { second = credential(); break } catch { /* worker restarting */ }
    }
    if (!second || timingSafeEqual(first, second) || listener() === pid) throw Error('No rotation')
    await check(null, 401)
    await check(first, 401)
    await check(second, 200)
    console.log(`Recovered PID ${listener()}, old password 401, new password 200`)
  }
} catch {
  console.error('Worker verification failed. Check scheduled task, listener ownership and helper installation.')
  process.exitCode = 1
} finally {
  first?.fill(0)
  second?.fill(0)
}
