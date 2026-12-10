namespace PrintersHero.PrintAgent;

public sealed class PrintPresenceSchedule
{
  private const long RecoverySeconds = 10 * 60;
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
    recoveryAt = seconds - seconds % RecoverySeconds + RecoverySeconds;
    inventoryRetryAt = seconds + 60;
  }

  public void ConfirmHeartbeat(int presenceProtocol) => UsesVolatilePresence = presenceProtocol == 1;

  public bool CanRepairLease(DateTimeOffset now)
  {
    var seconds = now.ToUnixTimeSeconds();
    if (seconds < repairAllowedAt) return false;
    repairAllowedAt = seconds + RecoverySeconds;
    return true;
  }
}
