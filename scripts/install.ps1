param([string]$InstallDir, [string]$CodexPath, [string]$Project = $PWD.Path, [string]$WorkDir,
      [string]$ResumeThread, [switch]$NewThread, [switch]$AllowWrite, [switch]$AllowGpu, [switch]$AllowAutoReview, [switch]$AllowGpuControl,
      [switch]$Global, [string]$MigrateProject, [switch]$AllowDesktopDelivery)
$ErrorActionPreference = 'Stop'
if ($MigrateProject -and !$Global) { throw '-MigrateProject 需要 -Global' }
if ($AllowDesktopDelivery -and !$Global) { throw '-AllowDesktopDelivery 需要 -Global' }
if ($Global -and ($PSBoundParameters.ContainsKey('Project') -or $InstallDir -or $WorkDir -or $ResumeThread -or $NewThread -or $AllowGpu -or $AllowGpuControl)) {
  throw '全局注册使用 -MigrateProject 迁移已有项目，目标对话或工作目录在聊天中选择'
}
if ($MigrateProject) { $MigrateProject = (Resolve-Path -LiteralPath $MigrateProject).Path }
$legacy = !$Global -and $InstallDir -and
  !$PSBoundParameters.ContainsKey('Project') -and !$WorkDir -and !$ResumeThread -and !$NewThread
Push-Location (Join-Path $PSScriptRoot '..')
try {
  npm.cmd ci --ignore-scripts --no-audit --no-fund
  if ($LASTEXITCODE -ne 0) { throw 'npm ci 失败' }
  $options = @('--project', $Project)
  if ($Global) { $options = @('--global') }
  if ($AllowDesktopDelivery) { $options += '--allow-desktop-delivery' }
  if ($MigrateProject) { $options += @('--migrate-project', $MigrateProject) }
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
