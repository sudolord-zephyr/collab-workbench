#Requires -Version 5.1
<#
.SYNOPSIS
    下载 cloudflared（Cloudflare Tunnel 客户端）到 tools\bin\cloudflared.exe。

.DESCRIPTION
    MATHWORK 数模协作工作台 v0.4.0「公网协作版」依赖准备脚本。
      · 默认从 GitHub Releases 的 latest 下载 cloudflared-windows-amd64.exe；
      · 目标文件已存在且未指定 -Force 时直接复用，并打印 --version；
      · 下载失败不崩溃堆栈，而是给出「离线放置指引」与替代方案；
      · 不写死任何本机绝对路径，全部由脚本自身位置($PSScriptRoot)推导；
      · 不新增 npm 依赖、不修改 server/ 与 web/。

.PARAMETER Force
    覆盖已存在的 cloudflared.exe（默认跳过下载）。

.PARAMETER Url
    自定义下载地址。可用于内网镜像、国内加速代理或固定版本，例如
    https://github.com/cloudflare/cloudflared/releases/download/2025.2.0/cloudflared-windows-amd64.exe

.PARAMETER OutFile
    自定义输出路径。默认 <项目根>\tools\bin\cloudflared.exe。

.PARAMETER NoVerify
    跳过下载后的 --version 运行校验（仅检查文件大小与 MZ 头）。

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File ".\tools\公网\下载cloudflared.ps1"

.EXAMPLE
    .\tools\公网\下载cloudflared.ps1 -Force

.EXAMPLE
    .\tools\公网\下载cloudflared.ps1 -Url "https://ghproxy.example.com/https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe"

.NOTES
    退出码：0=成功（含「已存在、跳过」），1=下载或校验失败。
    离线部署：把 cloudflared.exe 从任意可上网电脑拷到 tools\bin\ 下即可，本脚本检测到文件后不再下载。
#>
[CmdletBinding()]
param(
    [switch]$Force,
    [string]$Url = 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe',
    [string]$OutFile = '',
    [switch]$NoVerify
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# ── 输出小工具（中文、带颜色；PS 5.1 / 7.x 通用）───────────────────────────
function Write-Head {
    param([string]$Text)
    Write-Host ''
    Write-Host "  $Text" -ForegroundColor Cyan
    Write-Host ('  ' + ('─' * 58)) -ForegroundColor DarkGray
}
function Write-Info { param([string]$Text) Write-Host "  [信息] $Text" -ForegroundColor Gray }
function Write-Ok   { param([string]$Text) Write-Host "  [成功] $Text" -ForegroundColor Green }
function Write-Warn { param([string]$Text) Write-Host "  [注意] $Text" -ForegroundColor Yellow }
function Write-Fail { param([string]$Text) Write-Host "  [失败] $Text" -ForegroundColor Red }

# ── 路径推导：<项目根>\tools\公网\下载cloudflared.ps1 ───────────────────────
$ScriptDir = $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($ScriptDir)) {
    $ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
}
$ProjectRoot = Split-Path -Parent (Split-Path -Parent $ScriptDir)

if ([string]::IsNullOrWhiteSpace($OutFile)) {
    $OutFile = Join-Path $ProjectRoot 'tools\bin\cloudflared.exe'
} else {
    $OutFile = [System.IO.Path]::GetFullPath($OutFile)
}
$OutDir  = Split-Path -Parent $OutFile
$TmpFile = "$OutFile.downloading"

