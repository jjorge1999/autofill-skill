<#
.SYNOPSIS
  Registers (or removes) the 'InforAutofill-PresenceCheck' and 'InforAutofill-File' scheduled tasks for the current user.
.DESCRIPTION
  InforAutofill-PresenceCheck: one weekly trigger per check_time on the configured workdays, plus an at-logon trigger.
  InforAutofill-File: runs Invoke-AutoFile.ps1 (HCM Telecommuting for WFH days, XM weekly timesheet) on the
  workdays at file_time and 2 minutes after logon.
  InforAutofill-FileRetry: runs Invoke-AutoFile.ps1 -Retry at each retry_times entry (default 17:30, 19:00) on the
  workdays; it only does something when HCM or XM is still due (failed or unanswered at file_time).
  InforAutofill-LoginCheck: runs Invoke-LoginCheck.ps1 at login_check_time (default 10:05) on the workdays, so an
  expired Infor sign-in is reported in the morning instead of failing the file_time run.
  All run only while you are logged on, hidden, no admin rights needed.
.EXAMPLE
  .\Install-Scheduler.ps1
  .\Install-Scheduler.ps1 -Uninstall
#>
[CmdletBinding()]
param(
    [switch]$Uninstall,
    [string]$ConfigPath
)

$ErrorActionPreference = 'Stop'
$here = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
if (-not $ConfigPath) { $ConfigPath = Join-Path $here 'config.json' }
. (Join-Path $here 'Presence.Common.ps1')

$taskName = 'InforAutofill-PresenceCheck'
$fileTaskName = 'InforAutofill-File'
$retryTaskName = 'InforAutofill-FileRetry'
$loginTaskName = 'InforAutofill-LoginCheck'

if ($Uninstall) {
    foreach ($n in $taskName, $fileTaskName, $retryTaskName, $loginTaskName) {
        if (Get-ScheduledTask -TaskName $n -ErrorAction SilentlyContinue) {
            Unregister-ScheduledTask -TaskName $n -Confirm:$false
            Write-Host "Removed scheduled task '$n'."
        } else {
            Write-Host "Scheduled task '$n' is not installed."
        }
    }
    return
}

$config = Get-InforConfig -Path $ConfigPath
$dayMap = @{ Mon = 'Monday'; Tue = 'Tuesday'; Wed = 'Wednesday'; Thu = 'Thursday'; Fri = 'Friday'; Sat = 'Saturday'; Sun = 'Sunday' }
$days = @()
foreach ($w in @($config.workdays)) {
    if (-not $dayMap.ContainsKey($w)) { throw "Invalid workday '$w' in config.json (use Mon, Tue, Wed, Thu, Fri, Sat, Sun)" }
    $days += $dayMap[$w]
}
if ($days.Count -eq 0) { throw 'config.json workdays is empty.' }

