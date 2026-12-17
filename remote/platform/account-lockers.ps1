# 列出占着账号目录里文件的进程（Restart Manager）。只读，不结束任何进程。
# 目录从环境变量 VPSC_ACCOUNT_DIR 传入；联接 / 符号链接不跟随（.ssh 等链回真实主目录的不算）。
# 输出 JSON 数组：[{ pid, name, path, cmd }]；cmd 只给调用方在内存里认程序，不写日志。
$ErrorActionPreference = 'Stop'
$dir = $env:VPSC_ACCOUNT_DIR
if (-not $dir -or -not (Test-Path -LiteralPath $dir -PathType Container)) { [Console]::Write('[]'); exit 0 }
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Collections.Generic;
public static class AccountLockers {
    [StructLayout(LayoutKind.Sequential)]
    struct Unique { public int Pid; public System.Runtime.InteropServices.ComTypes.FILETIME Start; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct Info {
        public Unique Process;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string App;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string Service;
        public int Type, Status, Session;
        [MarshalAs(UnmanagedType.Bool)] public bool Restartable;
    }
    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmStartSession(out uint h, int flags, string key);
    [DllImport("rstrtmgr.dll")] static extern int RmEndSession(uint h);
    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
    static extern int RmRegisterResources(uint h, uint nFiles, string[] files, uint nApps, IntPtr apps, uint nSvcs, string[] svcs);
    [DllImport("rstrtmgr.dll")] static extern int RmGetList(uint h, out uint needed, ref uint count, [In, Out] Info[] info, ref uint reasons);
    public static int[] Pids(string[] files) {
        uint h;
        if (RmStartSession(out h, 0, Guid.NewGuid().ToString()) != 0) throw new Exception("start");
        try {
            if (files.Length == 0) return new int[0];
            if (RmRegisterResources(h, (uint)files.Length, files, 0, IntPtr.Zero, 0, null) != 0) throw new Exception("register");
            for (int attempt = 0; attempt < 3; attempt++) {
                uint needed = 0, count = 0, reasons = 0;
                int r = RmGetList(h, out needed, ref count, null, ref reasons);
                if (r == 0) return new int[0];
                if (r != 234) throw new Exception("list");
                var info = new Info[needed]; count = needed;
                r = RmGetList(h, out needed, ref count, info, ref reasons);
                if (r == 234) continue;
                if (r != 0) throw new Exception("list");
                var pids = new List<int>();
                for (int i = 0; i < count; i++) pids.Add(info[i].Process.Pid);
                return pids.ToArray();
            }
            throw new Exception("list");
        } finally { RmEndSession(h); }
    }
}
'@
$files = New-Object System.Collections.Generic.List[string]
$stack = New-Object System.Collections.Generic.Stack[string]
$stack.Push($dir)
while ($stack.Count -and $files.Count -lt 5000) {
    foreach ($e in [IO.DirectoryInfo]::new($stack.Pop()).EnumerateFileSystemInfos()) {
        if ($e.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
        if ($e.Attributes -band [IO.FileAttributes]::Directory) { $stack.Push($e.FullName) }
        elseif ($files.Count -lt 5000) { $files.Add($e.FullName) }
    }
}
$out = @(foreach ($id in ([AccountLockers]::Pids($files.ToArray()) | Sort-Object -Unique)) {
    $p = Get-CimInstance Win32_Process -Filter "ProcessId=$id"
    if ($p) { [pscustomobject]@{ pid = [int]$id; name = [string]$p.Name; path = [string]$p.ExecutablePath; cmd = [string]$p.CommandLine } }
})
[Console]::Write((ConvertTo-Json -InputObject $out -Compress -Depth 2))
