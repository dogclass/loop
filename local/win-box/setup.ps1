param([Parameter(Mandatory=$true)][string]$StateDir, [string[]]$Allow, [string[]]$Deny)
. (Join-Path $PSScriptRoot 'acl.ps1')
try {
    Log '开始设置'
    foreach ($p in $Allow) {
        Absolute $p
        if ($p -eq [IO.Path]::GetPathRoot($p) -or !(Test-Path -LiteralPath $p -PathType Container)) { throw '放行目录无效' }
    }
    foreach ($p in $Deny) {
        Absolute $p
        if ($p -notmatch '^[A-Za-z]:\\$' -or $p -eq ($env:SystemDrive + '\')) { throw '拒绝盘无效' }
    }
    $identity = Get-LocalUser -Name $user -ErrorAction SilentlyContinue
    if (Test-Path $journal) {
        $oldSid = (Get-Item $journal).GetValue('SID')
        if ($oldSid -and (!$identity -or $oldSid -ne $identity.SID.Value)) { throw '还有旧账户的权限，请先撤销' }
    }
    $bytes = New-Object byte[] 32
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    $pw = 'Vb9!' + [Convert]::ToBase64String($bytes)
    $sec = ConvertTo-SecureString $pw -AsPlainText -Force
    if ($identity) {
        Set-LocalUser -SID $identity.SID -Password $sec
    } else {
        $identity = New-LocalUser -Name $user -Password $sec -AccountNeverExpires -Description 'VPS 控制台执行者'
    }
    Enable-LocalUser -SID $identity.SID
    Set-LocalUser -SID $identity.SID -PasswordNeverExpires $true -UserMayChangePassword $false
    $sid = $identity.SID.Value
    $users = 'S-1-5-32-545'
    foreach ($group in Get-LocalGroup) {
        $member = @(Get-LocalGroupMember -Group $group | Where-Object { $_.SID.Value -eq $sid }).Count -gt 0
        if ($group.SID.Value -eq $users) {
            if (!$member) { Add-LocalGroupMember -Group $group -Member $identity }
        } elseif ($member) { Remove-LocalGroupMember -Group $group -Member $identity }
    }
    if (!(Test-Path $hiddenKey)) { New-Item -Force $hiddenKey | Out-Null }
    New-ItemProperty -LiteralPath $hiddenKey -Name $user -Value 0 -PropertyType DWord -Force | Out-Null
    Log '账户已配置，只属于本机 Users 组，已隐藏'
    Add-Type -AssemblyName System.Security
    $enc = [Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($pw), $null, 'CurrentUser')
    [IO.File]::WriteAllBytes((Join-Path $StateDir 'runner.key'), $enc)
    $cred = New-Object Management.Automation.PSCredential(".\$user", $sec)
    $proc = Start-Process -FilePath "$env:SystemRoot\System32\cmd.exe" -ArgumentList '/d /c exit' -Credential $cred -LoadUserProfile -WindowStyle Hidden -Wait -PassThru -WorkingDirectory $env:SystemRoot
    $profileKey = "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\$sid"
    $profileDir = (Get-ItemProperty -LiteralPath $profileKey).ProfileImagePath
    if (($null -ne $proc.ExitCode -and $proc.ExitCode -ne 0) -or !(Test-Path -LiteralPath $profileDir -PathType Container)) { throw '创建用户目录失败' }
    Log 'DPAPI 密码已保存，用户目录已创建'
    if (!(Test-Path $journal)) { New-Item -Force $journal | Out-Null }
    New-ItemProperty -LiteralPath $journal -Name SID -Value $sid -Force | Out-Null
    $records = Get-Item $journal
    foreach ($name in $records.GetValueNames()) {
        $entry = $records.GetValue($name)
        if ($entry -like 'G*' -and $Allow -notcontains $entry.Substring(1)) {
            $old = $entry.Substring(1)
            if (!(Test-Path -LiteralPath ([IO.Path]::GetPathRoot($old)))) { throw "需要接回磁盘后撤销旧放行 $old" }
            if (Test-Path -LiteralPath $old) { ChangeAcl $old '/remove:g' ''; Log "已撤旧放行 $old" }
            Remove-ItemProperty -LiteralPath $journal -Name $name
        }
    }
    foreach ($p in $Allow) {
        RememberAcl $p 'G'
        ChangeAcl $p '/grant:r' ':(OI)(CI)RX'
        Log "放行读和执行 $p"
    }
    $protectedCount = 0
    foreach ($root in $Deny) {
        RememberAcl $root 'D'
        Log "正在设置盘根拒绝 $root ，传播可能需要约半小时"
        ChangeAcl $root '/deny' ':(OI)(CI)F'
        Log "盘根拒绝已完成，扫描关闭继承的目录 $root"
        $stack = New-Object 'Collections.Generic.Stack[string]'
        $stack.Push($root)
        while ($stack.Count) {
            $parent = $stack.Pop()
            try { $children = [IO.Directory]::GetDirectories($parent) }
            catch [UnauthorizedAccessException] { continue }
            catch [IO.DirectoryNotFoundException] { continue }
            foreach ($p in $children) {
                if ($parent -eq $root -and [IO.Path]::GetFileName($p) -in @('$RECYCLE.BIN', 'System Volume Information')) { continue }
                try {
                    if ([IO.File]::GetAttributes($p) -band [IO.FileAttributes]::ReparsePoint) { continue }
                    $protected = [IO.Directory]::GetAccessControl($p).AreAccessRulesProtected
                } catch [UnauthorizedAccessException] { continue }
                  catch [IO.DirectoryNotFoundException] { continue }
                if ($protected) {
                    RememberAcl $p 'D'
                    ChangeAcl $p '/deny' ':(OI)(CI)F'
                    $protectedCount++
                }
                $stack.Push($p)
            }
        }
    }
    Log "设置完成，已补拒绝 $protectedCount 个关闭继承的目录"
    exit 0
} catch { Log ('设置失败：' + $_.Exception.Message); exit 1 }
