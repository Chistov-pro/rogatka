[CmdletBinding()]
param([switch]$Apply)

$ErrorActionPreference = 'Stop'
if (-not $Apply) { throw 'Для выпуска новой версии укажите -Apply.' }
$yc = (Get-Command yc -CommandType Application | Select-Object -First 1).Source
$archive = Join-Path $PSScriptRoot 'dist/chistov-orders-function.zip'
if (-not (Test-Path -LiteralPath $archive -PathType Leaf)) { throw 'ZIP кабинета не найден.' }

function Read-Cloud([string[]]$Arguments) {
    $raw = & $yc @Arguments --format json 2>$null
    if ($LASTEXITCODE -ne 0) { throw 'Ошибка yc. Проверьте авторизацию и права на функцию кабинета.' }
    $raw -join [Environment]::NewLine | ConvertFrom-Json
}

$function = Read-Cloud @('serverless', 'function', 'get', '--name', 'chistov-owner-api')
if ($function.name -ne 'chistov-owner-api' -or
    $function.id -notmatch '^[a-z0-9]+$' -or $function.id -eq 'd4ea4tm2nkpg94iv80ep') {
    throw 'Функция закрытого кабинета не подтверждена.'
}
$versions = @(Read-Cloud @('serverless', 'function', 'version', 'list', '--function-id', $function.id))
$latest = @($versions | Where-Object { $_.tags -contains '$latest' })
if ($latest.Count -ne 1 -or $latest[0].id -notmatch '^[a-z0-9]+$') {
    throw 'Текущая версия кабинета не найдена.'
}
$current = Read-Cloud @('serverless', 'function', 'version', 'get', '--id', $latest[0].id)
if ($current.function_id -ne $function.id -or $current.id -notmatch '^[a-z0-9]+$' -or
    $current.environment.ORDERS_MODE -ne 'owner' -or $current.runtime -ne 'python312' -or
    $current.entrypoint -ne 'index.handler' -or $current.service_account_id -notmatch '^[a-z0-9]+$' -or
    $current.execution_timeout -notmatch '^\d+s$' -or $current.connectivity.network_id -or $current.mounts) {
    throw 'Профиль текущей версии кабинета отличается от ожидаемого. Выпуск остановлен.'
}
$memory = [long]$current.resources.memory / 1MB
if ($memory -le 0 -or $memory % 1 -ne 0) { throw 'Не удалось сверить объём памяти текущей версии.' }
$settings = @()
$references = @($current.secrets | Where-Object { $_ })
foreach ($ref in $references) {
    if ($ref.id -notmatch '^[a-z0-9]+$' -or $ref.version_id -notmatch '^[a-z0-9]+$' -or
        $ref.key -notmatch '^[A-Za-z0-9_.-]+$' -or $ref.environment_variable -ne 'YDB_CONNECTION') {
        throw 'Неожиданная привязка Lockbox. Выпуск остановлен.'
    }
    $settings += @('--secret', "environment-variable=$($ref.environment_variable),id=$($ref.id),version-id=$($ref.version_id),key=$($ref.key)")
}
foreach ($item in $current.environment.PSObject.Properties) {
    if ($references.environment_variable -contains $item.Name) { continue }
    if ($item.Name -notin @('ORDERS_MODE', 'YDB_CONNECTION') -or $item.Value -match '[,\r\n]') {
        throw 'Неожиданная настройка текущей версии. Выпуск остановлен.'
    }
    $settings += @('--environment', "$($item.Name)=$($item.Value)")
}
if ($current.environment.YDB_CONNECTION -notlike 'grpcs://*' -and
    $references.environment_variable -notcontains 'YDB_CONNECTION') {
    throw 'TLS-подключение к YDB не подтверждено.'
}

Write-Host "Предыдущая версия кабинета: $($current.id)"
Write-Host "Функция кабинета: $($function.id)"
$create = @('serverless', 'function', 'version', 'create', '--function-id', $function.id,
    '--runtime', 'python312', '--entrypoint', 'index.handler', '--source-path', $archive,
    '--memory', ("${memory}m"), '--execution-timeout', $current.execution_timeout,
    '--service-account-id', $current.service_account_id)
$new = Read-Cloud ($create + $settings)
if ($new.function_id -ne $function.id -or $new.id -notmatch '^[a-z0-9]+$') {
    throw 'Новую версию не удалось подтвердить. Проверьте версии функции в yc.'
}
$null = Read-Cloud @('serverless', 'function', 'version', 'set-tag', '--id', $new.id, '--tag', 'owner-dashboard')
Write-Host "Новая версия кабинета: $($new.id)"
Write-Host "Открыть: python orders/owner.py $($function.id) --tag owner-dashboard"
Write-Host "Откат: yc serverless function version set-tag --id $($current.id) --tag owner-dashboard"
