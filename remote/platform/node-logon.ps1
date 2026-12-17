$ErrorActionPreference = 'Stop'
$name = $env:VPSC_TASK_NAME
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
if ($env:VPSC_TASK_ON -eq '1') {
    $action = New-ScheduledTaskAction -Execute $env:VPSC_TASK_NODE -Argument $env:VPSC_TASK_ARGS
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero)
    Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
} elseif (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $name -Confirm:$false
}
