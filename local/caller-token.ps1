# Windows 的 mode=0600 不会收紧 DACL。创建文件时就指定当前 SID，避免先写秘密再改权限的空窗。
param([Parameter(Mandatory=$true)][string]$TokenPath, [switch]$Create, [switch]$Seal, [switch]$PrivateDirectory)
$ErrorActionPreference = 'Stop'
if ($Seal) { Add-Type -AssemblyName System.Security }
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
if ($PrivateDirectory) {
    $suffix = [Guid]::NewGuid().ToString('N')
    $TokenPath += $suffix
    if ([IO.Directory]::Exists($TokenPath) -or [IO.File]::Exists($TokenPath)) { throw 'Backup path already exists' }
    $acl = New-Object Security.AccessControl.DirectorySecurity
    $acl.SetOwner($sid)
    $acl.SetAccessRuleProtection($true, $false)
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
    [IO.Directory]::CreateDirectory($TokenPath, $acl) | Out-Null
    $item = Get-Item -LiteralPath $TokenPath -Force
    if (-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unsafe backup directory' }
    $icacls = Join-Path $env:SystemRoot 'System32/icacls.exe'
    & $icacls $TokenPath '/verify' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Cannot secure backup directory' }
    $acl = Get-Acl -LiteralPath $TokenPath
    $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
    if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value -or
        -not $acl.AreAccessRulesProtected -or $rules.Count -ne 1 -or
        $rules[0].IdentityReference.Value -ne $sid.Value -or $rules[0].AccessControlType -ne 'Allow' -or
        [int]$rules[0].InheritanceFlags -ne 3) { throw 'Unsafe backup ACL' }
    return $suffix
}
if ($Create -and -not [IO.File]::Exists($TokenPath)) {
    $acl = New-Object Security.AccessControl.FileSecurity
    $acl.SetOwner($sid)
    $acl.SetAccessRuleProtection($true, $false)
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'Allow'))
    $tmp = $TokenPath + '.' + [Guid]::NewGuid()
    $stream = [IO.File]::Create($tmp, 4096, [IO.FileOptions]::None, $acl)
    try {
        try {
            $bytes = New-Object byte[] 32
            $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
            try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
            $text = [BitConverter]::ToString($bytes).Replace('-', '').ToLowerInvariant()
            $encoded = [Text.Encoding]::ASCII.GetBytes($text)
            if ($Seal) {
                $encoded = [Security.Cryptography.ProtectedData]::Protect($encoded, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
            }
            $stream.Write($encoded, 0, $encoded.Length)
        } finally { $stream.Dispose() }
        try { [IO.File]::Move($tmp, $TokenPath) }
        catch [IO.IOException] { if (-not [IO.File]::Exists($TokenPath)) { throw } }
    } finally { [IO.File]::Delete($tmp) }
}
$item = Get-Item -LiteralPath $TokenPath -Force
if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unsafe caller token path' }
# 在同一个只读句柄上验 ACL、读内容，避免两次按路径打开之间文件被替换。
$stream = [IO.File]::OpenRead($TokenPath)
try {
    $acl = $stream.GetAccessControl()
    if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value -or
        -not $acl.AreAccessRulesProtected) { throw 'Unsafe caller token owner or ACL' }
    $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
    if ($rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $sid.Value -or
        $rules[0].AccessControlType -ne 'Allow') { throw 'Unsafe caller token ACL' }
    if ($Seal) {
        if ($stream.Length -gt 8192) { throw 'Invalid sealed seed' }
        $blob = New-Object IO.MemoryStream
        try {
            $stream.CopyTo($blob)
            $bytes = [Security.Cryptography.ProtectedData]::Unprotect($blob.ToArray(), $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
            return [Text.Encoding]::ASCII.GetString($bytes)
        } finally { $blob.Dispose() }
    }
    if ($stream.Length -gt 128) { throw 'Invalid caller token' }
    $reader = [IO.StreamReader]::new($stream)
    try { $reader.ReadToEnd() } finally { $reader.Dispose() }
} finally { $stream.Dispose() }
