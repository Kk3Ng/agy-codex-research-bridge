param([string]$InstallDir = (Join-Path $HOME '.hybrid-research-swarm'), [string]$CodexPath)
$ErrorActionPreference = 'Stop'
Push-Location (Join-Path $PSScriptRoot '..')
try {
  npm.cmd ci --ignore-scripts --no-audit --no-fund
  if ($LASTEXITCODE -ne 0) { throw 'npm ci 失败' }
  if ($CodexPath) { node scripts/setup.ts $InstallDir $CodexPath }
  else { node scripts/setup.ts $InstallDir }
  if ($LASTEXITCODE -ne 0) { throw '配置生成失败' }
} finally { Pop-Location }
