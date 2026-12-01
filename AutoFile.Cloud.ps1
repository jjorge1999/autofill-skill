# Cloud status reporting (docs/superpowers/specs/2026-11-23-cloud-status-watchdog-design.md).
# Sends only done/pending/failed per day (HCM, Tempo) and per XM week - never WFH/office/leave or Infor data.
# Needs AutoFile.Common.ps1 and Presence.Common.ps1 dot-sourced first.

function Get-CloudStatusPayload {
    param(
        [Parameter(Mandatory = $true)]$State,
        [Parameter(Mandatory = $true)][datetime]$LastDay,
        [string[]]$Pending = @(),
        [string[]]$Workdays = @('Mon', 'Tue', 'Wed', 'Thu', 'Fri'),
        [int]$DaysBack = 21,   # covers the 14 workdays the status page shows
        [hashtable]$Seen = $null   # verified status from AutoFile.Verify.ps1 (Hcm / Xm / TempoHours maps, each $null when unreadable; a missing key = not sent)
    )
    $hcmCovered = ConvertFrom-IsoDate $State.hcmCoveredThrough
    $tempoCovered = ConvertFrom-IsoDate $State.tempoCoveredThrough
    $started = ConvertFrom-IsoDate $State.startedOn
    $firstPending = @(@($Pending) | Where-Object { $_ } | Sort-Object | Select-Object -First 1)
    $days = @()
    for ($d = $LastDay.Date.AddDays(-($DaysBack - 1)); $d -le $LastDay.Date; $d = $d.AddDays(1)) {
        if ($d -lt $started) { continue }
        if (@($Workdays) -notcontains (Get-DayAbbrev $d)) { continue }
        $iso = ConvertTo-IsoDate $d
        # the coverage watermark stops before an unanswered day, so days after it wait on that answer too
        $hcm = if ($d -le $hcmCovered) { 'done' }
               elseif ($firstPending.Count -and [string]::CompareOrdinal($iso, [string]$firstPending[0]) -ge 0) { 'pending' }
               else { 'failed' }
        $tempo = if ($d -le $tempoCovered) { 'done' } else { 'failed' }
        $day = [ordered]@{ date = $iso; hcm = $hcm; tempo = $tempo }
        if ($Seen) {
            # a part left out of -Seen (e.g. a Tempo-only refresh) is not sent, so the Worker keeps its stored reading
            if ($Seen.ContainsKey('Hcm')) { $day.hcm_seen = if ($Seen.Hcm -and $Seen.Hcm.ContainsKey($iso)) { [string]$Seen.Hcm[$iso] } else { 'unknown' } }
            $hours = if ($null -eq $Seen.TempoHours) { $null }
                     elseif ($Seen.TempoHours.ContainsKey($iso)) { [math]::Round([double]$Seen.TempoHours[$iso], 2) }
                     else { 0 }
            # the Worker rejects the whole report for a value outside 0..24
            if ($null -ne $hours -and ($hours -lt 0 -or $hours -gt 24)) { $hours = $null }
            $day.tempo_hours = $hours
        }
        $days += $day
    }
    $weeks = @()
    $done = @($State.xmWeeksDone)
    $thisSun = $LastDay.Date.AddDays(-[int]$LastDay.DayOfWeek)
    $firstSun = $started.AddDays(-[int]$started.DayOfWeek)
    $includeThis = ($LastDay.DayOfWeek -eq [DayOfWeek]::Friday) -or ($LastDay.DayOfWeek -eq [DayOfWeek]::Saturday)
    foreach ($i in 2, 1, 0) {
        if ($i -eq 0 -and -not $includeThis) { continue }
        $w = $thisSun.AddDays(-7 * $i)
        if ($w -lt $firstSun) { continue }
        $iso = ConvertTo-IsoDate $w
        $wk = [ordered]@{ week_start = $iso; xm = $(if ($done -contains $iso) { 'done' } else { 'failed' }) }
        if ($Seen -and $Seen.ContainsKey('Xm')) { $wk.xm_seen = if ($Seen.Xm -and $Seen.Xm.ContainsKey($iso)) { [string]$Seen.Xm[$iso] } else { 'unknown' } }
        $weeks += $wk
    }
    return [ordered]@{ days = $days; weeks = $weeks }
}

function Get-CloudSecretsPath { return (Join-Path $env:LOCALAPPDATA 'InforAutofill\cloud-secrets.dpapi') }

function Write-CloudSecrets {
    # DPAPI CurrentUser: only this Windows account on this PC can decrypt the file.
    param([Parameter(Mandatory = $true)]$Secrets, [string]$Path = (Get-CloudSecretsPath))
    Add-Type -AssemblyName System.Security
    $dir = Split-Path -Parent $Path
    if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $json = ConvertTo-Json -InputObject ([ordered]@{
        reportKey = [string]$Secrets.reportKey; accessClientId = [string]$Secrets.accessClientId; accessClientSecret = [string]$Secrets.accessClientSecret
    }) -Compress
    $bytes = [Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($json), $null, 'CurrentUser')
    [IO.File]::WriteAllBytes($Path, $bytes)
}

function Read-CloudSecrets {
    param([string]$Path = (Get-CloudSecretsPath))
    if (-not (Test-Path -LiteralPath $Path)) { return $null }
    Add-Type -AssemblyName System.Security
    $bytes = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($Path), $null, 'CurrentUser')
    return ([Text.Encoding]::UTF8.GetString($bytes) | ConvertFrom-Json)
}

function Send-CloudStatus {
    # $true only when the Worker answered 204. Never throws: reporting must not affect filing.
    param(
        [Parameter(Mandatory = $true)]$Config,
        [Parameter(Mandatory = $true)]$Payload,
        [scriptblock]$Log = { param($m) },
        [string]$SecretsPath = (Get-CloudSecretsPath),
        [int]$TimeoutSec = 10
    )
    try {
        $url = $null
        if ($Config.PSObject.Properties.Name -contains 'cloud' -and $Config.cloud -and $Config.cloud.url) { $url = ([string]$Config.cloud.url).TrimEnd('/') }
        if (-not $url) { return $false }   # reporting is off
        $sec = Read-CloudSecrets -Path $SecretsPath
        if (-not $sec) { & $Log 'cloud report skipped: no secrets (run Set-CloudSecrets.ps1)'; return $false }
        $headers = @{
            'Authorization'           = "Bearer $($sec.reportKey)"
            'CF-Access-Client-Id'     = [string]$sec.accessClientId
            'CF-Access-Client-Secret' = [string]$sec.accessClientSecret
        }
        $body = [Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $Payload -Depth 5 -Compress))
        [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
        # no redirects: an Access login redirect must count as a failure, not a success
        $res = Invoke-WebRequest -Method Post -Uri "$url/api/report" -Headers $headers -ContentType 'application/json' `
            -Body $body -TimeoutSec $TimeoutSec -MaximumRedirection 0 -UseBasicParsing -ErrorAction Stop
        if ($res.StatusCode -ne 204) { & $Log "cloud report failed: HTTP $($res.StatusCode)"; return $false }
        & $Log 'cloud report sent'
        return $true
    } catch {
        & $Log "cloud report failed: $($_.Exception.Message)"
        return $false
    }
}
