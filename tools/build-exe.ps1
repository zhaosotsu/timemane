# TimeMane 打包成单文件 EXE
#
# 做什么：
#   1. 把 src / public / assets / docs / tools + 内置 node.exe 打成一个 zip
#   2. 用 Windows 自带的 csc.exe（.NET Framework 4.x）把 tools\launcher\TimeMane.cs
#      和上面的 zip 一起编译成 dist\TimeMane.exe
#   3. 用户双击 TimeMane.exe 即可：首次自动解压到 %LOCALAPPDATA%\TimeMane，然后后台启动、打开浏览器
#
# 用法（在项目根目录或 tools 目录都行）：
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\build-exe.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\build-exe.ps1 -Compression Fastest
#
# 不需要 npm / 联网 / Android SDK；但需要电脑上装有 Node.js（用来提供内置运行时）。

param(
  [ValidateSet('Optimal', 'Fastest', 'NoCompression')]
  [string]$Compression = 'Optimal',

  # 输出目录（默认项目下的 dist）。想放到桌面/用户目录时用 -OutDir "C:\Users\你\TimeMane"
  [string]$OutDir = ''
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}

$toolsDir = $PSScriptRoot
$root = Split-Path -Parent $toolsDir
$distDir = if ($OutDir) { [System.IO.Path]::GetFullPath($OutDir) } else { Join-Path $root 'dist' }
$tmpDir = Join-Path $root '.tmp\exe-build'
$payloadDir = Join-Path $tmpDir 'payload'
$zipPath = Join-Path $tmpDir 'payload.zip'
$icoPath = Join-Path $tmpDir 'TimeMane.ico'
$outExe = Join-Path $distDir 'TimeMane.exe'

function Write-Step([string]$text) {
  Write-Host ''
  Write-Host ('== ' + $text) -ForegroundColor Cyan
}

function Write-Ok([string]$text) {
  Write-Host ('  [OK] ' + $text) -ForegroundColor Green
}

function Write-Info([string]$text) {
  Write-Host ('       ' + $text) -ForegroundColor DarkGray
}

# ----------------------------------------------------------------- 准备
Write-Step '0. 检查构建环境'

$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) {
  $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe'
}
if (-not (Test-Path $csc)) {
  throw '找不到 .NET Framework 的 csc.exe（Windows 10/11 默认自带，若缺失请安装 .NET Framework 4.8）'
}
Write-Ok ('编译器：' + $csc)

$nodeCommand = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCommand) {
  throw '没有找到 node（需要先安装 Node.js 20+，用来把运行时打进 exe）'
}
$nodeVersion = & node -v
$nodeExe = $nodeCommand.Source
Write-Ok ('内置运行时：Node.js ' + $nodeVersion + '（' + ('{0:N1} MB' -f ((Get-Item $nodeExe).Length / 1MB)) + '）')

