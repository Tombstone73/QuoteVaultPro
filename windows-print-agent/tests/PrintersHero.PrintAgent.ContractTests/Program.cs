using System.Diagnostics;
using System.Reflection;
using PrintersHero.PrintAgent;
using Supabase.Realtime;

static void Require(bool condition, string message)
{
  if (!condition) throw new InvalidOperationException(message);
}

var agentAssembly = typeof(BridgeTrayController).Assembly;
var programType = agentAssembly.GetType("PrintersHero.PrintAgent.Program")!;
var reportedVersion = (string)programType.GetField("AgentVersion", BindingFlags.Static | BindingFlags.NonPublic)!.GetValue(null)!;
var packagedExe = Path.ChangeExtension(agentAssembly.Location, ".exe");
var packagedVersion = FileVersionInfo.GetVersionInfo(packagedExe).ProductVersion;
Require(Version.TryParse(reportedVersion, out var parsedVersion) && parsedVersion.Build >= 0 && parsedVersion.Revision < 0,
  "The reported release version must be numeric major.minor.patch with no revision or build metadata.");
Require(reportedVersion == packagedVersion, "Windows executable metadata must match the version reported in the heartbeat.");
Console.WriteLine("Agent heartbeat and Windows executable version metadata match.");

foreach (var name in new[] { "Connected", "Reconnecting", "Disconnected" })
{
  using var resource = typeof(BridgeTrayController).Assembly.GetManifestResourceStream($"PrintersHero.PrintAgent.{name}.ico");
  Require(resource != null, $"Missing {name} tray icon.");
  using var reader = new BinaryReader(resource!);
  Require(reader.ReadUInt16() == 0 && reader.ReadUInt16() == 1 && reader.ReadUInt16() == 6, "Expected a six-frame Windows ICO.");
  var sizes = new[] { 16, 20, 24, 32, 48, 256 };
  for (var i = 0; i < sizes.Length; i++)
  {
    var size = sizes[i];
    resource!.Position = 6 + i * 16;
    // ICO directory dimensions encode 256 as zero.
    Require(reader.ReadByte() == size % 256 && reader.ReadByte() == size % 256, $"Missing {size}px {name} entry.");
    resource.Position += 6;
    var length = reader.ReadInt32();
    resource.Position = reader.ReadUInt32();
    using var png = new MemoryStream(reader.ReadBytes(length));
    using var frame = new Bitmap(png);
    Require(frame.Width == size && frame.Height == size && frame.GetPixel(0, 0).A == 0, $"Invalid {size}px {name} frame.");
  }
}
Console.WriteLine("PrintersHero embedded tray icon contract passed.");

var publishableKey = "sb_publishable_contract_test";
var baseEndpoint = RealtimeConnectionConfiguration.GetRealtimeBaseEndpoint("https://example.supabase.co");
var options = RealtimeConnectionConfiguration.CreateClientOptions(publishableKey);

Require(baseEndpoint == "wss://example.supabase.co/realtime/v1", "The application must pass the Realtime base endpoint to the SDK.");
Require(!baseEndpoint.Contains("/websocket", StringComparison.OrdinalIgnoreCase), "The application must not append /websocket.");
Require(!baseEndpoint.Contains("apikey=", StringComparison.OrdinalIgnoreCase), "The application must not append an API-key query parameter.");
Require(!baseEndpoint.Contains("vsn=", StringComparison.OrdinalIgnoreCase), "The application must not append the Realtime protocol version.");
Require(options.Parameters.ApiKey == publishableKey, "ClientOptions.Parameters.ApiKey must receive the publishable key.");
Require(!options.Headers.ContainsKey("Authorization"), "The publishable key must not be sent as bearer authorization.");

