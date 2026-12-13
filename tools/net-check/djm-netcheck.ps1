# 电警喵启动器网络检测（Windows PowerShell 5.1+）
# 只读检测，不改任何系统设置。结果保存在桌面「电警喵网络检测-时间.txt」，发给开发者即可。
param([switch]$Trace)

$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$Server = 'djm.pheobe.net'
$BlobHost = 'us.pheobe.net'
$Port = 9443
$Base = "https://${Server}:$Port"

$lines = New-Object System.Collections.Generic.List[string]
$problems = New-Object System.Collections.Generic.List[string]
function Out-Line([string]$text, [string]$color = 'Gray') { Write-Host $text -ForegroundColor $color; $lines.Add($text) }
function Section([string]$title) { Out-Line ''; Out-Line "== $title ==" 'Cyan' }
function Ok([string]$t) { Out-Line "  [正常] $t" 'Green' }
function Warn([string]$t) { Out-Line "  [注意] $t" 'Yellow' }
function Bad([string]$t, [string]$hint) { Out-Line "  [失败] $t" 'Red'; if ($hint) { $problems.Add($hint) } }
function Info([string]$t) { Out-Line "  $t" }

Out-Line '电警喵启动器网络检测' 'Cyan'
Out-Line ("时间：{0}（本机时区 {1}）" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), [TimeZoneInfo]::Local.Id)

# ---------- 系统 ----------
Section '系统'
try {
  $os = Get-CimInstance Win32_OperatingSystem
  Info ("系统：{0} {1}（{2}）" -f $os.Caption, $os.Version, $os.OSArchitecture)
} catch { Info '系统：无法读取' }
Info ("PowerShell：{0}" -f $PSVersionTable.PSVersion)

# ---------- 代理 ----------
Section '代理设置'
$ie = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings' -ErrorAction SilentlyContinue
$sysProxy = $false
if ($ie -and $ie.ProxyEnable -eq 1 -and $ie.ProxyServer) { $sysProxy = $true; Info "系统代理：已开启 $($ie.ProxyServer)" } else { Info '系统代理：未开启' }
if ($ie -and $ie.AutoConfigURL) { $sysProxy = $true; Info "自动代理脚本（PAC）：$($ie.AutoConfigURL)" }
$winhttp = (netsh winhttp show proxy) -join ' '
if ($winhttp -match '(Proxy Server|代理服务器)\S*\s*:\s*(\S+)') { Info "WinHTTP 代理：$($Matches[2])" }
$envProxy = @('HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy') |
  ForEach-Object { $v = [Environment]::GetEnvironmentVariable($_); if ($v) { "$_=$v" } }
if ($envProxy) { Warn ("代理环境变量：{0}（启动器会使用这些代理）" -f ($envProxy -join '  ')) } else { Info '代理环境变量：无' }
if ($sysProxy) { Info '启动器 1.0.13 起会自动使用系统代理/PAC，代理不可用时自动直连；下面分别测试直连和走代理两种情况。' }

# ---------- DNS ----------
Section 'DNS 解析'
$resolved = @{}
foreach ($h in @($Server, $BlobHost)) {
  $local = @()
  try { $local = @([Net.Dns]::GetHostAddresses($h) | Where-Object { $_.AddressFamily -eq 'InterNetwork' } | ForEach-Object { $_.IPAddressToString }) } catch {}
  if ($local.Count) { Ok "$h → $($local -join ', ')（本机 DNS）"; $resolved[$h] = $local[0] }
  else { Bad "$h 无法解析（本机 DNS）" "域名 $h 解析失败：检查网络是否已连接，或把 DNS 改成 223.5.5.5 / 119.29.29.29 后重试。" }
  foreach ($dns in @('223.5.5.5', '119.29.29.29', '1.1.1.1')) {
    try {
      $r = @(Resolve-DnsName -Name $h -Type A -Server $dns -DnsOnly -QuickTimeout -ErrorAction Stop | Where-Object { $_.Type -eq 'A' } | ForEach-Object { $_.IPAddress })
      $mark = if ($local.Count -and $r.Count -and -not ($r | Where-Object { $local -contains $_ })) { '  ← 与本机结果不同' } else { '' }
      Info ("   经 {0}：{1}{2}" -f $dns, ($r -join ', '), $mark)
      if ($mark) { $problems.Add("本机 DNS 对 $h 的解析与公共 DNS 不一致，可能被劫持或使用了旧缓存：运行 ipconfig /flushdns，或把 DNS 改成 223.5.5.5。") }
      if (-not $resolved[$h] -and $r.Count) { $resolved[$h] = $r[0] }
    } catch { Info "   经 ${dns}：查询失败" }
  }
}

