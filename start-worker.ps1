#requires -Version 7.4
param([string]$Root = 'C:\Dev\work\POTF\Herd')
$ErrorActionPreference = 'Stop'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$exe = Join-Path $env:APPDATA 'npm\node_modules\@opencode\cli\bin\opencode.exe'
if (!(Test-Path -LiteralPath $exe)) { throw 'OpenCode V2 executable not found' }

# .NET's pipe factory does not expose PIPE_REJECT_REMOTE_CLIENTS. A NETWORK
# deny ACE would also reject some local processes started through OpenSSH.
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class HerdPipe {
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern SafeFileHandle CreateJobObject(IntPtr attributes, IntPtr name);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool SetInformationJobObject(SafeFileHandle job, int kind, byte[] data, int length);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool AssignProcessToJobObject(SafeFileHandle job, IntPtr process);
    public static SafeFileHandle Guard(IntPtr process) {
        // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: a stopped supervisor must not orphan the API.
        var job = CreateJobObject(IntPtr.Zero, IntPtr.Zero);
        var limits = new byte[IntPtr.Size == 8 ? 144 : 112];
        BitConverter.GetBytes(0x2000).CopyTo(limits, 16);
        if (job.IsInvalid || !SetInformationJobObject(job, 9, limits, limits.Length) ||
            !AssignProcessToJobObject(job, process)) throw new Win32Exception(Marshal.GetLastWin32Error());
        return job;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Security { public int length; public IntPtr descriptor; public int inherit; }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern SafePipeHandle CreateNamedPipe(string name, uint access, uint mode,
        uint count, uint output, uint input, uint timeout, ref Security security);
    public static NamedPipeServerStream Open(string sid) {
        var acl = new PipeSecurity();
        acl.SetSecurityDescriptorSddlForm("O:" + sid + "D:P(A;;GA;;;" + sid + ")");
        var pin = GCHandle.Alloc(acl.GetSecurityDescriptorBinaryForm(), GCHandleType.Pinned);
        try {
            var sa = new Security { length=Marshal.SizeOf<Security>(), descriptor=pin.AddrOfPinnedObject() };
            // DUPLEX | FIRST_PIPE_INSTANCE | OVERLAPPED; reject remote clients.
            var handle = CreateNamedPipe(@"\\.\pipe\Herd-v2-" + sid, 0x40080003, 8, 1, 4096, 32, 0, ref sa);
            if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
            return new NamedPipeServerStream(PipeDirection.InOut, true, false, handle);
        } finally { pin.Free(); }
    }
}
'@
$pipe = [HerdPipe]::Open($sid)
$http = [Net.Http.HttpClient]::new([Net.Http.HttpClientHandler]@{UseProxy=$false; AllowAutoRedirect=$false})
$http.Timeout = [TimeSpan]::FromSeconds(3)
$uri = 'http://127.0.0.1:4096/api/info'
function Get-Listener {
    Get-NetTCPConnection -State Listen -LocalPort 4096 -ErrorAction SilentlyContinue
}
try {
    [IO.Directory]::CreateDirectory($Root) | Out-Null
    for ($p=[IO.DirectoryInfo]::new($Root); $p; $p=$p.Parent) {
        if ($p.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Linked worker root' }
    }
    $cache = Join-Path $env:LOCALAPPDATA 'Herd\packages'
    if (!$env:npm_config_cache) { $env:npm_config_cache = Join-Path $cache 'npm' }
    if (!$env:PIP_CACHE_DIR) { $env:PIP_CACHE_DIR = Join-Path $cache 'pip' }
    if (!$env:NUGET_PACKAGES) { $env:NUGET_PACKAGES = Join-Path $cache 'nuget' }
    $pending = $pipe.WaitForConnectionAsync()
    while ($true) {
        if (Get-Listener) { throw 'Port 4096 occupied; refusing to attach to another process' }
        $bytes = [Security.Cryptography.RandomNumberGenerator]::GetBytes(32)
        $start = [Diagnostics.ProcessStartInfo]::new($exe, 'serve --hostname 127.0.0.1 --port 4096')
        $start.WorkingDirectory = $Root
        $start.UseShellExecute = $false
        $start.CreateNoWindow = $true
        $start.Environment['OPENCODE_SERVER_USERNAME'] = 'opencode'
        $start.Environment['OPENCODE_SERVER_PASSWORD'] = [Convert]::ToBase64String($bytes)
        $guard = $null
        $worker = [Diagnostics.Process]::Start($start)
        $start.Environment.Remove('OPENCODE_SERVER_PASSWORD') | Out-Null
        try {
            $guard = [HerdPipe]::Guard($worker.Handle)
            $ready = $false
            for ($i=0; $i -lt 60 -and !$worker.HasExited; $i++) {
                $listeners = @(Get-Listener)
                if ($listeners.Count) {
                    if ($listeners.Count -ne 1 -or $listeners[0].LocalAddress -ne '127.0.0.1' -or $listeners[0].OwningProcess -ne $worker.Id) {
                        throw 'Unexpected worker listener'
                    }
                    $response = $http.GetAsync($uri).GetAwaiter().GetResult()
                    $ready = $response.StatusCode -eq 401
                    $response.Dispose()
                    if (!$ready) { throw 'Worker did not enforce authentication' }
                    break
                }
                Start-Sleep -Milliseconds 300
            }
            while ($ready -and !$worker.HasExited) {
                if (!$pending.Wait(500)) { continue }
                try {
                    $pipe.Write($bytes, 0, 32)
                    # Wait for client close, but never let a stalled client block recovery.
                    $timeout = [Threading.CancellationTokenSource]::new(5000)
                    $pipe.ReadAsync([byte[]]::new(1),0,1,$timeout.Token).GetAwaiter().GetResult() | Out-Null
                } catch [IO.IOException], [OperationCanceledException] {
                    # SSH disconnected before the read completed.
                } finally {
                    if ($timeout) { $timeout.Dispose() }
                    $pipe.Disconnect()
                    $pending = $pipe.WaitForConnectionAsync()
                }
            }
        } finally {
            [Array]::Clear($bytes)
            if (!$worker.HasExited) { $worker.Kill($true); $worker.WaitForExit() }
            if ($guard) { $guard.Dispose() }
            $worker.Dispose()
        }
        Start-Sleep -Seconds 2
    }
} finally {
    $pipe.Dispose()
    $http.Dispose()
}
