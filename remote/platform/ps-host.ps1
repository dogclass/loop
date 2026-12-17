# Long-lived PowerShell for ps-host.js: one request per stdin line, one reply per stdout line.
# Starting powershell.exe costs ~2s; the ACL / token scripts themselves take a few ms. Each request runs
# the same .ps1 file with the same arguments as `powershell -File`, so every check in those scripts is unchanged.
# Request : base64(UTF-8 JSON {script, args, input})
# Reply   : "@@PSHOST " + base64(UTF-8 JSON {code, out, err})
$ErrorActionPreference = 'Continue'
$utf8 = [Text.UTF8Encoding]::new($false)
$realIn = [Console]::In
$realOut = [Console]::Out
$realErr = [Console]::Error
$realOut.WriteLine('@@PSHOST ready')
while ($null -ne ($line = $realIn.ReadLine())) {
    $code = 0
    $o = [IO.StringWriter]::new()
    $e = [IO.StringWriter]::new()
    $res = $null
    try {
        $req = $utf8.GetString([Convert]::FromBase64String($line)) | ConvertFrom-Json
        # '-Name' tokens are switches (as on a -File command line); everything else is positional.
        $pos = [Collections.ArrayList]::new()
        $named = @{}
        foreach ($a in @($req.args)) {
            if ([string]$a -match '^-[A-Za-z]+$') { $named[([string]$a).Substring(1)] = $true } else { $null = $pos.Add([string]$a) }
        }
        [Console]::SetIn([IO.StringReader]::new([string]$req.input))
        [Console]::SetOut($o)
        [Console]::SetError($e)
        $global:LASTEXITCODE = 0
        $res = & ([string]$req.script) @pos @named
        if ($global:LASTEXITCODE) { $code = [int]$global:LASTEXITCODE }
    } catch {
        $e.WriteLine($_.Exception.Message)
        $code = 1
    } finally {
        [Console]::SetIn($realIn)
        [Console]::SetOut($realOut)
        [Console]::SetError($realErr)
    }
    $text = $o.ToString()
    if ($null -ne $res) { $text += ((@($res) | ForEach-Object { [string]$_ }) -join "`n") }
    $reply = @{ code = $code; out = $text; err = $e.ToString() } | ConvertTo-Json -Compress
    $realOut.WriteLine('@@PSHOST ' + [Convert]::ToBase64String($utf8.GetBytes($reply)))
}