# ---------- 连通性 ----------
Section "TCP 连接（端口 $Port）"
foreach ($h in @($Server, $BlobHost)) {
  $ip = $resolved[$h]
  if (-not $ip) { Bad "$h 跳过（无地址）" $null; continue }
  $times = @()
  for ($i = 0; $i -lt 4; $i++) {
    $c = New-Object Net.Sockets.TcpClient
    $sw = [Diagnostics.Stopwatch]::StartNew()
    try { $ok = $c.ConnectAsync($ip, $Port).Wait(5000) } catch { $ok = $false }
    $sw.Stop()
    if ($ok -and $c.Connected) { $times += [int]$sw.ElapsedMilliseconds }
    $c.Close()
  }
  if ($times.Count -eq 4) { Ok ("$h ($ip):$Port 4/4 成功，耗时 {0} ms" -f ($times -join '/')) }
  elseif ($times.Count -gt 0) { Warn ("$h ($ip):$Port 仅 {0}/4 成功（{1} ms），网络不稳定或丢包" -f $times.Count, ($times -join '/')); $problems.Add("连接 $h 时有丢包：可换一个网络（例如手机热点）对比，或稍后重试。") }
  else { Bad "$h ($ip):$Port 无法连接" "无法连接 ${h}:$Port：可能是防火墙/安全软件/公司或校园网拦截了 $Port 端口，可换手机热点测试。" }
}
try {
  $p = Test-Connection -ComputerName $Server -Count 4 -ErrorAction Stop
  $avg = [int](($p | Measure-Object ResponseTime -Average).Average)
  Info "Ping $Server：4/4，平均 $avg ms（服务器在美国，200 ms 左右属正常）"
} catch { Info "Ping $Server：无回应（部分网络禁 ping，可忽略）" }

# ---------- TLS 与时间 ----------
Section 'HTTPS 证书'
foreach ($h in @($Server, $BlobHost)) {
  $ip = $resolved[$h]; if (-not $ip) { continue }
  $tcp = New-Object Net.Sockets.TcpClient
  try {
    if (-not $tcp.ConnectAsync($ip, $Port).Wait(8000)) { throw '连接超时' }
    $script:certErr = $null
    $ssl = New-Object Net.Security.SslStream($tcp.GetStream(), $false, { param($s, $cert, $chain, $err) $script:certErr = $err; $true })
    $ssl.ReadTimeout = 10000
    $ssl.AuthenticateAsClient($h, $null, [Security.Authentication.SslProtocols]::Tls12, $false)
    $cert = New-Object Security.Cryptography.X509Certificates.X509Certificate2($ssl.RemoteCertificate)
    $issuer = ($cert.Issuer -split ',')[0]
    if ($script:certErr -eq 'None') { Ok ("$h 证书有效：{0}，颁发者 {1}，到期 {2:yyyy-MM-dd}" -f $cert.Subject, $issuer, $cert.NotAfter) }
    else {
      Bad ("$h 证书校验失败（{0}）：{1}，颁发者 {2}" -f $script:certErr, $cert.Subject, $issuer) "访问 $h 时证书不对（颁发者 $issuer）：通常是安全软件的 HTTPS 扫描、公司/校园网关或代理在中间拦截，请关闭 HTTPS 扫描或换网络。"
    }
    $ssl.Close()
  } catch {
    Bad "$h TLS 握手失败：$($_.Exception.InnerException.Message)$($_.Exception.Message)" "与 $h 的加密连接被中断：可能被网络运营商或防火墙重置，换手机热点对比。"
  } finally { $tcp.Close() }
}

