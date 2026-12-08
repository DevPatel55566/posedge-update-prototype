@echo off
title PosEdge Agent Installer
cd /d "%~dp0"

REM Windows 7 fix: prefer the portable Node bundled by setup.ps1
REM (node\node-v16.20.2-win-x64\node.exe), which runs on Windows 7,
REM then fall back to a system-wide Node 16+ on PATH.
set NODEEXE=node
if exist "%~dp0node\node-v16.20.2-win-x64\node.exe" set NODEEXE="%~dp0node\node-v16.20.2-win-x64\node.exe"
if exist "%~dp0node\node.exe" set NODEEXE="%~dp0node\node.exe"

%NODEEXE% --version >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed or not on PATH. Run setup.ps1 first, then run this installer again.
  pause
  exit /b 1
)

if not exist config.json (
  if exist config.example.json (
    copy config.example.json config.json >nul
    echo Created config.json from config.example.json.
  ) else (
    echo config.example.json is missing - cannot create config.json.
    pause
    exit /b 1
  )
)

findstr /C:"change-this-token" config.json >nul
if not errorlevel 1 (
  echo.
  echo IMPORTANT: open config.json and set agentToken to the AGENT_TOKEN value from Vercel,
  echo otherwise this PC will never show up on the dashboard.
  echo.
)

findstr /C:"onrender.com" config.json >nul
if not errorlevel 1 (
  echo.
  echo WARNING: config.json still points at the old Render address.
  echo Change serverUrl in config.json to https://posedge-update-prototype.vercel.app
  echo.
)

findstr /C:"ws://" config.json >nul
if not errorlevel 1 (
  echo.
  echo WARNING: config.json still uses a ws:// address. The Vercel server needs https://
  echo Change serverUrl in config.json to https://posedge-update-prototype.vercel.app
  echo.
)

echo Creating startup shortcut...
set SCRIPT="%TEMP%\%RANDOM%-%RANDOM%-%RANDOM%-%RANDOM%.vbs"
echo Set oWS = WScript.CreateObject("WScript.Shell") >> %SCRIPT%
echo sLinkFile = "%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\PosEdgeAgent.lnk" >> %SCRIPT%
echo Set oLink = oWS.CreateShortcut(sLinkFile) >> %SCRIPT%
echo oLink.TargetPath = "%~dp0Hidden-Agent.vbs" >> %SCRIPT%
echo oLink.Save >> %SCRIPT%
cscript /nologo %SCRIPT%
del %SCRIPT%

echo Starting Agent in background...
start "" "%~dp0Hidden-Agent.vbs"

echo.
echo ========================================================
echo Installation Complete!
echo The agent is now running silently in the background.
echo It will start automatically every time this PC reboots.
echo Check the dashboard in about 30 seconds - this PC should appear.
echo ========================================================
timeout /t 5
