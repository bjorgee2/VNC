# One-time install of the Parsec Virtual Display Driver, so CADPad can add an
# iPad-sized virtual monitor while the iPad is connected.
# Run as Administrator:  right-click > Run with PowerShell (as admin), or
#   powershell -ExecutionPolicy Bypass -File install-virtual-display.ps1
$ErrorActionPreference = "Stop"
$name = "Parsec Virtual Display Adapter"

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
         ).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) {
    Write-Host "Please run this as Administrator (it installs a display driver)." -ForegroundColor Yellow
    exit 1
}

function Get-Vdd { Get-PnpDevice -PresentOnly -ErrorAction SilentlyContinue | Where-Object FriendlyName -like "$name*" }

if (Get-Vdd) {
    Write-Host "The Parsec Virtual Display Driver is already installed." -ForegroundColor Green
} else {
    if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
        Write-Host "winget is not available. Install 'App Installer' from the Microsoft Store, or install the"
        Write-Host "driver from Parsec: Settings > Host > Virtual Displays > Download Parsec Virtual Display Driver."
        exit 1
    }
    Write-Host "Installing the Parsec Virtual Display Driver (winget id Parsec.ParsecVDD)..."
    winget install --id Parsec.ParsecVDD --exact --silent --accept-package-agreements --accept-source-agreements
    Start-Sleep -Seconds 3
    if (-not (Get-Vdd)) {
        Write-Host "The driver did not show up in Device Manager. A reboot may be needed; then run this again." -ForegroundColor Yellow
        exit 1
    }
    Write-Host "Installed." -ForegroundColor Green
}

# Custom resolutions live here; CADPad adds the iPad's size on first connect.
New-Item -Path "HKLM:\SOFTWARE\Parsec\vdd" -Force | Out-Null
Write-Host ""
Write-Host "Done. Restart the CADPad bridge (start.bat, as Administrator) and connect from the iPad."
Write-Host "No monitor is added until the iPad connects; it is removed again when the iPad leaves."
