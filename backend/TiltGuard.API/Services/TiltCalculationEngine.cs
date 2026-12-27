using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;
using TiltGuard.Domain;
using TiltGuard.Infrastructure;

namespace TiltGuard.Services;

public enum RiskFlag { Stable, Elevated, Critical, LockRequired }

public sealed record RecommendedCooldown
{
    public required StrategyType StrategyType { get; init; }
    public required int DurationSeconds { get; init; }
    public required bool IsMandatory { get; init; }
}

public sealed record TiltAssessment
{
    public required double TiltCoefficient { get; init; }   // 0.00-1.00, §5.2 composite T
    public required RiskFlag RiskFlag { get; init; }
    public required int WindowSize { get; init; }
    public required int ConsecutiveLosses { get; init; }
    public required double Trajectory { get; init; }        // avg(post-pre) over window, 0-4 scale

    // Auxiliary diagnostics (not what drives RiskFlag/TiltCoefficient, which use the full
    // weighted composite below, but useful signal on their own).
    public required double RollingWinRate { get; init; }
    public required double AvgPostMatchTilt { get; init; }

    // True iff RiskFlag == LockRequired - the one flag §5.4 says "MUST trigger unconditional
    // cooldown". Critical is an advisory (non-mandatory) recommendation, not a lock.
    public required bool RequiresCooldown { get; init; }
    public RecommendedCooldown? RecommendedCooldown { get; init; }
}

public interface ITiltCalculationEngine
{
    // Assesses the player as of the moment `match` was logged. Later matches, cooldowns and
    // releases are excluded, so assessing the same match again gives the same answer - which is
    // what lets a retried log request return its original evaluation.
    Task<TiltAssessment> AssessAsync(MatchLog match, CancellationToken ct);
}

