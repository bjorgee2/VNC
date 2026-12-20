@echo off
rem Double-click to start the CADPad bridge.
rem pushd maps a temporary drive letter when run from a network share (\\server\share).
pushd "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" %*
popd
pause
