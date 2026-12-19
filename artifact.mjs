import { createWriteStream } from 'node:fs'
import { lstat, mkdir, mkdtemp, rm, rmdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, win32 } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { check, ssh } from './transport.mjs'

function safePart(part) {
  return part && !/[<>:"|?*\x00-\x1f]|[. ]$/.test(part)
    && !/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9\u00b9\u00b2\u00b3]) *(?:\.|$)/i.test(part)
}

function readScript(target) {
  return String.raw`
$ErrorActionPreference = 'Stop'
$target = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(target).toString('base64')}'))
$current = $target.Substring(0, 3)
foreach ($part in $target.Substring(3).Split('\')) {
  if ([IO.File]::GetAttributes($current) -band [IO.FileAttributes]::ReparsePoint) { throw 'Artifact path crosses a reparse point' }
  $current = [IO.Path]::Combine($current, $part)
}
if ([IO.File]::GetAttributes($target) -band ([IO.FileAttributes]::ReparsePoint -bor [IO.FileAttributes]::Directory)) {
  throw 'Artifact must be a regular file'
}
# Check the opened handle too: an ancestor may have changed since GetAttributes.
Add-Type @'
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;
public static class HerdArtifact {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
  public static extern uint GetFinalPathNameByHandle(SafeFileHandle file, StringBuilder path, uint size, uint flags);
}
'@
$file = [IO.File]::Open($target, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
try {
  $actual = New-Object Text.StringBuilder 32768
  $size = [HerdArtifact]::GetFinalPathNameByHandle($file.SafeFileHandle, $actual, $actual.Capacity, 0)
  if ($size -eq 0 -or $size -ge $actual.Capacity -or !$actual.ToString().Equals('\\?\' + $target, [StringComparison]::Ordinal)) {
    throw 'Artifact path does not match the opened file (use exact casing)'
  }
  $output = [Console]::OpenStandardOutput()
  $output.Write([BitConverter]::GetBytes($file.Length), 0, 8)
  $file.CopyTo($output)
  $output.Flush()
} finally { $file.Dispose() }
`
}

export async function download(directory, taskId, path) {
  const parts = path.split(/[/\\]/)
  if (!parts.every(safePart)) throw Error('Artifact path must be a safe relative Windows path')
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(taskId)) throw Error('Invalid task ID')
  directory = directory.replaceAll('/', '\\')
  if (!/^[a-z]:\\/i.test(directory) || !directory.slice(3).split('\\').every(safePart)) throw Error('Invalid workspace path')
  const target = win32.join(directory[0].toUpperCase() + directory.slice(1), ...parts)

  let parent = homedir()
  for (const part of ['.herd', 'artifacts', taskId]) {
    parent = join(parent, part)
    await mkdir(parent, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error })
    if (!(await lstat(parent)).isDirectory()) throw Error('Artifact destination crosses a link or non-directory')
  }
  const folder = await mkdtemp(join(parent, 'download-'))
  const output = join(folder, parts.at(-1))
  let child, exited, written, created = false, bytes = 0
  try {
    child = ssh(readScript(target), ['-T', '-n'])
    exited = check(child)
    const destination = createWriteStream(output, { flags: 'wx', mode: 0o600 })
    destination.once('open', () => { created = true })
    written = pipeline(child.stdout, async function* (source) {
      let header = Buffer.alloc(0)
      let expected
      for await (let chunk of source) {
        if (expected === undefined) {
          const size = Math.min(8 - header.length, chunk.length)
          header = Buffer.concat([header, chunk.subarray(0, size)])
          if (header.length < 8) continue
          expected = Number(header.readBigUInt64LE())
          if (!Number.isSafeInteger(expected)) throw Error('Invalid artifact length')
          chunk = chunk.subarray(size)
        }
        bytes += chunk.length
        if (bytes > expected) throw Error('Artifact length mismatch')
        yield chunk
      }
      await exited
      if (bytes !== expected) throw Error('Artifact length mismatch')
    }, destination)
    await Promise.all([exited, written])
    return { path: output, bytes }
  } catch (error) {
    child?.kill()
    await Promise.allSettled([exited, written])
    if (created) await rm(output, { force: true })
    await rmdir(folder).catch(cleanup => { if (cleanup.code !== 'ENOTEMPTY') throw cleanup })
    throw error
  }
}
