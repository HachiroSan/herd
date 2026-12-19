import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, lstatSync, readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, win32 } from 'node:path'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGzip, gzipSync } from 'node:zlib'

export function ssh(script, options = []) {
  const host = process.env.HERD_HOST
  if (!/^[\w][\w.-]*$/.test(host ?? '')) throw Error('Invalid HERD_HOST alias')
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  return spawn('ssh', ['-oBatchMode=yes', '-oStrictHostKeyChecking=yes', '-oServerAliveInterval=15',
    '-oServerAliveCountMax=2', ...options, host, `powershell.exe -NoProfile -NonInteractive -EncodedCommand ${encoded}`],
  { stdio: ['pipe', 'pipe', 'inherit'] })
}

let connection
export function closeTunnel() {
  connection?.child?.kill()
  connection = undefined
}

async function open(entry) {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  server.close()
  await once(server, 'close')
  if (entry !== connection) throw Error('Tunnel closed')
  const child = entry.child = ssh("[Console]::WriteLine('ready'); [Console]::ReadLine() | Out-Null",
    ['-T', '-oExitOnForwardFailure=yes', '-L', `127.0.0.1:${port}:127.0.0.1:4096`])
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => child.kill(), 20000)
    child.once('error', reject)
    child.once('close', () => {
      clearTimeout(timer)
      if (entry === connection) connection = undefined
      reject(Error('SSH tunnel closed before ready'))
    })
    child.stdout.setEncoding('utf8')
    let output = ''
    child.stdout.on('data', chunk => {
      output += chunk
      if (/^ready\r?$/m.test(output)) { clearTimeout(timer); resolve() }
    })
  })
  return `http://127.0.0.1:${port}`
}

export function tunnel() {
  if (!connection) {
    const entry = connection = {}
    entry.ready = open(entry).catch(error => {
      if (entry === connection) closeTunnel()
      throw error
    })
  }
  return connection.ready
}

export function files(root) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (git('rev-parse', '--show-prefix').trim()) throw Error('Start Herd at the Git project root')
  const paths = git('ls-files', '-z', '--cached', '--others', '--exclude-standard', '--deduplicate').split('\0')
  return paths.filter(path => {
    if (!path || /(^|\/)(\.git|\.graymatter|\.herd|\.env(\..*)?|\.npmrc|id_rsa|id_ed25519|[^/]+\.(pem|key|pfx))($|\/)/i.test(path)) return false
    let current = root
    for (const part of path.split('/')) {
      current += '/' + part
      const stat = lstatSync(current, { throwIfNoEntry: false })
      if (!stat) return false
      if (stat.isSymbolicLink()) throw Error(`Unsupported link: ${path}`)
    }
    if (!lstatSync(current).isFile()) throw Error(`Unsupported submodule or special file: ${path}`)
    return true
  })
}

export async function check(child) {
  const [code] = await once(child, 'close')
  if (code !== 0) throw Error(`${child.spawnfile} exited with ${code}`)
}

// Keep EncodedCommand below the Windows default SSH shell's command-line limit.
const receiver = gzipSync(readFileSync(new URL('./sync.ps1', import.meta.url))).toString('base64')
const receiveSnapshot = `$stream = [IO.MemoryStream]::new([Convert]::FromBase64String('${receiver}'))
$gzip = [IO.Compression.GZipStream]::new($stream, [IO.Compression.CompressionMode]::Decompress)
& ([scriptblock]::Create([IO.StreamReader]::new($gzip).ReadToEnd()))`

export async function sync(root, id) {
  const base = process.env.HERD_REMOTE_ROOT
  if (!/^[a-z]:[\\/]/i.test(base ?? '') || typeof id !== 'string' ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) throw Error('Invalid workspace path')
  const directory = win32.join(base, id)
  const paths = files(root)
  if (!paths.length) throw Error('Empty snapshot')

  const manifest = []
  const blobs = new Map()
  for (const path of paths) {
    if (path.split('/').some(part => /[<>:"\\|?*\x00-\x1f]|[. ]$|^(?:con|prn|aux|nul|(?:com|lpt)[1-9\u00b9\u00b2\u00b3]) *(?:\.|$)/i.test(part))) {
      throw Error(`Unsupported Windows path: ${path}`)
    }
    const hash = createHash('sha256')
    let size = 0
    for await (const chunk of createReadStream(join(root, path))) {
      hash.update(chunk)
      size += chunk.length
    }
    const digest = hash.digest('hex')
    manifest.push({ path, digest, size })
    if (!blobs.has(digest)) blobs.set(digest, path)
  }

  // Frame the manifest so PowerShell can switch to binary gzip on the same SSH pipe.
  const metadata = Buffer.from(JSON.stringify(manifest))
  const length = Buffer.alloc(4)
  length.writeInt32LE(metadata.length)
  const remote = ssh(`$directory='${directory.replaceAll("'", "''")}'\n${receiveSnapshot}`, ['-T'])
  const output = createInterface({ input: remote.stdout })
  const done = check(remote)
  let uploadedFiles = 0
  let uploadedBytes = 0
  async function* send() {
    yield length
    yield metadata
    const [reply] = await missingReply
    const missing = reply === '' ? [] : reply.split(' ')
    if (new Set(missing).size !== missing.length || missing.some(hash => !blobs.has(hash))) {
      throw Error('Invalid missing blobs reply')
    }
    uploadedFiles = missing.length
    if (!uploadedFiles) return
    async function* contents() {
      for (const hash of missing) yield* createReadStream(join(root, blobs.get(hash)))
    }
    for await (const chunk of Readable.from(contents()).compose(createGzip())) {
      uploadedBytes += chunk.length
      yield chunk
    }
  }
  const missingReply = Promise.race([once(output, 'line'), done.then(() => { throw Error('SSH did not request blobs') })])
  missingReply.catch(() => {})
  try {
    await Promise.all([done, pipeline(send(), remote.stdin)])
  } catch (error) {
    remote.kill()
    throw error
  } finally {
    output.close()
  }
  return { directory, uploadedFiles, uploadedBytes, totalFiles: paths.length }
}
