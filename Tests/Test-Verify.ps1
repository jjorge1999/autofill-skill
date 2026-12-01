# Verified status (no network). Run: powershell -File .\Tests\Test-Verify.ps1
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $root 'Presence.Common.ps1')
. (Join-Path $root 'AutoFile.Common.ps1')
. (Join-Path $root 'AutoFile.Cloud.ps1')
. (Join-Path $root 'AutoFile.Verify.ps1')

$script:failures = 0
function Assert-Equal($Expected, $Actual, [string]$Name) {
    if ("$Expected" -ceq "$Actual") { Write-Host "PASS  $Name" -ForegroundColor Green }
    else { Write-Host "FAIL  $Name  expected '$Expected' got '$Actual'" -ForegroundColor Red; $script:failures++ }
}

$entries = @{ '2026-11-23' = @('Telecommuting: Full Day'); '2026-11-24' = @('Sick Leave: Full Day'); '2026-11-16' = @('49th ASEAN Summit') }
$ov = @{ '2026-11-25' = 'office'; '2026-11-26' = 'wfh'; '2026-11-19' = 'skip'; '2026-11-17' = 'Leave '; '2026-11-13' = 'wfh'; '2026-11-12' = 'wfh' }
$pres = @{ '2026-11-27' = 'office'; '2026-11-20' = 'wfh'; '2026-11-26' = 'office'; '2026-11-13' = 'wfh' }
$h = Get-HcmSeen -Dates @('2026-11-23', '2026-11-24', '2026-11-16', '2026-11-25', '2026-11-26', '2026-11-27', '2026-11-20', '2026-11-19', '2026-11-18', '2026-11-17', '2026-11-13', '2026-11-12') -Entries $entries -Overrides $ov -Presence $pres
Assert-Equal 'filed' $h['2026-11-23'] 'Telecommuting entry = filed'
Assert-Equal 'leave' $h['2026-11-24'] 'leave entry = leave'
Assert-Equal 'leave' $h['2026-11-16'] 'holiday entry = leave'
Assert-Equal 'office' $h['2026-11-25'] 'office override, no entry = office'
Assert-Equal 'office' $h['2026-11-26'] 'office reading wins over a wfh override = office (filer never files it)'
Assert-Equal 'office' $h['2026-11-27'] 'office reading, no entry = office'
Assert-Equal 'missing' $h['2026-11-20'] 'wfh reading, no entry = missing'
Assert-Equal 'office' $h['2026-11-19'] 'skip override = nothing expected'
Assert-Equal 'missing' $h['2026-11-18'] 'unknown day, no entry = missing'
Assert-Equal 'office' $h['2026-11-17'] 'leave override (any case/space), no entry = nothing to file'
Assert-Equal 'missing' $h['2026-11-13'] 'wfh override with wfh reading, no entry = missing'
Assert-Equal 'missing' $h['2026-11-12'] 'wfh override with unknown presence, no entry = missing'

$weeks = @([pscustomobject]@{ start = '2026-11-15'; end = '2026-11-21'; label = 'x' })
$x = Get-XmSeen -WeekStarts @('2026-11-15', '2026-11-22') -Weeks $weeks
Assert-Equal 'exists' $x['2026-11-15'] 'week in the list exists'
Assert-Equal 'missing' $x['2026-11-22'] 'week not in the list is missing'

$tmp = Join-Path ([IO.Path]::GetTempPath()) ("verify-{0}.json" -f [guid]::NewGuid())
[IO.File]::WriteAllText($tmp, '{"2026-11-23":["Telecommuting: Full Day"],"2026-11-24":["A","B"]}')
$e = Read-HcmEntries -Path $tmp
Assert-Equal 'Telecommuting: Full Day' (@($e['2026-11-23']) -join '|') 'entries read'
Assert-Equal 'A|B' (@($e['2026-11-24']) -join '|') 'two entries kept as a list'
Remove-Item $tmp
Assert-Equal $true ($null -eq (Read-HcmEntries -Path $tmp)) 'missing file = $null'