# PS 5.1 默认可能仍是 TLS 1.0 / 1.1，GitHub 已不支持，这里强制 TLS 1.2+
if ($PSVersionTable.PSVersion.Major -lt 6) {
    try {
        [Net.ServicePointManager]::SecurityProtocol = `
            [Net.SecurityProtocolType]::Tls12 -bor [Net.SecurityProtocolType]::Tls11
    } catch { }
}

function Get-CloudflaredVersion {
    param([string]$Exe)
    try {
        $raw = & $Exe '--version' 2>&1 | Out-String
        $raw = ($raw -replace '\s+', ' ').Trim()
        if ([string]::IsNullOrWhiteSpace($raw)) { return $null }
        return $raw
    } catch {
        return $null
    }
}

function Show-OfflineHelp {
    param([string]$Reason)
    Write-Host ''
    Write-Fail "自动下载未成功：$Reason"
    Write-Host ''
    Write-Host '  ┌─ 离线放置指引（3 步，1 分钟）──────────────────────────────┐' -ForegroundColor Yellow
    Write-Host '  │ 1. 在任意可上网电脑（手机也行）打开下面地址下载 exe：        │' -ForegroundColor Yellow
    Write-Host "  │    $Url" -ForegroundColor Yellow
    Write-Host '  │ 2. 把下载到的 cloudflared-windows-amd64.exe 重命名为：        │' -ForegroundColor Yellow
    Write-Host "  │    cloudflared.exe                                          │" -ForegroundColor Yellow
    Write-Host "  │    放到：$(Split-Path -Parent $OutFile)" -ForegroundColor Yellow
    Write-Host '  │ 3. 重新运行本脚本（会自动跳过下载、只做校验）：              │' -ForegroundColor Yellow
    Write-Host '  │    .\tools\公网\下载cloudflared.ps1                           │' -ForegroundColor Yellow
    Write-Host '  └─────────────────────────────────────────────────────────────┘' -ForegroundColor Yellow
    Write-Host ''
    Write-Host '  其他可选途径：' -ForegroundColor Gray
    Write-Host '    · winget install --id Cloudflare.cloudflared -e        （Win10 1809+ 可用）' -ForegroundColor Gray
    Write-Host '    · scoop install cloudflared                            （已装 scoop 时）' -ForegroundColor Gray
    Write-Host '    · npm i -g cloudflared                                  （会装到 npm 全局 bin，不推荐）' -ForegroundColor Gray
    Write-Host '    · 换镜像：-Url "https://<你的加速前缀>/https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe"' -ForegroundColor Gray
    Write-Host ''
    Write-Host '  没有 cloudflared 不影响局域网协作：直接 npm start 即可继续用 v0.3.0 的用法。' -ForegroundColor Gray
    Write-Host '  公网方案对比与 frp / Tailscale 替代路径见：docs\公网协作方案.md' -ForegroundColor Gray
    Write-Host ''
}

# ── 主流程 ─────────────────────────────────────────────────────────────────
Write-Head 'MATHWORK 公网依赖：cloudflared 下载器（v0.4.0）'
Write-Info "项目根：$ProjectRoot"
Write-Info "目标文件：$OutFile"

if (-not (Test-Path (Join-Path $ProjectRoot 'package.json'))) {
    Write-Warn '未在推导出的项目根里找到 package.json，请确认脚本放在 <项目根>\tools\公网\ 目录下。'
}

# 1) 已存在：复用 or 覆盖
if ((Test-Path $OutFile) -and -not $Force) {
    $lenMb = [math]::Round(((Get-Item $OutFile).Length / 1MB), 1)
    Write-Ok "已存在 cloudflared.exe（$lenMb MB），跳过下载。需要重新下载请加 -Force。"
    if (-not $NoVerify) {
        $ver = Get-CloudflaredVersion -Exe $OutFile
        if ($ver) { Write-Ok "版本校验：$ver" }
        else {
            Write-Warn '文件存在但 --version 执行失败，可能是被截断或被杀软隔离；建议 -Force 重下，或按离线指引手动替换。'
            exit 1
        }
    }
    Write-Host ''
    Write-Host '  下一步：.\tools\公网\一键公网.ps1          （或双击根目录的 公网启动.cmd）' -ForegroundColor Cyan
    Write-Host ''
    exit 0
}

# 2) 准备目录
try {
    if (-not (Test-Path $OutDir)) { New-Item -ItemType Directory -Path $OutDir -Force | Out-Null }
} catch {
    Show-OfflineHelp "无法创建目录 $OutDir（$($_.Exception.Message)）"
    exit 1
}

# 3) 下载（先落 .downloading 临时文件，校验通过再改名，避免半截文件被误用）
Write-Info "下载地址：$Url"
Write-Info '开始下载（约 53 MB，通常 10~60 秒；请勿关闭窗口）……'

$downloadError = $null
if (Test-Path $TmpFile) { Remove-Item $TmpFile -Force -ErrorAction SilentlyContinue }

# 3.1 首选 curl.exe（Windows 10 1803+ 自带）：原生进度条、断点续传、自动重试，
#     比 Invoke-WebRequest 在弱网/大文件下可靠得多（IWR 会在内存里缓冲整个响应）。
$curlCmd = Get-Command curl.exe -ErrorAction SilentlyContinue
if ($curlCmd) {
    Write-Info ('使用 curl.exe 下载（自动重试 3 次）：' + $curlCmd.Source)
    try {
        & $curlCmd.Source -L --fail --retry 3 --retry-delay 2 --connect-timeout 20 `
            --progress-bar -o $TmpFile $Url
        $curlCode = $LASTEXITCODE
        if ($curlCode -ne 0) { $downloadError = "curl.exe 退出码 $curlCode（网络中断/被代理拦截/证书错误）" }
    } catch {
        $downloadError = "curl.exe 执行异常：$($_.Exception.Message)"
    }
}

