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
  param([object]$Invoker, [string[]]$Arguments)
  if (-not $Invoker) { throw '没有可用的 pnpm。' }
  if ($Invoker.Kind -eq 'node') { & node $Invoker.Path @Arguments }
  else { & $Invoker.Path @Arguments }
  if ($LASTEXITCODE -ne 0) { throw "pnpm 退出码 $LASTEXITCODE" }
}

# 复用 profile 上次安装时记录的 pnpm store，避免 --offline 找不到包。
function Get-DshPnpmStoreArgs {
  param([string]$ProfileDir)
  $modulesFile = Join-Path $ProfileDir 'node_modules\.modules.yaml'
  if (Test-Path -LiteralPath $modulesFile) {
    try {
      $modules = Get-Content -LiteralPath $modulesFile -Raw | ConvertFrom-Json
      if ($modules.storeDir) { return @('--store-dir', [string]$modules.storeDir) }
    } catch {}
  }
  return @()
}
