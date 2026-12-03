param(
  [ValidateSet('desktop', 'web')]
  [string]$Profile = 'desktop',
  [string]$Workspace = '',
  # profile 由 pnpm 管理时，用来把 dsh-memory 登记成 profile 的本地依赖。
  # 留空则依次尝试 DSH_PNPM_ENTRY、DSH 自带的 pnpm、PATH 里的 pnpm。
  [string]$PnpmEntry = '',
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}

. (Join-Path $PSScriptRoot 'tools\pnpm-entry.ps1')

$src     = $PSScriptRoot
$dsh     = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
$dsh     = [System.IO.Path]::GetFullPath($dsh)
$profDir = Join-Path $dsh "profiles\$Profile"
$pkgFile = Join-Path $profDir 'package.json'
$lockFile = Join-Path $profDir 'pnpm-lock.yaml'
$managed = Test-Path -LiteralPath (Join-Path $profDir 'pnpm-workspace.yaml') -PathType Leaf
$nmDir   = Join-Path $dsh 'profiles\node_modules'
$dest    = Join-Path $nmDir 'dsh-memory'
$shared  = Join-Path $env:USERPROFILE '.agent-memory\dsh'
$dataDir = if ($env:DSH_MEMORY_HOME) { $env:DSH_MEMORY_HOME }
           elseif (-not $env:DSH_HOME -and (Test-Path -LiteralPath $shared)) { $shared }
           else { Join-Path $dsh 'dsh-memory' }
$dataDir = [System.IO.Path]::GetFullPath($dataDir)
$cfgFile = Join-Path $dataDir 'config.json'

Write-Host "== dsh-memory 安装 ==" -ForegroundColor Cyan
Write-Host "插件源 : $src"
Write-Host "profile: $profDir"
Write-Host "目标   : $dest"

if (-not (Test-Path -LiteralPath $pkgFile -PathType Leaf)) {
  throw "找不到 $pkgFile —— 请先启动对应的 DSH profile。"
}

if ($DryRun) {
  Write-Host "[DryRun] 不写任何文件。" -ForegroundColor Yellow
  Write-Host "[DryRun] 将复制到 $dest"
  Write-Host "[DryRun] 将把 dsh-memory 加进 $pkgFile 的 bundles"
  if ($managed) { Write-Host "[DryRun] 将通过 pnpm 登记本地依赖，使插件管理器识别它" }
  Write-Host "[DryRun] 配置不存在时将生成 $cfgFile"
  exit 0
}

$needsRegister = $false
if ($managed) {
  $spec = 'link:../node_modules/dsh-memory'
  $manifest = Get-Content -LiteralPath $pkgFile -Raw -Encoding UTF8 | ConvertFrom-Json
  $recorded = $manifest.dependencies.'dsh-memory'
  if ($recorded -and $recorded -ne $spec) {
    throw "$Profile profile 已从其他来源登记 dsh-memory：$recorded。请先移除该依赖再安装。"
  }
  $localManifest = Join-Path $profDir 'node_modules\dsh-memory\package.json'
  $needsRegister = (-not $recorded) -or (-not (Test-Path -LiteralPath $localManifest)) -or (-not (Test-Path -LiteralPath $lockFile))
  if ($needsRegister) {
    $invoker = Resolve-DshPnpm -Explicit $PnpmEntry -DshHome $dsh
    if (-not $invoker) {
      throw "[dsh-memory] 这个 profile 由 pnpm 管理，但找不到 pnpm。请用 -PnpmEntry 指向 DSH 自带的 pnpm.cjs（通常在 <DSH 安装目录>\resources\runtime\primary-runtime\dependencies\pnpm\bin\pnpm.cjs）。"
    }
  }
}

# 1) 备份 profile
$stamp  = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
$backup = "$pkgFile.bak-$stamp"
Copy-Item -LiteralPath $pkgFile -Destination $backup -Force
Write-Host "已备份 profile -> $backup"

# 2) 按 package.json 的发布清单组装插件
$build = Join-Path $src '..\agent-memory\tools\build-package.mjs'
node $build dsh $dest
if ($LASTEXITCODE -ne 0) { throw "打包失败（node exit $LASTEXITCODE）" }
Write-Host "插件已复制。"

# 3) 把共享目录登记成本地依赖，供插件管理器显示「已安装」
if ($needsRegister) {
  if (Test-Path -LiteralPath $lockFile) { Copy-Item -LiteralPath $lockFile -Destination "$lockFile.bak-$stamp" -Force }
  $pnpmArgs = @('--dir', $profDir) + (Get-DshPnpmStoreArgs -ProfileDir $profDir) + @('--offline', '--ignore-scripts', '--reporter=append-only', 'add', $spec)
  Invoke-DshPnpm -Invoker $invoker -Arguments $pnpmArgs
  $after = Get-Content -LiteralPath $pkgFile -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($after.dependencies.'dsh-memory' -ne $spec) { throw "[dsh-memory] pnpm 登记后 package.json 里没有 $spec。" }
  if (-not (Test-Path -LiteralPath $localManifest)) { throw "[dsh-memory] pnpm 登记后没有生成 $localManifest。" }
  Write-Host "已登记 $Profile profile 依赖 -> $spec"
} elseif ($managed) {
  Write-Host "$Profile profile 依赖已登记，跳过 pnpm。"
}

# 4) 加进 bundles（幂等）
$patch = Join-Path $dest 'tools\patch-profile.mjs'
node $patch $profDir 'dsh-memory'
if ($LASTEXITCODE -ne 0) { throw "更新 profile 失败（node exit $LASTEXITCODE）" }

# 5) 生成 config
if (-not (Test-Path -LiteralPath $cfgFile)) {
  [System.IO.Directory]::CreateDirectory($dataDir) | Out-Null
  $ws = @()
  if ($Workspace) { $ws = @($Workspace) }
  $cfg = [ordered]@{
    enabled         = $true
    workspaces      = $ws
    lines           = @()
    capture         = $true
    backfillOnMount = $true
    perTurnPriming  = $true
    anchor          = $true
    arrival         = $true
    facts           = $true
  }
  $json = $cfg | ConvertTo-Json -Depth 6
  # 必须写成不带 BOM 的 UTF-8：带 BOM 的 JSON 会让插件的 JSON.parse 直接抛。
  [System.IO.File]::WriteAllText($cfgFile, $json, (New-Object System.Text.UTF8Encoding($false)))
  Write-Host "已生成配置 -> $cfgFile"
  if (-not $Workspace) { Write-Host "请在配置的 workspaces 中填写要启用记忆的工作区绝对路径。" }
} else {
  Write-Host "配置已存在，保留不动 -> $cfgFile"
}

Write-Host ""
Write-Host "已注册到 $Profile profile。重启 DSH 生效。" -ForegroundColor Green
Write-Host ""
Write-Host "验证：新开一个会话问一句「看看记忆库现在什么样」，应当调用 memory_stats。"
Write-Host "日志：$dataDir\diag.log"
