@echo off
rem Double-click: installs the virtual display driver (asks for Administrator).
powershell -NoProfile -Command "Start-Process powershell -Verb RunAs -ArgumentList '-NoProfile -ExecutionPolicy Bypass -NoExit -File \"%~dp0install-virtual-display.ps1\"'"
