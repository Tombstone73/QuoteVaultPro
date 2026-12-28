using System.Diagnostics;

namespace PrintersHero.PrintAgent;

public sealed class BridgeTrayController : IDisposable
{
  private readonly NotifyIcon icon;
  private readonly Icon connected = LoadIcon("Connected");
  private readonly Icon reconnecting = LoadIcon("Reconnecting");
  private readonly Icon disconnected = LoadIcon("Disconnected");
  private readonly Form window;
  private readonly Label details = new() { Dock = DockStyle.Fill, Padding = new Padding(14) };
  private readonly Button start;
  private readonly Button stop;
  private readonly Button restart;
  private readonly string version;
  private readonly string printer;
  private string startup = "Checking…";

  public BridgeTrayController(string version, string printer, Action onStart, Action onStop, Action onRestart, Action onExit)
  {
    this.version = version;
    this.printer = printer;
    window = new Form { Text = "PrintersHero Print Agent", Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath),
      Width = 620, Height = 330, MinimumSize = new Size(520, 325), StartPosition = FormStartPosition.CenterScreen };
    window.FormClosing += (_, e) => {
      if (e.CloseReason == CloseReason.UserClosing) { e.Cancel = true; window.Hide(); }
    };
    var actions = new FlowLayoutPanel { Dock = DockStyle.Bottom, AutoSize = true, Padding = new Padding(8) };
    Button Add(string text, Action action) {
      var button = new Button { Text = text, AutoSize = true };
      button.Click += (_, _) => action();
      actions.Controls.Add(button);
      return button;
    }
    start = Add("Start", onStart);
    stop = Add("Stop", onStop);
    restart = Add("Restart", onRestart);
    Add("Open log folder", OpenLogs);
    Add("Refresh status", RefreshStartup);
    Add("Minimize to tray", window.Hide);
    Add("Exit", onExit);
    window.Controls.Add(details);
    window.Controls.Add(actions);
    var menu = new ContextMenuStrip();
    menu.Items.Add("Open PrintersHero Print Agent", null, (_, _) => Show());
    menu.Items.Add("Exit", null, (_, _) => onExit());
    icon = new NotifyIcon { Icon = reconnecting, Text = "PrintersHero Print Agent · Reconnecting", ContextMenuStrip = menu, Visible = true };
    icon.DoubleClick += (_, _) => Show();
  }

  private static Icon LoadIcon(string name)
  {
    using var stream = typeof(BridgeTrayController).Assembly.GetManifestResourceStream($"PrintersHero.PrintAgent.{name}.ico")
      ?? throw new InvalidOperationException("Missing Print Agent icon.");
    using var loaded = new Icon(stream, SystemInformation.SmallIconSize);
    return (Icon)loaded.Clone();
  }

  public void Show()
  {
    window.Show();
    window.WindowState = FormWindowState.Normal;
    window.Activate();
    RefreshStartup();
  }

  private void RefreshStartup()
  {
    try {
      var sid = System.Security.Principal.WindowsIdentity.GetCurrent().User!.Value;
      var schedulerType = Type.GetTypeFromProgID("Schedule.Service", throwOnError: true)!;
      dynamic service = Activator.CreateInstance(schedulerType)!;
      service.Connect();
      dynamic task = service.GetFolder("\\").GetTask($"PrintersHero Print Agent ({sid})");
      startup = task.Enabled ? "On" : "Off";
    } catch { startup = "Unavailable"; }
    Update(lastState, lastError, lastHeartbeat, running, transitioning, lastContact);
  }

  private static void OpenLogs()
  {
    var path = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "PrintersHero");
    try {
      Directory.CreateDirectory(path);
      Process.Start(new ProcessStartInfo(path) { UseShellExecute = true });
    } catch { MessageBox.Show("Windows could not open the Print Agent log folder."); }
  }

  private string lastState = "reconnecting";
  private string? lastError;
  private DateTimeOffset? lastHeartbeat;
  private DateTimeOffset? lastContact;
  private bool running;
  private bool transitioning;

  public void Update(string state, string? error, DateTimeOffset? heartbeat, bool isRunning = true, bool isTransitioning = false, DateTimeOffset? contact = null)
  {
    lastState = state; lastError = error; lastHeartbeat = heartbeat; lastContact = contact;
    running = isRunning; transitioning = isTransitioning;
    var (label, image) = state switch {
      "connected" when isRunning && contact is not null => ("Connected", connected),
      "reconnecting" or "connected" when isRunning => ("Reconnecting", reconnecting),
      "authentication_required" => ("Authentication Required", disconnected),
      _ => (isRunning ? "Disconnected" : "Stopped", disconnected)
    };
    icon.Icon = image;
    icon.Text = "PrintersHero Print Agent · " + label;
    var explanation = error switch {
      "pairing_required" => "Pairing needs attention. Open Print Agent setup.",
      "configuration_missing" => "Saved setup is incomplete. Open Print Agent setup to repair it.",
      "webview_unavailable" => "Install Microsoft Edge WebView2 Runtime, then click Start.",
      "api_unavailable" => "PrintersHero is unreachable. Check your connection.",
      "realtime_unavailable" => "Live connection interrupted. The agent will reconnect.",
      "printing_busy" => "Printing is in progress. Wait for it to finish before stopping.",
      _ => "None"
    };
    var api = !isRunning ? "Stopped" : error == "api_unavailable" ? "Unreachable" : error == "pairing_required" ? "Authentication required" :
      contact is null ? "Connecting" : "Connected";
    details.Text = $"Version {version} · {Environment.MachineName}\n\nPrint worker: {(isTransitioning ? "Stopping…" : isRunning ? "Running" : "Stopped")}\n" +
      $"PrintersHero API: {api}\nLive connection: {label}\nLast successful heartbeat: {heartbeat?.ToLocalTime().ToString("g") ?? "Not confirmed"}\n" +
      $"Configured printer: {(string.IsNullOrWhiteSpace(printer) ? "Not configured" : printer)}\nAutomatic startup: {startup}\nLast issue: {explanation}";
    start.Enabled = !isRunning && !isTransitioning;
    stop.Enabled = restart.Enabled = isRunning && !isTransitioning;
  }

  public void Dispose()
  {
    icon.Visible = false;
    icon.ContextMenuStrip?.Dispose();
    icon.Dispose();
    window.Dispose();
    connected.Dispose();
    reconnecting.Dispose();
    disconnected.Dispose();
  }
}
