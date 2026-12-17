param([ValidatePattern('^(gemini:antigravity|vpsc-test:agy-[a-f0-9-]{36})$')][string]$Target = 'gemini:antigravity')
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class AgyCredential {
    [StructLayout(LayoutKind.Sequential)]
    struct Credential {
        public uint Flags, Type;
        public IntPtr TargetName, Comment;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
        public uint BlobSize;
        public IntPtr Blob;
    }
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    static extern bool CredReadW(string target, uint type, uint flags, out IntPtr result);
    [DllImport("advapi32.dll")]
    static extern void CredFree(IntPtr result);
    public static string Read(string target) {
        IntPtr ptr;
        if (!CredReadW(target, 1, 0, out ptr)) return "";
        try {
            var c = (Credential)Marshal.PtrToStructure(ptr, typeof(Credential));
            var bytes = new byte[c.BlobSize];
            Marshal.Copy(c.Blob, bytes, 0, bytes.Length);
            return Convert.ToBase64String(bytes);
        } finally { CredFree(ptr); }
    }
}
'@
[Console]::Write([AgyCredential]::Read($Target))
