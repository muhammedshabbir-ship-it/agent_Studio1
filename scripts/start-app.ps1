# Serves Agent Studio locally on http://127.0.0.1:8123 (matches ALLOWED_ORIGIN in server/airwallex-sandbox.env).
$ErrorActionPreference = "Stop"

$Root = Resolve-Path (Join-Path $PSScriptRoot "..")
Set-Location $Root

$Port = 8123
Write-Host "Serving Agent Studio at http://127.0.0.1:$Port" -ForegroundColor Cyan
Write-Host "Press Ctrl+C to stop."

if (Get-Command python -ErrorAction SilentlyContinue) {
    & python -m http.server $Port --bind 127.0.0.1
} elseif (Get-Command py -ErrorAction SilentlyContinue) {
    & py -3 -m http.server $Port --bind 127.0.0.1
} else {
    & npx serve -l "tcp://127.0.0.1:$Port" .
}
