$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
  throw 'Node.js was not found. Install Node.js 22.13+ (Node.js 24 LTS recommended), then reopen PowerShell.'
}

$versionText = (& node --version).Trim().TrimStart('v')
$major = [int]($versionText.Split('.')[0])
$minor = [int]($versionText.Split('.')[1])
if (($major -lt 22) -or ($major -eq 22 -and $minor -lt 13)) {
  throw "Node.js 22.13 or newer is required. Detected $versionText."
}

if (-not (Test-Path -LiteralPath '.env')) {
  Copy-Item -LiteralPath '.env.example' -Destination '.env'
  Write-Host 'Created .env. Add the Meta App ID/Secret before connecting accounts.' -ForegroundColor Yellow
}

Write-Host ''
Write-Host 'Studio Signal is available at http://localhost:4317' -ForegroundColor Cyan
Write-Host 'Press Ctrl+C to stop the server.' -ForegroundColor DarkGray
Write-Host ''
& node .\server.mjs
