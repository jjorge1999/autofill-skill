<#
.SYNOPSIS
  Shows what is actually filed in Infor HCM and XM for a date range, read directly from the two systems.
.DESCRIPTION
  Read-only. HCM: opens the calendar and reads every entry (Telecommuting, leave, holidays; not the approval status);
  nothing is filed because an empty overrides file is passed. XM: opens the new-timesheet screen and reads the
  Timesheet dropdown, which lists every timesheet week that exists; nothing is typed or saved.
  Uses the saved Infor sign-ins (headless). If a sign-in has expired, run Invoke-LoginCheck.ps1 first.
.PARAMETER From
  First date, yyyy-MM-dd (default: 14 days ago).
.PARAMETER To
  Last date, yyyy-MM-dd (default: today).
.EXAMPLE
  .\Get-FilingStatus.ps1 -From 2026-11-01 -To 2026-11-20
#>
[CmdletBinding()]
param(
    [string]$From,
    [string]$To,
    [string]$ConfigPath
)

$ErrorActionPreference = 'Stop'
$here = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
if (-not $ConfigPath) { $ConfigPath = Join-Path $here 'config.json' }
. (Join-Path $here 'Presence.Common.ps1')

$inv = [Globalization.CultureInfo]::InvariantCulture
$toDate = if ($To) { [datetime]::ParseExact($To, 'yyyy-MM-dd', $inv) } else { (Get-Date).Date }
$fromDate = if ($From) { [datetime]::ParseExact($From, 'yyyy-MM-dd', $inv) } else { $toDate.AddDays(-14) }
if ($fromDate -gt $toDate) { throw "-From $From is after -To $To" }
$fromIso = $fromDate.ToString('yyyy-MM-dd', $inv)
$toIso = $toDate.ToString('yyyy-MM-dd', $inv)

$config = Get-InforConfig -Path $ConfigPath
$workdays = @($config.workdays)
$dataDir = Split-Path -Parent (Resolve-LogPath $config.log_path)
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null

# the filing run and the sign-in check use the same browser profiles, which only one process can open
$lock = $null
try { $lock = [IO.File]::Open((Join-Path $dataDir 'autofile.lock'), 'OpenOrCreate', 'ReadWrite', 'None') }
catch { Write-Host 'An InforAutofill run is in progress; try again in a few minutes.'; exit 1 }

$tmp = [IO.Path]::GetTempPath()
$emptyOverrides = Join-Path $tmp ("infor-empty-{0}.json" -f [guid]::NewGuid())
$entriesOut = Join-Path $tmp ("infor-entries-{0}.json" -f [guid]::NewGuid())

function Invoke-Node([string]$Name, [string]$Script, [string[]]$NodeArgs) {
    $eap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'   # node stderr must not abort the run
    try {
        $lines = @(& node $Script @NodeArgs 2>&1 | ForEach-Object { "$_" })
        $code = $LASTEXITCODE
    } finally { $ErrorActionPreference = $eap }
    if ($code -eq 5) { Write-Warning "$Name sign-in expired: run .\Invoke-LoginCheck.ps1 (it opens a window to sign in), then try again." }
    elseif ($code -ne 0) { Write-Warning "$Name check failed (exit $code): $(($lines | Select-Object -Last 3) -join ' | ')" }
    return [pscustomobject]@{ Code = $code; Lines = $lines }
}

$hcm = @{}
$xmWeeks = @()
$hcmOk = $false
$xmOk = $false
try {
    [IO.File]::WriteAllText($emptyOverrides, '{}')
    Write-Host "Reading HCM calendar $fromIso .. $toIso ..."
    $r = Invoke-Node 'HCM' (Join-Path $here 'hcm\file-hcm.js') @('--overrides', $emptyOverrides, '--from', $fromIso, '--to', $toIso, '--entries-out', $entriesOut, '--headless')
    if ($r.Code -eq 0 -and (Test-Path -LiteralPath $entriesOut)) {
        $json = Get-Content -LiteralPath $entriesOut -Raw | ConvertFrom-Json
        foreach ($p in $json.PSObject.Properties) { $hcm[$p.Name] = @($p.Value) }
        $hcmOk = $true
    }
    Write-Host 'Reading XM timesheet weeks ...'
    $r = Invoke-Node 'XM' (Join-Path $here 'xm\file-xm.js') @('--list-weeks', '--headless', '--non-interactive')
    $line = $r.Lines | Where-Object { $_ -like 'WEEKS *' } | Select-Object -Last 1
    if ($r.Code -eq 0 -and $line) { $xmWeeks = @(($line.Substring(6) | ConvertFrom-Json) | ForEach-Object { $_ }); $xmOk = $true }   # 5.1 emits a JSON array as one object
} finally {
    Remove-Item -LiteralPath $emptyOverrides, $entriesOut -ErrorAction SilentlyContinue
    if ($lock) { $lock.Dispose() }
}

$rows = @()
for ($d = $fromDate; $d -le $toDate; $d = $d.AddDays(1)) {
    $dow = $d.ToString('ddd', $inv)
    if ($workdays -notcontains $dow) { continue }
    $iso = $d.ToString('yyyy-MM-dd', $inv)
    $hcmText = if (-not $hcmOk) { '(not read)' } elseif ($hcm.ContainsKey($iso) -and @($hcm[$iso]).Count) { @($hcm[$iso]) -join '; ' } else { '-' }
    $week = $xmWeeks | Where-Object { $_.start -le $iso -and $_.end -ge $iso } | Select-Object -First 1
    $xmText = if (-not $xmOk) { '(not read)' } elseif ($week) { "exists ($($week.label))" } else { 'NOT FOUND' }
    $rows += [pscustomobject]@{ Date = "$dow $iso"; HCM = $hcmText; XM = $xmText }
}
$rows | Format-Table -AutoSize -Wrap
Write-Host "HCM '-' = no entry on the calendar (an office day is normal; a WFH day means not filed). XM = the week's timesheet exists in XM."
