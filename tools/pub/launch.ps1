#Requires -Version 5.1
<#
    MATHWORK · 公网启动引导（ASCII 路径，供根目录 公网启动.cmd 调用）

    为什么需要这个文件：
      cmd.exe 按“当前控制台代码页”逐行解析 .cmd 文件里的字节。若 .cmd 正文里直接写
      中文目录名 tools\公网\一键公网.ps1，在中文系统（CP936）与 UTF-8（CP65001）
      之间必然有一侧解析错位，表现为“命令语法不正确 / 不是内部或外部命令”。
      因此 .cmd 只引用本文件（全 ASCII 路径），再由 PowerShell（原生 Unicode）
      拼出真实中文路径后转发参数，任何代码页下都稳定。

    参数策略：声明与主脚本同名的参数 -> 用 $PSBoundParameters 组装哈希表 ->
              以 @哈希 方式（命名绑定）转发，避免字符串数组按位置绑定导致串参；
              未显式传入的参数不转发，由主脚本使用自身默认值。
#>
param(
    [string]$Mode,
    [int]$Port,
    [string]$Code,
    [switch]$NoDownload,
    [switch]$DryRun,
    [string]$RuntimeDir,
    [string]$CloudflaredPath,
    [switch]$NoServer,
    [int]$TunnelTimeoutSec,
    [int]$ServerTimeoutSec,
    [int]$RunSeconds,
    [switch]$Cleanup
)

$ErrorActionPreference = 'Stop'
$Here = $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($Here)) { $Here = Split-Path -Parent $MyInvocation.MyCommand.Path }
$ToolsDir = Split-Path -Parent $Here

$Main = $null
$Direct = Join-Path $ToolsDir '公网\一键公网.ps1'
if (Test-Path -LiteralPath $Direct) {
    $Main = (Resolve-Path -LiteralPath $Direct).Path
} else {
    # 兜底：目录被改名/复制时，按文件名搜索（tools 下任意一层）
    $hits = @(Get-ChildItem -LiteralPath $ToolsDir -Directory -ErrorAction SilentlyContinue |
        ForEach-Object { Join-Path $_.FullName '一键公网.ps1' } |
        Where-Object { Test-Path -LiteralPath $_ })
    if ($hits.Count -gt 0) { $Main = (Resolve-Path -LiteralPath $hits[0]).Path }
}

if (-not $Main) {
    Write-Host ''
    Write-Host '  ✘ 未找到 tools\公网\一键公网.ps1' -ForegroundColor Red
    Write-Host '    请确认：本程序是从完整发布包解压出来的，且 tools 目录未被杀毒软件隔离。' -ForegroundColor Yellow
    Write-Host "    当前查找起点：$ToolsDir" -ForegroundColor Gray
    Write-Host ''
    exit 2
}

Write-Host ''
Write-Host '  MATHWORK 数模协作工作台 · 公网启动（v0.4.0）' -ForegroundColor Cyan
Write-Host '  如缺少 cloudflared 会自动下载（约 53 MB）；已随包附带时可离线使用。按 Ctrl+C 可停止。' -ForegroundColor Gray
Write-Host ''

$forward = @{}
foreach ($key in $PSBoundParameters.Keys) { $forward[$key] = $PSBoundParameters[$key] }
& $Main @forward

# 主脚本一般以 exit 结束（会直接终结本进程并带出退出码）；若正常返回则透传 $LASTEXITCODE
if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }
exit 0