var socket = new RealtimeSocket(baseEndpoint, options);
try
{
  var endpointProperty = socket.GetType().GetProperty("EndpointUrl", System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic);
  var endpointUrl = endpointProperty?.GetValue(socket) as string;
  Require(endpointUrl is not null, "Supabase.Realtime 7.4.0 must expose the constructed socket endpoint.");
  var sdkEndpoint = new Uri(endpointUrl!);
  Require(sdkEndpoint.AbsolutePath == "/realtime/v1/websocket", "Supabase.Realtime must add /websocket itself.");
  var query = System.Web.HttpUtility.ParseQueryString(sdkEndpoint.Query);
  Require(query["apikey"] == publishableKey, "Supabase.Realtime must emit the API key from ClientOptions.Parameters.ApiKey.");
  Require(query["vsn"] == "1.0.0", "Supabase.Realtime must emit its protocol version.");
}
finally
{
  try { socket.Disconnect(System.Net.WebSockets.WebSocketCloseStatus.NormalClosure, "contract complete"); }
  catch { }
}

Console.WriteLine("Supabase Realtime 7.4.0 endpoint/options contract passed.");

var dispatcherReady = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
var dispatcherWorkCompleted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
var dispatcherThreadId = 0;
var dispatcherThread = new Thread(() =>
{
  using var form = new TravelerStaDispatcherForm();
  form.Shown += (_, _) =>
  {
    try
    {
      dispatcherThreadId = Environment.CurrentManagedThreadId;
      Require(form.IsHandleCreated, "The dispatcher Form must have a Win32 handle when startup begins.");
      Require(!form.IsDisposed, "The dispatcher Form must remain alive while the message pump runs.");
      Require(Thread.CurrentThread.GetApartmentState() == ApartmentState.STA, "The dispatcher Form must run on an STA thread.");
      dispatcherReady.TrySetResult();
      form.BeginInvoke(new Action(() =>
      {
        try
        {
          Require(Environment.CurrentManagedThreadId == dispatcherThreadId, "BeginInvoke must return work to the dispatcher thread.");
          Require(Thread.CurrentThread.GetApartmentState() == ApartmentState.STA, "Dispatched Traveler work must remain STA.");
          dispatcherWorkCompleted.TrySetResult();
        }
        catch (Exception ex) { dispatcherWorkCompleted.TrySetException(ex); }
        finally { form.Close(); }
      }));
    }
    catch (Exception ex)
    {
      dispatcherReady.TrySetException(ex);
      dispatcherWorkCompleted.TrySetException(ex);
      form.Close();
    }
  };
  Application.Run(form);
});
dispatcherThread.SetApartmentState(ApartmentState.STA);
dispatcherThread.Start();
await dispatcherReady.Task.WaitAsync(TimeSpan.FromSeconds(10));
await dispatcherWorkCompleted.Task.WaitAsync(TimeSpan.FromSeconds(10));
Require(dispatcherThread.Join(TimeSpan.FromSeconds(10)), "The dispatcher thread must stop after its Form closes.");

Console.WriteLine("Traveler STA Form handle/message-pump contract passed.");

var postedStaWork = new Queue<Func<Task>>();
var firstDrainStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
var releaseFirstDrain = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
var drainCount = 0;
var concurrentDrains = 0;
var maxConcurrentDrains = 0;
var scheduler = new StaQueueDrainScheduler(
  operation => { postedStaWork.Enqueue(operation); return true; },
  async _ => {
    var concurrent = Interlocked.Increment(ref concurrentDrains);
    maxConcurrentDrains = Math.Max(maxConcurrentDrains, concurrent);
    var count = Interlocked.Increment(ref drainCount);
    if (count == 1) {
      firstDrainStarted.TrySetResult();
      await releaseFirstDrain.Task;
    }
    Interlocked.Decrement(ref concurrentDrains);
  },
  _ => { });

var startupCatchup = scheduler.Request("realtime startup catch-up");
var duplicateWake = scheduler.Request("realtime queue_changed wake");
Require(postedStaWork.Count == 1, "Startup and duplicate wakes must post only one STA drain.");
var staDrain = postedStaWork.Dequeue().Invoke();
await firstDrainStarted.Task;
var reconnectWake = scheduler.Request("realtime reconnect catch-up");
Require(postedStaWork.Count == 0, "A wake during an active drain must be coalesced instead of posted concurrently.");
releaseFirstDrain.TrySetResult();
await staDrain;
await Task.WhenAll(startupCatchup, duplicateWake, reconnectWake);
Require(drainCount == 2, "A wake during an active drain must cause exactly one follow-up drain.");
Require(maxConcurrentDrains == 1, "No two Traveler queue drains may run concurrently.");