$pkg = Get-Content (Join-Path $root 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$version = [string]$pkg.version
if (-not $version) { throw 'package.json 里没有 version' }
Write-Ok ('版本号：v' + $version)

$launcherSource = Join-Path $toolsDir 'launcher\TimeMane.cs'
if (-not (Test-Path $launcherSource)) { throw ('缺少启动器源码：' + $launcherSource) }

# ----------------------------------------------------------------- 1. 收集文件
Write-Step '1. 收集要打进 exe 的程序文件'

if (Test-Path $tmpDir) { Remove-Item -Recurse -Force $tmpDir }
New-Item -ItemType Directory -Force -Path $payloadDir | Out-Null
New-Item -ItemType Directory -Force -Path $distDir | Out-Null

$items = @('src', 'public', 'assets', 'docs', 'tools')
foreach ($item in $items) {
  $source = Join-Path $root $item
  if (-not (Test-Path $source)) { throw ('缺少目录：' + $source) }
  Copy-Item -Path $source -Destination $payloadDir -Recurse -Force
  Write-Info ('已加入 ' + $item + '\')
}

foreach ($file in @('package.json', 'LICENSE', 'README.md', 'start-windows.bat')) {
  $source = Join-Path $root $file
  if (Test-Path $source) {
    Copy-Item -Path $source -Destination $payloadDir -Force
    Write-Info ('已加入 ' + $file)
  }
}

# 数据目录：只放占位文件，用户自己的配置由启动器创建/导入
$dataSeed = Join-Path $payloadDir 'data'
New-Item -ItemType Directory -Force -Path (Join-Path $dataSeed 'bells\uploads') | Out-Null
Set-Content -Path (Join-Path $dataSeed '.gitkeep') -Value '' -Encoding ASCII

# 内置 Node 运行时
$nodeDir = Join-Path $payloadDir 'node'
New-Item -ItemType Directory -Force -Path $nodeDir | Out-Null
Copy-Item -Path $nodeExe -Destination (Join-Path $nodeDir 'node.exe') -Force
Write-Ok ('已加入内置 Node.js 运行时（' + $nodeVersion + '）')

# ----------------------------------------------------------------- 2. 压缩
Write-Step '2. 压缩程序文件'

Add-Type -AssemblyName System.IO.Compression.FileSystem | Out-Null
$level = [System.IO.Compression.CompressionLevel]::$Compression
[System.IO.Compression.ZipFile]::CreateFromDirectory($payloadDir, $zipPath, $level, $false)
$zipSize = (Get-Item $zipPath).Length
Write-Ok ('压缩包：' + ('{0:N1} MB' -f ($zipSize / 1MB)))

# ----------------------------------------------------------------- 3. 应用图标
Write-Step '3. 生成 exe 图标'

Add-Type -AssemblyName System.Drawing | Out-Null
$iconSource = Join-Path $root 'public\icons\icon-512.png'
if (-not (Test-Path $iconSource)) { throw ('缺少图标源文件：' + $iconSource) }

$sizes = @(16, 24, 32, 48, 64, 128, 256)
$images = @()
$sourceImage = [System.Drawing.Image]::FromFile($iconSource)
try {
  foreach ($size in $sizes) {
    $bitmap = New-Object System.Drawing.Bitmap($size, $size)
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    try {
      $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
      $graphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
      $graphics.DrawImage($sourceImage, 0, 0, $size, $size)
      $memory = New-Object System.IO.MemoryStream
      $bitmap.Save($memory, [System.Drawing.Imaging.ImageFormat]::Png)
      $images += , $memory.ToArray()
      $memory.Dispose()
    } finally {
      $graphics.Dispose()
      $bitmap.Dispose()
    }
  }
} finally {
  $sourceImage.Dispose()
}

$fileStream = [System.IO.File]::Create($icoPath)
$writer = New-Object System.IO.BinaryWriter($fileStream)
try {
  $writer.Write([UInt16]0)
  $writer.Write([UInt16]1)
  $writer.Write([UInt16]$sizes.Count)
  $offset = 6 + (16 * $sizes.Count)
  for ($i = 0; $i -lt $sizes.Count; $i++) {
    $size = $sizes[$i]
    $dimension = if ($size -ge 256) { 0 } else { $size }
    $writer.Write([byte]$dimension)
    $writer.Write([byte]$dimension)
    $writer.Write([byte]0)
    $writer.Write([byte]0)
    $writer.Write([UInt16]1)
    $writer.Write([UInt16]32)
    $writer.Write([UInt32]$images[$i].Length)
    $writer.Write([UInt32]$offset)
    $offset += $images[$i].Length
  }
  foreach ($image in $images) { $writer.Write($image) }
} finally {
  $writer.Dispose()
  $fileStream.Dispose()
}
Write-Ok ('图标：' + $icoPath)

# ----------------------------------------------------------------- 4. 编译
Write-Step '4. 编译 TimeMane.exe'

$fwDir = Split-Path -Parent $csc
$gacMsil = Join-Path $env:WINDIR 'Microsoft.NET\assembly\GAC_MSIL'

function Find-Assembly([string]$fileName) {
  $direct = @(
    (Join-Path $fwDir $fileName),
    (Join-Path $gacMsil $fileName)
  )
  foreach ($candidate in $direct) {
    if (Test-Path $candidate) { return $candidate }
  }
  $hit = Get-ChildItem -Path $gacMsil -Recurse -Filter $fileName -File -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($hit) { return $hit.FullName }
  throw ('找不到程序集：' + $fileName)
}

$references = @(
  (Find-Assembly 'System.IO.Compression.dll'),
  (Find-Assembly 'System.IO.Compression.FileSystem.dll'),
  (Find-Assembly 'System.Windows.Forms.dll'),
  (Find-Assembly 'System.Drawing.dll')
)

$versionSource = Join-Path $tmpDir 'VersionInfo.cs'
$versionHeader = '// 由 tools/build-exe.ps1 自动生成，不要手工修改'
$versionBody = @"
using System.Reflection;
[assembly: AssemblyTitle("TimeMane 校园铃声中控台")]
[assembly: AssemblyDescription("局域网校园铃声中控台：双击即用（内置 Node.js 运行时）")]
[assembly: AssemblyProduct("TimeMane")]
[assembly: AssemblyCompany("TimeMane")]
[assembly: AssemblyCopyright("MIT License")]
[assembly: AssemblyVersion("$version.0")]
[assembly: AssemblyFileVersion("$version.0")]
[assembly: AssemblyInformationalVersion("$version")]
"@
Set-Content -Path $versionSource -Value ($versionHeader + "`r`n" + $versionBody) -Encoding UTF8

if (Test-Path $outExe) { Remove-Item -Force $outExe }

$compilerArgs = @(
  '/nologo',
  '/target:winexe',
  '/platform:anycpu',
  '/optimize+',
  '/codepage:65001',
  ('/win32icon:' + $icoPath),
  ('/out:' + $outExe),
  ('/resource:' + $zipPath + ',TimeManePayload')
)
foreach ($reference in $references) { $compilerArgs += ('/r:' + $reference) }
$compilerArgs += $launcherSource
$compilerArgs += $versionSource

& $csc $compilerArgs
if (-not (Test-Path $outExe)) { throw '编译失败：没有生成 TimeMane.exe' }

# ----------------------------------------------------------------- 5. 收尾
Write-Step '5. 完成'

$exeSize = (Get-Item $outExe).Length
$hash = (Get-FileHash -Path $outExe -Algorithm SHA256).Hash

$readme = @"
TimeMane 校园铃声中控台 v$version
================================

双击 TimeMane.exe 就能用：
  1. 首次启动会自动解压运行文件（约 10~30 秒），然后打开浏览器进入中控台
  2. 服务器在后台运行，关掉浏览器不影响打铃
  3. 配置和日志保存在：%LOCALAPPDATA%\TimeMane\app\data

常用命令（在 exe 所在文件夹按住 Shift 右键 → 在此处打开 PowerShell 窗口）：
  .\TimeMane.exe --status          查看运行状态
  .\TimeMane.exe --stop            停止后台服务器
  .\TimeMane.exe --doctor          一键体检（睡眠/声卡/自启/配置）
  .\TimeMane.exe --autostart       安装开机自启
  .\TimeMane.exe --autostart-off   卸载开机自启
  .\TimeMane.exe --import-data "原项目\data"   首次启动时导入原有配置

注意：
  - 打铃用这台电脑的声卡，音箱要插在这台电脑上
  - 电脑不能睡眠/休眠（运行 --doctor 会检查）
  - 想彻底卸载：先 --stop，再删除 %LOCALAPPDATA%\TimeMane 文件夹
"@
Set-Content -Path (Join-Path $distDir '使用说明.txt') -Value $readme -Encoding UTF8

Write-Host ''
Write-Ok ('已生成：' + $outExe)
Write-Info ('大小：' + ('{0:N1} MB' -f ($exeSize / 1MB)))
Write-Info ('SHA256：' + $hash)
Write-Info ('内嵌压缩包：' + ('{0:N1} MB' -f ($zipSize / 1MB)))
Write-Info ('使用说明：' + (Join-Path $distDir '使用说明.txt'))

# 有些受限目录（受管沙箱、被安全策略标记的目录）会给文件打上「低完整性」标记，
# 这样从该目录启动 exe 会因为没有写权限而失败。这里提前检查并提醒。
$aclText = (& icacls $outExe 2>$null) -join ' '
if ($aclText -match 'Low Mandatory') {
  Write-Host ''
  Write-Host '  [注意] 输出目录被标记为「低完整性」（受管沙箱/受限目录常见）：' -ForegroundColor Yellow
  Write-Host '         从这个目录直接双击 exe 会写不进用户目录而启动失败，请把 exe 复制到桌面/文档等普通文件夹使用。' -ForegroundColor Yellow
  Write-Host ('         或改用：-OutDir "' + (Join-Path $env:USERPROFILE 'TimeMane') + '"') -ForegroundColor Yellow
}
Write-Host ''
Write-Host '  下一步：双击 dist\TimeMane.exe 测试' -ForegroundColor DarkGray
