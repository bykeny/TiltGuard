using Microsoft.AspNetCore.SignalR;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;
using Npgsql;
using TiltGuard.Contracts;
using TiltGuard.Domain;
using TiltGuard.Hubs;
using TiltGuard.Infrastructure;

namespace TiltGuard.Services;

public interface ISessionService
{
    Task<SessionStartResponse> StartSessionAsync(Guid userId, StartSessionRequest request, CancellationToken ct);
    Task<SessionEndResponse> EndSessionAsync(Guid userId, EndSessionRequest request, CancellationToken ct);
    Task<MatchLogResponse> LogMatchAsync(Guid userId, LogMatchRequest request, CancellationToken ct);
    Task<ActiveSessionDto?> GetActiveSessionAsync(Guid userId, CancellationToken ct);

    // Hub-facing (§4.3): returns null when the session does not exist or is not the caller's,
    // which is what lets TiltHub.JoinSession reject without leaking which of the two it was.
    Task<SessionStatePayload?> GetOwnedSessionStateAsync(Guid userId, Guid sessionId, CancellationToken ct);
}

public sealed class SessionService(
    TiltGuardDbContext db,
    ITiltCalculationEngine tiltEngine,
    IOptions<TiltEngineOptions> engineOptions,
    IHubContext<TiltHub, ITiltClient> hub,
    ILogger<SessionService> logger) : ISessionService
{
    private readonly TiltEngineOptions _engineOptions = engineOptions.Value;

    public async Task<SessionStartResponse> StartSessionAsync(Guid userId, StartSessionRequest request, CancellationToken ct)
    {
        if (!ApiEnumMapping.TryParseGameType(request.GameType, out var gameType))
            throw ValidationFailed("gameType", "Must be one of: cs2, lol, valorant, dota2, tanki_online, rocket_league, apex_legends, fortnite, other.");

        var activeSessionId = await db.Sessions.AsNoTracking()
            .Where(s => s.UserId == userId && s.IsActive)
            .Select(s => (Guid?)s.Id)
            .FirstOrDefaultAsync(ct);
        if (activeSessionId is { } existingId)
            throw SessionAlreadyActive(existingId);

        var session = new GamingSession { UserId = userId, GameType = gameType };
        db.Sessions.Add(session);

        try
        {
            await db.SaveChangesAsync(ct);
        }
        catch (DbUpdateException ex) when (IsUniqueViolation(ex))
        {
            // The partial unique index ux_sessions_one_active_per_user is the real guarantee;
            // the AnyAsync check above has a race window between two concurrent session starts.
            throw SessionAlreadyActive(null);
        }

        return new SessionStartResponse
        {
            SessionId = session.Id,
            GameType = gameType.ToApiString(),
            StartTime = session.StartTime,
            IsActive = session.IsActive,
        };
    }

    public async Task<SessionEndResponse> EndSessionAsync(Guid userId, EndSessionRequest request, CancellationToken ct)
    {
        // Same row lock as LogMatchAsync: without it a match could slip in after the summary was
        // computed, or trigger a cooldown on a session that is being closed.
        var strategy = db.Database.CreateExecutionStrategy();
        return await strategy.ExecuteAsync(async () =>
        {
            db.ChangeTracker.Clear();
            await using var tx = await db.Database.BeginTransactionAsync(ct);

            var session = await LockSessionAsync(userId, request.SessionId, ct);
            if (session is not { IsActive: true })
                throw NotFound();

            if (await GetActiveLockAsync(userId, ct) is { } activeLock)
                throw CooldownActive(activeLock);

            var matches = await db.MatchLogs.AsNoTracking()
                .Where(m => m.SessionId == session.Id)
                .Select(m => new { m.MatchOutcome, m.PerformanceScore, m.PostMatchTiltLevel })
                .ToListAsync(ct);

            var cooldownCompliance = await db.Cooldowns.AsNoTracking()
                .Where(c => c.Match.SessionId == session.Id)
                .Select(c => c.ComplianceVerified)
                .ToListAsync(ct);

            var endTime = DbClock.UtcNow;
            session.IsActive = false;
            session.EndTime = endTime;
            await db.SaveChangesAsync(ct);
            await tx.CommitAsync(ct);

            return new SessionEndResponse
            {
                SessionId = session.Id,
                EndTime = endTime,
                Summary = new SessionSummary
                {
                    MatchesPlayed = matches.Count,
                    Wins = matches.Count(m => m.MatchOutcome == MatchOutcome.Win),
                    Losses = matches.Count(m => m.MatchOutcome == MatchOutcome.Loss),
                    AvgPerformanceScore = matches.Count == 0 ? 0 : Math.Round((double)matches.Average(m => m.PerformanceScore), 2),
                    PeakTiltLevel = matches.Count == 0 ? 0 : matches.Max(m => (int)m.PostMatchTiltLevel),
                    CooldownsTriggered = cooldownCompliance.Count,
                    CooldownsComplied = cooldownCompliance.Count(complied => complied),
                },
            };
        });
    }

    public async Task<MatchLogResponse> LogMatchAsync(Guid userId, LogMatchRequest request, CancellationToken ct)
    {
        if (!ApiEnumMapping.TryParseMatchOutcome(request.MatchOutcome, out var outcome))
            throw ValidationFailed("matchOutcome", "Must be 'win' or 'loss'.");
        ValidateLogRequest(request);

        // Fixed before the execution strategy, which may run the delegate again: if the first run's
        // commit went through but its acknowledgement was lost, the re-run finds this id already
        // there and reports it as the original it is.
        var matchId = Guid.NewGuid();

        // EnableRetryOnFailure means EF's execution strategy owns retries; a manually-opened
        // transaction must be wrapped through it or EF throws at runtime ("execution strategy
        // does not support user-initiated transactions"). The match insert and the conditional
        // cooldown insert must commit atomically - a lock that fails to persist must not leave
        // an unguarded match log behind.
        var strategy = db.Database.CreateExecutionStrategy();
        var (match, assessment) = await strategy.ExecuteAsync(async () =>
        {
            db.ChangeTracker.Clear();
            await using var tx = await db.Database.BeginTransactionAsync(ct);

            // Serializes everything that can change this session. Concurrent requests queue here,
            // and each then sees whatever the previous one committed - including a new cooldown.
            var session = await LockSessionAsync(userId, request.SessionId, ct) ?? throw NotFound();

            // A repeat of a match already logged. Must come before the cooldown check: retrying
            // the match that *caused* the lock would otherwise be refused by that very lock, and
            // the client would never learn that it had been saved. Likewise before the is-active
            // check, for a retry that arrives after the session ended.
            var existing = await db.MatchLogs.AsNoTracking()
                .Include(m => m.Cooldown)
                .FirstOrDefaultAsync(m => m.SessionId == session.Id
                    && (m.Id == matchId
                        || (request.ClientMatchId != null && m.ClientMatchId == request.ClientMatchId)), ct);
            if (existing is not null)
                return (existing, await tiltEngine.AssessAsync(existing, ct));

            if (!session.IsActive)
                throw NotFound();

            // Circuit breaker: an active cooldown lock blocks match logging outright (§5.4).
            if (await GetActiveLockAsync(userId, ct) is { } activeLock)
                throw CooldownActive(activeLock);

            var created = new MatchLog
            {
                Id = matchId,
                SessionId = session.Id,
                UserId = userId,
                ClientMatchId = request.ClientMatchId,
                MatchOutcome = outcome,
                PerformanceScore = request.PerformanceScore,
                PreMatchTiltLevel = request.PreMatchTiltLevel,
                PostMatchTiltLevel = request.PostMatchTiltLevel,
                // Taken with the row lock held, so timestamp order is the order matches were
                // accepted in - which is the order the tilt engine reads them in.
                LoggedAt = DbClock.UtcNow,
            };
            db.MatchLogs.Add(created);
            await db.SaveChangesAsync(ct);

            var result = await tiltEngine.AssessAsync(created, ct);

            // Only LockRequired gets a row. Critical is advice: nothing to enforce or confirm.
            if (result is { RequiresCooldown: true, RecommendedCooldown: { } prescribed })
            {
                created.Cooldown = new CooldownProtocol
                {
                    MatchId = created.Id,
                    DurationSeconds = prescribed.DurationSeconds,
                    StrategyType = prescribed.StrategyType,
                    StartedAt = DbClock.UtcNow,
                };
                db.Cooldowns.Add(created.Cooldown);
                await db.SaveChangesAsync(ct);
            }

            await tx.CommitAsync(ct);
            return (created, result);
        });

        // §4.4 push path, deliberately after the commit: broadcasting from inside the transaction
        // would announce a match that a rollback then erased. A repeated request already had its
        // push the first time.
        if (match.Id == matchId)
            await PushTiltAlertAsync(match, assessment);

        var advice = AdviceFor(match.Cooldown, assessment);
        return new MatchLogResponse
        {
            MatchId = match.Id,
            LoggedAt = match.LoggedAt,
            TiltEvaluation = new TiltEvaluationResponse
            {
                TiltCoefficient = assessment.TiltCoefficient,
                RiskFlag = assessment.RiskFlag.ToApiString(),
                WindowSize = assessment.WindowSize,
                ConsecutiveLosses = assessment.ConsecutiveLosses,
                TiltTrajectory = assessment.Trajectory,
                RecommendedCooldown = advice is null ? null : new RecommendedCooldownResponse
                {
                    CooldownId = advice.CooldownId,
                    StrategyType = advice.StrategyType,
                    DurationSeconds = advice.DurationSeconds,
                    IsMandatory = advice.IsMandatory,
                },
            },
        };
    }

    // Takes the session's row lock, held until the surrounding transaction ends. Not composed with
    // further LINQ: EF would wrap the raw SQL in a subquery.
    private async Task<GamingSession?> LockSessionAsync(Guid userId, Guid sessionId, CancellationToken ct) =>
        (await db.Sessions
            .FromSql($"SELECT * FROM gaming_sessions WHERE id = {sessionId} AND user_id = {userId} FOR UPDATE")
            .ToListAsync(ct))
        .SingleOrDefault();

    // A lock is described by its stored row; advice exists only in the assessment and has no id.
    private static RecommendedCooldownAction? AdviceFor(CooldownProtocol? cooldown, TiltAssessment assessment) =>
        (cooldown, assessment.RecommendedCooldown) switch
        {
            ({ } row, _) => new RecommendedCooldownAction
            {
                CooldownId = row.Id,
                StrategyType = row.StrategyType.ToApiString(),
                DurationSeconds = row.DurationSeconds,
                IsMandatory = true,
            },
            (null, { } advice) => new RecommendedCooldownAction
            {
                CooldownId = null,
                StrategyType = advice.StrategyType.ToApiString(),
                DurationSeconds = advice.DurationSeconds,
                IsMandatory = false,
            },
            _ => null,
        };

    // Fire-and-report: the match is already durable and §3.6 embeds the same evaluation in the
    // 201 body precisely so the UI renders without waiting on this. A hub fault must therefore
    // never turn a successful write into a 500 - it degrades to "no live push this time".
    private async Task PushTiltAlertAsync(MatchLog match, TiltAssessment assessment)
    {
        try
        {
            var group = hub.Clients.Group(TiltHub.SessionGroup(match.SessionId));

            await group.ReceiveTiltAlert(new TiltAlertPayload
            {
                TiltCoefficient = assessment.TiltCoefficient,
                RiskFlag = assessment.RiskFlag.ToApiString(),
                ConsecutiveLosses = assessment.ConsecutiveLosses,
                TiltTrajectory = assessment.Trajectory,
                RecommendedCooldownAction = AdviceFor(match.Cooldown, assessment),
                EvaluatedAtUtc = match.LoggedAt,
            });

            if (match.Cooldown is { } cooldown)
            {
                var schedule = CooldownSchedule.For(cooldown, _engineOptions);
                await group.CooldownLockEngaged(new CooldownLockPayload
                {
                    CooldownId = cooldown.Id,
                    StrategyType = cooldown.StrategyType.ToApiString(),
                    DurationSeconds = cooldown.DurationSeconds,
                    StartedAtUtc = cooldown.StartedAt,
                    UnlockAtUtc = schedule.UnlockAt,
                    LockExpiresAtUtc = schedule.ExpiresAt,
                    AutoReleaseAtUtc = schedule.AutoReleaseAt,
                    CoachMessage = BuildCoachMessage(assessment.ConsecutiveLosses, cooldown),
                });
            }
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "Hub push failed for session {SessionId}; the match was still committed.", match.SessionId);
        }
    }

    private static string BuildCoachMessage(int consecutiveLosses, CooldownProtocol cooldown)
    {
        var minutes = (int)Math.Round(cooldown.DurationSeconds / 60.0);
        var length = cooldown.DurationSeconds < 60 ? $"{cooldown.DurationSeconds} seconds"
            : minutes == 1 ? "1 minute"
            : $"{minutes} minutes";
        var activity = cooldown.StrategyType switch
        {
            StrategyType.Breathing => "box breathing",
            StrategyType.Stretching => "stretching",
            StrategyType.Hydration => "hydration",
            _ => "recovery",
        };

        var streak = consecutiveLosses switch
        {
            0 => "Your tilt is spiking.",       // a tilt spike locks even after a win
            1 => "That loss put you over the line.",
            _ => $"{consecutiveLosses} losses in a row.",
        };

        return $"{streak} {length} of {activity} before queue.";
    }

    public async Task<ActiveSessionDto?> GetActiveSessionAsync(Guid userId, CancellationToken ct)
    {
        // ux_sessions_one_active_per_user (partial unique index) guarantees at most one row here,
        // so FirstOrDefault is exact rather than "pick any".
        var session = await db.Sessions.AsNoTracking()
            .Where(s => s.UserId == userId && s.IsActive)
            .Select(s => new
            {
                s.Id,
                s.GameType,
                s.StartTime,
                MatchesCount = s.Matches.Count,
            })
            .FirstOrDefaultAsync(ct);

        if (session is null)
            return null;

        var activeLock = await GetActiveLockAsync(userId, ct);

        return new ActiveSessionDto
        {
            SessionId = session.Id,
            GameType = session.GameType.ToApiString(),
            StartTime = session.StartTime,
            MatchesCount = session.MatchesCount,
            ActiveCooldown = activeLock is null ? null : await ToActiveCooldownAsync(activeLock, ct),
        };
    }

    private async Task<ActiveCooldownDto> ToActiveCooldownAsync(CooldownProtocol cooldown, CancellationToken ct)
    {
        // Re-assessed rather than stored: it only supplies the streak for the coach message, so the
        // app shows the same words after a restart as when the lock engaged.
        var assessment = await tiltEngine.AssessAsync(cooldown.Match, ct);
        var schedule = CooldownSchedule.For(cooldown, _engineOptions);

        return new ActiveCooldownDto
        {
            CooldownId = cooldown.Id,
            StrategyType = cooldown.StrategyType.ToApiString(),
            DurationSeconds = cooldown.DurationSeconds,
            StartedAtUtc = cooldown.StartedAt,
            UnlockAtUtc = schedule.UnlockAt,
            LockExpiresAtUtc = schedule.ExpiresAt,
            AutoReleaseAtUtc = schedule.AutoReleaseAt,
            CoachMessage = BuildCoachMessage(assessment.ConsecutiveLosses, cooldown),
        };
    }

    public async Task<SessionStatePayload?> GetOwnedSessionStateAsync(Guid userId, Guid sessionId, CancellationToken ct)
    {
        // Ownership - not liveness - is the gate. A client re-invoking JoinSession after a
        // reconnect should be told the session is Idle, not thrown a HubException, if it ended
        // while the socket was down.
        var session = await db.Sessions.AsNoTracking()
            .Where(s => s.Id == sessionId && s.UserId == userId)
            .Select(s => new
            {
                s.Id,
                s.IsActive,
                MatchesLogged = s.Matches.Count,
            })
            .FirstOrDefaultAsync(ct);

        if (session is null)
            return null;

        // Reuses the one definition of "active lock" rather than restating the predicate, so the
        // replayed state can never disagree with what LogMatchAsync enforces.
        var isLocked = await GetActiveLockAsync(userId, ct) is not null;

        return new SessionStatePayload
        {
            SessionId = session.Id,
            State = isLocked ? "CooldownLocked" : session.IsActive ? "InMatch" : "Idle",
            MatchesLogged = session.MatchesLogged,
        };
    }

    // ReleasedAt is the only thing that ends a lock. In particular the duration running out does
    // not: the lock holds through the grace period until the user confirms or the watchdog releases
    // it, so CooldownService's two release paths and this check can never disagree.
    private async Task<CooldownProtocol?> GetActiveLockAsync(Guid userId, CancellationToken ct) =>
        await db.Cooldowns.AsNoTracking()
            .Include(c => c.Match)
            .Where(c => c.Match.UserId == userId && c.ReleasedAt == null)
            .OrderByDescending(c => c.StartedAt)
            .FirstOrDefaultAsync(ct);

    private static void ValidateLogRequest(LogMatchRequest request)
    {
        var errors = new Dictionary<string, string[]>();

        if (request.PerformanceScore < 0 || request.PerformanceScore > 100)
            errors["performanceScore"] = ["Must be between 0 and 100."];
        if (request.PreMatchTiltLevel is < 1 or > 5)
            errors["preMatchTiltLevel"] = ["Must be between 1 and 5."];
        if (request.PostMatchTiltLevel is < 1 or > 5)
            errors["postMatchTiltLevel"] = ["Must be between 1 and 5."];

        if (errors.Count > 0)
            throw new SessionException("VALIDATION_FAILED", "One or more fields are invalid.", StatusCodes.Status400BadRequest, errors);
    }

    private static SessionException NotFound() =>
        new("NOT_FOUND", "Session not found.", StatusCodes.Status404NotFound);

    private static SessionException SessionAlreadyActive(Guid? activeSessionId) =>
        new("SESSION_ALREADY_ACTIVE", "You already have an active session.", StatusCodes.Status409Conflict,
            activeSessionId is { } id ? new { activeSessionId = id } : null);

    private SessionException CooldownActive(CooldownProtocol activeLock)
    {
        var schedule = CooldownSchedule.For(activeLock, _engineOptions);
        return new("COOLDOWN_LOCK_ACTIVE",
            "A mandatory cooldown is active. Confirm compliance or wait for it to be released before continuing.",
            StatusCodes.Status423Locked,
            new
            {
                cooldownId = activeLock.Id,
                unlockAtUtc = schedule.UnlockAt,
                lockExpiresAtUtc = schedule.ExpiresAt,
                autoReleaseAtUtc = schedule.AutoReleaseAt,
            });
    }

    private static SessionException ValidationFailed(string field, string message) =>
        new("VALIDATION_FAILED", "One or more fields are invalid.", StatusCodes.Status400BadRequest,
            new Dictionary<string, string[]> { [field] = [message] });

    private static bool IsUniqueViolation(DbUpdateException ex) =>
        ex.InnerException is PostgresException { SqlState: "23505" };
}
