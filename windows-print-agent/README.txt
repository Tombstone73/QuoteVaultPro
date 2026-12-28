# PrintersHero Print Agent for Windows

Install the Print Agent on the Windows workstation with the printer drivers and Microsoft Edge WebView2 Runtime. Extract the complete release ZIP and open **setup-agent.cmd** while signed in as the Windows user who prints. Run setup normally from File Explorer. The agent and shortcuts are installed for that user.

## Install or upgrade

- For a first installation, follow setup to select the original Traveler queue and enter the PrintersHero pairing token. Use PrintersHero printer profiles to map additional queues on the same workstation.
- For an upgrade or repair, extract the updated ZIP and open setup again. Setup reuses complete saved pairing, API, and printer settings and works without an API request. The downloaded folder can be removed after setup.
- If an installation is already printing, setup stages the new files for the next Windows sign-in. After current printing finishes, you can also exit the old agent and launch the new one from Start. For an older agent without an Exit command, use the next sign-in.
- To include a desktop shortcut, pass **-DesktopShortcut** to setup. The **PrintersHero Print Agent** Start Menu entry is always installed.

## Start and manage

Open **PrintersHero Print Agent** from the Windows Start menu or double-click its tray icon. The window shows the local printer, workstation, connection, last successful heartbeat, and startup setting. **Stop** pauses printing with the window still available. **Restart** reconnects the print worker. Stop, Restart, and Exit wait for an idle queue by asking you to finish an active job first. Closing the management window hides it in the tray.

PrintersHero’s **Start Print Agent** button can open the installed app on the computer running the browser. If the printer is on another workstation, open PrintersHero Print Agent there. For older installs and browsers that do not open the app, use the Windows Start menu.

Windows starts the agent at sign-in in the interactive user session. The task allows battery operation, does not require network access at logon, and can retry a failed process up to three times at one-minute intervals. The app reconnects after transient outages using bounded backoff. If printing stopped mid-job, check the printer before deciding whether to retry. Reconnecting only wakes work that is still queued.

## Support and uninstall

- **Open log folder** opens %LOCALAPPDATA%\PrintersHero, containing print-agent.log and print-agent-launcher.log.
- Run setup-agent.cmd with **-Check** for local installation diagnostics. Connection confirmation comes from the running agent.
- Run setup-agent.cmd with **-Uninstall** after printing finishes to remove the managed task, shortcuts, protocol, and installed release files. Keep pairing for a later reinstall or opt to remove the local settings during uninstall.
- The app needs the signed-in user’s desktop, printer visibility, and WebView2. Keep the dedicated print workstation signed in for unattended printing.

## Release build

From the repository root, run windows-print-agent\scripts\build-release.ps1. The self-contained win-x64 ZIP is written to windows-print-agent\release\PrintersHero-Traveler-Print-Agent-win-x64.zip. Copy the validated ZIP to server\assets\print-agent for the authenticated PrintersHero download. Customers install the new version on their workstations.
