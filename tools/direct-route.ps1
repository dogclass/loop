# ============================================================================
# direct-route.ps1 - let traffic to the VPS bypass the local VPN (split route)
#
# Problem: the local VPN (WireGuard) routes big foreign prefixes (e.g. 16.0.0.0/5)
# into its tunnel, so SSH to the VPS takes a detour (higher RTT, packet loss).
# Fix: add a /32 host route for the VPS IP via the physical gateway.
# A /32 always wins over the VPN's /5, regardless of metric.
#
# Actions (all but "status" need admin; the app elevates via UAC):
#   status        where does traffic to -Ip go now (no admin)
#   test          measure via current path, add temp route, measure direct, restore
#   apply         add the host route now (ActiveStore: gone after reboot / network change)
#   remove        delete the host route
#   install-task  scheduled task (SYSTEM) re-applies the route at boot + on network change
#   remove-task   delete that task
#
# ASCII only on purpose: Windows PowerShell 5.1 misreads BOM-less UTF-8.
# ============================================================================
param(
  [ValidateSet('status', 'test', 'apply', 'remove', 'install-task', 'remove-task')]
  [string]$Action = 'status',
  [Parameter(Mandatory = $true)][string]$Ip,
  [int]$Port = 22,
  [string]$Out = ''
)
$ErrorActionPreference = 'Stop'
if ($Action -eq 'status') { [Console]::OutputEncoding = [Text.Encoding]::UTF8 }
$TaskName = 'VPS-Console-DirectRoute'
$TaskDir = Join-Path $env:ProgramData 'vps-console'
$VpnPattern = 'WireGuard|Wintun|TAP-|TUN|VPN|Tunnel|Virtual|Hyper-V|Loopback'

function Emit($obj) {
  $j = $obj | ConvertTo-Json -Depth 6 -Compress
  if ($Out) { [IO.File]::WriteAllText($Out, $j, (New-Object Text.UTF8Encoding $false)) } else { $j }
}

function Get-PhysGateway {
  $best = $null; $bestMetric = [int]::MaxValue
  foreach ($r in (Get-NetRoute -DestinationPrefix '0.0.0.0/0' -AddressFamily IPv4 -ErrorAction SilentlyContinue)) {
    if ($r.NextHop -eq '0.0.0.0') { continue }
    $a = Get-NetAdapter -InterfaceIndex $r.ifIndex -ErrorAction SilentlyContinue
    if (-not $a -or $a.Status -ne 'Up' -or $a.InterfaceDescription -match $VpnPattern) { continue }
    $ifm = (Get-NetIPInterface -InterfaceIndex $r.ifIndex -AddressFamily IPv4).InterfaceMetric
    $m = $r.RouteMetric + $ifm
    if ($m -lt $bestMetric) { $best = $r; $bestMetric = $m }
  }
  return $best
}

function Get-HostRoute { Get-NetRoute -DestinationPrefix "$Ip/32" -AddressFamily IPv4 -ErrorAction SilentlyContinue }

function Get-Status {
  $r = Find-NetRoute -RemoteIPAddress $Ip -ErrorAction SilentlyContinue | Where-Object { $_.DestinationPrefix } | Select-Object -Last 1
  $gw = Get-PhysGateway
  $iface = $null; $desc = $null
  if ($r) { $iface = $r.InterfaceAlias; $desc = (Get-NetAdapter -InterfaceIndex $r.ifIndex -ErrorAction SilentlyContinue).InterfaceDescription }
  $def = $null; if ($gw) { $def = $gw.InterfaceAlias }
  $task = $null -ne (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue)
  return [ordered]@{
    iface = $iface; ifaceDesc = $desc; def = $def
    direct = ($iface -and $def -and $iface -eq $def)
    prefix = $(if ($r) { $r.DestinationPrefix } else { $null })
    hostRoute = $null -ne (Get-HostRoute)
    task = $task
  }
}

