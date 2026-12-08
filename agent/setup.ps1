# setup.ps1 - PosEdge Agent Installer (Windows 7 / 10 / 11)
#
# Windows 7 fixes (the old script failed on stock Windows 7):
#   - curl.exe does not exist on Windows 7, and Node 20 / Python 3.12
#     installers refuse to run there. This script installs portable
#     Node 16.20.2 (the newest Node that runs on Windows 7 SP1) into
#     the agent folder instead of a system-wide MSI.
#   - New-ScheduledTask* cmdlets do not exist on Windows 7
#     (PowerShell 2.0), so autostart is created with schtasks.exe.
#   - Invoke-WebRequest / Expand-Archive are not used at all here;
#     downloads use WebClient (with bitsadmin / certutil fallbacks)
#     and extraction uses Shell.Application, which exist on Windows 7.
# PowerShell 2.0 compatible syntax throughout. Run as Administrator.
$ErrorActionPreference = "Stop"
$InstallDir = $PSScriptRoot

Write-Host "=== Starting PosEdge Agent Installer ===" -ForegroundColor Cyan

$os = [Environment]::OSVersion.Version
$IsWin7 = ($os.Major -eq 6 -and $os.Minor -eq 1)
if ($IsWin7) { Write-Host "Detected Windows 7 - using Windows 7 compatible setup." -ForegroundColor Yellow }

function Download-File($Url, $OutFile) {
    # Try WebClient first (works on PowerShell 2.0 / .NET 4).
    try {
        try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch { }
        $wc = New-Object Net.WebClient
        $wc.DownloadFile($Url, $OutFile)
        if ((Test-Path $OutFile) -and ((Get-Item $OutFile).Length -gt 0)) { return }
    } catch { Write-Host "WebClient download failed, trying bitsadmin..." -ForegroundColor Yellow }
    # Fallback 1: BITS (built into Windows 7 and later).
    try {
        bitsadmin /transfer PosEdgeDownload /download /priority normal $Url $OutFile | Out-Null
        if ((Test-Path $OutFile) -and ((Get-Item $OutFile).Length -gt 0)) { return }
    } catch { Write-Host "bitsadmin download failed, trying certutil..." -ForegroundColor Yellow }
    # Fallback 2: certutil (built into Windows 7 and later).
    certutil -urlcache -f $Url $OutFile | Out-Null
    if (!(Test-Path $OutFile) -or ((Get-Item $OutFile).Length -eq 0)) {
        throw "Download failed for $Url"
    }
}

function Expand-Zip($ZipFile, $DestDir) {
    # Shell.Application unzip works on Windows 7 (no Expand-Archive needed).
    if (!(Test-Path $DestDir)) { New-Item -ItemType Directory -Force -Path $DestDir | Out-Null }
    $shell = New-Object -ComObject Shell.Application
    $zip = $shell.NameSpace($ZipFile)
    $dest = $shell.NameSpace($DestDir)
    $dest.CopyHere($zip.Items(), 20)
}

function Get-NodeExe {
    # Prefer the portable Node bundled with the agent, then system Node.
    $localNode = Join-Path $InstallDir "node\node-v16.20.2-win-x64\node.exe"
    if (Test-Path $localNode) { return $localNode }
    $localNode2 = Join-Path $InstallDir "node\node.exe"
    if (Test-Path $localNode2) { return $localNode2 }
    $sysNode = Get-Command node -ErrorAction SilentlyContinue
    if ($sysNode) {
        $ver = (& node --version).TrimStart("v")
        $major = [int]($ver.Split(".")[0])
        if ($major -ge 16) { return $sysNode.Path }
        Write-Host "System Node $ver is too old for this agent (needs 16+)." -ForegroundColor Yellow
    }
    return $null
}

