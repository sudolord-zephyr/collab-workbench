#Requires -Version 5.1
<#
.SYNOPSIS
    MATHWORK 数模协作工作台 v0.4.0 · 一键公网入口（Cloudflare 快速隧道 / frp / Tailscale）。

.DESCRIPTION
    做四件事：
      1. 前置检查（项目根、Node 18+、npm 依赖、cloudflared、端口占用、web/dist）；
      2. 先起 Cloudflare 快速隧道，从日志解析 https://*.trycloudflare.com 地址；
      3. 带 MW_PUBLIC_URL 启动服务端（保证 /api/net/info 的 mode=wan、publicUrl 正确），
         日志写 runtime\server.log，地址写 runtime\public-url.txt；
      4. 打印公网/局域网地址、口令、可直接转发的邀请文案，并前台守候；Ctrl+C 一并清理子进程树。

    设计约束（与 docs\接口契约-v0.4.md 一致）：
      · 不新增 npm 依赖；不修改 server/、web/；
      · 不硬编码本机绝对路径，项目根由 $PSScriptRoot 推导；
      · 容忍服务端仍在改造：/healthz、/api/server/info 未就绪时给出明确提示而不是崩溃。

.PARAMETER Mode
    cloudflare（默认，真正启动隧道+服务端）| frp（云服务器穿透，输出配置指引）| tailscale（组网，输出指引）。

.PARAMETER Port
    服务端监听端口，默认读环境变量 PORT，否则 8080。用 18090 等端口可避开本机旧实例。

.PARAMETER Code
    固定会话口令。不填则优先读项目根 code.txt，仍没有则自动生成 10 位强口令（公网模式）。

.PARAMETER NoDownload
    缺少 cloudflared 时不自动下载，只打印离线放置指引并以退出码 1 结束。

.PARAMETER DryRun
    预演：只做前置检查并打印将要执行的命令/环境变量/预期输出，不启动任何进程（不联网、不下载）。

.PARAMETER RuntimeDir
    运行时目录（public-url.txt、server.log、cloudflared.log、mw-pids.txt）。默认 <项目根>\runtime。

.PARAMETER CloudflaredPath
    自定义 cloudflared 可执行文件路径（默认 <项目根>\tools\bin\cloudflared.exe）。

.PARAMETER NoServer
    只起隧道、不起服务端（调试用：验证 cloudflared 与网络是否可用）。

.PARAMETER TunnelTimeoutSec
    等待 trycloudflare 地址出现的超时秒数，默认 60。

.PARAMETER ServerTimeoutSec
    等待服务端 /healthz 就绪的超时秒数，默认 40。

.PARAMETER RunSeconds
    自动退出秒数，0=一直前台运行（供无人值守自检使用，例如 -RunSeconds 15）。

.PARAMETER Cleanup
    不启动任何服务：按 runtime\mw-pids.txt 记录，清理上一次异常关闭（点窗口 X、任务管理器结束）残留的进程。

.EXAMPLE
    .\tools\公网\一键公网.ps1 -DryRun
    预演：检查环境并打印完整执行计划，不启动任何进程。

.EXAMPLE
    .\tools\公网\一键公网.ps1
    默认 cloudflare 模式，端口 8080，自动准备 cloudflared，起隧道 + 服务端。

.EXAMPLE
    .\tools\公网\一键公网.ps1 -Port 18090 -Code "mw2026team2026"
    本机 8080 被占用时换端口，并指定强口令。

.EXAMPLE
    .\tools\公网\一键公网.ps1 -Mode frp
    打印云服务器 frp 穿透的配置与启动步骤（需自备带公网 IP 的服务器）。

.EXAMPLE
    .\tools\公网\一键公网.ps1 -Cleanup
    清理上次残留的 cloudflared / node 子进程。

.NOTES
    退出码：0=正常（含 -DryRun/指引模式），1=前置检查失败或服务异常退出，2=参数/目录错误。
    隧道地址重启即变，属于 Cloudflare 快速隧道的固有特性；固定域名请用 frp 或 Cloudflare 命名隧道。
#>
[CmdletBinding()]
param(
    [ValidateSet('cloudflare', 'frp', 'tailscale')]
    [string]$Mode = 'cloudflare',

    [int]$Port = 0,
    [string]$Code = '',
    [switch]$NoDownload,
    [switch]$DryRun,
    [string]$RuntimeDir = '',
    [string]$CloudflaredPath = '',
    [switch]$NoServer,
    [int]$TunnelTimeoutSec = 60,
    [int]$ServerTimeoutSec = 40,
    [int]$RunSeconds = 0,
    [switch]$Cleanup
)

# ═══════════════════════════════════════════════════════════════════════════
#  0. 通用输出与工具函数
# ═══════════════════════════════════════════════════════════════════════════
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'

function Write-Head {
    param([string]$Text)
    Write-Host ''
    Write-Host "  $Text" -ForegroundColor Cyan
    Write-Host ('  ' + ('─' * 66)) -ForegroundColor DarkGray
}
function Write-Step { param([string]$Text) Write-Host ''; Write-Host "  ▶ $Text" -ForegroundColor Cyan }
function Write-Info { param([string]$Text) Write-Host "  · $Text" -ForegroundColor Gray }
function Write-Ok   { param([string]$Text) Write-Host "  ✔ $Text" -ForegroundColor Green }
function Write-Warn { param([string]$Text) Write-Host "  ! $Text" -ForegroundColor Yellow }
function Write-Fail { param([string]$Text) Write-Host "  ✘ $Text" -ForegroundColor Red }
function Write-Cmd  { param([string]$Text) Write-Host "      $Text" -ForegroundColor DarkCyan }

function Read-LogText {
    # 读取被 cmd 重定向占用的日志文件（FileShare.ReadWrite，允许边写边读）
    param([string]$Path)
    if ([string]::IsNullOrWhiteSpace($Path)) { return '' }
    if (-not (Test-Path -LiteralPath $Path)) { return '' }
    $fs = $null
    try {
        $fs = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
        $len = [int]$fs.Length
        if ($len -le 0) { return '' }
        $buf = New-Object byte[] $len
        $read = $fs.Read($buf, 0, $len)
        if ($read -le 0) { return '' }
        return [System.Text.Encoding]::UTF8.GetString($buf, 0, $read)
    } catch {
        return ''
    } finally {
        if ($fs) { $fs.Dispose() }
    }
}

