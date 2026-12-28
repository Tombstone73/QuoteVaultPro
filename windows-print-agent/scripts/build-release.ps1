[CmdletBinding()]
param([switch]$SkipRestore)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent (Split-Path -Parent $PSCommandPath)
$project = Join-Path $projectRoot 'PrintersHero.PrintAgent.csproj'
$releaseRoot = Join-Path $projectRoot 'release'
$buildRoot = Join-Path $releaseRoot ('build-' + [Guid]::NewGuid().ToString('N'))
$packageRoot = Join-Path $buildRoot 'PrintersHero-Traveler-Print-Agent'
$zipPath = Join-Path $releaseRoot 'PrintersHero-Traveler-Print-Agent-win-x64.zip'
$publish = @('publish', $project, '-p:PublishProfile=Shop-win-x64', '-o', $packageRoot)
if ($SkipRestore) { $publish += '--no-restore' }
dotnet @publish
if ($LASTEXITCODE -ne 0) { throw 'Print Agent publish failed.' }
foreach ($file in @('PrintersHero.PrintAgent.exe', 'PrintersHero.PrintAgent.dll', 'WebView2Loader.dll', 'setup-agent.cmd', 'setup-agent.ps1', 'scripts\start-agent.ps1', 'scripts\manage-agent-task.ps1', 'README.txt')) {
  if (-not (Test-Path -LiteralPath (Join-Path $packageRoot $file) -PathType Leaf)) { throw "The release package is missing $file." }
}
$stagedZip = Join-Path $buildRoot 'PrintersHero-Traveler-Print-Agent-win-x64.zip'
Compress-Archive -LiteralPath $packageRoot -DestinationPath $stagedZip
Move-Item -LiteralPath $stagedZip -Destination $zipPath -Force
Write-Host "Created $zipPath"
Get-FileHash -LiteralPath $zipPath -Algorithm SHA256