# ---------- HTTP ----------
function Fetch([string]$url, [bool]$useProxy, [int]$maxBytes = 0) {
  $req = [Net.HttpWebRequest]::Create($url)
  $req.Timeout = 30000; $req.ReadWriteTimeout = 30000; $req.AllowAutoRedirect = $false
  $req.UserAgent = 'DJM-NetCheck/1.0'
  if (-not $useProxy) { $req.Proxy = $null }
  if ($maxBytes -gt 0) { $req.AddRange(0, $maxBytes - 1) }
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $res = $null
  try { $res = $req.GetResponse() } catch [Net.WebException] { $res = $_.Exception.Response; if (-not $res) { throw } }
  $first = $sw.ElapsedMilliseconds
  $stream = $res.GetResponseStream(); $buf = New-Object byte[] 65536; $total = 0; $ms = New-Object IO.MemoryStream
  while (($n = $stream.Read($buf, 0, $buf.Length)) -gt 0) { $total += $n; if ($ms.Length -lt 1MB) { $ms.Write($buf, 0, $n) } }
  $sw.Stop()
  $r = [pscustomobject]@{ Status = [int]$res.StatusCode; Bytes = $total; FirstMs = $first; TotalMs = $sw.ElapsedMilliseconds; Date = $res.Headers['Date']; Body = [Text.Encoding]::UTF8.GetString($ms.ToArray()) }
  $res.Close(); return $r
}

Section 'HTTPS 接口（直连）'
$catalogOk = $false; $update = $null
foreach ($t in @(
  @{ Name = '游戏目录'; Url = "$Base/v1/catalog" },
  @{ Name = '启动器更新'; Url = "$Base/v1/launcher/update/windows/x86_64/0.0.0" })) {
  try {
    $r = Fetch $t.Url $false
    if ($r.Status -eq 200) {
      Ok ("{0}：HTTP 200，{1:N0} 字节，首字节 {2} ms，总计 {3} ms" -f $t.Name, $r.Bytes, $r.FirstMs, $r.TotalMs)
      if ($t.Name -eq '游戏目录') { $catalogOk = $true }
      if ($t.Name -eq '启动器更新') { try { $update = $r.Body | ConvertFrom-Json } catch {} }
    } else { Bad ("{0}：HTTP {1}" -f $t.Name, $r.Status) "服务器返回 HTTP $($r.Status)：可能是服务器故障，请把本报告发给开发者。" }
    if ($r.Date) {
      $skew = [int]((Get-Date).ToUniversalTime() - [DateTime]::Parse($r.Date).ToUniversalTime()).TotalSeconds
      if ([Math]::Abs($skew) -gt 300) { Bad "本机时间与服务器相差 $skew 秒" '电脑时间不准（相差超过 5 分钟）会导致证书和登录失败：设置 → 时间和语言 → 立即同步。' }
      elseif ($t.Name -eq '游戏目录') { Ok "本机时间正常（与服务器相差 $skew 秒）" }
    }
  } catch { Bad ("{0}：{1}" -f $t.Name, $_.Exception.Message) "直连服务器失败（$($_.Exception.Message)）。" }
}
if ($sysProxy) {
  Section 'HTTPS 接口（走系统代理，仅供对比）'
  try { $r = Fetch "$Base/v1/catalog" $true; Info ("游戏目录：HTTP {0}，总计 {1} ms" -f $r.Status, $r.TotalMs)
    if (-not $catalogOk -and $r.Status -eq 200) { $problems.Add('只有走系统代理时能连上：请把启动器更新到最新版（会自动使用系统代理），并保持代理软件运行。') } }
  catch { Info "游戏目录：失败 $($_.Exception.Message)" }
}

# ---------- 下载速度 ----------
Section '下载速度（下载启动器安装包，最多 8 MB）'
$speedUrl = $null
if ($update -and $update.url) { $speedUrl = $update.url } elseif ($update -and $update.platforms) { $speedUrl = ($update.platforms.PSObject.Properties | Select-Object -First 1).Value.url }
if ($speedUrl) {
  try {
    $r = Fetch $speedUrl $false 8MB
    $mbps = if ($r.TotalMs -gt 0) { $r.Bytes / 1MB / ($r.TotalMs / 1000) } else { 0 }
    $msg = "{0:N1} MB，用时 {1:N1} 秒，约 {2:N2} MB/s（{3}）" -f ($r.Bytes / 1MB), ($r.TotalMs / 1000), $mbps, ([Uri]$speedUrl).Host
    if ($mbps -ge 0.5) { Ok $msg } else { Warn "$msg，速度偏慢"; $problems.Add('下载速度很慢：晚高峰国际线路拥堵较常见，可换时段或换网络再试。') }
  } catch { Bad "下载失败：$($_.Exception.Message)" "下载测试失败（$($_.Exception.Message)）。" }
} else { Info '跳过（未取得测试文件地址）' }

