import { win32 } from 'node:path'
import { ssh, check } from './transport.mjs'

export async function remove(id) {
  const root = process.env.HERD_REMOTE_ROOT
  if (!/^[a-z]:[\\/]/i.test(root) || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) throw Error('Invalid snapshot path')
  const target = win32.join(root, id).replaceAll("'", "''")
  const child = ssh(`$ErrorActionPreference='Stop'; $dir='${target}';
    if ([IO.Directory]::Exists($dir)) {
      for ($p=[IO.DirectoryInfo]::new($dir); $p; $p=$p.Parent) {
        if ($p.Attributes -band [IO.FileAttributes]::ReparsePoint) {throw 'Refusing linked workspace'}
      }
      $env:HERD_DELETE_TARGET=$dir
      & pwsh.exe -NoProfile -NonInteractive -Command 'Remove-Item -LiteralPath $env:HERD_DELETE_TARGET -Force -Recurse -ErrorAction Stop'
      exit $LASTEXITCODE
    }`)
  child.stdin.end()
  child.stdout.resume()
  await check(child)
}
