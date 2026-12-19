$ErrorActionPreference = 'Stop'
if (-not $env:OPENCODE_SERVER_PASSWORD) {
    throw 'Set OPENCODE_SERVER_PASSWORD for the worker account before starting Herd.'
}
$env:OPENCODE_SERVER_USERNAME = 'opencode'
$cache = Join-Path $env:LOCALAPPDATA 'Herd\packages'
if (!$env:npm_config_cache) { $env:npm_config_cache = Join-Path $cache 'npm' }
if (!$env:PIP_CACHE_DIR) { $env:PIP_CACHE_DIR = Join-Path $cache 'pip' }
if (!$env:NUGET_PACKAGES) { $env:NUGET_PACKAGES = Join-Path $cache 'nuget' }
Set-Location $HOME
& opencode serve --hostname 127.0.0.1 --port 4096
exit $LASTEXITCODE
