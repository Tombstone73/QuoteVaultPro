[CmdletBinding()]
param(
  [switch]$Check,
  [switch]$Uninstall,
  [switch]$RemoveConfiguration,
  [switch]$DefinitionOnly,
  [string]$ApiBaseUrl = 'https://api.printershero.com',
  [string]$AgentToken,
  [string]$TravelerPrinter,
  [switch]$NonInteractive,
  [switch]$ElevatedChild
)

$ErrorActionPreference = 'Stop'
$script:WebView2AppId = '{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
$script:WebView2DownloadUrl = 'https://developer.microsoft.com/microsoft-edge/webview2/'
$script:PackageRoot = Split-Path -Parent $PSCommandPath
$script:AgentPath = Join-Path $script:PackageRoot 'PrintersHero.PrintAgent.exe'
$script:TaskScript = Join-Path $script:PackageRoot 'scripts\manage-agent-task.ps1'

if (-not $PSBoundParameters.ContainsKey('ApiBaseUrl')) {
  $savedApiBaseUrl = [Environment]::GetEnvironmentVariable('PRINTERSHERO_API_BASE_URL', 'User')
  if (-not [string]::IsNullOrWhiteSpace($savedApiBaseUrl)) { $ApiBaseUrl = $savedApiBaseUrl }
}

trap {
  if ($ElevatedChild) {
    Write-Host ''
    Write-Host ("Error: {0}" -f $_.Exception.Message) -ForegroundColor Red
    Write-Host 'Setup did not complete. Review the error above before closing this Administrator setup window.' -ForegroundColor Red
    [void](Read-Host 'Press Enter to close')
  }
  exit 1
}

function Get-WebView2RuntimeVersion {
  $keys = @(
    "HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\$script:WebView2AppId",
    "HKLM:\SOFTWARE\Microsoft\EdgeUpdate\Clients\$script:WebView2AppId",
    "HKCU:\Software\Microsoft\EdgeUpdate\Clients\$script:WebView2AppId"
  )
  foreach ($key in $keys) {
    try {
      $version = (Get-ItemProperty -LiteralPath $key -Name 'pv' -ErrorAction Stop).pv
      if ($version -and $version -ne '0.0.0.0') { return [string]$version }
    } catch { }
  }
  return $null
}

function Get-InstalledTravelerPrinters {
  @(Get-CimInstance -ClassName Win32_Printer -ErrorAction Stop |
    ForEach-Object { [string]$_.Name } |
    Where-Object { -not [string]::IsNullOrWhiteSpace($_) } |
    Sort-Object -Unique)
}

function Invoke-AgentApi([string]$BaseUrl, [string]$Token, [string]$Path, [hashtable]$Body = @{}) {
  $request = [System.Net.HttpWebRequest][System.Net.WebRequest]::Create(("{0}{1}" -f $BaseUrl.TrimEnd('/'), $Path))
  $request.Timeout = 30000
  $request.ReadWriteTimeout = 30000
  $request.Method = 'POST'
  $request.ContentType = 'application/json; charset=utf-8'
  $request.Accept = 'application/json'
  $request.Headers['Authorization'] = "Bearer $Token"
  $payload = $Body | ConvertTo-Json -Compress
  $payloadBytes = [System.Text.Encoding]::UTF8.GetBytes($payload)
  $request.ContentLength = $payloadBytes.Length
  $requestStream = $null
  $response = $null
  try {
    $requestStream = $request.GetRequestStream()
    $requestStream.Write($payloadBytes, 0, $payloadBytes.Length)
    $requestStream.Flush()
    try {
      $response = [System.Net.HttpWebResponse]$request.GetResponse()
    } catch [System.Net.WebException] {
      if ($_.Exception.Response) {
        $response = [System.Net.HttpWebResponse]$_.Exception.Response
      } else {
        throw
      }
    }
    $reader = New-Object System.IO.StreamReader($response.GetResponseStream())
    try { $responseBody = $reader.ReadToEnd() } finally { $reader.Dispose() }
    [pscustomobject]@{ StatusCode = [int]$response.StatusCode; ReasonPhrase = [string]$response.ReasonPhrase; Body = $responseBody }
  } finally {
    if ($response) { $response.Dispose() }
    if ($requestStream) { $requestStream.Dispose() }
  }
}

