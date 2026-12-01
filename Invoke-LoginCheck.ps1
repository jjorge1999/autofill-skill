<#
.SYNOPSIS
  Morning sign-in check: confirms the saved Infor sessions for HCM and XM still work, hours before the
  4:30 PM filing run, so an expired sign-in never makes a day (especially Friday) file late.
.DESCRIPTION
  Run by the 'InforAutofill-LoginCheck' scheduled task on workdays (config login_check_time, default 10:05).
  Read-only: HCM only opens the calendar (no day is filed); XM uses --check-login (no timesheet is opened or saved).
  If a session has expired it shows a notification and opens a visible Edge window (5-minute wait) to sign in.
.PARAMETER WhatIf
  Print what would run; no browser.
#>
[CmdletBinding()]
param(
    [switch]$WhatIf,
    [string]$ConfigPath
)

$ErrorActionPreference = 'Stop'
# $PSScriptRoot is empty when Windows PowerShell 5.1 runs -File with redirected stdin (Task Scheduler)
$here = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
if (-not $ConfigPath) { $ConfigPath = Join-Path $here 'config.json' }
. (Join-Path $here 'Presence.Common.ps1')
. (Join-Path $here 'AutoFile.UI.ps1')

$config = Get-InforConfig -Path $ConfigPath
$dataDir = Split-Path -Parent (Resolve-LogPath $config.log_path)
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
$runLogPath = Join-Path $dataDir 'autofile.log'

function Write-RunLog([string]$Message) {
    $line = '{0}  {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
    Write-Host $line
    if (-not $WhatIf) { Add-Content -LiteralPath $runLogPath -Value $line -Encoding UTF8 }
}

$today = (Get-Date).ToString('yyyy-MM-dd', [Globalization.CultureInfo]::InvariantCulture)
$emptyOverrides = Join-Path ([IO.Path]::GetTempPath()) ("infor-empty-{0}.json" -f [guid]::NewGuid())
$leaveTmp = Join-Path ([IO.Path]::GetTempPath()) ("infor-leave-check-{0}.json" -f [guid]::NewGuid())
# HCM: no summary and empty overrides = nothing to file; --leave-out makes it sign in and open the calendar
$checks = @(
    @{ Name = 'HCM'; Script = (Join-Path $here 'hcm\file-hcm.js')
       Args = @('--overrides', $emptyOverrides, '--from', $today, '--to', $today, '--leave-out', $leaveTmp, '--headless') },
    @{ Name = 'XM'; Script = (Join-Path $here 'xm\file-xm.js'); Args = @('--check-login', '--headless') }
)

if ($WhatIf) {
    foreach ($c in $checks) { Write-Host "$($c.Name)> node $(Split-Path -Leaf $c.Script) $($c.Args -join ' ')" }
    return
}

# share the filing run's lock: both use the same browser profiles, which only one process can open
$lock = $null
try { $lock = [IO.File]::Open((Join-Path $dataDir 'autofile.lock'), 'OpenOrCreate', 'ReadWrite', 'None') }
catch { Write-Host 'An InforAutofill run is in progress; skipping the sign-in check.'; exit 0 }

$problems = @()
try {
    Write-RunLog '=== sign-in check'
    [IO.File]::WriteAllText($emptyOverrides, '{}')
    foreach ($c in $checks) {
        $code = $null
        foreach ($attempt in 1, 2) {
            $argsNow = if ($attempt -eq 1) { $c.Args } else { @($c.Args | Where-Object { $_ -ne '--headless' }) }
            $eap = $ErrorActionPreference
            $ErrorActionPreference = 'Continue'   # node stderr must not abort the run
            try {
                & node $c.Script @argsNow *>&1 | ForEach-Object { Write-RunLog "  [$($c.Name)] $_" }
                $code = $LASTEXITCODE
            } finally { $ErrorActionPreference = $eap }
            if ($code -ne 5 -or $attempt -eq 2) { break }
            Write-RunLog "$($c.Name): Infor sign-in expired; opening a window to sign in"
            Show-AutoFileNotification -Title 'Infor sign-in needed' -Text "Your $($c.Name) sign-in expired. Sign in in the Edge window that opens now, so today's 4:30 PM filing runs unattended." -IsError
        }
        if ($code -eq 0) { Write-RunLog "$($c.Name) sign-in OK" }
        elseif ($code -eq 5) { $problems += "$($c.Name): still not signed in" }
        else { $problems += "$($c.Name): could not be reached (exit $code)" }
    }
} catch {
    $problems += "sign-in check: $($_.Exception.Message)"
} finally {
    Remove-Item -LiteralPath $emptyOverrides, $leaveTmp -ErrorAction SilentlyContinue
    if ($problems.Count) {
        Write-RunLog "=== sign-in check: PROBLEM - $($problems -join '; ')"
        Show-AutoFileNotification -Title 'InforAutofill: sign-in problem' -Text ("Today's filing may fail: " + ($problems -join '; ') + ". Log: $runLogPath") -IsError
    } else {
        Write-RunLog '=== sign-in check: OK'
    }
    if ($lock) { $lock.Dispose() }
}
if ($problems.Count) { exit 1 }
exit 0
