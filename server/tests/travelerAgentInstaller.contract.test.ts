import fs from "node:fs";
import { describe, expect, test } from "@jest/globals";
import path from "node:path";

const read = (file: string) => fs.readFileSync(path.join(process.cwd(), file), "utf8");

describe("Traveler print agent installer contract", () => {
  const setup = read("windows-print-agent/setup-agent.ps1");
  const project = read("windows-print-agent/PrintersHero.PrintAgent.csproj");
  const publishProfile = read("windows-print-agent/Properties/PublishProfiles/Shop-win-x64.pubxml");
  const agent = read("windows-print-agent/Program.cs");
  const taskScript = read("windows-print-agent/scripts/manage-agent-task.ps1");
  const launcherScript = read("windows-print-agent/scripts/start-agent.ps1");
  const routes = read("server/routes/localBridge.routes.ts");
  const localBridgeSettings = read("client/src/pages/settings/LocalBridgeSettings.tsx");
  const packageCopy = read("scripts/copy-print-agent-package.mjs");

  test("installer reports bounded stages and executable uses the Print Agent branding", () => {
    expect(setup).toContain("$request.Timeout = 30000");
    expect(setup).toContain("$request.ReadWriteTimeout = 30000");
    expect(project).toContain("<ApplicationIcon>Branding\\Agent.ico</ApplicationIcon>");
    expect(project).toContain('LogicalName="PrintersHero.PrintAgent.%(Filename).ico"');
  });

  test("uses Microsoft's documented WebView2 runtime registration, not a browser executable", () => {
    expect(setup).toContain("{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}");
    expect(setup).toContain("EdgeUpdate\\Clients");
    expect(setup).toContain("Microsoft WebView2 Runtime: Installed");
    expect(setup).toContain("https://developer.microsoft.com/microsoft-edge/webview2/");
    expect(setup).toContain("Open Microsoft's WebView2 installer page now? [Y/N]");
    expect(setup).toContain("Start-Process $script:WebView2DownloadUrl");
  });

  test("rejects missing WebView2 and invalid local printer selection safely", () => {
    expect(setup).toContain("Install Microsoft Edge WebView2 Runtime, then run setup-agent.ps1 again.");
    expect(setup).toContain("Get-CimInstance -ClassName Win32_Printer");
    expect(setup).toContain("The selected initial Traveler printer queue was not found");
    expect(setup).toContain("Select the initial Traveler printer queue");
  });

  test("stores credentials without logging them and configures only the paired agent", () => {
    expect(setup).toContain("[string]$ApiBaseUrl = 'https://api.printershero.com'");
    expect(setup).not.toContain("[string]$ApiBaseUrl = 'https://www.printershero.com'");
    expect(setup).toContain("PRINTERSHERO_AGENT_TOKEN");
    expect(setup).toContain("Get-Clipboard -Raw -ErrorAction Stop");
    expect(setup).toContain("$AgentToken = $null");
    expect(setup).toContain("/api/local-bridge/direct-print/configuration");
    expect(setup).toContain('The pairing token is invalid or revoked');
    expect(setup).toContain('Test-SuccessStatus');
    expect(setup).toContain('System.Net.HttpWebRequest');
    expect(setup).toContain('$request.GetRequestStream()');
    expect(setup).toContain("[regex]::Replace($AgentToken, '[^A-Za-z0-9_-]', '')");
    expect(setup).toContain("'^[A-Za-z0-9_-]{43}$'");
    expect(setup).toContain("Get-Clipboard -Raw -ErrorAction Stop");
    expect(setup).toContain('Press Enter to read the pairing token from the clipboard');
    expect(setup).toContain("[Environment]::SetEnvironmentVariable($pair.Key, $pair.Value, 'User')");
    expect(agent).toContain("PRINTERSHERO_TRAVELER_PRINTER");
    expect(agent).toContain("The assigned Windows printer queue is unavailable on this workstation. Check the paired profile and installed driver.");
    expect(agent).toContain("JsonNumberHandling.AllowReadingFromString");
    expect(agent).toContain("Deserialize<T>(JsonOptions)");
    expect(agent).toContain("Traveler STA dispatcher ready on thread");
    expect(agent).toContain("Application.Run(staDispatcher)");
    expect(agent).toContain("AddScriptToExecuteOnDocumentCreatedAsync");
    expect(agent).toContain("__printersHeroTravelerSource");
    expect(agent).toContain("source request:");
    expect(agent).toContain("JsonSerializer.Deserialize<string>(pageStateJson)");
    expect(setup).toContain("PRINTERSHERO_SUPABASE_PUBLISHABLE_KEY");
    expect(setup).not.toContain("installer-check");
    expect(setup).toContain("Press Enter to close");
    expect(setup).toContain("if (-not $NonInteractive) { [void](Read-Host 'Press Enter to close') }");
    expect(setup).not.toContain("SUPABASE_SERVICE_ROLE_KEY");
    expect(agent).toContain("Traveler navigation host:");
    expect(agent).toContain("Direct-print source response:");
    expect(agent).toContain("Quick Note navigation succeeded.");
    expect(agent).toContain("Quick Note render ready.");
    expect(agent).toContain("Quick Note WebView2 print status:");
  });

  test("compares the running version with the executable packaged alongside setup", () => {
    expect(setup).toContain('[Diagnostics.FileVersionInfo]::GetVersionInfo($Path).ProductVersion');
    expect(setup).toContain('$script:SetupVersion = Get-PackagedAgentVersion');
    expect(setup).not.toMatch(/\$script:SetupVersion\s*=\s*['"]/);
    expect(agent).toContain('agentVersion = AgentVersion');
  });

  test("registers bounded interactive recovery without elevating the per-user package", () => {
    expect(setup).toContain("Install-AgentFiles");
    expect(setup).toContain("Upgrade staged");
    expect(setup).not.toContain("RunAs");
    expect(setup).not.toContain("/api/local-bridge/heartbeat");
    expect(taskScript).toContain("New-ScheduledTaskPrincipal -UserId $UserSid -LogonType Interactive -RunLevel Limited");
    expect(taskScript).toContain("-ExecutionTimeLimit ([TimeSpan]::Zero) -StartWhenAvailable");
    expect(taskScript).toContain("-RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew");
    expect(taskScript).toContain("-AllowStartIfOnBatteries -DontStopIfGoingOnBatteries");
    expect(taskScript).toContain("HKCU:\\Software\\Classes\\printershero-print");
    expect(taskScript).toContain('--protocol "%1"');
    expect(taskScript).toContain("--exit-if-idle");
    expect(taskScript).not.toContain("Stop-Process");
    expect(launcherScript).toContain("GetEnvironmentVariable('PRINTERSHERO_AGENT_PATH', 'User')");
    expect(agent).toContain("new Mutex");
    expect(agent).toContain("QueueDrainScheduler.TryReserveRestart()");
  });
  test("publishes a self-contained win-x64 package with installer assets", () => {
    expect(publishProfile).toContain("<RuntimeIdentifier>win-x64</RuntimeIdentifier>");
    expect(publishProfile).toContain("<SelfContained>true</SelfContained>");
    expect(publishProfile).toContain("<PublishTrimmed>false</PublishTrimmed>");
    expect(project).toContain('None Update="setup-agent.ps1" CopyToPublishDirectory="PreserveNewest"');
    expect(project).toContain('None Update="scripts\\manage-agent-task.ps1" CopyToPublishDirectory="PreserveNewest"');
    expect(project).toContain('None Update="scripts\\start-agent.ps1" CopyToPublishDirectory="PreserveNewest"');
    expect(project).toContain('None Update="README.txt" CopyToPublishDirectory="PreserveNewest"');
    expect(read("windows-print-agent/scripts/build-release.ps1")).toContain("PrintersHero-Traveler-Print-Agent-win-x64.zip");
  });

  test("serves the Traveler package separately from the legacy file-copy agent", () => {
    expect(routes).toContain('/api/local-bridge/admin/traveler-print-agent-package');
    expect(routes).toContain('PrintersHero-Traveler-Print-Agent-win-x64.zip');
    expect(localBridgeSettings).toContain('Download PrintersHero Print Agent');
    expect(localBridgeSettings).toContain('Download Legacy Local Bridge Agent');
    expect(localBridgeSettings).toContain('navigator.clipboard.writeText(token)');
    expect(localBridgeSettings).toContain('Copy token');
    expect(localBridgeSettings).toContain('dark:bg-amber-950/40');
    expect(localBridgeSettings).toContain('dark:text-amber-100');
    expect(localBridgeSettings).toContain('Initial Traveler queue:');
    expect(localBridgeSettings).toContain('Not paired yet');
    expect(localBridgeSettings).toContain('Reported version:');
    expect(localBridgeSettings).toContain('Existing pairing is reused.');
    expect(routes).toContain('eq(localBridgeAgents.status, "active")');
  });

  test("routes both authenticated agent downloads to the deployment's canonical API origin", () => {
    expect(localBridgeSettings).toContain('import { apiUrl } from "@/lib/apiConfig"');
    expect(localBridgeSettings).toContain('const travelerAgentDownloadUrl = apiUrl("/api/local-bridge/admin/traveler-print-agent-package")');
    expect(localBridgeSettings).toContain('const legacyBridgeAgentDownloadUrl = apiUrl("/api/local-bridge/admin/agent-package")');
    expect(localBridgeSettings).toContain('href={travelerAgentDownloadUrl}');
    expect(localBridgeSettings).toContain('href={legacyBridgeAgentDownloadUrl}');
    expect(localBridgeSettings).not.toContain('href="/api/local-bridge/admin/traveler-print-agent-package"');
    expect(localBridgeSettings).not.toContain('href="/api/local-bridge/admin/agent-package"');
    expect(localBridgeSettings).not.toMatch(/<Link[^>]*to=\{(?:travelerAgentDownloadUrl|legacyBridgeAgentDownloadUrl)\}/);
    expect(routes).toContain('app.get("/api/local-bridge/admin/traveler-print-agent-package", ...admin');
    expect(routes).toContain('app.get("/api/local-bridge/admin/agent-package", ...admin');
  });

  test("copies the self-contained Traveler package into the build output served by the route", () => {
    expect(packageCopy).toContain('server", "assets", "print-agent", filename');
    expect(packageCopy).toContain('"dist", "print-agent"');
    expect(packageCopy).toContain('Required Traveler Print Agent package is missing');
  });

  test("pairs an unpaired Traveler profile with the exact selected Windows queue", () => {
    expect(routes).toContain("isNull(printerProfiles.printAgentId)");
    expect(routes).toContain("eq(printerProfiles.windowsQueueName, queueName)");
    expect(routes).toContain("printAgentId: agent.id");
    expect(routes).toContain("Profiles paired to another agent");
  });
});
