param(
  [ValidateSet('desktop', 'web')]
  [string]$Profile = 'desktop',
  # profile 由 pnpm 管理时，用来移除 dsh-memory 依赖。
  [string]$PnpmEntry = ''
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}

. (Join-Path $PSScriptRoot 'tools\pnpm-entry.ps1')

$dsh, $profDir, $pkgFile, $lockFile, $dest, $managed = Get-DshProfileLayout $Profile

Write-Host "== 卸载 dsh-memory ==" -ForegroundColor Cyan

if (Test-Path -LiteralPath $pkgFile -PathType Leaf) {
  $manifest = Read-DshProfileManifest $pkgFile
  $recorded = $manifest.dependencies.'dsh-memory'
  $registered = $manifest.dsh.profile.bundles -contains 'dsh-memory'
  if ($recorded) {
    if (-not $managed) {
      throw "profile 里登记了 dsh-memory 依赖（$recorded），但它不是 pnpm 管理的 profile；请手动移除该依赖后再卸载。"
    }
    $invoker = Resolve-DshPnpm -Explicit $PnpmEntry -DshHome $dsh
    if (-not $invoker) {
      throw "[dsh-memory] 找不到 pnpm，无法移除 profile 依赖。请用 -PnpmEntry 指向 DSH 自带的 pnpm.cjs。"
    }
  }
  if ($recorded -or $registered) {
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
    Copy-Item -LiteralPath $pkgFile -Destination "$pkgFile.bak-$stamp" -Force
  }
  if ($recorded) {
    Invoke-DshPnpm -Invoker $invoker -LockFile $lockFile -Stamp $stamp -Arguments @('remove', 'dsh-memory')
    if ((Read-DshProfileManifest $pkgFile).dependencies.'dsh-memory') { throw "[dsh-memory] pnpm 移除后依赖仍在，卸载中止。" }
    Write-Host "已移除 $Profile profile 依赖。"
  }
  if ($registered) { Update-DshProfileBundle $PSScriptRoot $profDir --remove }
}

if (Test-Path -LiteralPath $dest) {
  $target = Get-Item -LiteralPath $dest -Force
  if ($target.FullName -ne $dest -or -not $target.PSIsContainer -or ($target.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw "共享插件目录路径异常，无法安全删除：$dest"
  }
  Remove-Item -LiteralPath $target.FullName -Recurse -Force
  Write-Host "已删除插件目录。"
}

Write-Host ""
Write-Host "记忆数据保留在 $dsh\dsh-memory（或 DSH_MEMORY_HOME 指向的目录；想彻底删就手动删）。"
Write-Host "重启 DSH 生效。"
