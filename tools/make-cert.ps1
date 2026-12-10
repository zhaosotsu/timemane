# TimeMane 手机喊话用 HTTPS 证书（本机自签名，仅局域网使用）
#
# 为什么需要：浏览器只在 HTTPS（或 localhost）下允许网页使用麦克风。
# 手机通过 http://192.168.x.x 打开时拿不到麦克风，必须走 https://...:8443。
#
# 用法（任选）：
#   1. 双击 tools\make-cert.bat
#   2. 或在项目目录执行：powershell -NoProfile -ExecutionPolicy Bypass -File tools\make-cert.ps1
#
# 生成后重启服务器（关掉黑窗口再双击 start-windows.bat），
# 手机访问 https://<电脑IP>:8443/#/talk ，首次提示证书不受信任时点
# 「高级 → 继续前往」即可（这是本机自己签发的证书，只在你家/学校局域网内有效）。

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$dataDir = if ($env:DATA_DIR) { $env:DATA_DIR } else { Join-Path $root 'data' }
$certDir = Join-Path $dataDir 'certs'
New-Item -ItemType Directory -Force -Path $certDir | Out-Null

# 收集本机所有局域网 IPv4，写进证书 SAN：手机用 IP 访问也不会报域名不匹配
$ips = @()
try {
  $ips = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction Stop |
    Where-Object { $_.IPAddress -ne '127.0.0.1' -and $_.IPAddress -notlike '169.254.*' } |
    Select-Object -ExpandProperty IPAddress -Unique
} catch {
  Write-Host '警告：未能读取网卡 IP，证书将只包含 localhost 与 timemane.local' -ForegroundColor Yellow
}

$san = 'DNS=localhost&DNS=timemane.local'
foreach ($ip in $ips) { $san += "&IPAddress=$ip" }

Write-Host '正在生成本机自签名证书（有效期 5 年）…'
$cert = New-SelfSignedCertificate `
  -Subject 'CN=TimeMane 校园铃声中控台' `
  -TextExtension @("2.5.29.17={text}$san") `
  -CertStoreLocation 'Cert:\CurrentUser\My' `
  -KeyAlgorithm RSA -KeyLength 2048 -HashAlgorithm SHA256 `
  -KeyExportPolicy Exportable `
  -NotAfter (Get-Date).AddYears(5) `
  -FriendlyName 'TimeMane HTTPS'

# 随机口令保护 PFX（服务器启动时从同目录 pfx-pass.txt 读取）
$chars = (48..57) + (65..90) + (97..122)
$passwordText = -join ($chars | Get-Random -Count 24 | ForEach-Object { [char]$_ })
$securePassword = ConvertTo-SecureString -String $passwordText -AsPlainText -Force

$pfxPath = Join-Path $certDir 'server.pfx'
Export-PfxCertificate -Cert $cert -FilePath $pfxPath -Password $securePassword | Out-Null
Set-Content -Path (Join-Path $certDir 'pfx-pass.txt') -Value $passwordText -Encoding ASCII
Set-Content -Path (Join-Path $certDir 'san.txt') -Value $san -Encoding UTF8

Write-Host ''
Write-Host '证书已生成：' -ForegroundColor Green
Write-Host "  $pfxPath"
Write-Host "  包含地址：localhost、timemane.local、$($ips -join '、')"
Write-Host ''
Write-Host '下一步：'
Write-Host '  1) 关闭当前服务器黑窗口，重新双击 start-windows.bat'
Write-Host '  2) 手机打开 https://<电脑IP>:8443/#/talk （首次提示证书时点「高级 → 继续前往」）'
Write-Host '  3) 电脑上在「喊话」页点「打开本机播放端」，手机点「开始说话」'
Write-Host ''
Write-Host '注意：换了电脑 IP 或重装系统后需要重新运行本脚本。' -ForegroundColor Yellow
