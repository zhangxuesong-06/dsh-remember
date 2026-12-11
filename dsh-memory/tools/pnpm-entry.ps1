# 找到能执行 pnpm 的入口：显式参数 > DSH_PNPM_ENTRY > DSH 自带 runtime > PATH。
function Resolve-DshPnpm {
  param(
    [string]$Explicit = '',
    [string]$DshHome = ''
  )

  foreach ($candidate in @($Explicit, $env:DSH_PNPM_ENTRY)) {
    if (-not $candidate) { continue }
    if (-not (Test-Path -LiteralPath $candidate -PathType Leaf)) { throw "找不到指定的 pnpm 入口：$candidate" }
    $full = [System.IO.Path]::GetFullPath($candidate)
    if ($full -match '\.(cjs|mjs|js)$') { return [pscustomobject]@{ Kind = 'node'; Path = $full } }
    return [pscustomobject]@{ Kind = 'exe'; Path = $full }
  }

  if ($DshHome) {
    # ~/.dsh 常常是指向真实数据目录的联接；按真实路径找同级的 DSH 安装目录。
    $anchor = $DshHome
    try {
      $item = Get-Item -LiteralPath $DshHome -Force
      if ($item.Target) { $anchor = @($item.Target)[0] }
    } catch {}
    $dshParent = Split-Path -Parent $anchor
    if ($dshParent) {
      $roots = @($dshParent) + @(Get-ChildItem -LiteralPath $dshParent -Directory -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName })
      foreach ($root in $roots) {
        $candidate = Join-Path $root 'resources\runtime\primary-runtime\dependencies\pnpm\bin\pnpm.cjs'
        if (Test-Path -LiteralPath $candidate -PathType Leaf) { return [pscustomobject]@{ Kind = 'node'; Path = $candidate } }
      }
      $sourcePnpm = Join-Path $dshParent 'tools\pnpm\node_modules\pnpm\bin\pnpm.cjs'
      if (Test-Path -LiteralPath $sourcePnpm -PathType Leaf) { return [pscustomobject]@{ Kind = 'node'; Path = $sourcePnpm } }
    }
  }

  $cmd = Get-Command pnpm.cmd -ErrorAction SilentlyContinue
  if ($cmd) { return [pscustomobject]@{ Kind = 'exe'; Path = $cmd.Source } }

  return $null
}

function Invoke-DshPnpm {
  param([object]$Invoker, [string]$LockFile, [string]$Stamp, [string[]]$Arguments)
  if (-not $Invoker) { throw '没有可用的 pnpm。' }
  if (Test-Path -LiteralPath $LockFile) { Copy-Item -LiteralPath $LockFile -Destination "$LockFile.bak-$Stamp" -Force }
  $profileDir = Split-Path -Parent $LockFile
  $pnpmArgs = @('--dir', $profileDir)
  # 复用 profile 上次安装时记录的 pnpm store，避免 --offline 找不到包。
  $modulesFile = Join-Path $ProfileDir 'node_modules\.modules.yaml'
  if (Test-Path -LiteralPath $modulesFile) {
    try {
      $modules = Get-Content -LiteralPath $modulesFile -Raw | ConvertFrom-Json
      if ($modules.storeDir) { $pnpmArgs += @('--store-dir', [string]$modules.storeDir) }
    } catch {}
  }
  $pnpmArgs += $Arguments
  if ($Invoker.Kind -eq 'node') { & node $Invoker.Path @pnpmArgs }
  else { & $Invoker.Path @pnpmArgs }
  if ($LASTEXITCODE -ne 0) { throw "pnpm 退出码 $LASTEXITCODE" }
}

function Get-DshProfileLayout([string]$Profile) {
  $root = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
  $root = [System.IO.Path]::GetFullPath($root)
  $dir = Join-Path $root "profiles\$Profile"
  $managed = Test-Path -LiteralPath (Join-Path $dir 'pnpm-workspace.yaml') -PathType Leaf
  return $root, $dir, (Join-Path $dir 'package.json'), (Join-Path $dir 'pnpm-lock.yaml'), (Join-Path $root 'profiles\node_modules\dsh-memory'), $managed
}

function Read-DshProfileManifest([string]$Path) {
  Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json
}

function Update-DshProfileBundle([string]$Root, [string]$ProfileDir) {
  node (Join-Path $Root 'tools\patch-profile.mjs') $ProfileDir 'dsh-memory' @args
  if ($LASTEXITCODE -ne 0) { throw "更新 profile 失败（node exit $LASTEXITCODE）" }
}
