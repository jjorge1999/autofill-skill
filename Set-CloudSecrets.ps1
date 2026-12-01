<#
.SYNOPSIS
  One-time: stores the cloud report key and the Cloudflare Access service token for this Windows account.
.DESCRIPTION
  Writes %LOCALAPPDATA%\InforAutofill\cloud-secrets.dpapi (DPAPI, CurrentUser). Prompts for any value not given.
.EXAMPLE
  .\Set-CloudSecrets.ps1
#>
[CmdletBinding()]
param([string]$ReportKey, [string]$AccessClientId, [string]$AccessClientSecret)

$ErrorActionPreference = 'Stop'
$here = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
. (Join-Path $here 'AutoFile.Cloud.ps1')

function Read-Secret([string]$Prompt) {
    $s = Read-Host -Prompt $Prompt -AsSecureString
    return [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))
}
if (-not $ReportKey) { $ReportKey = Read-Secret 'Report key (REPORT_KEY)' }
if (-not $AccessClientId) { $AccessClientId = Read-Host -Prompt 'Access service token Client ID' }
if (-not $AccessClientSecret) { $AccessClientSecret = Read-Secret 'Access service token Client Secret' }

Write-CloudSecrets -Secrets ([pscustomobject]@{ reportKey = $ReportKey; accessClientId = $AccessClientId; accessClientSecret = $AccessClientSecret })
Write-Host "Saved to $(Get-CloudSecretsPath)"
