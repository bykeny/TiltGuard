using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;
using Npgsql;
using TiltGuard.Contracts;
using TiltGuard.Domain;
using TiltGuard.Infrastructure;

namespace TiltGuard.Services;

// Outcome of one webhook delivery. The endpoint turns this into a status code, which is what
// decides whether RevenueCat redelivers.
public enum WebhookProcessingResult
{
    /// Ledger written and the state map applied (which may legitimately be a no-op).
    Processed,

    /// This event.id was already in the ledger — a redelivery. Nothing re-applied.
    Duplicate,

    /// Recorded, but not ours to act on: another entitlement, a sandbox event, or an event older
    /// than the one that set the current status.
    Ignored,

    /// app_user_id matched no user. Recorded and dropped; redelivering will not help.
    UnknownUser,

    /// A concurrent write kept winning. Nothing was committed, so this one *must* be retried.
    Conflict,
}

public interface IEntitlementService
{
    Task<WebhookProcessingResult> ProcessAsync(RevenueCatEvent envelope, CancellationToken ct);

    /// Null when the user id does not exist (a valid token for a deleted user).
    Task<EntitlementsResponse?> GetEntitlementsAsync(Guid userId, CancellationToken ct);
}

public sealed class EntitlementService(
    TiltGuardDbContext db,
    IOptions<RevenueCatOptions> options,
    ILogger<EntitlementService> logger) : IEntitlementService
{
    private const int MaxConcurrencyAttempts = 3;

    public async Task<WebhookProcessingResult> ProcessAsync(RevenueCatEvent envelope, CancellationToken ct)
    {
        var e = envelope.Event
            ?? throw new ArgumentException("Envelope has no event body.", nameof(envelope));
        var eventId = e.Id ?? throw new ArgumentException("Event has no id.", nameof(envelope));
        var eventType = e.Type ?? throw new ArgumentException("Event has no type.", nameof(envelope));
        var occurredAt = DateTimeOffset.FromUnixTimeMilliseconds(
            e.EventTimestampMs ?? throw new ArgumentException("Event has no timestamp.", nameof(envelope)));

        // EnableRetryOnFailure means EF's execution strategy owns retries, and a manually-opened
        // transaction has to be wrapped through it or EF throws at runtime. A retry re-runs the
        // whole delegate, which is safe precisely because of the ledger: a re-run after an
        // ambiguous commit sees its own row and returns Duplicate.
        var strategy = db.Database.CreateExecutionStrategy();

        return await strategy.ExecuteAsync(async () =>
        {
            db.ChangeTracker.Clear();
            await using var tx = await db.Database.BeginTransactionAsync(ct);

            // 1) Idempotency ledger. Deliberately inside the same transaction as the entitlement
            // update: the spec's two-step version commits the ledger first, so a crash in between
            // marks the event processed while the user's status never moved — and since the
            // endpoint answers 200, RevenueCat never redelivers it. Atomic here means the event is
            // either fully applied or fully retryable.
            db.ProcessedWebhookEvents.Add(new ProcessedWebhookEvent
            {
                EventId = eventId,
                EventType = eventType,
            });

            try
            {
                await db.SaveChangesAsync(ct);
            }
            catch (DbUpdateException ex) when (IsUniqueViolation(ex))
            {
                // A 23505 aborts the Postgres transaction, so nothing further can run on it.
                await tx.RollbackAsync(ct);
                logger.LogInformation("RevenueCat event {EventId} already processed; ignoring redelivery.", eventId);
                return WebhookProcessingResult.Duplicate;
            }

            // From here on the ledger row commits whatever the outcome, except a lost race:
            // redelivering an event that was ignored, or that matches nobody, changes nothing.
            if (IsDisallowedSandboxEvent(e))
            {
                logger.LogInformation("RevenueCat event {EventId} ({EventType}) is not a production event; ignoring.", eventId, eventType);
                await tx.CommitAsync(ct);
                return WebhookProcessingResult.Ignored;
            }

            // 2) Optimistic-concurrency update loop on the user row (xmin token, §6.4).
            for (var attempt = 1; ; attempt++)
            {
                // EF guards this SaveChanges with a savepoint inside the open transaction, so a
                // failed attempt leaves the ledger insert intact and the transaction usable.
                try
                {
                    var result = eventType.Equals("TRANSFER", StringComparison.OrdinalIgnoreCase)
                        ? await ApplyTransferAsync(e, occurredAt, ct)
                        : await ApplyStatusEventAsync(e, eventType, occurredAt, ct);

                    await db.SaveChangesAsync(ct);
                    await tx.CommitAsync(ct);

                    logger.LogInformation("RevenueCat event {EventId} ({EventType}): {Result}.", eventId, eventType, result);
                    return result;
                }
                // The unique violation is another account linking the same RevenueCat id between
                // our check and our write; a second look resolves it.
                catch (DbUpdateException ex) when (ex is DbUpdateConcurrencyException || IsUniqueViolation(ex))
                {
                    if (attempt < MaxConcurrencyAttempts)
                    {
                        db.ChangeTracker.Clear();
                        await Task.Delay(TimeSpan.FromMilliseconds(50 * attempt), ct);
                        continue;
                    }

                    // Out of attempts. Roll the ledger back too, so the event is not recorded as
                    // processed when it was not — the endpoint answers non-2xx and RevenueCat
                    // redelivers into a clean slate.
                    await tx.RollbackAsync(ct);
                    logger.LogError(
                        ex,
                        "RevenueCat event {EventId}: lost a concurrent update {Attempts} times; rolled back for redelivery.",
                        eventId, MaxConcurrencyAttempts);

                    return WebhookProcessingResult.Conflict;
                }
            }
        });
    }

    private async Task<WebhookProcessingResult> ApplyStatusEventAsync(
        RevenueCatEventBody e, string eventType, DateTimeOffset occurredAt, CancellationToken ct)
    {
        // An event about some other product says nothing about Pro. Its expiry in particular must
        // not take Pro away.
        var nextStatus = MapStatus(eventType);
        if (nextStatus is not null && e.EntitlementIds?.Contains(options.Value.EntitlementId) != true)
            return WebhookProcessingResult.Ignored;

        var user = await ResolveUserAsync(e.AppUserId, ct);
        if (user is null)
        {
            logger.LogWarning("RevenueCat event {EventId} ({EventType}): no user matches app_user_id {AppUserId}.",
                e.Id, eventType, e.AppUserId);
            return WebhookProcessingResult.UnknownUser;
        }

        await LinkRevenueCatIdAsync(user, e.AppUserId!, ct);

        if (nextStatus is not { } status)
            return WebhookProcessingResult.Processed;

        return TrySetStatus(user, status, occurredAt)
            ? WebhookProcessingResult.Processed
            : WebhookProcessingResult.Ignored;
    }

    // Purchases moved between accounts. This is the only event RevenueCat sends about it, so Pro
    // has to move here: otherwise the old account would keep it forever, because the eventual
    // EXPIRATION is addressed to the new one.
    private async Task<WebhookProcessingResult> ApplyTransferAsync(
        RevenueCatEventBody e, DateTimeOffset occurredAt, CancellationToken ct)
    {
        var to = await ResolveUsersAsync(e.TransferredTo, ct);
        var from = (await ResolveUsersAsync(e.TransferredFrom, ct)).Except(to).ToList();

        if (to.Count == 0 && from.Count == 0)
        {
            logger.LogWarning("RevenueCat event {EventId} (TRANSFER): no user matches either side.", e.Id);
            return WebhookProcessingResult.UnknownUser;
        }

        var moved = PremiumStatus.Free;
        foreach (var user in from)
        {
            var previous = user.PremiumStatus;

            // Stamped even when there was nothing to move, so a late purchase event from before the
            // transfer cannot hand Pro back to the account that gave it up.
            var next = previous.HasProAccess() ? PremiumStatus.Free : previous;
            if (TrySetStatus(user, next, occurredAt) && previous.HasProAccess() && moved != PremiumStatus.Premium)
                moved = previous;
        }

        if (moved.HasProAccess())
        {
            // Never a downgrade: a receiver who is already Pro stays exactly as they are.
            foreach (var user in to.Where(u => !u.PremiumStatus.HasProAccess()))
                TrySetStatus(user, moved, occurredAt);
        }

        return WebhookProcessingResult.Processed;
    }

    // False, changing nothing, when a newer event already decided this user's status.
    private static bool TrySetStatus(User user, PremiumStatus status, DateTimeOffset occurredAt)
    {
        if (user.RevenueCatLastEventAt > occurredAt)
            return false;

        user.PremiumStatus = status;
        user.RevenueCatLastEventAt = occurredAt;
        return true;
    }

    // First entitlement sync is what links the RevenueCat id to the account (§6.1).
    private async Task LinkRevenueCatIdAsync(User user, string appUserId, CancellationToken ct)
    {
        if (user.RevenueCatAppUserId is not null)
            return;

        if (await db.Users.AnyAsync(u => u.RevenueCatAppUserId == appUserId && u.Id != user.Id, ct))
        {
            logger.LogWarning("RevenueCat id {AppUserId} is already linked to another account; not linking it to {UserId}.",
                appUserId, user.Id);
            return;
        }

        user.RevenueCatAppUserId = appUserId;
    }

    // Documented as always present on every type but TRANSFER, so a missing value elsewhere is not
    // given the benefit of the doubt.
    private bool IsDisallowedSandboxEvent(RevenueCatEventBody e)
    {
        if (options.Value.AllowSandboxEvents)
            return false;

        var isUnlabelledTransfer = e.Environment is null && "TRANSFER".Equals(e.Type, StringComparison.OrdinalIgnoreCase);
        return !isUnlabelledTransfer && !"PRODUCTION".Equals(e.Environment, StringComparison.OrdinalIgnoreCase);
    }

    public async Task<EntitlementsResponse?> GetEntitlementsAsync(Guid userId, CancellationToken ct)
    {
        var status = await db.Users.AsNoTracking()
            .Where(u => u.Id == userId)
            .Select(u => (PremiumStatus?)u.PremiumStatus)
            .FirstOrDefaultAsync(ct);

        if (status is not { } premiumStatus)
            return null;

        var isActive = premiumStatus.HasProAccess();

        return new EntitlementsResponse
        {
            PremiumStatus = premiumStatus.ToApiString(),
            Entitlements = isActive ? [options.Value.EntitlementId] : [],
            Features = new EntitlementFeatures
            {
                UnlimitedHistory = isActive,
                LiveTelemetry = isActive,
                AdvancedAnalytics = isActive,
            },
        };
    }

    /// §6.3 event -> premium_status map. Null means "leave the status alone":
    /// CANCELLATION keeps access until the subscription actually expires, SUBSCRIBER_ALIAS only
    /// re-resolves the app_user_id mapping, and an unrecognised type must never silently downgrade
    /// a paying user. TRANSFER never gets here; see ApplyTransferAsync.
    private static PremiumStatus? MapStatus(string eventType) => eventType.ToUpperInvariant() switch
    {
        "INITIAL_PURCHASE" or "RENEWAL" or "UNCANCELLATION" or "PRODUCT_CHANGE" => PremiumStatus.Premium,
        "BILLING_ISSUE" => PremiumStatus.GracePeriod,
        "EXPIRATION" => PremiumStatus.Expired,
        _ => null,
    };

    private async Task<User?> ResolveUserAsync(string? appUserId, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(appUserId))
            return null;

        // TryParse, not Parse: app_user_id is only a Guid once Purchases.logIn has run. A purchase
        // made beforehand carries a RevenueCat anonymous id ("$RCAnonymousID:..."), which would
        // throw FormatException and 500 the webhook. A failed parse leaves Guid.Empty, which
        // matches no row, so the lookup falls through to the linked-id comparison alone.
        Guid.TryParse(appUserId, out var candidateId);

        // Both comparisons can match, on two different accounts. The app logs in to RevenueCat with
        // the user's own id, so that match is the real one.
        return await db.Users
            .Where(u => u.RevenueCatAppUserId == appUserId || u.Id == candidateId)
            .OrderByDescending(u => u.Id == candidateId)
            .FirstOrDefaultAsync(ct);
    }

    // Distinct because EF returns the same tracked instance for the same row.
    private async Task<List<User>> ResolveUsersAsync(string[]? appUserIds, CancellationToken ct)
    {
        var users = new List<User>();
        foreach (var appUserId in appUserIds ?? [])
        {
            if (await ResolveUserAsync(appUserId, ct) is { } user && !users.Contains(user))
                users.Add(user);
        }

        return users;
    }

    private static bool IsUniqueViolation(DbUpdateException ex) =>
        ex.InnerException is PostgresException { SqlState: "23505" };
}