function Show-LogTail {
    param([string]$Path, [int]$Lines = 12)
    $text = Read-LogText -Path $Path
    if ([string]::IsNullOrWhiteSpace($text)) {
        Write-Warn "日志为空或暂不可读：$Path"
        return
    }
    $rows = @($text -split "`r?`n" | Where-Object { $_.Trim() -ne '' })
    $tail = @($rows | Select-Object -Last $Lines)
    Write-Host ''
    Write-Host "  ── 日志尾部：$Path ──" -ForegroundColor DarkGray
    foreach ($row in $tail) { Write-Host "  │ $row" -ForegroundColor DarkGray }
    Write-Host ''
}

function Get-RandomCode {
    param([int]$Length = 10)
    $alphabet = 'abcdefghjkmnpqrstuvwxyz23456789'
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        $bytes = New-Object byte[] $Length
        $rng.GetBytes($bytes)
        $sb = New-Object System.Text.StringBuilder
        for ($i = 0; $i -lt $Length; $i++) {
            $null = $sb.Append($alphabet[$bytes[$i] % $alphabet.Length])
        }
        return $sb.ToString()
    } finally {
        $rng.Dispose()
    }
}

function Get-LanIpList {
    $list = New-Object System.Collections.ArrayList
    try {
        $nics = [System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()
        foreach ($nic in $nics) {
            if ($nic.OperationalStatus -ne [System.Net.NetworkInformation.OperationalStatus]::Up) { continue }
            if ($nic.NetworkInterfaceType -eq [System.Net.NetworkInformation.NetworkInterfaceType]::Loopback) { continue }
            $props = $null
            try { $props = $nic.GetIPProperties() } catch { continue }
            foreach ($ua in $props.UnicastAddresses) {
                if ($ua.Address.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetwork) { continue }
                $ip = $ua.Address.ToString()
                if ($ip -eq '127.0.0.1' -or $ip -like '169.254.*') { continue }
                if (-not $list.Contains($ip)) { $null = $list.Add($ip) }
            }
        }
    } catch { }
    return @($list)
}

function Test-PortInUse {
    param([int]$PortNum)
    $client = $null
    try {
        $client = New-Object System.Net.Sockets.TcpClient
        $iar = $client.BeginConnect('127.0.0.1', $PortNum, $null, $null)
        if ($iar.AsyncWaitHandle.WaitOne(600)) {
            try { $client.EndConnect($iar) } catch { return $false }
            return $true
        }
        return $false
    } catch {
        return $false
    } finally {
        if ($client) { $client.Close() }
    }
}

function Test-ServerEndpoint {
    # 返回 @{ Ok; Status; Body }
    param([int]$PortNum, [string]$ApiPath, [int]$TimeoutSec = 3)
    $uri = ('http://127.0.0.1:{0}{1}' -f $PortNum, $ApiPath)
    try {
        $resp = Invoke-WebRequest -Uri $uri -UseBasicParsing -TimeoutSec $TimeoutSec -ErrorAction Stop
        $body = ''
        if ($resp.Content) { $body = [string]$resp.Content }
        return @{ Ok = $true; Status = [int]$resp.StatusCode; Body = $body.Trim() }
    } catch {
        $status = 0
        try {
            if ($_.Exception.Response -and $_.Exception.Response.StatusCode) {
                $status = [int]$_.Exception.Response.StatusCode
            }
        } catch { }
        return @{ Ok = $false; Status = $status; Body = '' }
    }
}

function Start-LoggedProcess {
    <#
      通过 cmd.exe 重定向启动子进程（<exe> args > log 2>&1），返回 cmd 进程对象。
      为什么不用 Start-Process -RedirectStandardOutput：某些环境的环境变量块存在
      大小写重复键（如 NO_PROXY / no_proxy）会让 Start-Process 抛 ArgumentException；
      cmd 重定向 + ProcessStartInfo(UseShellExecute=false) 更稳，且能用 taskkill /T 杀整棵树。
    #>
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [string[]]$CommandArgs = @(),
        [string]$WorkingDirectory = '',
        [Parameter(Mandatory = $true)][string]$LogPath
    )
    $argLine = ''
    if ($CommandArgs -and $CommandArgs.Count -gt 0) {
        $quoted = @()
        foreach ($a in $CommandArgs) {
            if ($a -match '[\s"]') { $quoted += ('"' + ($a -replace '"', '\"') + '"') }
            else { $quoted += $a }
        }
        $argLine = ' ' + ($quoted -join ' ')
    }
    $inner = '"' + $FilePath + '"' + $argLine + ' > "' + $LogPath + '" 2>&1'
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $env:ComSpec
    $psi.Arguments = '/c "' + $inner + '"'
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    if (-not [string]::IsNullOrWhiteSpace($WorkingDirectory)) { $psi.WorkingDirectory = $WorkingDirectory }
    return [System.Diagnostics.Process]::Start($psi)
}

function Show-ProcessTailHint {
    param([string]$Title, [string[]]$Hints)
    Write-Fail $Title
    if ($Hints -and $Hints.Count -gt 0) {
        foreach ($h in $Hints) { Write-Info $h }
    }
}

# ═══════════════════════════════════════════════════════════════════════════
#  1. 路径与配置解析
# ═══════════════════════════════════════════════════════════════════════════
$ScriptDir = $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($ScriptDir)) { $ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path }
$ProjectRoot = Split-Path -Parent (Split-Path -Parent $ScriptDir)
$BinDir = Join-Path $ProjectRoot 'tools\bin'

