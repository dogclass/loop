# 由 setup / undo 点入。HKLM 清单保留历次及中途失败的 ACL 操作。
$ErrorActionPreference = 'Stop'
$user = 'vpsc-runner'
$journal = 'HKLM:\SOFTWARE\vpsc\RunnerPermissions'
$hiddenKey = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon\SpecialAccounts\UserList'
$icacls = Join-Path $env:SystemRoot 'System32\icacls.exe'
function Log($message) {
    Add-Content -LiteralPath (Join-Path $StateDir 'runner-setup.log') -Encoding UTF8 -Value ("{0:s} {1}" -f (Get-Date), $message)
}
function Absolute($p) {
    if ($p -notmatch '^[A-Za-z]:\\' -or $p -ne [IO.Path]::GetFullPath($p)) { throw '需要本机绝对路径' }
}
function ChangeAcl($p, $op, $rights) {
    & $icacls $p $op ("*{0}{1}" -f $sid, $rights) /L /Q | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "权限操作失败 $p ($LASTEXITCODE)" }
}
function RememberAcl($p, $kind) {
    $name = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($kind + $p))
    New-ItemProperty -LiteralPath $journal -Name $name -Value ($kind + $p) -PropertyType String -Force | Out-Null
}
Absolute $StateDir
