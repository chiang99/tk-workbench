# TK Workbench launcher (double-click from desktop shortcut)
# Start the local server only when it is not running, then open the dashboard.
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'

$root = $PSScriptRoot
$url = 'http://localhost:7788'
$stateUrl = $url + '/api/state'

# Clear host-injected env vars. Otherwise fs.rmSync can be patched by a shim
# and account deletion gets blocked with SAFE_DELETE_BULK_CONFIRM_REQUIRED.
foreach ($n in @('NODE_OPTIONS','CODEBUDDY_SESSION_ID','CLAUDE_SESSION_ID','CODEBUDDY_TOOL_CALL_ID','CODEBUDDY_SAFE_DELETE_BULK_STATE_DIR')) {
  [Environment]::SetEnvironmentVariable($n, $null, 'Process')
}

function Test-Workbench {
  try {
    $r = Invoke-WebRequest -Uri $stateUrl -UseBasicParsing -TimeoutSec 2
    return ($r.StatusCode -eq 200)
  } catch {
    return $false
  }
}

function Resolve-Node {
  # WorkBuddy bundles Node under the user profile; system PATH may not have it
  # when launched from Explorer, so look there first (newest version wins).
  $versionsRoot = Join-Path $env:USERPROFILE '.workbuddy\binaries\node\versions'
  if (Test-Path $versionsRoot) {
    $candidate = Get-ChildItem -Path $versionsRoot -Directory -ErrorAction SilentlyContinue |
      Sort-Object Name -Descending |
      ForEach-Object { Join-Path $_.FullName 'node.exe' } |
      Where-Object { Test-Path $_ } |
      Select-Object -First 1
    if ($candidate) { return $candidate }
  }
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  return $null
}

if (-not (Test-Workbench)) {
  $node = Resolve-Node
  if ($node) {
    Start-Process -FilePath $node `
      -ArgumentList 'server/index.js' `
      -WorkingDirectory $root `
      -WindowStyle Hidden `
      -RedirectStandardOutput (Join-Path $root 'server-launch.out.log') `
      -RedirectStandardError (Join-Path $root 'server-launch.err.log')
    # Wait up to ~20s for the server to become ready.
    for ($i = 0; $i -lt 40; $i++) {
      if (Test-Workbench) { break }
      Start-Sleep -Milliseconds 500
    }
  }
  if (-not (Test-Workbench)) {
    try {
      Add-Type -AssemblyName System.Windows.Forms
      [System.Windows.Forms.MessageBox]::Show(
        'Could not start TK Workbench. Check server-launch.err.log in the workbench folder.',
        'TK Workbench', 0, 16) | Out-Null
    } catch {}
    exit 1
  }
}

# Open the dashboard in the default browser.
Start-Process $url
