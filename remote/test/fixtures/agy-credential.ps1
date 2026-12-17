param([ValidateSet('write','remove')][string]$Action,
      [Parameter(Mandatory)][ValidatePattern('^vpsc-test:agy-[a-f0-9-]{36}$')][string]$Target)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class Fixture {
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
    struct Credential {
        public uint Flags, Type;
        public string TargetName, Comment;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
        public uint BlobSize;
        public IntPtr Blob;
        public uint Persist, AttributeCount;
        public IntPtr Attributes, TargetAlias, UserName;
    }
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
    static extern bool CredWriteW(ref Credential c, uint flags);
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
    public static extern bool CredDeleteW(string target, uint type, uint flags);
    public static bool Write(string target, byte[] b) {
        var handle = GCHandle.Alloc(b, GCHandleType.Pinned);
        try {
            var c = new Credential { Type=1, TargetName=target, BlobSize=(uint)b.Length,
                Blob=handle.AddrOfPinnedObject(), Persist=1 };
            return CredWriteW(ref c, 0);
        } finally { handle.Free(); }
    }
}
'@
if ($Action -eq 'write') {
    if (![Fixture]::Write($Target, [Convert]::FromBase64String([Console]::In.ReadToEnd()))) { exit 1 }
} elseif (![Fixture]::CredDeleteW($Target, 1, 0)) { exit 1 }
