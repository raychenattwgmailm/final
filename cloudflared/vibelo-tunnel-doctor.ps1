param(
    [string]$TunnelName = 'vibelo',
    [string]$Hostname = 'www.vibelo.live',
    [string]$OriginHost = '127.0.0.1',
    [int]$OriginPort = 3000,
    [switch]$StartOrigin,
    [switch]$StartTunnel,
    [switch]$TestExternal
)

$ErrorActionPreference = 'Stop'

function Write-Section([string]$title) {
    Write-Host ''
    Write-Host ('=' * 70) -ForegroundColor DarkGray
    Write-Host $title -ForegroundColor Cyan
    Write-Host ('=' * 70) -ForegroundColor DarkGray
}

function Cmd-Exists([string]$name) {
    return [bool](Get-Command $name -ErrorAction SilentlyContinue)
}

function Resolve-CloudflaredPath {
    $cmd = Get-Command 'cloudflared' -ErrorAction SilentlyContinue
    if ($cmd) {
        return $cmd.Source
    }

    $candidates = @(
        (Join-Path $env:ProgramFiles 'cloudflared\cloudflared.exe'),
        (Join-Path ${env:ProgramFiles(x86)} 'cloudflared\cloudflared.exe'),
        (Join-Path $env:USERPROFILE 'cloudflared.exe'),
        (Join-Path $env:USERPROFILE 'Downloads\cloudflared.exe')
    )

    foreach ($p in $candidates) {
        if ($p -and (Test-Path $p)) {
            return $p
        }
    }

    return $null
}

function Test-Port([string]$host, [int]$port) {
    try {
        $r = Test-NetConnection -ComputerName $host -Port $port -WarningAction SilentlyContinue
        return [bool]$r.TcpTestSucceeded
    } catch {
        return $false
    }
}

function Start-OriginWindow([string]$workDir) {
    $cmd = "cd `"$workDir`"; node server.js"
    Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoExit','-ExecutionPolicy','Bypass','-Command', $cmd) | Out-Null
}

function Start-TunnelWindow([string]$tunnelName) {
    $cf = Resolve-CloudflaredPath
    if (-not $cf) {
        throw 'cloudflared not found (cannot start tunnel window)'
    }
    $cmd = "& `"$cf`" tunnel run $tunnelName"
    Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoExit','-ExecutionPolicy','Bypass','-Command', $cmd) | Out-Null
}

Write-Section 'Live platform Tunnel Doctor'
Write-Host "Hostname:   $Hostname" -ForegroundColor White
Write-Host "Origin:     http://$OriginHost`:$OriginPort" -ForegroundColor White
Write-Host "TunnelName: $TunnelName" -ForegroundColor White

# 1) Check node
Write-Section '1) Check Node.js'
if (-not (Cmd-Exists 'node')) {
    Write-Host '❌ node not found. Install Node.js LTS first.' -ForegroundColor Red
    exit 1
}
node --version

# 2) Check origin health
Write-Section '2) Check Origin (local server)'
$originUp = Test-Port -host $OriginHost -port $OriginPort
if ($originUp) {
    Write-Host "✅ Origin is listening on $OriginHost`:$OriginPort" -ForegroundColor Green
} else {
    Write-Host "❌ Origin is NOT listening on $OriginHost`:$OriginPort" -ForegroundColor Red
    Write-Host '   This will cause Cloudflare 522 (timeout).' -ForegroundColor Yellow

    if ($StartOrigin) {
        $workDir = Split-Path -Parent $PSCommandPath
        Write-Host "➡️  Starting origin in a new window: $workDir" -ForegroundColor Cyan
        Start-OriginWindow -workDir $workDir
        Start-Sleep -Seconds 2
        $originUp = Test-Port -host $OriginHost -port $OriginPort
        if ($originUp) {
            Write-Host "✅ Origin is now listening on $OriginHost`:$OriginPort" -ForegroundColor Green
        } else {
            Write-Host "⚠️  Origin still not reachable on $OriginHost`:$OriginPort" -ForegroundColor Yellow
        }
    } else {
        Write-Host "➡️  Run with -StartOrigin to auto start node server" -ForegroundColor Cyan
    }
}

try {
    Write-Host "HTTP GET http://$OriginHost`:$OriginPort/" -ForegroundColor White
    $code = (Invoke-WebRequest -UseBasicParsing -Uri "http://$OriginHost`:$OriginPort/" -TimeoutSec 5).StatusCode
    Write-Host "✅ HTTP status: $code" -ForegroundColor Green
} catch {
    Write-Host "⚠️  HTTP GET failed: $($_.Exception.Message)" -ForegroundColor Yellow
}

