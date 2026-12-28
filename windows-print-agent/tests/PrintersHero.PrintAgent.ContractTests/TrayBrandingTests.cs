using System.Reflection;
using PrintersHero.PrintAgent;

internal static class TrayBrandingTests
{
  public static void Run()
  {
    Exception? failure = null;
    var thread = new Thread(() => {
      try { CheckTray(); }
      catch (Exception error) { failure = error; }
    });
    thread.SetApartmentState(ApartmentState.STA);
    thread.Start();
    thread.Join();
    if (failure != null) throw new InvalidOperationException("Tray presentation check failed.", failure);
  }

  private static void CheckTray()
  {
    using var tray = new BridgeTrayController("1.0.35", "Synthetic printer", () => {}, () => {}, () => {}, () => {});
    var field = typeof(BridgeTrayController).GetField("icon", BindingFlags.Instance | BindingFlags.NonPublic)!;
    var icon = (NotifyIcon)field.GetValue(tray)!;
    void Check(string label, int color)
    {
      if (icon.Text != "PrintersHero Print Agent · " + label) throw new Exception("Unexpected tooltip: " + icon.Text);
      using var frame = icon.Icon!.ToBitmap();
      var dot = frame.GetPixel(frame.Width * 25 / 32, frame.Height * 25 / 32);
      if ((dot.ToArgb() & 0xffffff) != color) throw new Exception($"Unexpected status color {dot} for {label}.");
    }

    Check("Reconnecting", 0xffcf42);
    tray.Update("connected", null, DateTimeOffset.Now, contact: DateTimeOffset.Now);
    Check("Connected", 0x38d67a);
    var ready = icon.Icon;
    tray.Update("disconnected", "api_unavailable", null);
    Check("Disconnected", 0xff625b);
    tray.Update("reconnecting", "realtime_unavailable", null);
    Check("Reconnecting", 0xffcf42);
    tray.Update("connected", null, DateTimeOffset.Now, contact: DateTimeOffset.Now);
    Check("Connected", 0x38d67a);
    if (ready != icon.Icon) throw new Exception("Reconnect should reuse the loaded icon.");
    tray.Update("authentication_required", "pairing_required", null);
    Check("Authentication Required", 0xff625b);
    var menu = icon.ContextMenuStrip!.Items;
    if (menu[0].Text != "Open PrintersHero Print Agent" || menu[1].Text != "Exit")
      throw new Exception("Tray menu must open management or exit.");
    tray.Update("disconnected", null, null, isRunning: false);
    Check("Stopped", 0xff625b);
    var protocol = typeof(BridgeTrayController).Assembly.GetType("PrintersHero.PrintAgent.Program")!
      .GetMethod("IsStartProtocol", BindingFlags.Static | BindingFlags.NonPublic)!;
    bool Allowed(params string[] args) => (bool)protocol.Invoke(null, new object[] { args })!;
    if (!Allowed("--protocol", "printershero-print://start/") ||
        Allowed("--protocol", "printershero-print://start?job=123") ||
        Allowed("--protocol", "printershero-print://stop") ||
        Allowed("--protocol", "printershero-print://start", "--exit-if-idle"))
      throw new Exception("The protocol must accept only the harmless start action.");
  }
}
