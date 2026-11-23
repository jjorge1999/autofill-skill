# Cloud status payload + sender (no real network). Run: powershell -File .\Tests\Test-Cloud.ps1
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $root 'Presence.Common.ps1')
. (Join-Path $root 'AutoFile.Common.ps1')
. (Join-Path $root 'AutoFile.Cloud.ps1')

$script:failures = 0
function Assert-Equal($Expected, $Actual, [string]$Name) {
    if ("$Expected" -ceq "$Actual") { Write-Host "PASS  $Name" -ForegroundColor Green }
    else { Write-Host "FAIL  $Name  expected '$Expected' got '$Actual'" -ForegroundColor Red; $script:failures++ }
}
function D([string]$s) { ConvertFrom-IsoDate $s }
function St($covered, $tempo, $done, $started = '2026-10-02') {
    [pscustomobject]@{ startedOn = $started; hcmCoveredThrough = $covered; tempoCoveredThrough = $tempo; xmWeeksDone = @($done) }
}
function DayOf($p, $date) { @($p.days | Where-Object { $_.date -eq $date })[0] }

# Friday 2026-11-27, everything covered, this week done
$p = Get-CloudStatusPayload -State (St '2026-11-27' '2026-11-20' @('2026-11-08', '2026-11-15', '2026-11-22')) -LastDay (D '2026-11-27')
Assert-Equal 15 @($p.days).Count '21 days back = 15 workdays (page shows 14)'
Assert-Equal '2026-11-09' @($p.days)[0].date 'oldest workday first'
Assert-Equal 'done' (DayOf $p '2026-11-27').hcm 'covered day is done'
Assert-Equal 'failed' (DayOf $p '2026-11-27').tempo 'tempo past its watermark is failed'
Assert-Equal 'done' (DayOf $p '2026-11-20').tempo 'tempo within watermark is done'
Assert-Equal '2026-11-08,2026-11-15,2026-11-22' (($p.weeks | ForEach-Object { $_.week_start }) -join ',') 'Friday reports current + 2 previous weeks'
Assert-Equal 'done,done,done' (($p.weeks | ForEach-Object { $_.xm }) -join ',') 'weeks done'

# Friday unanswered: covered through Thursday, Friday pending
$p = Get-CloudStatusPayload -State (St '2026-11-26' '2026-11-26' @('2026-11-08', '2026-11-15')) -LastDay (D '2026-11-27') -Pending @('2026-11-27')
Assert-Equal 'pending' (DayOf $p '2026-11-27').hcm 'unanswered day is pending'
Assert-Equal 'failed' @($p.weeks)[-1].xm 'XM week not done is failed'

# earlier pending day blocks later days: they are pending, not failed
$p = Get-CloudStatusPayload -State (St '2026-11-24' '2026-11-24' @()) -LastDay (D '2026-11-26') -Pending @('2026-11-25')
Assert-Equal 'pending' (DayOf $p '2026-11-26').hcm 'day after a pending day is pending'

# run failed (no pending): uncovered day is failed
$p = Get-CloudStatusPayload -State (St '2026-11-25' '2026-11-25' @()) -LastDay (D '2026-11-26')
Assert-Equal 'failed' (DayOf $p '2026-11-26').hcm 'uncovered, not pending = failed'

# Wednesday: current week not reported; nothing before startedOn
$p = Get-CloudStatusPayload -State (St '2026-11-25' '2026-11-25' @() '2026-11-20') -LastDay (D '2026-11-25')
Assert-Equal '2026-11-15' (($p.weeks | ForEach-Object { $_.week_start }) -join ',') 'midweek: only weeks from startedOn, not current'
Assert-Equal '2026-11-20' @($p.days)[0].date 'no days before startedOn'

# JSON keeps arrays even with one element
$p = Get-CloudStatusPayload -State (St '2026-11-23' '2026-11-23' @() '2026-11-23') -LastDay (D '2026-11-23')
$json = ConvertTo-Json -InputObject $p -Depth 5 -Compress
Assert-Equal '{"days":[{"date":"2026-11-23","hcm":"done","tempo":"done"}],"weeks":[]}' $json 'single-day JSON shape'

# secrets round trip (DPAPI)
$tmp = Join-Path ([IO.Path]::GetTempPath()) ("cloud-test-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $tmp | Out-Null
$secPath = Join-Path $tmp 'cloud-secrets.dpapi'
Write-CloudSecrets -Secrets ([pscustomobject]@{ reportKey = 'k'; accessClientId = 'id'; accessClientSecret = 's' }) -Path $secPath
Assert-Equal 'id' (Read-CloudSecrets -Path $secPath).accessClientId 'secrets round trip'
Assert-Equal $true ([IO.File]::ReadAllText($secPath) -notmatch 'accessClientId') 'secrets file is encrypted'

# sender: off without config, logs without secrets, never throws on network error
$script:logged = @()
$log = { param($m) $script:logged += $m }
$payload = [ordered]@{ days = @(); weeks = @() }
Assert-Equal $false (Send-CloudStatus -Config ([pscustomobject]@{}) -Payload $payload -Log $log -SecretsPath $secPath) 'no cloud.url = off'
Assert-Equal 0 $script:logged.Count 'off logs nothing'
$cfg = [pscustomobject]@{ cloud = [pscustomobject]@{ url = 'http://127.0.0.1:9' } }
Assert-Equal $false (Send-CloudStatus -Config $cfg -Payload $payload -Log $log -SecretsPath (Join-Path $tmp 'missing.dpapi')) 'missing secrets = false'
Assert-Equal $true ($script:logged[-1] -like 'cloud report skipped*') 'missing secrets logged'
Assert-Equal $false (Send-CloudStatus -Config $cfg -Payload $payload -Log $log -SecretsPath $secPath -TimeoutSec 3) 'unreachable = false, no throw'
Assert-Equal $true ($script:logged[-1] -like 'cloud report failed:*') 'failure logged once'

Remove-Item -Recurse -Force $tmp
if ($script:failures) { Write-Host "$($script:failures) test(s) failed" -ForegroundColor Red; exit 1 }
Write-Host 'All cloud tests passed' -ForegroundColor Green