if ([string]::IsNullOrWhiteSpace($CloudflaredPath)) {
    $CloudflaredPath = Join-Path $BinDir 'cloudflared.exe'
} else {
    $CloudflaredPath = [System.IO.Path]::GetFullPath($CloudflaredPath)
}
if ([string]::IsNullOrWhiteSpace($RuntimeDir)) {
    $RuntimeDir = Join-Path $ProjectRoot 'runtime'
} else {
    $RuntimeDir = [System.IO.Path]::GetFullPath($RuntimeDir)
}
$RuntimeDir = $RuntimeDir.TrimEnd('\')
$PublicUrlFile = Join-Path $RuntimeDir 'public-url.txt'
$ServerLog = Join-Path $RuntimeDir 'server.log'
$TunnelLog = Join-Path $RuntimeDir 'cloudflared.log'
$PidFile = Join-Path $RuntimeDir 'mw-pids.txt'
$ServerEntry = Join-Path $ProjectRoot 'server\index.js'
$WebIndex = Join-Path $ProjectRoot 'web\dist\index.html'

if ($Port -le 0) {
    $envPort = 0
    if ($env:PORT) { [void][int]::TryParse([string]$env:PORT, [ref]$envPort) }
    if ($envPort -gt 0 -and $envPort -le 65535) { $Port = $envPort } else { $Port = 8080 }
}
if ($Port -lt 1 -or $Port -gt 65535) {
    Write-Fail "端口 $Port 非法（应为 1~65535）"
    exit 2
}

# 口令：-Code > code.txt > 自动生成 10 位
$CodeSource = ''
if (-not [string]::IsNullOrWhiteSpace($Code)) {
    $Code = $Code.Trim()
    $CodeSource = '命令行 -Code'
} else {
    $codeFile = Join-Path $ProjectRoot 'code.txt'
    if (Test-Path -LiteralPath $codeFile) {
        $fileCode = ''
        try { $fileCode = (Get-Content -LiteralPath $codeFile -Raw -Encoding UTF8).Trim() } catch { $fileCode = '' }
        if (-not [string]::IsNullOrWhiteSpace($fileCode)) {
            $Code = $fileCode
            $CodeSource = 'code.txt'
        }
    }
    if ([string]::IsNullOrWhiteSpace($Code)) {
        $Code = Get-RandomCode -Length 10
        $CodeSource = '自动生成（公网模式 10 位随机）'
    }
}

# 共享目录（服务端 MATHWORK_SHARE）：已有环境变量则尊重，否则用项目内 share\
if ($env:MATHWORK_SHARE -and -not [string]::IsNullOrWhiteSpace([string]$env:MATHWORK_SHARE)) {
    $ShareRoot = [string]$env:MATHWORK_SHARE
} else {
    $ShareRoot = Join-Path $ProjectRoot 'share'
}
$IsWanMode = ($Mode -eq 'cloudflare' -or $Mode -eq 'frp' -or $Mode -eq 'tailscale')

# ═══════════════════════════════════════════════════════════════════════════
#  2. -Cleanup：清理上次残留
# ═══════════════════════════════════════════════════════════════════════════
if ($Cleanup) {
    Write-Head 'MATHWORK 公网工具 · 清理上次残留进程'
    if (-not (Test-Path -LiteralPath $PidFile)) {
        Write-Ok "没有找到 $PidFile，无需清理（本次未由本工具留下记录）。"
        exit 0
    }
    Write-Info "读取 $PidFile"
    $rows = @(Get-Content -LiteralPath $PidFile -Encoding UTF8 -ErrorAction SilentlyContinue)
    $killed = 0
    foreach ($row in $rows) {
        if ($row -match '^\s*(server|cloudflared)\s*=\s*(\d+)') {
            $kind = $Matches[1]
            $procId = [int]$Matches[2]
            $p = Get-Process -Id $procId -ErrorAction SilentlyContinue
            if (-not $p) { Write-Info "$kind PID $procId 已不存在"; continue }
            if (@('cmd', 'node', 'cloudflared', 'conhost') -notcontains $p.ProcessName) {
                Write-Warn "$kind PID $procId 当前进程名是 $($p.ProcessName)，不是本工具启动的，跳过（避免误杀）。"
                continue
            }
            & taskkill.exe /PID $procId /T /F 2>&1 | Out-Null
            Write-Ok "已停止 $kind（PID $procId，进程树）"
            $killed++
        }
    }
    Remove-Item -LiteralPath $PidFile -Force -ErrorAction SilentlyContinue
    if ($killed -eq 0) { Write-Info '没有需要清理的存活进程。' }
    Write-Host ''
    exit 0
}

# ═══════════════════════════════════════════════════════════════════════════
#  3. 前置检查
# ═══════════════════════════════════════════════════════════════════════════
Write-Head ("MATHWORK 数模协作工作台 · 一键公网（v0.4.0 / 模式：{0}）" -f $Mode)
Write-Info "项目根：$ProjectRoot"
Write-Info "运行时目录：$RuntimeDir"
Write-Info "服务端端口：$Port"
Write-Info "口令来源：$CodeSource"

$checks = New-Object System.Collections.ArrayList
function Add-Check {
    param([string]$Name, [string]$State, [string]$Detail)
    $null = $checks.Add(@{ Name = $Name; State = $State; Detail = $Detail })
}

# 3.1 项目根
if ((Test-Path -LiteralPath $ServerEntry) -and (Test-Path -LiteralPath (Join-Path $ProjectRoot 'package.json'))) {
    Add-Check '项目根' 'OK' 'package.json 与 server\index.js 均存在'
} else {
    Add-Check '项目根' 'FAIL' "未找到 server\index.js，请把脚本放在 <项目根>\tools\公网\ 下"
}

# 3.2 Node
$nodeExe = $null
$nodeVersion = ''
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if ($nodeCmd) {
    $nodeExe = $nodeCmd.Source
    try { $nodeVersion = ((& node --version 2>&1 | Out-String) -replace '\s+', ' ').Trim() } catch { $nodeVersion = '' }
    if ($nodeVersion -match 'v(\d+)\.') {
        $major = [int]$Matches[1]
        if ($major -ge 18) { Add-Check 'Node.js' 'OK' "$nodeVersion（$nodeExe）" }
        else { Add-Check 'Node.js' 'WARN' "$nodeVersion 低于 18，部分特性可能异常" }
    } else {
        Add-Check 'Node.js' 'WARN' "已找到 node 但版本解析失败"
    }
} else {
    Add-Check 'Node.js' 'FAIL' '未在 PATH 找到 node。请安装 Node.js 18+（https://nodejs.org），重开终端再试'
}

# 3.3 npm 依赖
$depMissing = @()
foreach ($dep in @('express', 'multer', 'ws', 'yjs')) {
    if (-not (Test-Path -LiteralPath (Join-Path $ProjectRoot ('node_modules\' + $dep)))) { $depMissing += $dep }
}
if ($depMissing.Count -eq 0) {
    Add-Check 'npm 依赖' 'OK' 'express / multer / ws / yjs 均已安装'
} else {
    Add-Check 'npm 依赖' 'WARN' ("缺少 " + ($depMissing -join ', ') + '，请先在项目根执行 npm install')
}

# 3.4 前端构建
if (Test-Path -LiteralPath $WebIndex) {
    Add-Check '前端构建' 'OK' 'web\dist\index.html 存在'
} else {
    Add-Check '前端构建' 'WARN' 'web\dist 不存在，浏览器打开会看到「前端尚未构建」提示；可执行 npm run build:web'
}

# 3.5 cloudflared
$cloudflaredVersion = ''
if (Test-Path -LiteralPath $CloudflaredPath) {
    try {
        $cloudflaredVersion = ((& $CloudflaredPath '--version' 2>&1 | Out-String) -replace '\s+', ' ').Trim()
    } catch { $cloudflaredVersion = '' }
    if ([string]::IsNullOrWhiteSpace($cloudflaredVersion)) {
        Add-Check 'cloudflared' 'WARN' "文件存在但 --version 无输出（可能被杀软拦截）：$CloudflaredPath"
    } else {
        Add-Check 'cloudflared' 'OK' "$cloudflaredVersion"
    }
} else {
    Add-Check 'cloudflared' 'WARN' "未下载（$CloudflaredPath）" 
}

# 3.6 端口占用（不杀旧实例，只提示）
if (Test-PortInUse -PortNum $Port) {
    Add-Check "端口 $Port" 'WARN' '已被占用（可能是本机旧的 v0.3.0 实例）。请换 -Port 18090 等端口，本脚本不会杀它'
} else {
    Add-Check "端口 $Port" 'OK' '空闲'
}

# 3.7 口令强度（公网模式必须提醒）
if ($IsWanMode) {
    $weakCode = ($Code.Length -lt 10) -or ($Code -match '^\d+$')
    if ($weakCode) {
        Add-Check '口令强度' 'WARN' ("当前口令「{0}」偏弱；公网模式建议 ≥10 位字母数字，可用 -Code 或改写 code.txt" -f $Code)
    } else {
        Add-Check '口令强度' 'OK' '长度 ≥10 且非纯数字'
    }
}

# 3.8 网络（仅 cloudflare 模式需要）
if ($Mode -eq 'cloudflare') {
    $cfProbe = $false
    try {
        $tcp = New-Object System.Net.Sockets.TcpClient
        $iar = $tcp.BeginConnect('api.trycloudflare.com', 443, $null, $null)
        if ($iar.AsyncWaitHandle.WaitOne(2500)) {
            try { $tcp.EndConnect($iar); $cfProbe = $true } catch { $cfProbe = $false }
        }
        $tcp.Close()
    } catch { $cfProbe = $false }
    if ($cfProbe) { Add-Check 'Cloudflare 连通' 'OK' 'api.trycloudflare.com:443 可建连' }
    else { Add-Check 'Cloudflare 连通' 'WARN' '443 连接失败/超时：检查网络、代理、校园网/公司网封锁（可改用 frp 模式）' }
}

Write-Step '前置检查结果'
foreach ($c in $checks) {
    $color = 'Gray'
    $mark = '·'
    if ($c.State -eq 'OK') { $color = 'Green'; $mark = '✔' }
    if ($c.State -eq 'WARN') { $color = 'Yellow'; $mark = '!' }
    if ($c.State -eq 'FAIL') { $color = 'Red'; $mark = '✘' }
    Write-Host ("   {0} {1,-14} {2}" -f $mark, $c.Name, $c.Detail) -ForegroundColor $color
}

function Get-CheckState {
    param([string]$Name)
    foreach ($c in $checks) { if ($c.Name -like "$Name*") { return $c.State } }
    return 'OK'
}

# ═══════════════════════════════════════════════════════════════════════════
#  4. 模式分派：frp / tailscale 输出指引
# ═══════════════════════════════════════════════════════════════════════════
function Show-FrpGuide {
    Write-Head 'frp 模式 · 云服务器穿透（需要一台带公网 IP 的服务器）'
    $frpcExe = Join-Path $BinDir 'frpc.exe'
    $frpsExe = Join-Path $BinDir 'frps.exe'
    $frpcToml = Join-Path $ScriptDir 'frp\frpc.toml'
    $frpsToml = Join-Path $ScriptDir 'frp\frps.toml.example'

    Write-Step '依赖检测'
    if (Test-Path -LiteralPath $frpcExe) { Write-Ok "客户端存在：$frpcExe" } else { Write-Warn "缺少客户端：$frpcExe（从 https://github.com/fatedier/frp/releases 下载 windows_amd64 解压放入 tools\bin\）" }
    if (Test-Path -LiteralPath $frpsExe) { Write-Ok "服务端存在：$frpsExe" } else { Write-Warn "缺少服务端：$frpsExe（部署到云服务器并不必放在本机；下载 linux_amd64 放服务器即可）" }
    if (Test-Path -LiteralPath $frpcToml) {
        $tomlText = ''
        try { $tomlText = Get-Content -LiteralPath $frpcToml -Raw -Encoding UTF8 } catch { }
        if ($tomlText -match '你的服务器|example\.com|请填写') {
            Write-Warn "配置模板仍是占位符，请先编辑：$frpcToml（serverAddr / auth.token / customDomains）"
        } else {
            Write-Ok "配置已存在：$frpcToml"
        }
    } else {
        Write-Warn "缺少配置模板：$frpcToml"
    }
    if (Test-Path -LiteralPath $frpsToml) { Write-Ok "服务端模板：$frpsToml" } else { Write-Warn "缺少服务端模板：$frpsToml" }

    Write-Step '三步上线（详细步骤与排错见 docs\公网协作方案.md 第 3.2 节）'
    Write-Host '  ① 云服务器（Ubuntu 示例，需开放 7000/80/443）' -ForegroundColor Cyan
    Write-Cmd 'scp tools\公网\frp\frps.toml.example root@1.2.3.4:/opt/frp/frps.toml'
    Write-Cmd 'scp tools\bin\frps root@1.2.3.4:/opt/frp/     # 或服务器上直接下载 frp_*_linux_amd64'
    Write-Cmd 'ssh root@1.2.3.4 "cd /opt/frp && ./frps -c frps.toml"'
    Write-Host '  ② 本机配置 frpc.toml（serverAddr=云服务器IP、auth.token、customDomains）' -ForegroundColor Cyan
    Write-Cmd ('notepad "' + $frpcToml + '"')
    Write-Host '  ③ 先带公网地址起服务端，再起 frpc（两个窗口）' -ForegroundColor Cyan
    Write-Cmd ('$env:MW_PUBLIC_URL = "https://mw.你的域名.com"; $env:MW_TRUST_PROXY = "1"; $env:PORT = "{0}"; $env:MATHWORK_CODE = "<口令>"; npm start' -f $Port)
    Write-Cmd ('"' + $frpcExe + '" -c "' + $frpcToml + '"')
    Write-Host '  ④ 浏览器验证' -ForegroundColor Cyan
    Write-Cmd 'https://mw.你的域名.com/healthz        # 预期返回文本 ok'
    Write-Host ''
    Write-Warn 'frp 的断线重连、域名固定、SMB 说明见文档；公网下 SMB(\\IP\work) 不可用，请用网页文件库。'
}

function Show-TailscaleGuide {
    Write-Head 'Tailscale 模式 · 组网（无需公网 IP，队友需装客户端）'
    Write-Step '1. 部署机安装并登录'
    Write-Cmd 'winget install --id Tailscale.Tailscale -e'
    Write-Cmd 'tailscale up            # 浏览器授权登录，加入同一 tailnet'
    Write-Cmd 'tailscale ip -4         # 记下 100.x.y.z 地址'

    Write-Step '2. 队友设备安装 Tailscale 并登录同一账号（Windows / macOS / Android / iOS 均有客户端）'
    Write-Cmd '浏览器打开 http://100.x.y.z:8080   （需服务端监听 0.0.0.0，即默认 MW_HOST）'

    Write-Step '3. 可选：用 tailscale serve 提供 HTTPS（仅 tailnet 内可见）'
    Write-Cmd 'tailscale serve --bg 8080'
    Write-Cmd 'tailscale serve status   # 得到 https://<机器名>.<tailnet>.ts.net 地址'

    Write-Step '4. 可选：Funnel 暴露到公网（需在管理后台开启 HTTPS 证书）'
    Write-Cmd 'tailscale funnel 8080'
    Write-Cmd 'tailscale funnel status'

    Write-Host ''
    Write-Warn 'Tailscale 免费版限制设备数（约 100 台）与 Funnel 带宽；队友必须安装客户端，这是与 Cloudflare 快速隧道最大的区别。'
    Write-Warn '若使用 tailscale serve/funnel 得到 https 地址，启动服务端时设置 MW_PUBLIC_URL 为同一地址，/api/net/info 才会显示 wan 模式。'
}

if ($Mode -eq 'frp') {
    Show-FrpGuide
    if ($DryRun) { Write-Info '（-DryRun：以上为指引输出，未启动任何进程。）' }
    Write-Host ''
    exit 0
}
if ($Mode -eq 'tailscale') {
    Show-TailscaleGuide
    if ($DryRun) { Write-Info '（-DryRun：以上为指引输出，未启动任何进程。）' }
    Write-Host ''
    exit 0
}

# ═══════════════════════════════════════════════════════════════════════════
#  5. -DryRun：预演，不启动任何进程
# ═══════════════════════════════════════════════════════════════════════════
if ($DryRun) {
    Write-Head '预演模式 -DryRun · 只检查、不启动任何进程'
    $cfExists = Test-Path -LiteralPath $CloudflaredPath
    if (-not $cfExists) {
        if ($NoDownload) {
            Write-Warn '-NoDownload 已指定：缺少 cloudflared，真实运行会被拦截。'
        } else {
            Write-Warn '缺少 cloudflared：真实运行时会先调用 下载cloudflared.ps1 自动下载。'
        }
    }
    if (-not $cfExists) {
        Write-Info '缺少 cloudflared 时的离线放置路径：'
        Write-Cmd ("把 cloudflared.exe 放到 " + (Split-Path -Parent $CloudflaredPath))
        Write-Info '下载脚本：tools\公网\下载cloudflared.ps1（可 -Force 覆盖，-Url 换镜像）'
    }

    Write-Step '拟执行的步骤（真实运行时会按此顺序执行）'
    Write-Host '  ① 启动 Cloudflare 快速隧道（后台，日志写 runtime\cloudflared.log）' -ForegroundColor Cyan
    Write-Cmd ('cmd /c ""{0}" tunnel --no-autoupdate --url http://127.0.0.1:{1} > "{2}" 2>&1"' -f $CloudflaredPath, $Port, $TunnelLog)
    Write-Cmd ('从日志中匹配 https://[a-z0-9-]+\.trycloudflare\.com，最多等 {0} 秒' -f $TunnelTimeoutSec)
    Write-Host '  ② 解析到地址后写入 runtime\public-url.txt' -ForegroundColor Cyan
    Write-Cmd ($PublicUrlFile + '  → 内容形如 https://xxx-yyy-zzz.trycloudflare.com')
    Write-Host '  ③ 带以下环境变量启动服务端（后台，日志写 runtime\server.log）' -ForegroundColor Cyan
    Write-Cmd ('set MW_PUBLIC_URL=https://<随机>.trycloudflare.com')
    Write-Cmd 'set MW_TRUST_PROXY=1'
    Write-Cmd ('set MW_HOST=0.0.0.0')
    Write-Cmd ('set PORT={0}' -f $Port)
    Write-Cmd ('set MATHWORK_CODE={0}' -f $Code)
    Write-Cmd ('set MW_RUNTIME_DIR={0}' -f $RuntimeDir)
    Write-Cmd ('set MATHWORK_SHARE={0}' -f $ShareRoot)
    Write-Cmd 'node server/index.js'
    Write-Host ('  ④ 轮询 http://127.0.0.1:{0}/healthz（最多 {1} 秒）' -f $Port, $ServerTimeoutSec) -ForegroundColor Cyan
    Write-Cmd '预期 200 且正文为 ok；同时 GET /api/server/info 的 publicUrl 应等于隧道地址、mode=wan'
    Write-Host '  ⑤ 打印公网/局域网地址、口令、邀请文案，前台守候' -ForegroundColor Cyan
    Write-Host '  ⑥ Ctrl+C（或 -RunSeconds 到期）时 taskkill /T 清理 cloudflared 与服务端整棵进程树' -ForegroundColor Cyan
    Write-Host ''
    Write-Host '  附：局域网地址（服务端启动后会打印，此处为预计算结果）' -ForegroundColor Gray
    $lanIps = Get-LanIpList
    if ($lanIps.Count -gt 0) {
        foreach ($ip in $lanIps) { Write-Cmd ('http://{0}:{1}' -f $ip, $Port) }
    } else {
        Write-Cmd '（未探测到非环回 IPv4 地址，检查网卡是否连接）'
    }
    Write-Host ''
    Write-Host '  提示：-DryRun 不联网、不下载、不占用端口；确认无误后去掉该参数正式启动。' -ForegroundColor Green
    Write-Host ''
    exit 0
}

# ═══════════════════════════════════════════════════════════════════════════
#  6. Cloudflare 模式主流程
# ═══════════════════════════════════════════════════════════════════════════
# 硬性前置条件
if ((Get-CheckState '项目根') -eq 'FAIL') {
    Write-Fail '项目根不正确，终止。'
    exit 2
}
if ((Get-CheckState 'Node.js') -eq 'FAIL') {
    Write-Fail '缺少 Node.js，终止。'
    exit 1
}
if ((Get-CheckState "端口 $Port") -eq 'WARN') {
    Write-Fail "端口 $Port 已被占用。为不影响本机旧实例，请换端口，例如："
    Write-Cmd '.\tools\公网\一键公网.ps1 -Port 18090'
    Write-Info '若确定要复用该端口，请先自行停止占用进程；本脚本不会杀任何已有进程。'
    exit 1
}

# 6.1 准备 cloudflared
if (-not (Test-Path -LiteralPath $CloudflaredPath)) {
    if ($NoDownload) {
        Write-Head '缺少 cloudflared（-NoDownload 已指定，不自动下载）'
        Write-Fail "未找到：$CloudflaredPath"
        Write-Info '离线放置指引：'
        Write-Cmd ('1. 在任意可上网电脑下载：https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe')
        Write-Cmd ('2. 重命名为 cloudflared.exe，放到：' + $BinDir)
        Write-Cmd '3. 重新运行本脚本（检测到文件后不再下载）'
        Write-Info '其他途径：winget install --id Cloudflare.cloudflared -e ；或 scoop install cloudflared'
        Write-Info '替代方案：-Mode frp（自备云服务器）或 -Mode tailscale（组网，队友需装客户端）'
        Write-Host ''
        exit 1
    }
    Write-Step '未找到 cloudflared，调用下载脚本'
    $dlScript = Join-Path $ScriptDir '下载cloudflared.ps1'
    if (-not (Test-Path -LiteralPath $dlScript)) {
        Write-Fail "下载脚本不存在：$dlScript"
        Write-Info '请手动把 cloudflared.exe 放到 tools\bin\ 后重试。'
        exit 1
    }
    $hostExe = (Get-Process -Id $PID).Path
    & $hostExe -NoProfile -ExecutionPolicy Bypass -File $dlScript
    $dlExit = $LASTEXITCODE
    if ($dlExit -ne 0 -or -not (Test-Path -LiteralPath $CloudflaredPath)) {
        Write-Fail 'cloudflared 下载失败（详见上方离线放置指引）。'
        Write-Info '也可以手动下载后放到 tools\bin\cloudflared.exe，再重新运行本脚本。'
        exit 1
    }
    Write-Ok 'cloudflared 就绪'
}

# 6.2 运行时目录
try {
    if (-not (Test-Path -LiteralPath $RuntimeDir)) {
        New-Item -ItemType Directory -Path $RuntimeDir -Force | Out-Null
        Write-Ok "已创建运行时目录：$RuntimeDir"
    }
} catch {
    Write-Fail "无法创建运行时目录 $RuntimeDir（$($_.Exception.Message)）"
    exit 2
}

$tunnelProc = $null
$serverProc = $null
$publicUrl = ''
$serverInfo = $null
$exitCode = 0
$exitReason = ''

try {
    # ── 6.3 启动 Cloudflare 快速隧道（先拿 URL）────────────────────────────
    Write-Step '启动 Cloudflare 快速隧道'
    if (Test-Path -LiteralPath $TunnelLog) { Remove-Item -LiteralPath $TunnelLog -Force -ErrorAction SilentlyContinue }
    $cloudflaredDir = Split-Path -Parent $CloudflaredPath
    $tunnelProc = Start-LoggedProcess -FilePath $CloudflaredPath `
        -CommandArgs @('tunnel', '--no-autoupdate', '--url', ('http://127.0.0.1:{0}' -f $Port)) `
        -WorkingDirectory $cloudflaredDir -LogPath $TunnelLog
    Write-Info "cloudflared 已启动（cmd PID $($tunnelProc.Id)），日志：$TunnelLog"
    Write-Info ("等待 https://*.trycloudflare.com 出现（最多 {0} 秒）……" -f $TunnelTimeoutSec)

    $deadline = (Get-Date).AddSeconds($TunnelTimeoutSec)
    $pattern = 'https://[a-z0-9-]+\.trycloudflare\.com'
    $dots = 0
    while ((Get-Date) -lt $deadline) {
        if ($tunnelProc.HasExited) { break }
        $logText = Read-LogText -Path $TunnelLog
        if (-not [string]::IsNullOrWhiteSpace($logText)) {
            $m = [regex]::Match($logText, $pattern)
            if ($m.Success) { $publicUrl = $m.Value; break }
        }
        Start-Sleep -Milliseconds 600
        $dots++
        if ($dots % 8 -eq 0) { Write-Host '      …' -ForegroundColor DarkGray }
    }

    if ([string]::IsNullOrWhiteSpace($publicUrl)) {
        if ($tunnelProc.HasExited) {
            Write-Fail 'cloudflared 启动后立即退出，未拿到隧道地址。'
            Show-LogTail -Path $TunnelLog -Lines 15
            Write-Info '常见原因与处理：'
            Write-Info '· 网络不通/被代理拦截：先访问 https://api.trycloudflare.com 验证；公司/校园网可能封锁 443 出站'
            Write-Info '· 设置了 HTTP_PROXY/HTTPS_PROXY：需给 cloudflared 也配代理（或临时清空后重试）'
            Write-Info '· 杀软/防火墙拦截 cloudflared.exe：加入白名单后重试'
            Write-Info '· 也可改用：一键公网.ps1 -Mode frp（自备云服务器）或 -Mode tailscale'
        } else {
            Write-Fail ("等待 {0} 秒仍未解析到 trycloudflare 地址。" -f $TunnelTimeoutSec)
            Show-LogTail -Path $TunnelLog -Lines 15
            Write-Info ("可加大超时：.\tools\公网\一键公网.ps1 -TunnelTimeoutSec 120；或检查上述日志。")
        }
        $exitCode = 1
        throw 'tunnel-not-ready'
    }
    Write-Ok "公网地址：$publicUrl"

    # 写 public-url.txt（纯地址，便于服务端/脚本/人读取）
    try {
        $urlContent = $publicUrl + "`r`n"
        [System.IO.File]::WriteAllText($PublicUrlFile, $urlContent, (New-Object System.Text.UTF8Encoding($false)))
        Write-Ok "已写入：$PublicUrlFile"
    } catch {
        Write-Warn "写入 public-url.txt 失败：$($_.Exception.Message)"
    }

    # ── 6.4 带 MW_PUBLIC_URL 启动服务端 ───────────────────────────────────
    $serverStarted = $false
    if ($NoServer) {
        Write-Warn '-NoServer 已指定：不启动服务端，仅保留隧道（调试用）。'
    } else {
        Write-Step '启动服务端（带 MW_PUBLIC_URL，确保 /api/net/info 显示 wan 模式）'
        try {
            if (-not (Test-Path -LiteralPath $ShareRoot)) {
                New-Item -ItemType Directory -Path $ShareRoot -Force | Out-Null
                Write-Info "已创建共享目录：$ShareRoot"
            }
        } catch {
            Write-Warn "共享目录不可写：$ShareRoot（$($_.Exception.Message)），服务端可能启动失败"
        }

        # 临时注入环境变量，子进程继承后立即还原，避免污染调用者
        $envBackup = @{}
        $envVars = [ordered]@{
            'PORT'           = [string]$Port
            'MW_HOST'        = '0.0.0.0'
            'MATHWORK_CODE'  = $Code
            'MW_CODE'        = $Code
            'MATHWORK_SHARE' = $ShareRoot
            'MW_PUBLIC_URL'  = $publicUrl
            'MW_TRUST_PROXY' = '1'
            'MW_RUNTIME_DIR' = $RuntimeDir
        }
        foreach ($k in $envVars.Keys) {
            $envBackup[$k] = [Environment]::GetEnvironmentVariable($k, 'Process')
            [Environment]::SetEnvironmentVariable($k, [string]$envVars[$k], 'Process')
        }
        try {
            if (Test-Path -LiteralPath $ServerLog) { Remove-Item -LiteralPath $ServerLog -Force -ErrorAction SilentlyContinue }
            $serverProc = Start-LoggedProcess -FilePath $nodeExe -CommandArgs @('server/index.js') `
                -WorkingDirectory $ProjectRoot -LogPath $ServerLog
            $serverStarted = $true
            Write-Info "服务端已启动（cmd PID $($serverProc.Id)），日志：$ServerLog"
        } finally {
            foreach ($k in $envBackup.Keys) {
                [Environment]::SetEnvironmentVariable($k, $envBackup[$k], 'Process')
            }
        }

        # ── 6.5 等待服务端就绪（容忍 v0.4.0 改造未完成）──────────────────
        Write-Step ("等待服务端就绪（http://127.0.0.1:{0}/healthz，最多 {1} 秒）" -f $Port, $ServerTimeoutSec)
        $ready = $false
        $died = $false
        $v04 = $false
        $deadline2 = (Get-Date).AddSeconds($ServerTimeoutSec)
        while ((Get-Date) -lt $deadline2) {
            if ($serverProc.HasExited) { $died = $true; break }
            $h = Test-ServerEndpoint -PortNum $Port -ApiPath '/healthz' -TimeoutSec 3
            if ($h.Ok -and ($h.Body -match '^ok\b')) {
                $v04 = $true
                $ready = $true
                break
            }
            $si = Test-ServerEndpoint -PortNum $Port -ApiPath '/api/server/info' -TimeoutSec 3
            if ($si.Ok) { $ready = $true; break }
            Start-Sleep -Milliseconds 800
        }

        if ($died) {
            Write-Fail '服务端进程已退出，未能就绪。'
            Show-LogTail -Path $ServerLog -Lines 20
            Write-Info '常见原因：端口被占用（EADDRINUSE）、依赖缺失（npm install）、web\dist 缺失导致非致命、语法错误。'
            $exitCode = 1
            throw 'server-died'
        }
        if (-not $ready) {
            Write-Warn ("{0} 秒内未等到 /healthz 就绪：服务端进程仍在运行，可能仍在改造中（v0.4.0 未完成）或首次启动较慢。" -f $ServerTimeoutSec)
            Show-LogTail -Path $ServerLog -Lines 12
            Write-Info '公网隧道与服务端进程都会保留；稍后可在浏览器直接访问公网地址验证。'
            Write-Info '若服务端仍是 v0.3.0：/healthz 与 /api/server/info 尚不存在，/api/net/info 也不会显示公网地址。'
        } else {
            Write-Ok '服务端已就绪'
            # 校验服务端是否认知公网地址（/api/server/info 为公开接口）
            $si = Test-ServerEndpoint -PortNum $Port -ApiPath '/api/server/info' -TimeoutSec 3
            if ($si.Ok -and -not [string]::IsNullOrWhiteSpace($si.Body)) {
                try { $serverInfo = $si.Body | ConvertFrom-Json } catch { $serverInfo = $null }
            }
            if ($serverInfo) {
                $reportedUrl = ''
                if ($serverInfo.publicUrl) { $reportedUrl = [string]$serverInfo.publicUrl }
                if ($reportedUrl -eq $publicUrl) {
                    Write-Ok "服务端自报公网地址一致：$reportedUrl（mode=$($serverInfo.mode)）"
                } elseif ([string]::IsNullOrWhiteSpace($reportedUrl)) {
                    Write-Warn "服务端未返回 publicUrl（可能仍是 v0.3.0 或 MW_PUBLIC_URL 未生效）。"
                    Write-Info "可手动验证：浏览器打开 $publicUrl/healthz"
                } else {
                    Write-Warn "服务端自报地址（$reportedUrl）与隧道地址（$publicUrl）不一致，检查是否已有旧实例占用该端口。"
                }
            } else {
                Write-Info '未能解析 /api/server/info 响应（接口可能尚未在改造中实现），跳过地址一致性校验。'
            }
        }
    }

    # ── 6.6 打印接入信息与邀请文案 ────────────────────────────────────────
    $lanIps = Get-LanIpList
    $lanUrlList = @()
    foreach ($ip in $lanIps) { $lanUrlList += ('http://{0}:{1}' -f $ip, $Port) }

    Write-Host ''
    Write-Host '  ════════════════════════════════════════════════════════════' -ForegroundColor Green
    Write-Host '   MATHWORK 数模协作工作台 · 公网已就绪' -ForegroundColor Green
    Write-Host '  ════════════════════════════════════════════════════════════' -ForegroundColor Green
    Write-Host ''
    Write-Host '   公网地址（发给队友）  ' -NoNewline -ForegroundColor Gray
    Write-Host $publicUrl -ForegroundColor White -BackgroundColor DarkGreen
    if ($lanUrlList.Count -gt 0) {
        Write-Host '   局域网地址            ' -NoNewline -ForegroundColor Gray
        Write-Host ($lanUrlList -join '   ')
    }
    Write-Host '   本机地址              ' -NoNewline -ForegroundColor Gray
    Write-Host ('http://127.0.0.1:{0}' -f $Port)
    Write-Host '   会话口令              ' -NoNewline -ForegroundColor Gray
    Write-Host $Code -ForegroundColor White -BackgroundColor DarkGreen
    Write-Host '   运行模式              ' -NoNewline -ForegroundColor Gray
    if ($serverInfo -and $serverInfo.mode) { Write-Host ([string]$serverInfo.mode) } else { Write-Host 'wan（公网模式，需登录）' }
    Write-Host '   日志                  ' -NoNewline -ForegroundColor Gray
    Write-Host ("$ServerLog  /  $TunnelLog")
    Write-Host ''
    Write-Host '  ┌─ 邀请文案（整段复制发给队友）────────────────────────────────' -ForegroundColor Cyan
    Write-Host '  │ 【MATHWORK 数模协作工作台】在线协作邀请' -ForegroundColor Cyan
    Write-Host ("  │ 公网地址：{0}" -f $publicUrl) -ForegroundColor Cyan
    Write-Host ("  │ 会话口令：{0}" -f $Code) -ForegroundColor Cyan
    Write-Host '  │ 手机/平板/异地电脑用浏览器直接打开即可，无需安装任何客户端。' -ForegroundColor Cyan
    Write-Host '  │ 提示：该地址是临时隧道，部署机重启后会变化，以最新通知为准。' -ForegroundColor Cyan
    Write-Host '  └────────────────────────────────────────────────────────────' -ForegroundColor Cyan
    Write-Host ''
    Write-Host '  ! 注意事项' -ForegroundColor Yellow
    Write-Host '    · 隧道地址每次重启都变（Cloudflare 快速隧道的固定特性）；要固定域名请用 frp 或命名隧道。' -ForegroundColor Yellow
    Write-Host '    · 公网下 SMB（\\IP\work）不可用，文件请用网页「共享文件」；上传走分片续传。' -ForegroundColor Yellow
    Write-Host '    · 口令请勿发到公开群；公网模式建议 10 位以上字母数字混合（本脚本默认生成 10 位）。' -ForegroundColor Yellow
    Write-Host '    · MATLAB 等本机程序仍在部署机执行，队友通过「运行」触发，手机端看不到弹窗。' -ForegroundColor Yellow
    Write-Host ''
    Write-Host '  按 Ctrl+C 停止（会一并结束 cloudflared 与服务端）；窗口直接点 X 可能残留，之后可运行：' -ForegroundColor Gray
    Write-Host '      .\tools\公网\一键公网.ps1 -Cleanup' -ForegroundColor Gray
    Write-Host ''

    # 记录 PID，便于异常关闭后 -Cleanup
    try {
        $pidLines = @()
        if ($serverProc) { $pidLines += ('server=' + $serverProc.Id) }
        $pidLines += ('cloudflared=' + $tunnelProc.Id)
        $pidLines += ('started=' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'))
        [System.IO.File]::WriteAllLines($PidFile, [string[]]$pidLines, (New-Object System.Text.UTF8Encoding($false)))
    } catch { }

    # ── 6.7 前台守候 ──────────────────────────────────────────────────────
    Write-Step '服务运行中（Ctrl+C 停止）'
    $startedAt = Get-Date
    $exitReason = ''
    while ($true) {
        Start-Sleep -Seconds 2
        if ($tunnelProc.HasExited) { $exitReason = 'cloudflared 进程已退出'; break }
        if ($serverProc -and $serverProc.HasExited) { $exitReason = '服务端进程已退出'; break }
        if ($RunSeconds -gt 0 -and ((Get-Date) - $startedAt).TotalSeconds -ge $RunSeconds) {
            $exitReason = ('已到 -RunSeconds {0} 秒，自动退出' -f $RunSeconds)
            break
        }
    }
    if ($exitReason -ne '') {
        if ($exitReason -like '*自动退出*') {
            Write-Info $exitReason
        } else {
            Write-Fail $exitReason
            Show-LogTail -Path $TunnelLog -Lines 8
            Show-LogTail -Path $ServerLog -Lines 12
            $exitCode = 1
        }
    }
} catch {
    if ($_.Exception.Message -eq 'tunnel-not-ready' -or $_.Exception.Message -eq 'server-died') {
        # 已在上面打印过详细原因
    } elseif ($_.Exception.Message -eq '已停止') {
        # Ctrl+C 场景
    } else {
        Write-Fail ("执行中断：{0}" -f $_.Exception.Message)
        $exitCode = 1
    }
} finally {
    # ── 6.8 清理：Ctrl+C / 异常退出 / 正常结束都执行 ─────────────────────
    Write-Host ''
    Write-Step '清理子进程'
    foreach ($entry in @(
            @{ Proc = $serverProc; Name = '服务端 node' },
            @{ Proc = $tunnelProc; Name = 'cloudflared 隧道' }
        )) {
        $p = $entry.Proc
        if (-not $p) { continue }
        try {
            if (-not $p.HasExited) {
                & taskkill.exe /PID $p.Id /T /F 2>&1 | Out-Null
                Start-Sleep -Milliseconds 400
                if (-not $p.HasExited) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
                Write-Ok ("已停止 {0}（PID {1}，含子进程）" -f $entry.Name, $p.Id)
            } else {
                Write-Info ("{0} 已自行退出（PID {1}）" -f $entry.Name, $p.Id)
            }
        } catch {
            Write-Warn ("停止 {0} 失败：{1}" -f $entry.Name, $_.Exception.Message)
        }
    }
    Remove-Item -LiteralPath $PidFile -Force -ErrorAction SilentlyContinue
    if (-not $NoServer -or $publicUrl) {
        Write-Info ("本次隧道地址：{0}（已失效，下次重启会变）" -f $publicUrl)
    }
    Write-Host ''
    Write-Host '  MATHWORK 公网服务已停止。局域网用法不受影响：npm start 或 start.exe。' -ForegroundColor Gray
    Write-Host ''
}

exit $exitCode