param([Parameter(Mandatory=$true)][string]$StateDir, [string[]]$Allow, [string[]]$Deny)
. (Join-Path $PSScriptRoot 'acl.ps1')
try {
    Log '开始撤销'
    $identity = Get-LocalUser -Name $user -ErrorAction SilentlyContinue
    $sid = if (Test-Path $journal) { (Get-Item $journal).GetValue('SID') }
    if (!$sid -and $identity) {
        if (!$Allow -and !$Deny) { throw '缺少原设置的 ACL 清单，请恢复磁盘和程序路径后撤销' }
        $sid = $identity.SID.Value
    }
    if ($identity -and $identity.SID.Value -eq $sid) {
        Disable-LocalUser -SID $identity.SID
        if (Get-CimInstance Win32_UserProfile | Where-Object { $_.SID -eq $sid -and $_.Loaded }) {
            throw '账户还有运行中的进程。已禁止新登录，等任务结束后再撤销'
        }
    }
    if ($sid) {
        $entries = @()
        if (Test-Path $journal) {
            $records = Get-Item $journal
            $entries = @($records.GetValueNames() | Where-Object { $_ -ne 'SID' } | ForEach-Object { $records.GetValue($_) })
        }
        # 同时支持第 0 步原型留下的账户和 ACL。
        $entries += @($Allow | Where-Object { $_ } | ForEach-Object { 'G' + $_ })
        $entries += @($Deny | Where-Object { $_ } | ForEach-Object { 'D' + $_ })
        foreach ($entry in ($entries | Sort-Object -Unique)) {
            $p = $entry.Substring(1)
            Absolute $p
            if (!(Test-Path -LiteralPath ([IO.Path]::GetPathRoot($p)))) { throw "需要接回磁盘后撤销 $p" }
            if (Test-Path -LiteralPath $p) {
                $op = if ($entry[0] -eq 'G') { '/remove:g' } else { '/remove:d' }
                ChangeAcl $p $op ''
                Log "已撤销 $p"
            }
        }
        Get-CimInstance Win32_UserProfile | Where-Object SID -eq $sid | Remove-CimInstance
        Log '已清理用户目录'
    }
    if ($identity -and $identity.SID.Value -eq $sid) { Remove-LocalUser -SID $identity.SID; Log '已删除账户' }
    if (Test-Path $journal) { Remove-Item -LiteralPath $journal }
    if ((Test-Path $hiddenKey) -and (Get-Item $hiddenKey).GetValueNames() -contains $user) {
        Remove-ItemProperty -LiteralPath $hiddenKey -Name $user
        Log '已撤销登录界面隐藏项'
    }
    $key = Join-Path $StateDir 'runner.key'
    if (Test-Path -LiteralPath $key) { Remove-Item -LiteralPath $key; Log '已删除 DPAPI 密码文件' }
    Log '撤销完成'
    exit 0
} catch { Log ('撤销失败：' + $_.Exception.Message); exit 1 }
