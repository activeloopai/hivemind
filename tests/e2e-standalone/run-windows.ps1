# One E2E run on a Windows machine with no Node on PATH: the one-line
# installer, Claude Code, capture, recall, uninstall. Same inputs as the POSIX
# runner, from the directory in $args[0]: release\, mp\, hivemind.ps1, harness\.
param([string] $In, [string] $Mode = 'fresh')
$ErrorActionPreference = 'Stop'

# The runner has Node; the user this test stands for does not.
$env:PATH = ($env:PATH -split ';' | Where-Object { $_ -and -not (Test-Path (Join-Path $_ 'node.exe')) }) -join ';'
if (Get-Command node -ErrorAction SilentlyContinue) { throw 'fixture broken: node is still on PATH' }

if (-not (Get-Command claude -ErrorAction SilentlyContinue)) {
    $t0 = Get-Date
    # In a child process: an `exit` inside the vendor installer must not end this script.
    & powershell -NoProfile -ExecutionPolicy Bypass -Command 'irm https://claude.ai/install.ps1 | iex' | Out-Null
    $env:PATH = "$HOME\.local\bin;$env:PATH"
    Write-Host "claude code installed in $([int]((Get-Date) - $t0).TotalSeconds)s: $(claude --version)"
}
& claude plugin marketplace add (Join-Path $In 'mp') | Out-Null

# The installer reads $BASE/latest/download/<asset>; serve the local assets that way.
$serve = Join-Path $env:TEMP ("hm-serve-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path (Join-Path $serve 'latest') | Out-Null
Copy-Item -Recurse (Join-Path $In 'release') (Join-Path $serve 'latest\download')
$server = Start-Process -PassThru -WindowStyle Hidden python -ArgumentList @('-m', 'http.server', '8765', '--bind', '127.0.0.1', '--directory', $serve)
try {
    Start-Sleep -Seconds 2
    $env:HIVEMIND_DOWNLOAD_BASE = 'http://127.0.0.1:8765'
    $env:HIVEMIND_TOKEN = $env:E2E_TOKEN
    $env:HIVEMIND_WORKSPACE_ID = $env:E2E_WORKSPACE
    $env:HIVEMIND_NO_TELEMETRY = '1'
    $t0 = Get-Date
    & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $In 'hivemind.ps1')
    if ($LASTEXITCODE -ne 0) { throw "installer exited $LASTEXITCODE" }
    Write-Host "INSTALL_SECONDS=$([int]((Get-Date) - $t0).TotalSeconds)"
} finally {
    Remove-Item Env:\HIVEMIND_TOKEN -ErrorAction SilentlyContinue
    if ($server) { Stop-Process -Id $server.Id -Force -ErrorAction SilentlyContinue }
    Remove-Item -Recurse -Force -LiteralPath $serve -ErrorAction SilentlyContinue
}

$env:E2E_CLAUDE = (Get-Command claude).Source
$env:E2E_UNINSTALL = '1'
$env:E2E_OUT = Join-Path $In "result-$Mode.json"
& "$HOME\.hivemind\bin\hivemind.exe" (Join-Path $In 'harness\e2e.mjs')
exit $LASTEXITCODE
