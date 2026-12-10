namespace PrintersHero.PrintAgent;

public sealed class PrintPresenceSchedule
{
  private const int DefaultRecoverySeconds = 600;
  private int recoverySeconds = DefaultRecoverySeconds;
  private long recoveryAt;
  private long repairAllowedAt;
  private long inventoryRetryAt;

  public bool UsesVolatilePresence { get; private set; }

  public bool HeartbeatDue(DateTimeOffset now, bool inventoryChanged) =>
    !UsesVolatilePresence || now.ToUnixTimeSeconds() >= recoveryAt || (inventoryChanged && now.ToUnixTimeSeconds() >= inventoryRetryAt);

  // Align agents to common UTC recovery windows. Mark attempts before sending
  // so an unavailable backend cannot turn opted-in agents into 30s DB pollers.
  public void BeginHeartbeat(DateTimeOffset now)
  {
    var seconds = now.ToUnixTimeSeconds();
    recoveryAt = NextRecoveryAt(seconds);
    inventoryRetryAt = seconds + 60;
  }

  public void ConfirmHeartbeat(int presenceProtocol, int? intervalSeconds, DateTimeOffset now)
  {
    UsesVolatilePresence = presenceProtocol == 1;
    // Servers that know the original presence protocol may omit this field.
    recoverySeconds = intervalSeconds is >= 360 and <= 900 ? intervalSeconds.Value : DefaultRecoverySeconds;
    recoveryAt = NextRecoveryAt(now.ToUnixTimeSeconds());
  }

  private long NextRecoveryAt(long seconds) => seconds - seconds % recoverySeconds + recoverySeconds;

  public bool CanRepairLease(DateTimeOffset now)
  {
    var seconds = now.ToUnixTimeSeconds();
    if (seconds < repairAllowedAt) return false;
    repairAllowedAt = seconds + recoverySeconds;
    return true;
  }
}