function Test-SuccessStatus([object]$Response) {
  return $null -ne $Response -and $Response.StatusCode -ge 200 -and $Response.StatusCode -lt 300
}

function Write-Check([string]$Label, [bool]$Ok, [string]$Detail = '') {
  $marker = if ($Ok) { '[OK]' } else { '[FAIL]' }
  $suffix = if ($Detail) { ": $Detail" } else { '' }
  Write-Host "$marker $Label$suffix"
  return $Ok
}

function Test-IsAdministrator {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = [Security.Principal.WindowsPrincipal]::new($identity)
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Restart-ElevatedSetup {
  if (Test-IsAdministrator) { return }
  if ($NonInteractive) { throw 'Setup requires administrator approval to install or remove the Windows startup task.' }

  $arguments = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"{0}"' -f $PSCommandPath), '-ApiBaseUrl', ('"{0}"' -f $ApiBaseUrl), '-ElevatedChild')
  if ($Uninstall) { $arguments += '-Uninstall' }
  if ($RemoveConfiguration) { $arguments += '-RemoveConfiguration' }
  if ($TravelerPrinter) { $arguments += @('-TravelerPrinter', ('"{0}"' -f $TravelerPrinter)) }

  try {
    $process = Start-Process -FilePath 'powershell.exe' -Verb RunAs -ArgumentList $arguments -Wait -PassThru
  } catch {
    throw 'Administrator approval is required to install or remove the Windows startup task.'
  }
  exit $process.ExitCode
}

function Test-TaskInstalled {
  $null = & schtasks.exe /Query /TN 'PrintersHero Traveler Print Agent' /FO LIST 2>&1
  return $LASTEXITCODE -eq 0
}

function Test-AgentRunning {
  return $null -ne (Get-Process -Name 'PrintersHero.PrintAgent' -ErrorAction SilentlyContinue | Select-Object -First 1)
}

function Get-PackagedAgentVersion([string]$Path = $script:AgentPath) {
  $version = [Diagnostics.FileVersionInfo]::GetVersionInfo($Path).ProductVersion
  if ($version -notmatch '\A[0-9]+\.[0-9]+\.[0-9]+\z') {
    throw 'The Print Agent executable does not contain a valid release version. Extract the complete package again.'
  }
  return $version
}

function Get-ServerAgentVersion([string]$BaseUrl, [string]$Token) {
  $heartbeat = Invoke-AgentApi $BaseUrl $Token '/api/local-bridge/heartbeat' @{ name = $env:COMPUTERNAME }
  if (-not (Test-SuccessStatus $heartbeat)) { throw 'PrintersHero returned an unsuccessful diagnostic status.' }
  $data = ($heartbeat.Body | ConvertFrom-Json -ErrorAction Stop).data
  return [string]$data.agentVersion
}

function Invoke-AgentCheck {
  $ok = $true
  $webViewVersion = Get-WebView2RuntimeVersion
  $ok = (Write-Check 'WebView2 Runtime' ($null -ne $webViewVersion) $webViewVersion) -and $ok
  $ok = (Write-Check 'Agent executable' (Test-Path -LiteralPath $script:AgentPath -PathType Leaf) $script:AgentPath) -and $ok
  $configuredPrinter = [Environment]::GetEnvironmentVariable('PRINTERSHERO_TRAVELER_PRINTER', 'User')
  $printers = Get-InstalledTravelerPrinters
  $printerFound = $configuredPrinter -and ($printers -contains $configuredPrinter)
  $ok = (Write-Check 'Initial Traveler printer queue' $printerFound $(if ($configuredPrinter) { $configuredPrinter } else { 'not configured' })) -and $ok
  $baseUrl = [Environment]::GetEnvironmentVariable('PRINTERSHERO_API_BASE_URL', 'User')
  $token = [Environment]::GetEnvironmentVariable('PRINTERSHERO_AGENT_TOKEN', 'User')
  $supabaseUrl = [Environment]::GetEnvironmentVariable('PRINTERSHERO_SUPABASE_URL', 'User')
  $supabaseKey = [Environment]::GetEnvironmentVariable('PRINTERSHERO_SUPABASE_PUBLISHABLE_KEY', 'User')
  $configurationPresent = -not [string]::IsNullOrWhiteSpace($baseUrl) -and -not [string]::IsNullOrWhiteSpace($token) -and -not [string]::IsNullOrWhiteSpace($supabaseUrl) -and -not [string]::IsNullOrWhiteSpace($supabaseKey)
  $ok = (Write-Check 'PrintersHero realtime configuration' $configurationPresent $(if ($supabaseUrl) { $supabaseUrl } else { 'not configured' })) -and $ok
  $taskInstalled = Test-TaskInstalled
  $ok = (Write-Check 'Startup task installed' $taskInstalled) -and $ok
  $running = Test-AgentRunning
  $ok = (Write-Check 'Agent running' $running) -and $ok
  if ($configurationPresent) {
    try {
      $null = Get-ServerAgentVersion $baseUrl $token
      $ok = (Write-Check 'PrintersHero authenticated diagnostic successful' $true) -and $ok
    } catch {
      $ok = (Write-Check 'PrintersHero authenticated diagnostic successful' $false 'Could not authenticate or reach PrintersHero') -and $ok
    }
  } else {
    $ok = (Write-Check 'PrintersHero authenticated diagnostic successful' $false 'configuration missing') -and $ok
  }
  return $ok
}

function Select-TravelerPrinter([string]$RequestedPrinter) {
  $printers = Get-InstalledTravelerPrinters
  if ($printers.Count -eq 0) { throw 'No Windows printers were found. Install the required Windows printer driver, then run setup again.' }
  if ($RequestedPrinter) {
    if ($printers -notcontains $RequestedPrinter) { throw "The selected initial Traveler printer queue was not found: $RequestedPrinter" }
    return $RequestedPrinter
  }
  for ($index = 0; $index -lt $printers.Count; $index++) { Write-Host ("{0}. {1}" -f ($index + 1), $printers[$index]) }
  do {
    $selection = Read-Host 'Select the initial Traveler printer queue (additional queues are mapped in PrintersHero)'
    $number = 0
  } until ([int]::TryParse($selection, [ref]$number) -and $number -ge 1 -and $number -le $printers.Count)
  return $printers[$number - 1]
}

function Remove-AgentConfiguration {
  foreach ($name in @('PRINTERSHERO_API_BASE_URL', 'PRINTERSHERO_AGENT_TOKEN', 'PRINTERSHERO_TRAVELER_PRINTER', 'PRINTERSHERO_SUPABASE_URL', 'PRINTERSHERO_SUPABASE_PUBLISHABLE_KEY', 'PRINTERSHERO_AGENT_PATH')) {
    [Environment]::SetEnvironmentVariable($name, $null, 'User')
    Remove-Item "Env:$name" -ErrorAction SilentlyContinue
  }
}

if ($DefinitionOnly) { return }

if (-not $Check) { Restart-ElevatedSetup }

if ($Uninstall) {
  & $script:TaskScript -Action stop
  & $script:TaskScript -Action uninstall
  $shouldRemove = $RemoveConfiguration
  if (-not $shouldRemove -and -not $NonInteractive) { $shouldRemove = (Read-Host 'Remove saved local PrintersHero configuration too? [Y/N]') -match '^[Yy]$' }
  if ($shouldRemove) { Remove-AgentConfiguration; Write-Host 'Local PrintersHero configuration removed.' }
  Write-Host 'PrintersHero Print Agent uninstalled. Server pairing credentials were not revoked.'
  exit 0
}

if ($Check) { if (-not (Invoke-AgentCheck)) { exit 1 }; exit 0 }

if (-not (Test-Path -LiteralPath $script:AgentPath -PathType Leaf)) { throw "Agent executable not found at $script:AgentPath. Extract the complete package before running setup." }
if (-not (Test-Path -LiteralPath $script:TaskScript -PathType Leaf)) { throw 'The task-management script is missing from this package.' }

$script:SetupVersion = Get-PackagedAgentVersion
$webViewVersion = Get-WebView2RuntimeVersion
Write-Host "PrintersHero Print Agent Setup $script:SetupVersion"
Write-Host 'Installation and connection may take several minutes. Do not close this window.' -ForegroundColor Yellow
Write-Host '[1/5] Checking prerequisites and selecting a Windows printer...'
if ($webViewVersion) {
  Write-Host "Microsoft WebView2 Runtime: Installed ($webViewVersion)"
} else {
  Write-Host 'Microsoft Edge WebView2 Runtime is required to print Travelers.'
  if ($NonInteractive) { throw 'WebView2 Runtime is required before unattended setup can continue.' }
  if ((Read-Host "Open Microsoft's WebView2 installer page now? [Y/N]") -match '^[Yy]$') {
    Start-Process $script:WebView2DownloadUrl
  }
  throw 'Install Microsoft Edge WebView2 Runtime, then run setup-agent.ps1 again.'
}

if (-not $TravelerPrinter) {
  $savedTravelerPrinter = [Environment]::GetEnvironmentVariable('PRINTERSHERO_TRAVELER_PRINTER', 'User')
  if (-not [string]::IsNullOrWhiteSpace($savedTravelerPrinter)) { $TravelerPrinter = $savedTravelerPrinter }
}
$selectedPrinter = Select-TravelerPrinter $TravelerPrinter
if (-not $AgentToken) {
  $savedAgentToken = [Environment]::GetEnvironmentVariable('PRINTERSHERO_AGENT_TOKEN', 'User')
  if (-not [string]::IsNullOrWhiteSpace($savedAgentToken) -and -not $NonInteractive) {
    $useSavedToken = Read-Host 'Use the saved PrintersHero pairing token for this retry? [Y/n]'
    if ([string]::IsNullOrWhiteSpace($useSavedToken) -or $useSavedToken -match '^[Yy]') { $AgentToken = $savedAgentToken }
  } elseif (-not [string]::IsNullOrWhiteSpace($savedAgentToken) -and $NonInteractive) {
    $AgentToken = $savedAgentToken
  }
}
if (-not $AgentToken) {
  if ($NonInteractive) { throw 'AgentToken is required for unattended setup.' }
  Write-Host 'Copy the PrintersHero pairing token, then return to this setup window.'
  [void](Read-Host 'Press Enter to read the pairing token from the clipboard')
  try {
    $AgentToken = Get-Clipboard -Raw -ErrorAction Stop
  } catch {
    throw 'The Windows clipboard could not be read. Use Copy token in PrintersHero, then run setup again.'
  }
}
$AgentToken = [regex]::Replace($AgentToken, '[^A-Za-z0-9_-]', '')
if ([string]::IsNullOrWhiteSpace($AgentToken)) { throw 'A PrintersHero pairing token is required.' }
if ($AgentToken -notmatch '^[A-Za-z0-9_-]{43}$') { throw 'The pairing token format is invalid. Create a new token in PrintersHero, use Copy token, then rerun setup.' }
if (-not ([Uri]$ApiBaseUrl).IsAbsoluteUri -or ([Uri]$ApiBaseUrl).Scheme -ne 'https') { throw 'PrintersHero API URL must be an HTTPS absolute URL.' }
$ApiBaseUrl = $ApiBaseUrl.TrimEnd('/')

try {
  Write-Host '[2/5] Verifying pairing with PrintersHero (up to 30 seconds)...'
  $configuration = Invoke-AgentApi $ApiBaseUrl $AgentToken '/api/local-bridge/direct-print/configuration' @{ travelerPrinterName = $selectedPrinter }
  if ($configuration.StatusCode -eq 401) { throw 'The pairing token is invalid or revoked. Create a new Local Bridge token in PrintersHero, copy it, then run setup again.' }
  if (-not (Test-SuccessStatus $configuration)) { throw ("PrintersHero returned HTTP {0} ({1}) while configuring the selected printer through {2}." -f $configuration.StatusCode, $configuration.ReasonPhrase, $ApiBaseUrl) }
  $configurationData = ($configuration.Body | ConvertFrom-Json -ErrorAction Stop).data
  $supabaseUrl = [string]$configurationData.realtime.url
  $supabasePublishableKey = [string]$configurationData.realtime.publishableKey
  if ([string]::IsNullOrWhiteSpace($supabaseUrl) -or [string]::IsNullOrWhiteSpace($supabasePublishableKey)) { throw 'PrintersHero did not return the required non-secret realtime configuration.' }
} catch {
  throw $_
}

Write-Host '[3/5] Saving this workstation configuration...'
foreach ($pair in @{ PRINTERSHERO_API_BASE_URL = $ApiBaseUrl; PRINTERSHERO_AGENT_TOKEN = $AgentToken; PRINTERSHERO_TRAVELER_PRINTER = $selectedPrinter; PRINTERSHERO_SUPABASE_URL = $supabaseUrl; PRINTERSHERO_SUPABASE_PUBLISHABLE_KEY = $supabasePublishableKey; PRINTERSHERO_AGENT_PATH = $script:AgentPath }.GetEnumerator()) {
  [Environment]::SetEnvironmentVariable($pair.Key, $pair.Value, 'User')
  Set-Item "Env:$($pair.Key)" $pair.Value
}

$AgentToken = $null

Write-Host '[4/5] Updating the startup task and starting the agent...'
& $script:TaskScript -Action stop
& $script:TaskScript -Action install -AgentPath $script:AgentPath
& $script:TaskScript -Action start
Start-Sleep -Seconds 2
Write-Host ''
Write-Host 'PrintersHero Print Agent'
if (-not (Invoke-AgentCheck)) { throw 'Installation checks did not all pass. Review the failed items above.' }

Write-Host '[5/5] Waiting for the server to confirm the running version...'
$serverAgentVersion = $null
for ($attempt = 1; $attempt -le 5; $attempt++) {
  Write-Host ("Connection confirmation attempt {0}/5 (up to 30 seconds)..." -f $attempt)
  try {
    $serverAgentVersion = Get-ServerAgentVersion $ApiBaseUrl $env:PRINTERSHERO_AGENT_TOKEN
    if ($serverAgentVersion -eq $script:SetupVersion) { break }
  } catch { }
  Start-Sleep -Seconds 2
}

Write-Host ''
Write-Host 'PrintersHero Print Agent installed successfully.' -ForegroundColor Green
Write-Host ("Version: {0}" -f $script:SetupVersion)
Write-Host ("Machine: {0}" -f $env:COMPUTERNAME)
Write-Host ("Printer: {0}" -f $selectedPrinter)
Write-Host ("Startup task: {0}" -f $(if (Test-TaskInstalled) { 'Installed' } else { 'Not installed' }))
Write-Host ("Agent process: {0}" -f $(if (Test-AgentRunning) { 'Running' } else { 'Not running' }))
if ($serverAgentVersion -eq $script:SetupVersion) {
  Write-Host 'PrintersHero connection: Connected'
  Write-Host ("Server recognizes agent version: {0}" -f $serverAgentVersion)
} else {
  Write-Host 'PrintersHero connection: Version not yet confirmed' -ForegroundColor Yellow
  Write-Host 'Agent installed, but PrintersHero has not yet confirmed the running agent version.' -ForegroundColor Yellow
}

if (-not $NonInteractive) { [void](Read-Host 'Press Enter to close') }
