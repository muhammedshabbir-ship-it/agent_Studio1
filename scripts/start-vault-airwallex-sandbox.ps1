# Starts the vault service against the Airwallex SANDBOX on Windows.
# Reads server/airwallex-sandbox.env (git-ignored).
$ErrorActionPreference = "Stop"

$Root = Resolve-Path (Join-Path $PSScriptRoot "..")
Set-Location $Root

$EnvFile = Join-Path $Root "server\airwallex-sandbox.env"
$ExampleFile = Join-Path $Root "server\airwallex-sandbox.env.example"

if (-not (Test-Path $EnvFile)) {
    Write-Host "Missing $EnvFile" -ForegroundColor Yellow
    Write-Host "Copy $ExampleFile to $EnvFile and fill in your Airwallex sandbox keys."
    exit 1
}

function Parse-EnvLine {
    param([string]$Line)
    $trimmed = $Line.Trim()
    if (-not $trimmed -or $trimmed.StartsWith("#")) { return $null }
    $idx = $trimmed.IndexOf("=")
    if ($idx -lt 1) { return $null }
    $key = $trimmed.Substring(0, $idx).Trim()
    $val = $trimmed.Substring($idx + 1).Trim()

    # Strip inline comments only outside single/double quotes
    if ($val.StartsWith("'") -and $val.EndsWith("'") -and $val.Length -ge 2) {
        $val = $val.Substring(1, $val.Length - 2)
    } elseif ($val.StartsWith('"') -and $val.EndsWith('"') -and $val.Length -ge 2) {
        $val = $val.Substring(1, $val.Length - 2)
    } else {
        $hashIdx = $val.IndexOf("#")
        if ($hashIdx -ge 0) {
            $val = $val.Substring(0, $hashIdx).Trim()
        }
    }
    return @{ Key = $key; Value = $val }
}

$envMap = @{}
foreach ($line in Get-Content $EnvFile) {
    $parsed = Parse-EnvLine $line
    if ($parsed) {
        $envMap[$parsed.Key] = $parsed.Value
        [System.Environment]::SetEnvironmentVariable($parsed.Key, $parsed.Value, "Process")
    }
}

$awEnv = if ($envMap.ContainsKey("AIRWALLEX_ENV")) { $envMap["AIRWALLEX_ENV"].ToLower() } else { "" }
if ($awEnv -ne "sandbox") {
    Write-Host "This script is for AIRWALLEX_ENV=sandbox only (found '$awEnv')." -ForegroundColor Red
    exit 1
}

$clientId = $envMap["AIRWALLEX_CLIENT_ID"]
$apiKey = $envMap["RAIL_API_KEY"]
if (-not $clientId -or $clientId -like "paste-your-*" -or -not $apiKey -or $apiKey -like "paste-your-*") {
    Write-Host "Airwallex Sandbox keys are not filled in yet." -ForegroundColor Yellow
    Write-Host "You can paste them directly inside the app:" -ForegroundColor Yellow
    Write-Host "  Vault Terminal -> Live service -> Connect -> Paste Sandbox keys"
    Write-Host "  (Keys entered there are saved to server/airwallex-sandbox.env, git-ignored.)"
    Write-Host ""
    [System.Environment]::SetEnvironmentVariable("AIRWALLEX_CLIENT_ID", "", "Process")
    [System.Environment]::SetEnvironmentVariable("RAIL_API_KEY", "", "Process")
}

[System.Environment]::SetEnvironmentVariable("VAULT_ENV_FILE", $EnvFile, "Process")

function New-HexSecret {
    param([int]$Bytes)
    return (& node -e "console.log(require('crypto').randomBytes($Bytes).toString('hex'))").Trim()
}

function Save-EnvVar {
    param([string]$Key, [string]$Value, [switch]$SingleQuote)
    $formatted = if ($SingleQuote) { "$Key='$Value'" } else { "$Key=$Value" }
    $lines = @(Get-Content $EnvFile)
    $updated = $false
    for ($i = 0; $i -lt $lines.Count; $i++) {
        if ($lines[$i] -match "^\s*$([regex]::Escape($Key))\s*=") {
            $lines[$i] = $formatted
            $updated = $true
            break
        }
    }
    if (-not $updated) {
        $lines += $formatted
    }
    [System.IO.File]::WriteAllLines($EnvFile, $lines, (New-Object System.Text.UTF8Encoding($false)))
    [System.Environment]::SetEnvironmentVariable($Key, $Value, "Process")
}

if (-not $envMap["ADMIN_SECRET"]) {
    $secret = New-HexSecret 24
    Save-EnvVar "ADMIN_SECRET" $secret
    Write-Host "Generated ADMIN_SECRET (saved to server/airwallex-sandbox.env)." -ForegroundColor Green
    Write-Host "Use it to connect in Vault Terminal -> Live service."
}

if (-not $envMap["WEBHOOK_SECRET"]) {
    $webhook = New-HexSecret 24
    Save-EnvVar "WEBHOOK_SECRET" $webhook
    Write-Host "Generated WEBHOOK_SECRET (saved to server/airwallex-sandbox.env)." -ForegroundColor Green
}

if (-not $envMap["AGENT_TOKENS"]) {
    $t1 = New-HexSecret 16
    $t2 = New-HexSecret 16
    $t3 = New-HexSecret 16
    $t4 = New-HexSecret 16
    $t5 = New-HexSecret 16
    $tokens = "{`"$t1`":`"routing`",`"$t2`":`"settlement`",`"$t3`":`"treasury`",`"$t4`":`"auditor`",`"$t5`":`"archivist`"}"
    Save-EnvVar "AGENT_TOKENS" $tokens -SingleQuote
    Write-Host "Generated AGENT_TOKENS (saved to server/airwallex-sandbox.env) for server/vault-mcp.js." -ForegroundColor Green
}

if (-not $envMap["SECOND_APPROVER_SECRET"]) {
    $checker = New-HexSecret 24
    Save-EnvVar "SECOND_APPROVER_SECRET" $checker
    Write-Host "Generated SECOND_APPROVER_SECRET (saved to server/airwallex-sandbox.env) for separation-of-duties approval." -ForegroundColor Green
}

$hostAddr = if ($envMap["HOST"]) { $envMap["HOST"] } else { "127.0.0.1" }
$port = if ($envMap["PORT"]) { $envMap["PORT"] } else { "8443" }
$origin = if ($envMap["ALLOWED_ORIGIN"]) { $envMap["ALLOWED_ORIGIN"] } else { "http://127.0.0.1:8123" }

Write-Host ""
Write-Host "Starting Vault Service (Airwallex SANDBOX - test funds only)..." -ForegroundColor Cyan
Write-Host "  Vault Service URL: http://${hostAddr}:${port}"
Write-Host "  Allowed App Origin: $origin"
Write-Host "  Note: Check ADMIN_SECRET and SECOND_APPROVER_SECRET in server/airwallex-sandbox.env"
Write-Host ""

& node "server/vault-service.js"
exit $LASTEXITCODE
