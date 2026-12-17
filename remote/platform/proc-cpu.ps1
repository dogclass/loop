# List every process as "pid ppid cpu" (cpu = kernel + user time in 100ns units), one per line.
# Used by remote/proc-cpu.js through the long-lived host (ps-host.js) to tell a busy executor from a stuck one.
Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, KernelModeTime, UserModeTime | ForEach-Object {
    '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, ([uint64]$_.KernelModeTime + [uint64]$_.UserModeTime)
}