# Validate file_time and retry_times up front so an invalid config registers nothing.
$fileTime = if ($config.PSObject.Properties.Name -contains 'file_time' -and $config.file_time) { [string]$config.file_time } else { '16:30' }
$fileAt = [datetime]::ParseExact($fileTime, 'HH:mm', [Globalization.CultureInfo]::InvariantCulture)
$retryTimes = if ($config.PSObject.Properties.Name -contains 'retry_times') { @($config.retry_times) } else { @('17:30', '19:00') }
$retryTimes = @($retryTimes | Where-Object { $_ })
foreach ($t in $retryTimes) {
    $rt = [datetime]::MinValue
    if (-not [datetime]::TryParseExact([string]$t, 'HH:mm', [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::None, [ref]$rt)) {
        throw "config retry_times entry '$t' is not a valid HH:mm time"
    }
    if ($rt.TimeOfDay -le $fileAt.TimeOfDay) { throw "config retry_times entry '$t' must be later than file_time $fileTime" }
}

$detectScript = Join-Path $here 'Detect-Presence.ps1'
$userId = "$env:USERDOMAIN\$env:USERNAME"

$action = New-ScheduledTaskAction -Execute 'powershell.exe' `
    -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$detectScript`"" `
    -WorkingDirectory $here

$triggers = @()
foreach ($t in @($config.check_times)) {
    $at = [datetime]::ParseExact($t, 'HH:mm', [Globalization.CultureInfo]::InvariantCulture)
    $triggers += New-ScheduledTaskTrigger -Weekly -WeeksInterval 1 -DaysOfWeek $days -At $at
}
$triggers += New-ScheduledTaskTrigger -AtLogOn -User $userId

$principal = New-ScheduledTaskPrincipal -UserId $userId -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 5) -MultipleInstances IgnoreNew

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $triggers -Principal $principal `
    -Settings $settings -Description 'Logs office/WFH presence based on the connected network (InforAutofill).' -Force | Out-Null

Write-Host "Registered '$taskName' for $userId"
Write-Host ("  Times: " + (@($config.check_times) -join ', ') + " on " + (@($config.workdays) -join ', ') + ", plus at logon")
Write-Host "  Script: $detectScript"

$fileScript = Join-Path $here 'Invoke-AutoFile.ps1'
$fileAction = New-ScheduledTaskAction -Execute 'powershell.exe' `
    -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$fileScript`"" `
    -WorkingDirectory $here
$logonTrigger = New-ScheduledTaskTrigger -AtLogOn -User $userId
$logonTrigger.Delay = 'PT2M'   # let the network come up first
$fileTriggers = @(
    (New-ScheduledTaskTrigger -Weekly -WeeksInterval 1 -DaysOfWeek $days -At $fileAt),
    $logonTrigger
)
$fileSettings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit (New-TimeSpan -Hours 1) -MultipleInstances IgnoreNew

Register-ScheduledTask -TaskName $fileTaskName -Action $fileAction -Trigger $fileTriggers -Principal $principal `
    -Settings $fileSettings -Description 'Files HCM Telecommuting (WFH days) and the XM weekly timesheet (InforAutofill).' -Force | Out-Null

Write-Host "Registered '$fileTaskName' for $userId"
Write-Host ("  Time: $fileTime on " + (@($config.workdays) -join ', ') + ", plus 2 min after logon")
Write-Host "  Script: $fileScript"

# --- evening retries: a failed or unanswered file_time run gets more chances the same day
if ($retryTimes.Count) {
    $retryAction = New-ScheduledTaskAction -Execute 'powershell.exe' `
        -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$fileScript`" -Retry" `
        -WorkingDirectory $here
    $retryTriggers = @()
    foreach ($t in $retryTimes) {
        $at = [datetime]::ParseExact($t, 'HH:mm', [Globalization.CultureInfo]::InvariantCulture)
        $retryTriggers += New-ScheduledTaskTrigger -Weekly -WeeksInterval 1 -DaysOfWeek $days -At $at
    }
    Register-ScheduledTask -TaskName $retryTaskName -Action $retryAction -Trigger $retryTriggers -Principal $principal `
        -Settings $fileSettings -Description 'Retries HCM/XM filing in the evening when the file_time run did not finish it (InforAutofill).' -Force | Out-Null
    Write-Host "Registered '$retryTaskName' for $userId"
    Write-Host ("  Times: " + ($retryTimes -join ', ') + " on " + (@($config.workdays) -join ', '))
} elseif (Get-ScheduledTask -TaskName $retryTaskName -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $retryTaskName -Confirm:$false
    Write-Host "Removed '$retryTaskName' (retry_times is empty)."
}

# --- morning sign-in check: an expired Infor session is found hours before file_time
$loginTime = if ($config.PSObject.Properties.Name -contains 'login_check_time' -and $config.login_check_time) { [string]$config.login_check_time } else { '10:05' }
$loginAt = [datetime]::ParseExact($loginTime, 'HH:mm', [Globalization.CultureInfo]::InvariantCulture)
$loginScript = Join-Path $here 'Invoke-LoginCheck.ps1'
$loginAction = New-ScheduledTaskAction -Execute 'powershell.exe' `
    -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$loginScript`"" `
    -WorkingDirectory $here
$loginSettings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 20) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName $loginTaskName -Action $loginAction `
    -Trigger (New-ScheduledTaskTrigger -Weekly -WeeksInterval 1 -DaysOfWeek $days -At $loginAt) -Principal $principal `
    -Settings $loginSettings -Description 'Checks the Infor HCM/XM sign-in each workday morning (InforAutofill).' -Force | Out-Null
Write-Host "Registered '$loginTaskName' for $userId"
Write-Host ("  Time: $loginTime on " + (@($config.workdays) -join ', '))