function St { [pscustomobject]@{ startedOn = '2026-10-02'; hcmCoveredThrough = '2026-11-27'; tempoCoveredThrough = '2026-11-27'; xmWeeksDone = @('2026-11-22') } }
$seen = @{ Hcm = @{ '2026-11-27' = 'filed' }; TempoHours = @{ '2026-11-27' = 8.25 }; Xm = @{ '2026-11-22' = 'exists' } }
$p = Get-CloudStatusPayload -State (St) -LastDay (ConvertFrom-IsoDate '2026-11-27') -Seen $seen
$fri = @($p.days | Where-Object { $_.date -eq '2026-11-27' })[0]
$thu = @($p.days | Where-Object { $_.date -eq '2026-11-26' })[0]
Assert-Equal 'filed' $fri.hcm_seen 'hcm_seen from the map'
Assert-Equal 'unknown' $thu.hcm_seen 'hcm_seen unknown when not in the map'
Assert-Equal 8.25 $fri.tempo_hours 'tempo hours'
Assert-Equal 0 $thu.tempo_hours 'no worklogs = 0h when Tempo was read'
Assert-Equal 'exists' (@($p.weeks | Where-Object { $_.week_start -eq '2026-11-22' })[0]).xm_seen 'xm_seen'
$p = Get-CloudStatusPayload -State (St) -LastDay (ConvertFrom-IsoDate '2026-11-27') -Seen @{ Hcm = @{}; TempoHours = @{ '2026-11-27' = 30; '2026-11-26' = -1; '2026-11-25' = 24 }; Xm = @{} }
Assert-Equal $true ($null -eq (@($p.days | Where-Object { $_.date -eq '2026-11-27' })[0]).tempo_hours) 'tempo hours 30 (out of range) = null'
Assert-Equal $true ($null -eq (@($p.days | Where-Object { $_.date -eq '2026-11-26' })[0]).tempo_hours) 'tempo hours -1 = null'
Assert-Equal 24 (@($p.days | Where-Object { $_.date -eq '2026-11-25' })[0]).tempo_hours 'tempo hours 24 kept'
$p = Get-CloudStatusPayload -State (St) -LastDay (ConvertFrom-IsoDate '2026-11-27') -Seen @{ Hcm = $null; TempoHours = $null; Xm = $null }
Assert-Equal 'unknown' (@($p.days)[0]).hcm_seen 'HCM not read = unknown'
Assert-Equal $true ($null -eq (@($p.days)[0]).tempo_hours) 'Tempo not read = null'
Assert-Equal 'unknown' (@($p.weeks)[0]).xm_seen 'XM not read = unknown'
$p = Get-CloudStatusPayload -State (St) -LastDay (ConvertFrom-IsoDate '2026-11-27')
Assert-Equal $false ((@($p.days)[0]).Contains('hcm_seen')) 'no -Seen = no fields'
$p = Get-CloudStatusPayload -State (St) -LastDay (ConvertFrom-IsoDate '2026-11-27') -Seen @{ TempoHours = @{ '2026-11-27' = 8 } }
$d27 = @($p.days | Where-Object { $_.date -eq '2026-11-27' })[0]
Assert-Equal 8 $d27.tempo_hours 'Tempo-only reading: hours sent (manual Tempo entries count)'
Assert-Equal $false $d27.Contains('hcm_seen') 'Tempo-only reading: no hcm_seen, so the stored HCM reading is kept'
Assert-Equal $false (@($p.weeks)[0]).Contains('xm_seen') 'Tempo-only reading: no xm_seen, so the stored XM reading is kept'
$json = ConvertTo-Json -InputObject (Get-CloudStatusPayload -State (St) -LastDay (ConvertFrom-IsoDate '2026-11-27') -Seen $seen) -Depth 5 -Compress
Assert-Equal $true ($json -match '"tempo_hours":8.25') 'serialises as a number'

if ($script:failures) { Write-Host "$script:failures failure(s)" -ForegroundColor Red; exit 1 }
Write-Host 'All verify tests passed' -ForegroundColor Green