# ---------- 启动器账号自检 ----------
Section '启动器'
$exe = $null
$candidates = @(
  "$env:LOCALAPPDATA\Programs\*\DJMLauncher.exe", "$env:LOCALAPPDATA\*\DJMLauncher.exe",
  "$env:ProgramFiles\*\DJMLauncher.exe", "${env:ProgramFiles(x86)}\*\DJMLauncher.exe",
  "$env:LOCALAPPDATA\*电警喵*\*.exe", "$env:ProgramFiles\*电警喵*\*.exe",
  "$([Environment]::GetFolderPath('Desktop'))\*\DJMLauncher.exe")
foreach ($u in @('HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*')) {
  Get-ItemProperty $u -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like '*电警喵*' } | ForEach-Object {
    if ($_.InstallLocation) { $candidates = @("$($_.InstallLocation.Trim('"'))\*.exe") + $candidates }
    Info "已安装：$($_.DisplayName) $($_.DisplayVersion)"
  }
}
foreach ($c in $candidates) {
  $exe = Get-ChildItem $c -ErrorAction SilentlyContinue | Where-Object { $_.Name -notmatch 'uninstall' } | Select-Object -First 1
  if ($exe) { break }
}
if ($exe) {
  Info "程序：$($exe.FullName)（版本 $($exe.VersionInfo.ProductVersion)）"
  try {
    $p = Start-Process -FilePath $exe.FullName -ArgumentList '--check-account' -PassThru -WindowStyle Hidden
    if (-not $p.WaitForExit(30000)) { $p.Kill(); Warn '账号自检超时（30 秒）' }
    else {
      switch ($p.ExitCode) {
        0 { Ok '账号自检：已登录，账号接口正常' }
        10 { Warn '账号自检：启动器配置异常（服务器地址不是正式服）' }
        11 { Warn '账号自检：无法读取 Windows 凭据中的登录口令（远程/SSH 或以管理员身份运行时也会这样，请直接双击运行本检测）' }
        12 { Info '账号自检：本机尚未登录（首次打开启动器会自动建号）' }
        13 { Bad '账号自检：启动器连不上服务器' '启动器本身连不上服务器，参见上面失败的项目。' }
        426 { Warn '账号自检：启动器版本过旧，需要更新' ; $problems.Add('启动器版本过旧：打开启动器按提示更新，或重新下载安装。') }
        default { Warn "账号自检：服务器返回 $($p.ExitCode)" }
      }
    }
  } catch { Warn "账号自检无法运行：$($_.Exception.Message)" }
} else { Info '未找到已安装的启动器（跳过账号自检）' }

# ---------- 路由（可选） ----------
if ($Trace -and $resolved[$Server]) {
  Section "路由追踪 $Server（较慢）"
  tracert -d -h 20 -w 1500 $resolved[$Server] | ForEach-Object { if ($_.Trim()) { Info $_ } }
}

# ---------- 结论 ----------
Section '结论'
if ($problems.Count -eq 0) { Ok '没有发现网络问题。如果启动器仍报错，请把本报告和启动器的报错截图一起发给开发者。' }
else { $problems | Select-Object -Unique | ForEach-Object { Out-Line "  · $_" 'Yellow' } }

$file = Join-Path ([Environment]::GetFolderPath('Desktop')) ("电警喵网络检测-{0}.txt" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
try { [IO.File]::WriteAllLines($file, $lines, (New-Object Text.UTF8Encoding($true))); Out-Line ''; Out-Line "报告已保存：$file" 'Cyan' }
catch { Out-Line "报告保存失败：$($_.Exception.Message)" 'Red' }
