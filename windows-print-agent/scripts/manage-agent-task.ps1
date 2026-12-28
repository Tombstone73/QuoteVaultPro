[CmdletBinding()]
param(
  [ValidateSet('install', 'start', 'stop', 'restart', 'status', 'uninstall')]
  [string]$Action,
  [string]$AgentPath,
  [switch]$DesktopShortcut,
  [switch]$DefinitionOnly
)
$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$sid = $identity.User.Value
$taskName = "PrintersHero Print Agent ($sid)"
$legacyName = 'PrintersHero Traveler Print Agent'
$protocol = 'HKCU:\Software\Classes\printershero-print'
$installRoot = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'PrintersHero\PrintAgent'
$launcherLog = Join-Path (Split-Path -Parent $installRoot) 'print-agent-launcher.log'
$menuLink = Join-Path ([Environment]::GetFolderPath('Programs')) 'PrintersHero Print Agent.lnk'
$desktopLink = Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'PrintersHero Print Agent.lnk'

function Get-AgentProcess {
  $session = [Diagnostics.Process]::GetCurrentProcess().SessionId
  Get-Process -Name 'PrintersHero.PrintAgent' -ErrorAction SilentlyContinue | Where-Object SessionId -eq $session
}
function Get-ManagedTask($Name) {
  Get-ScheduledTask -TaskPath '\' -TaskName $Name -ErrorAction SilentlyContinue
}
function Remove-OwnLegacyTask {
  $task = Get-ManagedTask $legacyName
  if (-not $task) { return }
  if ($task.Principal.UserId -notin @($sid, $identity.Name, $env:USERNAME)) {
    throw 'The older startup entry belongs to another Windows account. Sign in to that account to remove it before upgrading.'
  }
  # Disable before removing startup registration. Leave any running legacy process alone.
  Disable-ScheduledTask -TaskName $legacyName -TaskPath '\' | Out-Null
  if ($task.State -ne 'Running') { Unregister-ScheduledTask -TaskName $legacyName -TaskPath '\' -Confirm:$false }
}
function Write-AgentShortcut($Path, $Executable) {
  $link = (New-Object -ComObject WScript.Shell).CreateShortcut($Path)
  $link.TargetPath = $Executable
  $link.WorkingDirectory = Split-Path -Parent $Executable
  $link.IconLocation = "$Executable,0"
  $link.Save()
}
function Request-AgentExit {
  $running = @(Get-AgentProcess)
  if (-not $running.Count) { return }
  $current = [Environment]::GetEnvironmentVariable('PRINTERSHERO_AGENT_PATH', 'User')
  if (-not $current -or -not $current.StartsWith($installRoot + '\', [StringComparison]::OrdinalIgnoreCase) -or
      -not (Test-Path -LiteralPath $current -PathType Leaf)) { throw 'Open the Print Agent on this computer and exit after printing finishes.' }
  & $current --exit-if-idle
  foreach ($process in $running) {
    if (-not $process.WaitForExit(30000)) {
      throw 'The Print Agent is busy or is an older version. Wait for printing to finish and exit it before continuing.'
    }
  }
}
function New-AgentStartupDefinition([string]$Executable, [string]$UserSid) {
  $directory = Split-Path -Parent $Executable
  $launcher = Join-Path $directory 'scripts\start-agent.ps1'
  $powerShell = Join-Path ([Environment]::SystemDirectory) 'WindowsPowerShell\v1.0\powershell.exe'
  $arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -Background' -f $launcher
  $actionDefinition = New-ScheduledTaskAction -Execute $powerShell -Argument $arguments -WorkingDirectory $directory
  $principal = New-ScheduledTaskPrincipal -UserId $UserSid -LogonType Interactive -RunLevel Limited
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $UserSid
  $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -StartWhenAvailable `
    -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
  New-ScheduledTask -Action $actionDefinition -Principal $principal -Trigger $trigger -Settings $settings
}
if ($DefinitionOnly) { return }
if (-not $Action) { throw 'A Print Agent management action is required.' }
try {
  New-Item -ItemType Directory -Path (Split-Path -Parent $launcherLog) -Force | Out-Null
  Add-Content -LiteralPath $launcherLog -Value ("{0:O} Installer control: {1}" -f [DateTimeOffset]::UtcNow, $Action)
  switch ($Action) {
    'install' {
      if (-not $AgentPath -or -not (Test-Path -LiteralPath $AgentPath -PathType Leaf)) { throw 'The installed executable is missing.' }
      $AgentPath = (Resolve-Path -LiteralPath $AgentPath).Path
      if (-not $AgentPath.StartsWith($installRoot + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'The startup entry requires the per-user installed executable.' }
      if (-not (Test-Path -LiteralPath (Join-Path (Split-Path -Parent $AgentPath) 'scripts\start-agent.ps1') -PathType Leaf)) { throw 'The installed startup launcher is missing.' }
      Remove-OwnLegacyTask
      $task = New-AgentStartupDefinition $AgentPath $sid
      Register-ScheduledTask -TaskName $taskName -TaskPath '\' -InputObject $task -Force | Out-Null
      New-Item -Path $protocol -Force | Out-Null
      Set-Item -LiteralPath $protocol -Value 'URL:PrintersHero Print Agent'
      New-ItemProperty -LiteralPath $protocol -Name 'URL Protocol' -Value '' -PropertyType String -Force | Out-Null
      New-Item -Path "$protocol\DefaultIcon" -Force | Out-Null
      Set-Item -LiteralPath "$protocol\DefaultIcon" -Value ('"{0}",0' -f $AgentPath)
      New-Item -Path "$protocol\shell\open\command" -Force | Out-Null
      Set-Item -LiteralPath "$protocol\shell\open\command" -Value ('"{0}" --protocol "%1"' -f $AgentPath)
      Write-AgentShortcut $menuLink $AgentPath
      if ($DesktopShortcut -or (Test-Path -LiteralPath $desktopLink)) { Write-AgentShortcut $desktopLink $AgentPath }
      [Environment]::SetEnvironmentVariable('PRINTERSHERO_AGENT_PATH', $AgentPath, 'User')
    }
    'start' { Start-ScheduledTask -TaskName $taskName -TaskPath '\' }
    'stop' { Request-AgentExit }
    'restart' {
      if (-not (Get-ManagedTask $taskName)) { throw 'Startup entry missing. Run Print Agent setup to repair it.' }
      Request-AgentExit
      Start-ScheduledTask -TaskName $taskName -TaskPath '\'
    }
    'status' {
      $task = Get-ManagedTask $taskName
      if ($task) { $task | Select-Object TaskName,State; Get-ScheduledTaskInfo -TaskName $taskName -TaskPath '\' | Select-Object LastRunTime,LastTaskResult,NumberOfMissedRuns }
      Get-AgentProcess | Select-Object Id,StartTime
    }
    'uninstall' {
      Request-AgentExit
      Remove-OwnLegacyTask
      if (Get-ManagedTask $taskName) { Unregister-ScheduledTask -TaskName $taskName -TaskPath '\' -Confirm:$false }
      $installed = [Environment]::GetEnvironmentVariable('PRINTERSHERO_AGENT_PATH', 'User')
      if ($installed -and $installed.StartsWith($installRoot + '\', [StringComparison]::OrdinalIgnoreCase)) {
        $command = Get-Item -LiteralPath "$protocol\shell\open\command" -ErrorAction SilentlyContinue
        if ($command -and $command.GetValue('') -eq ('"{0}" --protocol "%1"' -f $installed)) {
          Remove-Item -LiteralPath $protocol -Recurse -Force
        }
        $shell = New-Object -ComObject WScript.Shell
        foreach ($shortcut in @($menuLink, $desktopLink)) {
          if ((Test-Path -LiteralPath $shortcut) -and $shell.CreateShortcut($shortcut).TargetPath -eq $installed) {
            Remove-Item -LiteralPath $shortcut -Force
          }
        }
        [Environment]::SetEnvironmentVariable('PRINTERSHERO_AGENT_PATH', $null, 'User')
      }
      if (Test-Path -LiteralPath $installRoot -PathType Container) {
        $root = Get-Item -LiteralPath $installRoot
        if ($root.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Installation folder is a link. Managed release files were left in place.' }
        foreach ($release in Get-ChildItem -LiteralPath $root.FullName -Directory) {
          if ($release.Name -match '^\d+\.\d+\.\d+-[0-9A-F]{16}$' -and
              $release.Parent.FullName -eq $root.FullName -and -not ($release.Attributes -band [IO.FileAttributes]::ReparsePoint) -and
              (Test-Path -LiteralPath (Join-Path $release.FullName '.installation-complete'))) {
            Remove-Item -LiteralPath $release.FullName -Recurse -Force
          }
        }
      }
    }
  }
} catch {
  Add-Content -LiteralPath $launcherLog -Value ("{0:O} Installer control failed: {1} ({2})" -f [DateTimeOffset]::UtcNow, $Action, $_.Exception.GetType().Name)
  throw
}
