@echo off
title PosEdge Agent Installer v1.1
echo ========================================================
echo Downloading and Installing PosEdge Agent v1.1...
echo Works on Windows 7 SP1, Windows 10 and Windows 11.
echo ========================================================

net session >nul 2>&1
if %errorLevel% neq 0 (
    echo ERROR: You must right-click this file and select "Run as Administrator".
    pause
    exit /b 1
)

set DEST=C:\PosEdgeAgent
set ZIP=%DEST%\posedge-1.1.zip
set URL=https://github.com/DevPatel55566/posedge-update-prototype/archive/refs/tags/v1.1.zip
set AGENTDIR=%DEST%\posedge-update-prototype-1.1\agent

if not exist %DEST% mkdir %DEST%

echo Downloading PosEdge Agent v1.1...
REM Try PowerShell first (Windows 10/11, and Windows 7 with WMF 5.1).
powershell -NoProfile -ExecutionPolicy Bypass -Command "try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; Invoke-WebRequest -Uri '%URL%' -OutFile '%ZIP%' -UseBasicParsing; exit 0 } catch { exit 1 }"
if exist %ZIP% goto :unzip
REM Fallback 1: BITS, built into Windows 7 and later.
echo PowerShell download failed, trying BITS...
bitsadmin /transfer PosEdgeDL /download /priority normal %URL% %ZIP%
if exist %ZIP% goto :unzip
REM Fallback 2: certutil, built into Windows 7 and later.
echo BITS download failed, trying certutil...
certutil -urlcache -f %URL% %ZIP%
if not exist %ZIP% (
    echo ERROR: Download failed. Check the internet connection and try again.
    pause
    exit /b 1
)

:unzip
echo Extracting...
REM Try PowerShell Expand-Archive first (Windows 10/11, Windows 7 with WMF 5.1).
powershell -NoProfile -ExecutionPolicy Bypass -Command "try { Expand-Archive -Path '%ZIP%' -DestinationPath '%DEST%' -Force; exit 0 } catch { exit 1 }"
if exist "%AGENTDIR%\Install-Agent.bat" goto :run
REM Fallback: VBS unzip via Shell.Application (works on stock Windows 7).
echo PowerShell extract failed, trying Windows built-in unzip...
set VBS=%TEMP%\posedge-unzip.vbs
echo Set oShell = CreateObject("Shell.Application") > %VBS%
echo Set oZip = oShell.NameSpace("%ZIP%") >> %VBS%
echo Set oDest = oShell.NameSpace("%DEST%") >> %VBS%
echo oDest.CopyHere oZip.Items(), 20 >> %VBS%
cscript /nologo %VBS%
del %VBS%
if not exist "%AGENTDIR%\Install-Agent.bat" (
    echo ERROR: Install-Agent.bat missing after extract.
    pause
    exit /b 1
)

:run
del %ZIP% >nul 2>nul
cd /d "%AGENTDIR%"
call Install-Agent.bat

echo.
echo Installation Complete!
timeout /t 5
