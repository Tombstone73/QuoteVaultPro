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

## Shipping label orientation

Original UPS GIF bytes, SHA, shipment, and tracking identity remain unchanged.
Original evidence downloads and all-label ZIP archives still return those bytes.
For supported 4x6 GIF geometry, preview, PDF download, and direct printing use
one server-side lossless PNG derivative: landscape pixels turn clockwise once;
portrait pixels do not turn. The PDF has a 288x432 pt MediaBox/CropBox and no
page rotation. Unexpected aspect ratios/animated files fail visibly instead of
being cropped or stretched. Review the original evidence for unsupported stock.

A Zebra 450 uses its installed Windows driver queue, assigned to a shipping-label
profile with UPS Label enabled and 4x6 media. No ZPL capability is assumed.
The Epson queue remains independently mapped to Traveler/Quick Note media.
Physical barcode scanning, stock alignment, actual queue names, and disconnect/
restart while idle still require shop verification; successful spool submission
is not physical print confirmation.


1.0.30 uses the existing authenticated 30-second heartbeat to discover queued jobs
when a Realtime notification was missed. Only compatible jobs still queued for this
agent are announced. The same STA scheduler and atomic claim remain authoritative;
claimed, rendering, failed and submitted jobs are never automatically requeued.
A Windows-accepted job whose acknowledgement fails remains uncertain on the server
and needs operator review. It must not be treated as a safe failure/retry.
The tray uses the packaged Printers Hero icon. Install the new package deliberately;
no running installation is updated or restarted by repository builds.

The Shipping Labels Test Print is a true 4x6-inch page with a thin border inset
1/8 inch, four labeled corner marks, orientation/dimension labels, printer
identity and a Code 128 TEST barcode. It does not purchase or reprint a UPS label.
The 1.0.30 server renderer also recognizes legacy 7x4 UPS GIF canvases, removing
only verified white trailing padding. Nonwhite content is never cropped to force
4x6; unsupported geometry still fails clearly. Original carrier bytes stay intact.

Production Tickets (standard, partial completion, and reprint) require agent 1.0.33 or newer.
Pair the Production Ticket profile with a Windows thermal-printer queue. The
agent submits to Windows using that queue's printer media. Browser Print is
available if the paired agent or queue is unavailable.
