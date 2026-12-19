$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$cache = Join-Path ([IO.Path]::GetDirectoryName($directory)) '.blobs'
$suffix = [Guid]::NewGuid().ToString('N')
$stage = "$directory.$suffix.tmp"
$temp = Join-Path $cache "$suffix.tmp"

function Confirm-Blob($path, $digest) {
    $item = Get-Item -Force -LiteralPath $path
    if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Invalid blob: $digest"
    }
    $hasher = [Security.Cryptography.SHA256]::Create()
    try {
        $source = [IO.File]::OpenRead($path)
        try { $actual = [BitConverter]::ToString($hasher.ComputeHash($source)).Replace('-', '') }
        finally { $source.Dispose() }
        if ($actual -ne $digest) { throw "Invalid blob: $digest" }
    } finally { $hasher.Dispose() }
}

if (Test-Path -LiteralPath $directory) { throw 'Workspace already exists' }
[IO.Directory]::CreateDirectory($cache) | Out-Null
if ((Get-Item -Force -LiteralPath $cache).Attributes -band [IO.FileAttributes]::ReparsePoint) {
    throw 'Blob cache must not be a reparse point'
}
$inputStream = [Console]::OpenStandardInput()
$reader = [IO.BinaryReader]::new($inputStream)
$length = $reader.ReadInt32()
$manifest = ConvertFrom-Json -InputObject ([Text.Encoding]::UTF8.GetString($reader.ReadBytes($length)))
$seen = @{}
$missing = @(foreach ($file in $manifest) {
    if ($seen.ContainsKey($file.digest)) { continue }
    $seen[$file.digest] = $true
    $blob = Join-Path $cache $file.digest
    if ([IO.File]::Exists($blob)) { Confirm-Blob $blob $file.digest } else { $file }
})
[Console]::WriteLine(($missing.digest -join ' '))

try {
    if ($missing.Count) {
        $gzip = [IO.Compression.GZipStream]::new($inputStream, [IO.Compression.CompressionMode]::Decompress)
        try {
            $buffer = [byte[]]::new(65536)
            foreach ($file in $missing) {
                $blob = Join-Path $cache $file.digest
                $destination = [IO.File]::Open($temp, [IO.FileMode]::CreateNew)
                try {
                    $remaining = [long]$file.size
                    while ($remaining -gt 0) {
                        $count = $gzip.Read($buffer, 0, [int][Math]::Min($remaining, $buffer.Length))
                        if (!$count) { throw 'Truncated blob stream' }
                        $destination.Write($buffer, 0, $count)
                        $remaining -= $count
                    }
                } finally { $destination.Dispose() }
                Confirm-Blob $temp $file.digest
                try { [IO.File]::Move($temp, $blob) } catch [IO.IOException] {
                    Confirm-Blob $blob $file.digest
                    [IO.File]::Delete($temp)
                }
            }
            if ($gzip.ReadByte() -ne -1) { throw 'Unexpected trailing blob data' }
        } finally { $gzip.Dispose() }
    }

    [IO.Directory]::CreateDirectory($stage) | Out-Null
    foreach ($file in $manifest) {
        $target = [IO.Path]::Combine($stage, $file.path.Replace('/', '\'))
        [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target)) | Out-Null
        [IO.File]::Copy((Join-Path $cache $file.digest), $target)
    }
    [IO.Directory]::Move($stage, $directory)
} finally {
    [IO.File]::Delete($temp)
    if ([IO.Directory]::Exists($stage)) { [IO.Directory]::Delete($stage, $true) }
}
