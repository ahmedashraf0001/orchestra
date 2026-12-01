# Install orchestra into the local Claude Code config. Extra args pass through to bin/install.mjs.
# Does not Set-Location: relative --claude-dir / --data-dir resolve against the caller's cwd.
$ErrorActionPreference = 'Stop'
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Error 'node not found. Install Node 20 or newer: https://nodejs.org'
    exit 1
}
& node (Join-Path $PSScriptRoot 'bin/install.mjs') install @args
exit $LASTEXITCODE
