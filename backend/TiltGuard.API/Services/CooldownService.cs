using Microsoft.AspNetCore.SignalR;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;
using TiltGuard.Domain;
using TiltGuard.Hubs;
using TiltGuard.Infrastructure;

namespace TiltGuard.Services;

// The moments that matter in a cooldown's life, derived in one place so that what clients are told
// and what the server enforces cannot drift apart.
public readonly record struct CooldownSchedule(
    DateTimeOffset UnlockAt, DateTimeOffset ExpiresAt, DateTimeOffset AutoReleaseAt)
{
    public static CooldownSchedule For(CooldownProtocol cooldown, TiltEngineOptions options)
    {
        var expiresAt = cooldown.StartedAt.AddSeconds(cooldown.DurationSeconds);
        return new CooldownSchedule(
            cooldown.StartedAt.AddSeconds(cooldown.DurationSeconds * options.ComplianceFraction),
            expiresAt,
            expiresAt.AddSeconds(options.ReleaseGraceSeconds));
    }
}

public enum CooldownConfirmationStatus { Released, TooEarly, NotFound }

// Payload is set only for Released.
public sealed record CooldownConfirmation(CooldownConfirmationStatus Status, CooldownReleasePayload? Payload = null);

public interface ICooldownService
{
    Task<CooldownConfirmation> ConfirmComplianceAsync(Guid userId, Guid cooldownId, CancellationToken ct);
    Task ReleaseExpiredAsync(CancellationToken ct);
}

// Both ways out of a lock (§5.4). released_at is what ends one, and it is only ever set by an
// UPDATE that requires it to still be null: when a confirmation and the watchdog race, exactly one
// wins, and only the winner announces the release.
public sealed class CooldownService(
    TiltGuardDbContext db,
    IOptions<TiltEngineOptions> options,
    IHubContext<TiltHub, ITiltClient> hub,
    ILogger<CooldownService> logger) : ICooldownService
{
    private readonly TiltEngineOptions _o = options.Value;

    public async Task<CooldownConfirmation> ConfirmComplianceAsync(Guid userId, Guid cooldownId, CancellationToken ct)
    {
        var cooldown = await FindOwnedAsync(userId, cooldownId, ct);
        if (cooldown is null)
            return new CooldownConfirmation(CooldownConfirmationStatus.NotFound);

        if (cooldown.ReleasedAt is null)
        {
            if (DbClock.UtcNow < CooldownSchedule.For(cooldown, _o).UnlockAt)
                return new CooldownConfirmation(CooldownConfirmationStatus.TooEarly);

            if (await TryReleaseAsync(userId, cooldownId, complied: true, ct))
                return Released(cooldownId, complied: true);

            // Lost the race; report whatever the winner recorded.
            cooldown = await FindOwnedAsync(userId, cooldownId, ct);
            if (cooldown is null)
                return new CooldownConfirmation(CooldownConfirmationStatus.NotFound);
        }

        return Released(cooldownId, cooldown.ComplianceVerified);
    }

    public async Task ReleaseExpiredAsync(CancellationToken ct)
    {
        var now = DbClock.UtcNow;
        var grace = _o.ReleaseGraceSeconds;

        // ix_cooldowns_pending is partial on released_at IS NULL, so this scans only open locks,
        // not the cooldown history.
        var expired = await db.Cooldowns.AsNoTracking()
            .Where(c => c.ReleasedAt == null && c.StartedAt.AddSeconds(c.DurationSeconds + grace) <= now)
            .Select(c => new { c.Id, c.Match.UserId })
            .ToListAsync(ct);

        foreach (var cooldown in expired)
        {
            await TryReleaseAsync(cooldown.UserId, cooldown.Id, complied: false, ct);
        }
    }

    private Task<CooldownProtocol?> FindOwnedAsync(Guid userId, Guid cooldownId, CancellationToken ct) =>
        db.Cooldowns.AsNoTracking()
            .FirstOrDefaultAsync(c => c.Id == cooldownId && c.Match.UserId == userId, ct);

    private async Task<bool> TryReleaseAsync(Guid userId, Guid cooldownId, bool complied, CancellationToken ct)
    {
        var releasedAt = DbClock.UtcNow;
        var updated = await db.Cooldowns
            .Where(c => c.Id == cooldownId && c.ReleasedAt == null)
            .ExecuteUpdateAsync(set => set
                .SetProperty(c => c.ReleasedAt, releasedAt)
                .SetProperty(c => c.ComplianceVerified, complied), ct);

        if (updated == 0)
            return false;

        try
        {
            // The per-user group, joined on connect: a release must reach the user even on a
            // connection that never made it through JoinSession.
            await hub.Clients.Group(userId.ToString()).CooldownLockReleased(
                new CooldownReleasePayload { CooldownId = cooldownId, ComplianceVerified = complied });
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "Hub push failed for cooldown {CooldownId}; it was still released.", cooldownId);
        }

        return true;
    }

    private static CooldownConfirmation Released(Guid cooldownId, bool complied) =>
        new(CooldownConfirmationStatus.Released,
            new CooldownReleasePayload { CooldownId = cooldownId, ComplianceVerified = complied });
}
