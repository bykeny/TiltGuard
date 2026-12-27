namespace TiltGuard.Hubs;

// Strongly-typed client contract (§4.1).
//
// ReceiveTelemetryAck is absent: telemetry is cut from v1.
public interface ITiltClient
{
    Task ReceiveTiltAlert(TiltAlertPayload payload);
    Task ReceiveSessionState(SessionStatePayload payload);
    Task CooldownLockEngaged(CooldownLockPayload payload);
    Task CooldownLockReleased(CooldownReleasePayload payload);
}