var unavailableDrainCalled = false;
var unavailableScheduler = new StaQueueDrainScheduler(_ => false, _ => { unavailableDrainCalled = true; return Task.CompletedTask; }, _ => { });
await AssertFails(unavailableScheduler.Request("dispatcher unavailable"));
Require(!unavailableDrainCalled, "An unavailable STA dispatcher must not claim or drain jobs.");

Console.WriteLine("Traveler STA dispatch/coalescing contract passed.");

static async Task AssertFails(Task task)
{
  try { await task; }
  catch (InvalidOperationException) { return; }
  throw new InvalidOperationException("Expected task failure.");
}

var recovery = new BridgeConnectionMonitor();
Require(!recovery.OnJoined(), "Initial channel join has only the startup catch-up.");
Require(recovery.OnJoined(), "A channel-only rejoin must trigger catch-up, without requiring a socket reconnect.");
var now = DateTimeOffset.UtcNow;
Require(!recovery.NeedsRestart(false, now), "Transient disconnect must allow SDK recovery.");
Require(!recovery.NeedsRestart(false, now.AddSeconds(59)), "Reconnect grace period is bounded but not immediate.");
Require(recovery.NeedsRestart(false, now.AddSeconds(60)), "A stuck channel must be rebuilt after 60 seconds.");
Require(!recovery.NeedsRestart(true, now.AddSeconds(61)), "A recovered channel clears the failure window.");
Require(!recovery.NeedsRestart(false, now.AddSeconds(62)), "Later outages get a new bounded recovery window.");
Require(!scheduler.IsBusy, "Completed catch-up must permit a local restart.");
Console.WriteLine("Bridge channel rejoin/watchdog and local restart busy-state contracts passed.");

Require(scheduler.TryReserveRestart(), "Idle scheduler must reserve a local restart atomically.");
await AssertFails(scheduler.Request("wake during restart"));
scheduler.CancelRestart();
Require(!scheduler.IsBusy, "Failed local restart can restore normal wake handling.");

var schedule = new PrintPresenceSchedule();
var window = DateTimeOffset.Parse("2026-12-10T12:00:00Z");
if (!schedule.HeartbeatDue(window, false)) throw new InvalidOperationException("Start with an authoritative recovery.");
schedule.BeginHeartbeat(window);
schedule.ConfirmHeartbeat(1, null, window);
for (var seconds = 30; seconds < 600; seconds += 30)
  if (schedule.HeartbeatDue(window.AddSeconds(seconds), false))
    throw new InvalidOperationException("An idle presence tick tried to use a DB heartbeat.");
if (!schedule.HeartbeatDue(window.AddSeconds(600), false) || !schedule.HeartbeatDue(window.AddSeconds(90), true))
  throw new InvalidOperationException("The authoritative window or an inventory update was missed.");
if (!schedule.CanRepairLease(window.AddSeconds(60)) || schedule.CanRepairLease(window.AddSeconds(90)))
  throw new InvalidOperationException("A lost backend lease must trigger bounded renewal.");
schedule.ConfirmHeartbeat(0, null, window);
if (!schedule.HeartbeatDue(window.AddSeconds(30), false))
  throw new InvalidOperationException("Older backends require their original heartbeat contract.");
var customWindow = DateTimeOffset.FromUnixTimeSeconds(window.ToUnixTimeSeconds() / 420 * 420);
schedule.BeginHeartbeat(customWindow);
schedule.ConfirmHeartbeat(1, 420, customWindow);
Require(!schedule.HeartbeatDue(customWindow.AddSeconds(419), false) && schedule.HeartbeatDue(customWindow.AddSeconds(420), false),
  "The accepted backend interval must set the next authoritative recovery window.");
Console.WriteLine("Negotiated idle presence, configured UTC recovery, bounded backend lease renewal, and legacy fallback passed.");

TrayBrandingTests.Run();
Console.WriteLine("Native tray status icons, tooltips and menu actions passed.");