function Measure-Path([int]$n = 12) {
  $pinger = New-Object System.Net.NetworkInformation.Ping
  $rtts = @(); $lost = 0
  for ($i = 0; $i -lt $n; $i++) {
    try { $r = $pinger.Send($Ip, 1500) } catch { $r = $null }
    if ($r -and $r.Status -eq 'Success') { $rtts += [int]$r.RoundtripTime } else { $lost++ }
    Start-Sleep -Milliseconds 150
  }
  $tcp = @()
  for ($i = 0; $i -lt 4; $i++) {
    $c = New-Object System.Net.Sockets.TcpClient
    $sw = [Diagnostics.Stopwatch]::StartNew()
    try {
      $t = $c.ConnectAsync($Ip, $Port)
      if ($t.Wait(4000) -and $c.Connected) { $tcp += [int]$sw.ElapsedMilliseconds }
    } catch { } finally { $c.Close() }
  }
  $avg = $null; $min = $null; $max = $null; $tavg = $null
  if ($rtts.Count) { $s = $rtts | Measure-Object -Average -Minimum -Maximum; $avg = [int]$s.Average; $min = [int]$s.Minimum; $max = [int]$s.Maximum }
  if ($tcp.Count) { $tavg = [int](($tcp | Measure-Object -Average).Average) }
  return [ordered]@{ pingAvg = $avg; pingMin = $min; pingMax = $max; lossPct = [int](100 * $lost / $n); tcpAvg = $tavg; tcpOk = $tcp.Count }
}

function Add-HostRoute {
  $gw = Get-PhysGateway
  if (-not $gw) { throw 'no_physical_gateway' }
  Get-HostRoute | Remove-NetRoute -Confirm:$false -ErrorAction SilentlyContinue
  New-NetRoute -DestinationPrefix "$Ip/32" -InterfaceIndex $gw.ifIndex -NextHop $gw.NextHop -RouteMetric 1 -PolicyStore ActiveStore | Out-Null
  return $gw
}

try {
  switch ($Action) {
    'status' { Emit (Get-Status) }
    'test' {
      $had = $null -ne (Get-HostRoute)
      if ($had) { Get-HostRoute | Remove-NetRoute -Confirm:$false }
      $before = Get-Status
      $via = Measure-Path
      $gw = Add-HostRoute
      Start-Sleep -Milliseconds 500
      $direct = Measure-Path
      if (-not $had) { Get-HostRoute | Remove-NetRoute -Confirm:$false }
      Emit ([ordered]@{ ok = $true; viaIface = $before.iface; directIface = $gw.InterfaceAlias; via = $via; direct = $direct })
    }
    'apply' { $gw = Add-HostRoute; Emit ([ordered]@{ ok = $true; iface = $gw.InterfaceAlias; gateway = $gw.NextHop }) }
    'remove' { Get-HostRoute | Remove-NetRoute -Confirm:$false -ErrorAction SilentlyContinue; Emit ([ordered]@{ ok = $true }) }
    'install-task' {
      # Copy the script to an admin-only folder: a SYSTEM task must not run a user-writable file.
      New-Item -ItemType Directory -Force $TaskDir | Out-Null
      $dst = Join-Path $TaskDir 'direct-route.ps1'
      Copy-Item -Force $PSCommandPath $dst
      icacls $TaskDir /inheritance:r /grant:r '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-545:(OI)(CI)RX' | Out-Null
      $act = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$dst`" -Action apply -Ip $Ip"
      $t1 = New-ScheduledTaskTrigger -AtStartup
      $cls = Get-CimClass -ClassName MSFT_TaskEventTrigger -Namespace Root/Microsoft/Windows/TaskScheduler
      $t2 = $cls | New-CimInstance -ClientOnly
      $t2.Enabled = $true
      $t2.Delay = 'PT5S'
      $t2.Subscription = '<QueryList><Query Id="0" Path="Microsoft-Windows-NetworkProfile/Operational"><Select Path="Microsoft-Windows-NetworkProfile/Operational">*[System[(EventID=10000)]]</Select></Query></QueryList>'
      $pr = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
      $st = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 2) -MultipleInstances IgnoreNew
      Register-ScheduledTask -TaskName $TaskName -Action $act -Trigger @($t1, $t2) -Principal $pr -Settings $st -Force | Out-Null
      $gw = Add-HostRoute
      Emit ([ordered]@{ ok = $true; task = $true; iface = $gw.InterfaceAlias })
    }
    'remove-task' {
      Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
      Remove-Item -Recurse -Force $TaskDir -ErrorAction SilentlyContinue
      Emit ([ordered]@{ ok = $true; task = $false })
    }
  }
} catch {
  Emit ([ordered]@{ ok = $false; error = "$($_.Exception.Message)" })
}
