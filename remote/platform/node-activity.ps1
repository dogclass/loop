$ErrorActionPreference = 'Stop'
$source = @'
using System;
using System.Runtime.InteropServices;
public static class NodeActivity {
    [StructLayout(LayoutKind.Sequential)]
    struct Input { public uint Size, Tick; }
    [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref Input input);
    [StructLayout(LayoutKind.Sequential)]
    struct Supply { public byte AC, Flags, Percent, Saver; public uint Remaining, Full; }
    [DllImport("kernel32.dll")] static extern bool GetSystemPowerStatus(out Supply status);
    public static bool Battery() {
        Supply s;
        return GetSystemPowerStatus(out s) && s.AC == 0;
    }
    public static bool Active() {
        Input i = new Input();
        i.Size = (uint)Marshal.SizeOf(i);
        return GetLastInputInfo(ref i) && unchecked((uint)Environment.TickCount - i.Tick) < 120000;
    }
}
'@
# 编译一次缓存成 dll（按源码哈希命名，源码改了自动重编）；缓存坏了或写不进就当场编译，不影响功能。
$sha = [Security.Cryptography.SHA256]::Create()
$tag = -join ($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($source))[0..7] | ForEach-Object { $_.ToString('x2') })
$cacheDir = Join-Path $(if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { [IO.Path]::GetTempPath() }) 'vpsc\helpers'
$dll = Join-Path $cacheDir ('NodeActivity-' + $tag + '.dll')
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
if ([NodeActivity]::Active()) { 'active' }
if ([NodeActivity]::Battery()) { 'battery' }
