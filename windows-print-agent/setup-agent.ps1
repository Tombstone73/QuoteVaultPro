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
  [switch]$DesktopShortcut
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

function Invoke-AgentCheck {
  $installed = [Environment]::GetEnvironmentVariable('PRINTERSHERO_AGENT_PATH', 'User')
  Write-Check 'WebView2 Runtime' ($null -ne (Get-WebView2RuntimeVersion)) | Out-Null
  Write-Check 'Installed executable' ([bool]($installed -and (Test-Path -LiteralPath $installed -PathType Leaf))) | Out-Null
  Write-Check 'Agent running' (Test-AgentRunning) | Out-Null
  & $script:TaskScript -Action status
}

function Install-AgentFiles {
  $root = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'PrintersHero\PrintAgent'
  $version = Get-PackagedAgentVersion
  $hash = (Get-FileHash -LiteralPath (Join-Path $script:PackageRoot 'PrintersHero.PrintAgent.dll')).Hash.Substring(0,16)
  $release = Join-Path $root "$version-$hash"
  $exe = Join-Path $release 'PrintersHero.PrintAgent.exe'
  if ((Test-Path -LiteralPath (Join-Path $release '.installation-complete')) -and (Test-Path -LiteralPath $exe)) { return $exe }
  New-Item -ItemType Directory -Path $release -Force | Out-Null
  # A version directory is staged before any task or shortcut points at it.
  # The previous binary can remain open without being replaced.
  Get-ChildItem -LiteralPath $script:PackageRoot | ForEach-Object {
    Copy-Item -LiteralPath $_.FullName -Destination $release -Recurse -Force
  }
  New-Item -ItemType File -Path (Join-Path $release '.installation-complete') -Force | Out-Null
  return $exe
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

if (-not $Check -and (Test-IsAdministrator)) {
  throw 'Run setup normally in the Windows account that prints. Close the Administrator window and reopen setup-agent.cmd from File Explorer.'
}

if ($Uninstall) {
  & $script:TaskScript -Action uninstall
  $shouldRemove = $RemoveConfiguration
  if (-not $shouldRemove -and -not $NonInteractive) { $shouldRemove = (Read-Host 'Remove saved local PrintersHero configuration too? [Y/N]') -match '^[Yy]$' }
  if ($shouldRemove) { Remove-AgentConfiguration; Write-Host 'Local PrintersHero configuration removed.' }
  Write-Host 'PrintersHero Print Agent uninstalled. Server pairing credentials were not revoked.'
  exit 0
}

if ($Check) { Invoke-AgentCheck; exit 0 }

if (-not (Test-Path -LiteralPath $script:AgentPath -PathType Leaf)) { throw "Agent executable not found at $script:AgentPath. Extract the complete package before running setup." }
if (-not (Test-Path -LiteralPath $script:TaskScript -PathType Leaf)) { throw 'The task-management script is missing from this package.' }

$script:SetupVersion = Get-PackagedAgentVersion
$webViewVersion = Get-WebView2RuntimeVersion
Write-Host "PrintersHero Print Agent Setup $script:SetupVersion"
Write-Host 'Installation and connection may take several minutes. Do not close this window.' -ForegroundColor Yellow
Write-Host 'Checking prerequisites…'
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

$settings = @('PRINTERSHERO_API_BASE_URL','PRINTERSHERO_AGENT_TOKEN','PRINTERSHERO_TRAVELER_PRINTER','PRINTERSHERO_SUPABASE_URL','PRINTERSHERO_SUPABASE_PUBLISHABLE_KEY')
$complete = @($settings | Where-Object { [string]::IsNullOrWhiteSpace([Environment]::GetEnvironmentVariable($_, 'User')) }).Count -eq 0
if ($complete -and -not ($PSBoundParameters.ContainsKey('AgentToken') -or $PSBoundParameters.ContainsKey('TravelerPrinter') -or $PSBoundParameters.ContainsKey('ApiBaseUrl'))) {
  $installed = Install-AgentFiles
  & $script:TaskScript -Action install -AgentPath $installed -DesktopShortcut:$DesktopShortcut
  if (Test-AgentRunning) {
    Write-Host 'Upgrade staged. The current Print Agent can finish its work. The new version starts at the next Windows sign-in or after you exit and reopen the agent.'
  } else {
    & $script:TaskScript -Action start
  }
  Write-Host "PrintersHero Print Agent $script:SetupVersion installed. Open it from the Windows Start menu."
  exit 0
}
if (Test-AgentRunning) { throw 'Exit the running Print Agent after printing finishes before changing pairing or printer setup.' }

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
  Write-Host 'Verifying pairing with PrintersHero (up to 30 seconds)...'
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

Write-Host 'Saving this workstation configuration...'
foreach ($pair in @{ PRINTERSHERO_API_BASE_URL = $ApiBaseUrl; PRINTERSHERO_AGENT_TOKEN = $AgentToken; PRINTERSHERO_TRAVELER_PRINTER = $selectedPrinter; PRINTERSHERO_SUPABASE_URL = $supabaseUrl; PRINTERSHERO_SUPABASE_PUBLISHABLE_KEY = $supabasePublishableKey }.GetEnumerator()) {
  [Environment]::SetEnvironmentVariable($pair.Key, $pair.Value, 'User')
  Set-Item "Env:$($pair.Key)" $pair.Value
}

$AgentToken = $null

$installed = Install-AgentFiles
& $script:TaskScript -Action install -AgentPath $installed -DesktopShortcut:$DesktopShortcut
& $script:TaskScript -Action start
Write-Host "PrintersHero Print Agent $script:SetupVersion installed. Open PrintersHero Print Agent from Start to check the connection."
if (-not $NonInteractive) { [void](Read-Host 'Press Enter to close') }