// Registered Scoped (not the Singleton the spec's architecture diagram calls for in §1.1/§5.5):
// this class injects TiltGuardDbContext directly to fetch its own window, and a Scoped EF
// DbContext cannot safely be injected into a Singleton (captive dependency). The math below is
// static and takes no dependencies, so it stays unit-testable on its own.
public sealed class TiltCalculationEngine(TiltGuardDbContext db, IOptions<TiltEngineOptions> options)
    : ITiltCalculationEngine
{
    private readonly TiltEngineOptions _o = options.Value;

    public async Task<TiltAssessment> AssessAsync(MatchLog match, CancellationToken ct)
    {
        // A finished cooldown wipes the slate: the losses that caused it must not cause the next
        // one too. Null when the player has never been released from a cooldown.
        var lastRelease = await db.Cooldowns.AsNoTracking()
            .Where(c => c.Match.UserId == match.UserId && c.ReleasedAt < match.LoggedAt)
            .MaxAsync(c => c.ReleasedAt, ct);

        var window = await db.MatchLogs.AsNoTracking()
            .Where(m => m.UserId == match.UserId
                     && m.LoggedAt <= match.LoggedAt
                     && (lastRelease == null || m.LoggedAt > lastRelease))
            .OrderByDescending(m => m.LoggedAt)
            .Take(_o.WindowSize)
            .Select(m => new MatchWindowEntry(m.MatchOutcome, m.PerformanceScore, m.PreMatchTiltLevel, m.PostMatchTiltLevel))
            .ToListAsync(ct);

        var assessment = Evaluate(window, _o);
        if (assessment.RiskFlag is not (RiskFlag.Critical or RiskFlag.LockRequired))
            return assessment;

        var usedStrategies = await db.Cooldowns.AsNoTracking()
            .Where(c => c.Match.SessionId == match.SessionId && c.Match.LoggedAt < match.LoggedAt)
            .Select(c => c.StrategyType)
            .ToListAsync(ct);

        return assessment with { RecommendedCooldown = PrescribeCooldown(assessment, usedStrategies, _o) };
    }

    // Pure, stateless, unit-testable - no I/O. window is newest -> oldest, matching §5.1.
    internal static TiltAssessment Evaluate(IReadOnlyList<MatchWindowEntry> window, TiltEngineOptions o)
    {
        var n = window.Count;

        if (n == 0)
        {
            return new TiltAssessment
            {
                TiltCoefficient = 0.0,
                RiskFlag = RiskFlag.Stable,
                WindowSize = 0,
                ConsecutiveLosses = 0,
                Trajectory = 0,
                RollingWinRate = 0,
                AvgPostMatchTilt = 0,
                RequiresCooldown = false,
            };
        }

        // ---- Factor 1: progressive loss streak ----
        var streak = 0;
        foreach (var m in window)
        {
            if (m.Outcome == MatchOutcome.Loss) streak++;
            else break;
        }
        var streakNorm = o.StreakCurve[Math.Min(streak, o.StreakCurve.Length - 1)];

        // ---- Factors 2 & 3: tilt trajectory and absolute tilt level ----
        var rw = Renormalize(o.RecencyWeights, n);
        var trajectorySum = 0.0;
        var absoluteNorm = 0.0;
        for (var i = 0; i < n; i++)
        {
            var delta = Math.Max(0, window[i].PostTilt - window[i].PreTilt);
            trajectorySum += delta * rw[i];
            absoluteNorm += (window[i].PostTilt - 1) / 4.0 * rw[i];
        }
        var trajectoryNorm = trajectorySum / 4.0; // 4 = max possible delta (5-1)

        // ---- Factor 4: performance decay slope ----
        var oldestToNewestPerf = window.Reverse().Select(m => (double)m.PerformanceScore).ToList();
        var slope = LeastSquaresSlope(oldestToNewestPerf);
        var decayNorm = Math.Clamp(-slope / o.PerfDecaySaturation, 0.0, 1.0);

        // ---- Composite ----
        var t = o.StreakWeight * streakNorm
              + o.TrajectoryWeight * trajectoryNorm
              + o.AbsoluteWeight * absoluteNorm
              + o.DecayWeight * decayNorm;

        // ---- Hard override rules (evaluated AFTER the composite; unconditional) ----
        var overrideA = streak >= 3 && window.Take(3).Count(m => m.PostTilt >= 4) >= 2;
        var overrideB = window[0].PostTilt == 5 && (window[0].PostTilt - window[0].PreTilt) >= 2;
        if (overrideA || overrideB) t = Math.Max(t, o.LockThreshold);

        // Cold start: never lock off too few data points (§5.4). Also what keeps the first matches
        // after a cooldown from locking again.
        if (n < o.ColdStartMatches) t = Math.Min(t, o.ColdStartCap);

        t = Math.Round(Math.Clamp(t, 0, 1), 2);

        var flag = t >= o.LockThreshold ? RiskFlag.LockRequired
            : t >= o.CriticalThreshold ? RiskFlag.Critical
            : t >= o.ElevatedThreshold ? RiskFlag.Elevated
            : RiskFlag.Stable;

        return new TiltAssessment
        {
            TiltCoefficient = t,
            RiskFlag = flag,
            WindowSize = n,
            ConsecutiveLosses = streak,
            Trajectory = Math.Round(trajectoryNorm * 4.0, 2),
            RollingWinRate = Math.Round(window.Count(m => m.Outcome == MatchOutcome.Win) / (double)n, 2),
            AvgPostMatchTilt = Math.Round(window.Average(m => m.PostTilt), 2),
            RequiresCooldown = flag == RiskFlag.LockRequired,
        };
    }

    // §5.3. usedStrategies: every cooldown already served this session, one entry each.
    internal static RecommendedCooldown PrescribeCooldown(
        TiltAssessment assessment, IReadOnlyCollection<StrategyType> usedStrategies, TiltEngineOptions o)
    {
        var scaled = o.BaseCooldownSeconds
            + (assessment.TiltCoefficient - o.CriticalThreshold) * o.CooldownSecondsPerPoint;
        var duration = o.CooldownDurationOverrideSeconds
            ?? Math.Clamp((int)Math.Round(scaled), o.MinCooldownSeconds, o.MaxCooldownSeconds);

        // Least used this session, so the coaching doesn't become wallpaper. MinBy keeps the first
        // of equals, which makes this array the spec's tie-break order.
        StrategyType[] rotation = [StrategyType.Breathing, StrategyType.Stretching, StrategyType.Hydration];
        var strategy = assessment.ConsecutiveLosses >= o.BreathingStreak
            ? StrategyType.Breathing
            : rotation.MinBy(candidate => usedStrategies.Count(used => used == candidate));

        return new RecommendedCooldown
        {
            StrategyType = strategy,
            DurationSeconds = duration,
            IsMandatory = assessment.RequiresCooldown,
        };
    }

    private static double[] Renormalize(double[] weights, int count)
    {
        var slice = weights.Take(count).ToArray();
        var sum = slice.Sum();
        return slice.Select(w => w / sum).ToArray();
    }

    // x = index (oldest=0 .. newest=|W|-1), y = perf(m).
    private static double LeastSquaresSlope(IReadOnlyList<double> yOldestToNewest)
    {
        var n = yOldestToNewest.Count;
        if (n < 2) return 0.0;

        var xMean = (n - 1) / 2.0;
        var yMean = yOldestToNewest.Average();

        double num = 0, den = 0;
        for (var i = 0; i < n; i++)
        {
            num += (i - xMean) * (yOldestToNewest[i] - yMean);
            den += (i - xMean) * (i - xMean);
        }

        return den == 0 ? 0.0 : num / den;
    }
}

public sealed record MatchWindowEntry(MatchOutcome Outcome, decimal PerformanceScore, short PreTilt, short PostTilt);