# 1. Node.js - portable Node 16.20.2 (runs on Windows 7 SP1 through Windows 11).
$NodeExe = Get-NodeExe
if ($NodeExe -eq $null) {
    Write-Host "Installing portable Node.js 16.20.2..." -ForegroundColor Yellow
    $nodeZip = "$env:TEMP\node-v16.20.2-win-x64.zip"
    Download-File "https://nodejs.org/dist/v16.20.2/node-v16.20.2-win-x64.zip" $nodeZip
    Expand-Zip $nodeZip (Join-Path $InstallDir "node")
    Remove-Item $nodeZip -ErrorAction SilentlyContinue
    $NodeExe = Get-NodeExe
    if ($NodeExe -eq $null) { throw "Node.js install failed." }
    Write-Host "Node installed at $NodeExe" -ForegroundColor Green
} else {
    Write-Host "Using Node at $NodeExe" -ForegroundColor Green
}
$NpmCmd = (Join-Path (Split-Path $NodeExe -Parent) "npm.cmd")
if (!(Test-Path $NpmCmd)) { $NpmCmd = "npm" }

# 2. Python - only on Windows 8 and later. Python 3.12 refuses to
#    install on Windows 7, and the Node agent does not use Python.
if (-not $IsWin7) {
    if (!(Get-Command python -ErrorAction SilentlyContinue)) {
        Write-Host "Installing Python..." -ForegroundColor Yellow
        $pyExe = "$env:TEMP\python.exe"
        Download-File "https://www.python.org/ftp/python/3.12.2/python-3.12.2-amd64.exe" $pyExe
        Start-Process $pyExe -Wait -ArgumentList "/quiet InstallAllUsers=1 PrependPath=1 Include_test=0"
        Remove-Item $pyExe -ErrorAction SilentlyContinue
    }
    $env:Path = [System.Environment]::GetEnvironmentVariable("Path","Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path","User")
    Write-Host "Installing Python dependencies..." -ForegroundColor Cyan
    try { python -m pip install pyautogui pygetwindow opencv-python pillow } catch { Write-Host "Python libraries failed - continuing, the Node agent does not need them." -ForegroundColor Yellow }
} else {
    Write-Host "Skipping Python on Windows 7 (not needed by the Node agent)." -ForegroundColor Yellow
}

# 3. Install NPM dependencies ONLY if missing (the agent has no dependencies today).
if (!(Test-Path "$InstallDir\node_modules")) {
    Write-Host "Installing Node modules..." -ForegroundColor Cyan
    Set-Location $InstallDir
    try { & $NpmCmd install } catch { Write-Host "npm install failed - continuing." -ForegroundColor Yellow }
}

# 4. Copy Bundled Rclone to System32 (No Downloads!)
if (!(Test-Path "C:\Windows\System32\rclone.exe")) {
    Write-Host "Installing Bundled Rclone..." -ForegroundColor Cyan
    if (Test-Path "$InstallDir\rclone.exe") {
        Copy-Item "$InstallDir\rclone.exe" -Destination "C:\Windows\System32\rclone.exe" -Force
    } else {
        Write-Host "WARNING: rclone.exe not found in the folder!" -ForegroundColor Red
    }
}

# 5. Set up Auto-Start with schtasks.exe (works on Windows 7 and later).
Write-Host "Setting up Auto-Start..." -ForegroundColor Cyan
$taskCmd = "`"$NodeExe`" `"$InstallDir\agent.js`""
schtasks /create /tn "PosEdgeAgent" /tr $taskCmd /sc ONLOGON /rl HIGHEST /f
if ($LASTEXITCODE -ne 0) {
    Write-Host "WARNING: scheduled task could not be created (run as Administrator). The Startup shortcut created by Install-Agent.bat is the fallback." -ForegroundColor Yellow
}

# 6. Start the Agent
Write-Host "Starting the Agent..." -ForegroundColor Cyan
Start-Process -FilePath $NodeExe -ArgumentList "`"$InstallDir\agent.js`"" -WorkingDirectory $InstallDir

Write-Host "=== Installation Complete! ===" -ForegroundColor Green
Start-Sleep -Seconds 3