# 3) Check cloudflared
Write-Section '3) Check cloudflared (Tunnel client)'
$cloudflaredPath = Resolve-CloudflaredPath
if (-not $cloudflaredPath) {
    Write-Host '❌ cloudflared not found in PATH.' -ForegroundColor Red
    Write-Host '   Install (Admin PowerShell): winget install --id Cloudflare.cloudflared' -ForegroundColor Yellow
    exit 1
}
Write-Host "✅ cloudflared: $cloudflaredPath" -ForegroundColor Green
& $cloudflaredPath --version

# 4) Check config.yml
Write-Section '4) Check config.yml'
$configPath = Join-Path $env:USERPROFILE '.cloudflared\config.yml'
if (-not (Test-Path $configPath)) {
    Write-Host "❌ Not found: $configPath" -ForegroundColor Red
    Write-Host '   Copy one of these examples then edit tunnel/credentials:' -ForegroundColor Yellow
    Write-Host "   - $PSScriptRoot\config.http3000.example.yml" -ForegroundColor White
    Write-Host "   - $PSScriptRoot\config.https8443.example.yml" -ForegroundColor White
} else {
    Write-Host "✅ Found: $configPath" -ForegroundColor Green
    $cfg = Get-Content -Raw -Path $configPath

    if ($cfg -notmatch [regex]::Escape($Hostname)) {
        Write-Host "⚠️  config.yml may not include hostname: $Hostname" -ForegroundColor Yellow
    }
    if ($cfg -match "service:\s*http://localhost:$OriginPort") {
        Write-Host "⚠️  config.yml uses localhost; recommend 127.0.0.1 to avoid IPv6 ::1 issues" -ForegroundColor Yellow
    }
    if ($cfg -match "service:\s*http://$OriginHost`:$OriginPort") {
        Write-Host "✅ config.yml origin matches: http://$OriginHost`:$OriginPort" -ForegroundColor Green
    } else {
        Write-Host "⚠️  config.yml origin may not match: http://$OriginHost`:$OriginPort" -ForegroundColor Yellow
    }
}

# 5) DNS quick check
Write-Section '5) DNS check'
Write-Host 'Note: If the DNS record is Proxied in Cloudflare, public DNS often will NOT return a visible CNAME.' -ForegroundColor DarkGray
try {
    $a = Resolve-DnsName -Name $Hostname -Type A -ErrorAction Stop
    $aaaa = Resolve-DnsName -Name $Hostname -Type AAAA -ErrorAction SilentlyContinue
    Write-Host "✅ DNS resolves: $Hostname" -ForegroundColor Green
    ($a | Select-Object -First 2) | ForEach-Object { Write-Host "  A    $($_.IPAddress)" -ForegroundColor White }
    if ($aaaa) {
        ($aaaa | Select-Object -First 2) | ForEach-Object { Write-Host "  AAAA $($_.IPAddress)" -ForegroundColor White }
    }
} catch {
    Write-Host "⚠️  DNS lookup failed: $($_.Exception.Message)" -ForegroundColor Yellow
    Write-Host '   Check Cloudflare DNS has a proxied record for this hostname.' -ForegroundColor Yellow
}

# 6) Start tunnel (optional)
Write-Section '6) Start Tunnel'
if ($StartTunnel) {
    Write-Host "➡️  Starting cloudflared tunnel run $TunnelName in a new window" -ForegroundColor Cyan
    Start-TunnelWindow -tunnelName $TunnelName
} else {
    Write-Host "Run with -StartTunnel to start: cloudflared tunnel run $TunnelName" -ForegroundColor Cyan
}

# 7) External test (optional)
Write-Section '7) External test'
if ($TestExternal) {
    try {
        $url = "https://$Hostname/"
        Write-Host "GET $url" -ForegroundColor White
        $resp = Invoke-WebRequest -UseBasicParsing -Uri $url -TimeoutSec 10
        Write-Host "✅ External HTTP status: $($resp.StatusCode)" -ForegroundColor Green
    } catch {
        Write-Host "❌ External request failed: $($_.Exception.Message)" -ForegroundColor Red
        Write-Host '   If this is 522, origin or tunnel is not reachable.' -ForegroundColor Yellow
    }
} else {
    Write-Host 'Run with -TestExternal to test https://www.vibelo.live/' -ForegroundColor Cyan
}

Write-Host ''
Write-Host 'Done.' -ForegroundColor Green
