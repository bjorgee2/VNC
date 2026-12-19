@echo off
rem Double-click to start the CADPad bridge.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" %*
pause
