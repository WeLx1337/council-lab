@echo off
title Council Lab - AI Decision & Multi-Perspective Debate Platform
cd /d "%~dp0"
start "" "http://127.0.0.1:8766"
where python >nul 2>nul
if %ERRORLEVEL% EQU 0 (
  python server.py
) else (
  py server.py
)
pause
