# Verified status: what HCM, XM and Tempo actually hold (docs/superpowers/specs/2026-11-27-verified-status-design.md).
# Only filed/leave/office/missing, exists/missing and hours leave this file - never entry text or issue ids.
# Needs Presence.Common.ps1 and AutoFile.Common.ps1 dot-sourced first.

function Get-HcmSeen {
    param([string[]]$Dates, [hashtable]$Entries = @{}, [hashtable]$Overrides = @{}, [hashtable]$Presence = @{})
    $out = @{}
    foreach ($d in $Dates) {
        $texts = @(@($Entries[$d]) | Where-Object { $_ })
        if (@($texts | Where-Object { $_ -match 'telecommut' }).Count) { $out[$d] = 'filed'; continue }
        if ($texts.Count) { $out[$d] = 'leave'; continue }   # leave, holidays and other entries: something is filed
        # same rules as planJobs in hcm/file-hcm.js: an office reading is never filed, whatever the override;
        # office|skip|none|ignore|leave overrides mean nothing to file
        $ov = ([string]$Overrides[$d]).Trim().ToLowerInvariant()
        if ([string]$Presence[$d] -eq 'office') { $out[$d] = 'office' }
        elseif ($ov -match '^(office|skip|none|ignore|leave)$') { $out[$d] = 'office' }
        else { $out[$d] = 'missing' }   # WFH, unknown, or vacation/sick/holiday answered but not filed in HCM
    }
    return $out
}

function Get-XmSeen {
    param([string[]]$WeekStarts, [object[]]$Weeks = @())
    $out = @{}
    foreach ($ws in $WeekStarts) {
        $mon = ConvertTo-IsoDate ((ConvertFrom-IsoDate $ws).AddDays(1))
        $hit = @($Weeks | Where-Object { [string]$_.start -le $mon -and [string]$_.end -ge $mon })
        $out[$ws] = if ($hit.Count) { 'exists' } else { 'missing' }
    }
    return $out
}

function Read-HcmEntries {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) { return $null }
    $json = Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json
    $map = @{}
    foreach ($p in $json.PSObject.Properties) { $map[$p.Name] = @($p.Value | ForEach-Object { [string]$_ }) }
    return $map
}

function Invoke-NodeLines {
    param([string]$Script, [string[]]$NodeArgs)
    $eap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $lines = @(& node $Script @NodeArgs 2>&1 | ForEach-Object { "$_" })
        $code = $LASTEXITCODE
    } finally { $ErrorActionPreference = $eap }
    return [pscustomobject]@{ Code = $code; Lines = $lines }
}

function Get-XmWeekList {
    param([string]$NodeScript)
    $r = Invoke-NodeLines -Script $NodeScript -NodeArgs @('--list-weeks', '--headless', '--non-interactive')
    $line = $r.Lines | Where-Object { $_ -like 'WEEKS *' } | Select-Object -Last 1
    if ($r.Code -ne 0 -or -not $line) { return $null }
    return ,@(($line.Substring(6) | ConvertFrom-Json) | ForEach-Object { $_ })   # 5.1 emits a JSON array as one object
}

function Get-TempoTotals {
    param([string]$TempoScript, [datetime]$From, [datetime]$To)
    $eap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $lines = @(& $TempoScript -From (ConvertTo-IsoDate $From) -To (ConvertTo-IsoDate $To) --totals *>&1 | ForEach-Object { "$_" })
        $code = $LASTEXITCODE
    } finally { $ErrorActionPreference = $eap }
    $line = $lines | Where-Object { $_ -like 'TOTALS *' } | Select-Object -Last 1
    if ($code -ne 0 -or -not $line) { return $null }
    $json = $line.Substring(7) | ConvertFrom-Json
    $map = @{}
    foreach ($p in $json.PSObject.Properties) { $map[$p.Name] = [double]$p.Value }
    return $map
}

function Get-VerifiedStatus {
    param(
        [datetime]$From, [datetime]$To, [string[]]$Workdays = @('Mon', 'Tue', 'Wed', 'Thu', 'Fri'),
        [string]$EntriesPath, [hashtable]$Overrides = @{}, [hashtable]$Presence = @{},
        [string]$XmNodeScript, [string]$TempoScript, [scriptblock]$Log = { param($m) }
    )
    $dates = @(); $sundays = @()
    for ($d = $From.Date; $d -le $To.Date; $d = $d.AddDays(1)) {
        if (@($Workdays) -contains (Get-DayAbbrev $d)) { $dates += ConvertTo-IsoDate $d }
        $sun = ConvertTo-IsoDate ($d.AddDays(-[int]$d.DayOfWeek))
        if ($sundays -notcontains $sun) { $sundays += $sun }
    }
    $r = @{ Hcm = $null; Xm = $null; TempoHours = $null }
    try {
        $entries = Read-HcmEntries -Path $EntriesPath
        if ($null -eq $entries) { & $Log 'verify HCM failed: calendar entries were not exported' }
        else { $r.Hcm = Get-HcmSeen -Dates $dates -Entries $entries -Overrides $Overrides -Presence $Presence }
    } catch { & $Log "verify HCM failed: $($_.Exception.Message)" }
    try {
        $weeks = Get-XmWeekList -NodeScript $XmNodeScript
        if ($null -eq $weeks) { & $Log 'verify XM failed: timesheet weeks could not be read' }
        else { $r.Xm = Get-XmSeen -WeekStarts $sundays -Weeks $weeks }
    } catch { & $Log "verify XM failed: $($_.Exception.Message)" }
    try {
        $r.TempoHours = Get-TempoTotals -TempoScript $TempoScript -From $From -To $To
        if ($null -eq $r.TempoHours) { & $Log 'verify Tempo failed: totals could not be read' }
    } catch { & $Log "verify Tempo failed: $($_.Exception.Message)" }
    return $r
}
