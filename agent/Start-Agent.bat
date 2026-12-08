@echo off
title PosEdge Agent
cd /d "%~dp0"
REM Windows 7 fix: prefer the portable Node bundled by setup.ps1.
if exist "%~dp0node\node-v16.20.2-win-x64\node.exe" (
  "%~dp0node\node-v16.20.2-win-x64\node.exe" agent.js
) else if exist "%~dp0node\node.exe" (
  "%~dp0node\node.exe" agent.js
) else (
  node.exe agent.js
)
pause
