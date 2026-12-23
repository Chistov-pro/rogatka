[CmdletBinding()]
param(
    [switch]$Live,
    [string]$ReportDirectory,
    [string]$ChromiumPath
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
if (-not $ReportDirectory) {
    $stamp = [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss-fff')
    $ReportDirectory = Join-Path (Split-Path -Parent $repo) "metrika-audit-$stamp"
}
$ReportDirectory = [IO.Path]::GetFullPath($ReportDirectory)
New-Item -ItemType Directory -Force -Path $ReportDirectory | Out-Null
$utf8 = New-Object System.Text.UTF8Encoding($false)
$results = New-Object 'System.Collections.Generic.List[object]'
$previousChromiumPath = $env:METRIKA_CHROMIUM_PATH
if ($ChromiumPath) { $env:METRIKA_CHROMIUM_PATH = $ChromiumPath }

function Invoke-AuditStep {
    param([string]$Name, [string[]]$NodeArgs, [string]$Extension = 'json')
    Write-Host "Running $Name"
    $out = Join-Path $ReportDirectory "$Name.$Extension"
    $err = Join-Path $ReportDirectory "$Name.stderr.txt"
    $process = Start-Process -FilePath $node -ArgumentList $NodeArgs -WorkingDirectory $repo `
        -RedirectStandardOutput $out -RedirectStandardError $err -NoNewWindow -Wait -PassThru
    $exitCode = $process.ExitCode
    $results.Add([pscustomobject]@{name = $Name; exitCode = $exitCode; report = [IO.Path]::GetFileName($out)})
    Write-Host "$Name exit code $exitCode"
}

Push-Location $repo
try {
    $node = (Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    $commit = & git rev-parse HEAD
    if ($LASTEXITCODE -ne 0) { throw 'Run this script from the checked-out audit branch.' }
    $startedAt = [DateTime]::UtcNow.ToString('o')
    Invoke-AuditStep -Name unit -Extension txt -NodeArgs @('--test', 'tests/metrika.test.cjs', 'tests/metrika-network.test.cjs', 'tests/metrika-report.test.cjs')
    Invoke-AuditStep -Name desktop-offline -NodeArgs @('tests/metrika-live.cjs', '--offline', '--diagnose-sdk')
    Invoke-AuditStep -Name mobile-offline -NodeArgs @('tests/metrika-live.cjs', '--offline', '--diagnose-sdk', '--mobile')
    Invoke-AuditStep -Name attribution-gate-offline -NodeArgs @('tests/metrika-attribution.cjs')
    Invoke-AuditStep -Name attribution-probe-offline -NodeArgs @('tests/metrika-attribution-live.cjs', '--offline')
    Invoke-AuditStep -Name frequency-offline -NodeArgs @('tests/metrika-attribution-live.cjs', '--offline', '--frequency')
    $offlinePassed = @($results | Where-Object { $_.exitCode -ne 0 }).Count -eq 0
    if ($Live -and $offlinePassed) {
        Invoke-AuditStep -Name goals-and-background-live -NodeArgs @('tests/metrika-live.cjs', '--send-to-115158814', '--diagnose-sdk')
        Invoke-AuditStep -Name attribution-live -NodeArgs @('tests/metrika-attribution-live.cjs', '--send-to-115158814')
        Invoke-AuditStep -Name frequency-live -NodeArgs @('tests/metrika-attribution-live.cjs', '--send-to-115158814', '--frequency')
    }
    $manifest = [ordered]@{
        commit = $commit
        startedAt = $startedAt
        liveRequested = $Live.IsPresent
        liveStarted = ($Live.IsPresent -and $offlinePassed)
        cabinetVerified = $false
        runs = $results.ToArray()
    }
    [IO.File]::WriteAllText((Join-Path $ReportDirectory 'manifest.json'), ($manifest | ConvertTo-Json -Depth 5), $utf8)
    Write-Host "Reports saved to $ReportDirectory"
    if (@($results | Where-Object { $_.exitCode -ne 0 }).Count -gt 0) { exit 1 }
} finally {
    $env:METRIKA_CHROMIUM_PATH = $previousChromiumPath
    Pop-Location
}
