#requires -Version 7.4
$ErrorActionPreference = 'Stop'
if (![Console]::IsOutputRedirected -or !$env:SSH_CONNECTION) { throw 'Requires a non-interactive SSH channel' }
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$pipe = [IO.Pipes.NamedPipeClientStream]::new('.', "Herd-v2-$sid", 'In', 'Asynchronous', 'Identification')
$bytes = [byte[]]::new(32)
try {
    $pipe.Connect(5000)
    if ([IO.Pipes.PipesAclExtensions]::GetAccessControl($pipe).GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid) { throw 'Wrong pipe owner' }
    $timeout = [Threading.CancellationTokenSource]::new(10000)
    $pipe.ReadExactlyAsync($bytes, 0, 32, $timeout.Token).AsTask().GetAwaiter().GetResult() | Out-Null
    [Console]::OpenStandardOutput().Write($bytes, 0, 32)
} finally {
    [Array]::Clear($bytes)
    $pipe.Dispose()
}
