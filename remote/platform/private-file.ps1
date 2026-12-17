param([string]$Action, [string]$File)
$ErrorActionPreference = 'Stop'
# One stderr line (UTF-8) with the failure reason; win32.js appends it to the error so app.log shows owner / junction / denied
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
trap { [Console]::Error.WriteLine('PRIVATE-IO ' + $_.Exception.GetType().Name + ': ' + $_.Exception.Message); exit 1 }
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
# Owner is the current user -> $true; BUILTIN\Administrators or SYSTEM -> $false (caller takes ownership back);
# anyone else -> throw. Under the built-in Administrator account (always elevated) new dirs/files are owned by the
# Administrators group (seen on a user machine 12-15). Both already control the whole machine, so trusting them widens nothing.
function Test-Owner($sd) {
    $owner = $sd.GetOwner([Security.Principal.SecurityIdentifier]).Value
    if ($owner -eq $sid.Value) { return $true }
    if ($owner -in @('S-1-5-32-544', 'S-1-5-18')) { return $false }
    throw 'Unsafe owner'
}
if ($Action -eq 'directory') {
    $acl = New-Object Security.AccessControl.DirectorySecurity
    $acl.SetOwner($sid)
    $acl.SetAccessRuleProtection($true, $false)
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
    if ([IO.Directory]::Exists($File)) {
        if ([IO.File]::GetAttributes($File) -band [IO.FileAttributes]::ReparsePoint) { throw 'Unsafe directory' }
        $null = Test-Owner ([IO.Directory]::GetAccessControl($File))
        [IO.Directory]::SetAccessControl($File, $acl)  # $acl carries the owner: takes it back from Administrators
    } else { [IO.Directory]::CreateDirectory($File, $acl) | Out-Null }
} elseif ($Action -eq 'append') {
    if ([IO.File]::GetAttributes($File) -band [IO.FileAttributes]::ReparsePoint) { throw 'Unsafe path' }
    $rights = [Security.AccessControl.FileSystemRights]'Read, ChangePermissions'
    $stream = [IO.FileStream]::new($File, [IO.FileMode]::Open, $rights, [IO.FileShare]::ReadWrite, 4096, [IO.FileOptions]::None)
    try {
        $private = New-Object Security.AccessControl.FileSecurity
        if (-not (Test-Owner $stream.GetAccessControl())) {
            # Changing the owner needs a TakeOwnership handle: reopen and re-check (win32.js also re-checks volume + file id)
            $stream.Dispose()
            $stream = [IO.FileStream]::new($File, [IO.FileMode]::Open, [Security.AccessControl.FileSystemRights]'Read, ChangePermissions, TakeOwnership',
                [IO.FileShare]::ReadWrite, 4096, [IO.FileOptions]::None)
            $null = Test-Owner $stream.GetAccessControl()
            $private.SetOwner($sid)
        }
        $private.SetAccessRuleProtection($true, $false)
        $private.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'Allow'))
        $stream.SetAccessControl($private)
    } finally { $stream.Dispose() }
} elseif ($Action -eq 'write') {
    $acl = New-Object Security.AccessControl.FileSecurity
    $acl.SetOwner($sid)
    $acl.SetAccessRuleProtection($true, $false)
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'Allow'))
    $bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())
    $stream = [IO.FileStream]::new($File, [IO.FileMode]::CreateNew, [Security.AccessControl.FileSystemRights]::Write,
        [IO.FileShare]::None, 4096, [IO.FileOptions]::None, $acl)
    try {
        try { $stream.Write($bytes, 0, $bytes.Length) } finally { $stream.Dispose() }
    } catch { [IO.File]::Delete($File); throw }
} else {
    if ([IO.File]::GetAttributes($File) -band [IO.FileAttributes]::ReparsePoint) { throw 'Unsafe path' }
    $stream = [IO.File]::OpenRead($File)
    try {
        $acl = $stream.GetAccessControl()
        $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
        if ((-not $acl.AreAccessRulesProtected -and $Action -ne 'read-owned') -or $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value -or
            $rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $sid.Value -or $rules[0].AccessControlType -ne 'Allow') { throw 'Unsafe ACL' }
        $buf = New-Object IO.MemoryStream
        try { $stream.CopyTo($buf); [Console]::Write([Convert]::ToBase64String($buf.ToArray())) } finally { $buf.Dispose() }
    } finally { $stream.Dispose() }
}
