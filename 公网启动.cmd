@echo off
rem ===========================================================================
rem  MATHWORK Mathmodel Collaboration Workbench - Public launch wrapper (v0.4.0)
rem
rem  This file is deliberately pure ASCII. cmd.exe parses batch bytes with the
rem  current console code page; a Chinese path written here breaks under either
rem  CP936 or CP65001 ("command syntax is incorrect"). So we hand everything to
rem  tools\pub\launch.ps1 (PowerShell, native Unicode), which forwards all
rem  arguments to tools\<CN-dir>\<main script>.ps1 and returns its exit code.
rem
rem  Usage: double-click it. Optional args are forwarded, e.g.
rem         this-file.cmd -DryRun
rem         this-file.cmd -Mode frp
rem         this-file.cmd -Port 18090
rem ===========================================================================
setlocal
title MATHWORK Public Launch
cd /d "%~dp0"

if not exist "%~dp0tools\pub\launch.ps1" (
    echo.
    echo   [ERROR] tools\pub\launch.ps1 not found.
    echo   Please unzip the whole release package and run this file from its root.
    echo.
    pause
    exit /b 2
)

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\pub\launch.ps1" %*
set "RC=%ERRORLEVEL%"

echo.
if not "%RC%"=="0" (
    echo   [EXIT %RC%] Public launch failed. Read the messages above.
    echo   Troubleshooting and frp / Tailscale alternatives: see the docs folder.
) else (
    echo   Public service stopped. LAN mode is unaffected: start.exe or npm start.
)

echo.
pause
exit /b %RC%