param([string]$InstallDir, [string]$CodexPath, [string]$Project = $PWD.Path, [string]$WorkDir,
      [string]$ResumeThread, [switch]$NewThread, [switch]$AllowWrite, [switch]$AllowGpu, [switch]$AllowAutoReview, [switch]$AllowGpuControl)
$ErrorActionPreference = 'Stop'
$legacy = $InstallDir -and
  !$PSBoundParameters.ContainsKey('Project') -and !$WorkDir -and !$ResumeThread -and !$NewThread
Push-Location (Join-Path $PSScriptRoot '..')
try {
  npm.cmd ci --ignore-scripts --no-audit --no-fund
  if ($LASTEXITCODE -ne 0) { throw 'npm ci 失败' }
  $options = @('--project', $Project)
  if ($InstallDir) { $options += @('--install-dir', $InstallDir) }
  if ($CodexPath) { $options += @('--codex', $CodexPath) }
  if ($WorkDir) { $options += @('--workdir', $WorkDir) }
  if ($ResumeThread) { $options += @('--resume-thread', $ResumeThread) }
  if ($NewThread) { $options += '--new-thread' }
  if ($legacy) {
    $options = @($InstallDir)
    if ($CodexPath) { $options += $CodexPath }
  }
  if ($AllowWrite) { $options += '--allow-write' }
  if ($AllowAutoReview) { $options += '--allow-auto-review' }
  if ($AllowGpu) { $options += '--allow-gpu' }
  if ($AllowGpuControl) { $options += '--allow-gpu-control' }
  node scripts/setup.ts @options
  if ($LASTEXITCODE -ne 0) { throw '配置生成失败' }
} finally { Pop-Location }
