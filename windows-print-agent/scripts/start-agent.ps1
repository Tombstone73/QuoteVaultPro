[CmdletBinding()]
param([switch]$Background)
$ErrorActionPreference = 'Stop'
$root = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'PrintersHero\PrintAgent'
$log = Join-Path (Split-Path -Parent $root) 'print-agent-launcher.log'
$agentPath = [Environment]::GetEnvironmentVariable('PRINTERSHERO_AGENT_PATH', 'User')
if ($Background) { $agentPath = Join-Path (Split-Path -Parent $PSScriptRoot) 'PrintersHero.PrintAgent.exe' }
try {
  if (-not $agentPath -or -not $agentPath.StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase) -or
      -not (Test-Path -LiteralPath $agentPath -PathType Leaf)) {
    throw 'The installed Print Agent is unavailable. Open Print Agent setup to repair the installation.'
  }
  $start = @{ FilePath = $agentPath; WorkingDirectory = (Split-Path -Parent $agentPath); WindowStyle = 'Hidden'; PassThru = $true; Wait = $true }
  if ($Background) { $start.ArgumentList = '--background' }
  $process = Start-Process @start
  if ($process.ExitCode -ne 0) { throw "The Print Agent stopped unexpectedly (exit $($process.ExitCode))." }
  exit 0
} catch {
  New-Item -ItemType Directory -Path (Split-Path -Parent $log) -Force | Out-Null
  Add-Content -LiteralPath $log -Value ("{0:O} Launcher failed ({1})." -f [DateTimeOffset]::UtcNow, $_.Exception.GetType().Name)
  throw
}
