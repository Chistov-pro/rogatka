[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][switch]$Apply,
    [string]$GuardSecretId,
    [string]$GuardSecretVersionId,
    [string]$GuardSecretKey,
    [ValidatePattern('^[a-z0-9]+$')][string]$PreviousVersionId = 'd4eeiefnbgmgci1fbrvm',
    [ValidatePattern('^[a-z0-9]+$')][string]$NotificationSecretId,
    [ValidatePattern('^[a-z0-9]+$')][string]$NotificationVersionId
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$functionId = 'd4ea4tm2nkpg94iv80ep'
$previousId = $PreviousVersionId
$zip = Join-Path $PSScriptRoot 'dist/chistov-orders-function.zip'
if (-not $Apply -or -not (Test-Path -LiteralPath $zip -PathType Leaf)) {
    throw 'Pass -Apply and use the updated repository ZIP.'
}
$yc = (Get-Command yc -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source

function Read-YcJson([string[]]$Arguments) {
    $raw = & $yc @Arguments --format json 2>$null
    if ($LASTEXITCODE -ne 0) { throw 'Yandex Cloud CLI failed. Check stage, IAM and settings.' }
    try { return ($raw -join [Environment]::NewLine | ConvertFrom-Json -ErrorAction Stop) }
    catch { throw 'Yandex Cloud CLI did not return valid JSON.' }
}

$previous = Read-YcJson @('serverless', 'function', 'version', 'get', '--id', $previousId)
if ($previous.function_id -ne $functionId -or $previous.tags -notcontains 'gateway' -or
    $previous.runtime -ne 'python312' -or
    $previous.entrypoint -ne 'index.handler' -or $previous.environment.ORDERS_MODE -ne 'gateway' -or
    $previous.service_account_id -notmatch '^[a-z0-9]+$' -or $previous.execution_timeout -notmatch '^\d+s$' -or
    $previous.connectivity.network_id -or $previous.mounts) {
    throw 'Previous version does not match the standard gateway profile. Review settings in the console.'
}
$memoryMiB = [long]$previous.resources.memory / 1MB
if ($memoryMiB -le 0 -or $memoryMiB % 1 -ne 0) { throw 'Could not verify previous memory setting.' }

# Copy references, never secret values. An explicit reference can repair a missing binding.
$secretRefs = @($previous.secrets | Where-Object { $_ })
if ($GuardSecretId -or $GuardSecretVersionId -or $GuardSecretKey) {
    if (-not ($GuardSecretId -and $GuardSecretVersionId -and $GuardSecretKey)) {
        throw 'Supply all three Lockbox reference fields, without the secret value.'
    }
    $secretRefs = @($secretRefs | Where-Object { $_.environment_variable -ne 'ORDER_GUARD_SECRET' })
    $secretRefs += [pscustomobject]@{
        id = $GuardSecretId; version_id = $GuardSecretVersionId; key = $GuardSecretKey
        environment_variable = 'ORDER_GUARD_SECRET'
    }
}
if (@($secretRefs | Where-Object { $_.environment_variable -eq 'ORDER_GUARD_SECRET' }).Count -ne 1) {
    throw 'Missing ORDER_GUARD_SECRET Lockbox reference. Use the GuardSecret reference parameters.'
}

if ($NotificationSecretId -or $NotificationVersionId) {
    if (-not ($NotificationSecretId -and $NotificationVersionId)) {
        throw 'Supply both notification Lockbox reference IDs.'
    }
    $notificationKeys = @('ORDER_TELEGRAM_TOKEN', 'ORDER_TELEGRAM_CHAT', 'ORDER_SMTP_HOST',
        'ORDER_SMTP_USER', 'ORDER_SMTP_PASSWORD', 'ORDER_MAIL_TO')
    $secretRefs = @($secretRefs | Where-Object { $notificationKeys -notcontains $_.environment_variable })
    foreach ($key in $notificationKeys) {
        $secretRefs += [pscustomobject]@{
            id = $NotificationSecretId; version_id = $NotificationVersionId; key = $key
            environment_variable = $key
        }
    }
}

$envNames = @('ORDERS_MODE', 'YDB_CONNECTION', 'ORDER_SMTP_HOST', 'ORDER_SMTP_USER',
    'ORDER_MAIL_TO', 'ORDER_TELEGRAM_CHAT')
$references = @($secretRefs | ForEach-Object { $_.environment_variable })
if (-not ($previous.environment.YDB_CONNECTION -like 'grpcs://*' -or $references -contains 'YDB_CONNECTION')) {
    throw 'Missing TLS YDB_CONNECTION in the gateway version.'
}
$settings = @()
foreach ($ref in $secretRefs) {
    if ($ref.id -notmatch '^[a-z0-9]+$' -or $ref.version_id -notmatch '^[a-z0-9]+$' -or
        $ref.key -notmatch '^[A-Za-z0-9_.-]+$' -or $ref.environment_variable -notmatch '^[A-Z0-9_]+$') {
        throw 'Invalid or unpinned Lockbox reference.'
    }
    $settings += @('--secret', "environment-variable=$($ref.environment_variable),id=$($ref.id),version-id=$($ref.version_id),key=$($ref.key)")
}
foreach ($item in $previous.environment.PSObject.Properties) {
    if ($references -contains $item.Name) { continue }
    if ($envNames -notcontains $item.Name -or $item.Value -match '[,\r\n]') {
        throw 'Unexpected environment setting. Move credentials into Lockbox and review configuration.'
    }
    $settings += @('--environment', "$($item.Name)=$($item.Value)")
}

Write-Host 'Creating a private function version. The gateway tag is not moved during creation.'
$create = @('serverless', 'function', 'version', 'create', '--function-id', $functionId,
    '--runtime', 'python312', '--entrypoint', 'index.handler', '--source-path', $zip,
    '--memory', ("{0}m" -f $memoryMiB), '--execution-timeout', $previous.execution_timeout,
    '--service-account-id', $previous.service_account_id)
$new = Read-YcJson ($create + $settings)
if ($new.id -notmatch '^[a-z0-9]+$' -or $new.function_id -ne $functionId) {
    throw 'Could not verify created version. Gateway tag was not moved.'
}
$beforeSwitch = Read-YcJson @('serverless', 'function', 'version', 'get', '--id', $previousId)
if ($beforeSwitch.tags -notcontains 'gateway') {
    throw 'Gateway tag changed since the initial check. The new version was left untagged.'
}
Write-Host "Setting gateway tag on $($new.id)"
& $yc serverless function version set-tag --id $new.id --tag gateway --format json 1>$null 2>$null
if ($LASTEXITCODE -ne 0) {
    throw 'Tag update failed. Inspect the gateway tag in the console before retrying.'
}
Write-Host "Gateway version: $($new.id). Previous version: $previousId."
Write-Host 'Run the synthetic POST and inspect X-Order-Incident if it returns 503.'
