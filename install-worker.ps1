#requires -Version 7.4
param([Parameter(Mandatory)][string]$Root)
$ErrorActionPreference = 'Stop'
$name = 'HerdWorkerV2'
$user = [Security.Principal.WindowsIdentity]::GetCurrent()
$homeDir = Join-Path $env:LOCALAPPDATA 'Herd'
if ($Root -notmatch '^[a-z]:\\' -or $Root -match '["\r\n]') { throw 'Specify an absolute local workspace root' }
$Root = [IO.Path]::GetFullPath($Root).TrimEnd('\')
if ($Root.Length -lt 4) { throw 'Use a dedicated workspace folder' }
if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) { throw 'HerdWorkerV2 already registered' }
foreach ($dir in @($homeDir,$Root)) {
    $folder = [IO.Directory]::CreateDirectory($dir)
    for ($p=$folder; $p; $p=$p.Parent) {
        if ($p.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Linked install or workspace directory' }
    }
    if (Get-ChildItem -LiteralPath $dir -Force) { throw "Expected empty folder: $dir" }
    $acl = Get-Acl -LiteralPath $dir
    $acl.SetAccessRuleProtection($true,$false)
    foreach ($rule in $acl.Access) { $acl.RemoveAccessRuleSpecific($rule) }
    foreach ($id in @($user.User.Value,'S-1-5-18','S-1-5-32-544')) {
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
            [Security.Principal.SecurityIdentifier]::new($id),'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
    }
    [IO.FileSystemAclExtensions]::SetAccessControl($folder, $acl)
}
Copy-Item -LiteralPath "$PSScriptRoot\start-worker.ps1","$PSScriptRoot\read-worker.ps1" -Destination $homeDir
$argsLine = "-NoProfile -NonInteractive -WindowStyle Hidden -File `"$homeDir\start-worker.ps1`" -Root `"$Root`""
$action = New-ScheduledTaskAction -Execute "$PSHOME\pwsh.exe" -Argument $argsLine
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user.Name
$principal = New-ScheduledTaskPrincipal -UserId $user.Name -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([timespan]::Zero) -MultipleInstances IgnoreNew `
    -RestartCount 10 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Principal $principal -Settings $settings | Out-Null
Start-ScheduledTask -TaskName $name
