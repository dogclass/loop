param([int] $Hold, [int] $OwnerPid)
$ErrorActionPreference = 'Stop'
$source = @'
using System;
using System.Runtime.InteropServices;
using System.Threading;
public static class JobPower {
    [DllImport("kernel32.dll")] static extern uint SetThreadExecutionState(uint flags);
    [DllImport("kernel32.dll")] static extern bool QueryUnbiasedInterruptTime(out ulong value);
    public static void Run(bool hold, int ownerPid) {
        using (var owner = System.Diagnostics.Process.GetProcessById(ownerPid)) {
        if (hold) SetThreadExecutionState(0x80000001);
        try {
            ulong ticks;
            while (!owner.HasExited && QueryUnbiasedInterruptTime(out ticks)) {
                Console.WriteLine(ticks / 10000);
                Console.Out.Flush();
                Thread.Sleep(500);
            }
        } finally {
            if (hold) SetThreadExecutionState(0x80000000);
        }
        }
    }
}
'@
# 编译一次缓存成 dll（按源码哈希命名，源码改了自动重编）；缓存坏了或写不进就当场编译，不影响功能。
$sha = [Security.Cryptography.SHA256]::Create()
$tag = -join ($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($source))[0..7] | ForEach-Object { $_.ToString('x2') })
$cacheDir = Join-Path $(if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { [IO.Path]::GetTempPath() }) 'vpsc\helpers'
$dll = Join-Path $cacheDir ('JobPower-' + $tag + '.dll')
$loaded = $false
if (Test-Path -LiteralPath $dll) { try { Add-Type -LiteralPath $dll; $loaded = $true } catch { } }
if (-not $loaded) {
  try {
    New-Item -ItemType Directory -Force -Path $cacheDir | Out-Null
    $tmp = $dll + '.' + $PID + '.tmp'
    Add-Type -TypeDefinition $source -OutputAssembly $tmp -OutputType Library
    Move-Item -LiteralPath $tmp -Destination $dll -Force
    Add-Type -LiteralPath $dll
  } catch { Add-Type -TypeDefinition $source }
}
[JobPower]::Run(($Hold -eq 1), $OwnerPid)
