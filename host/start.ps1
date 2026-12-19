# CADPad bridge launcher for Windows.
# First run creates a private Python environment in host\.venv and installs aiohttp.
# Usage:  powershell -ExecutionPolicy Bypass -File start.ps1 [-Vnc localhost:5900] [-Port 6080] [-Cert cert.pem -Key key.pem]
param(
    [string]$Vnc = "localhost:5900",
    [int]$Port = 6080,
    [string]$Cert = "",
    [string]$Key = ""
)
$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$venv = Join-Path $here ".venv"
$py = Join-Path $venv "Scripts\python.exe"

if (-not (Test-Path $py)) {
    Write-Host "Creating Python environment..."
    if (Get-Command py -ErrorAction SilentlyContinue) { & py -3 -m venv $venv }
    elseif (Get-Command python -ErrorAction SilentlyContinue) { & python -m venv $venv }
    else {
        Write-Host "Python 3.10+ is required. Install it from https://www.python.org/downloads/ (tick 'Add to PATH') or run:" -ForegroundColor Yellow
        Write-Host "    winget install Python.Python.3.12"
        exit 1
    }
    if (-not (Test-Path $py)) { Write-Host "Creating the Python environment failed." -ForegroundColor Red; exit 1 }
    & $py -m pip install --upgrade pip | Out-Null
    & $py -m pip install -r (Join-Path $here "requirements.txt")
}

# Allow the port through Windows Firewall for private networks (needs admin once).
$rule = "CADPad bridge $Port"
if (-not (Get-NetFirewallRule -DisplayName $rule -ErrorAction SilentlyContinue)) {
    try {
        New-NetFirewallRule -DisplayName $rule -Direction Inbound -Protocol TCP -LocalPort $Port -Action Allow -Profile Private | Out-Null
        Write-Host "Added firewall rule '$rule' (private networks only)."
    } catch {
        Write-Host "Could not add a firewall rule (run once as Administrator, or allow port $Port manually)." -ForegroundColor Yellow
    }
}

$argsList = @((Join-Path $here "cadpad_bridge.py"), "--vnc", $Vnc, "--port", $Port)
if ($Cert) { $argsList += @("--cert", $Cert, "--key", $Key) }
& $py @argsList