# 3.2 兜底一：.NET WebClient（老系统没有 curl.exe 时）
if ($null -ne $downloadError) {
    try {
        if (Test-Path $TmpFile) { Remove-Item $TmpFile -Force -ErrorAction SilentlyContinue }
        Write-Info '改用 .NET WebClient 重试……'
        $wc = New-Object System.Net.WebClient
        $wc.Headers.Add('User-Agent', 'MATHWORK-deploy-kit/0.4.0')
        $wc.DownloadFile($Url, $TmpFile)
        $downloadError = $null
    } catch {
        $downloadError = $_.Exception.Message
    }
}

# 3.3 兜底二：Invoke-WebRequest
if ($null -ne $downloadError) {
    try {
        if (Test-Path $TmpFile) { Remove-Item $TmpFile -Force -ErrorAction SilentlyContinue }
        Write-Info '改用 Invoke-WebRequest 重试……'
        Invoke-WebRequest -Uri $Url -OutFile $TmpFile -UseBasicParsing -TimeoutSec 600
        $downloadError = $null
    } catch {
        $downloadError = $_.Exception.Message
    }
}

if ($null -ne $downloadError) {
    if (Test-Path $TmpFile) { Remove-Item $TmpFile -Force -ErrorAction SilentlyContinue }
    Show-OfflineHelp $downloadError
    exit 1
}

# 5) 校验：大小 + PE 头（MZ），再改名
try {
    $size = (Get-Item $TmpFile).Length
    $sizeMb = [math]::Round(($size / 1MB), 1)
    if ($size -lt 5MB) {
        throw "下载文件只有 $sizeMb MB，明显不完整（正常 50 MB 以上）"
    }
    $fs = [System.IO.File]::OpenRead($TmpFile)
    try {
        $magic = New-Object byte[] 2
        $null = $fs.Read($magic, 0, 2)
    } finally {
        $fs.Dispose()
    }
    if ($magic[0] -ne 0x4D -or $magic[1] -ne 0x5A) {
        throw '文件头不是 MZ，说明下载到的是错误页（多为 404/代理拦截），不是 exe'
    }
    if (Test-Path $OutFile) { Remove-Item $OutFile -Force }
    Move-Item -Path $TmpFile -Destination $OutFile -Force
    Write-Ok "下载完成：$OutFile（$sizeMb MB）"
} catch {
    if (Test-Path $TmpFile) { Remove-Item $TmpFile -Force -ErrorAction SilentlyContinue }
    Show-OfflineHelp $_.Exception.Message
    exit 1
}

# 6) 版本校验
if (-not $NoVerify) {
    $ver = Get-CloudflaredVersion -Exe $OutFile
    if ($ver) {
        Write-Ok "版本校验通过：$ver"
    } else {
        Write-Warn '--version 未返回内容。常见原因：杀毒软件拦截、系统缺少 VC 运行库、文件被截断。'
        Write-Warn '可先手动执行 tools\bin\cloudflared.exe --version 定位问题；公网隧道需要能正常执行该程序。'
        exit 1
    }
} else {
    Write-Info '已按 -NoVerify 跳过版本校验。'
}

Write-Host ''
Write-Host '  ┌─ 下一步 ────────────────────────────────────────────────┐' -ForegroundColor Green
Write-Host '  │ 一键开公网：.\tools\公网\一键公网.ps1                    │' -ForegroundColor Green
Write-Host '  │ 或双击项目根：公网启动.cmd                               │' -ForegroundColor Green
Write-Host '  │ 先自检不启动：.\tools\公网\一键公网.ps1 -DryRun          │' -ForegroundColor Green
Write-Host '  └─────────────────────────────────────────────────────────┘' -ForegroundColor Green
Write-Host ''
exit 0