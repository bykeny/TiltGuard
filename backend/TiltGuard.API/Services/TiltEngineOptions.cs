using Microsoft.Extensions.Options;

namespace TiltGuard.Services;

// Every tunable of the tilt engine and its cooldowns (§5.4), bound from the "TiltEngine" section.
// Defaults are the spec's values. The two arrays have none on purpose: the configuration binder
// appends to a non-empty default array instead of replacing it, so appsettings.json owns them.
public sealed class TiltEngineOptions
{
    public const string SectionName = "TiltEngine";

    // §5.2 evaluation
    public int WindowSize { get; init; } = 5;
    public double[] RecencyWeights { get; init; } = [];     // newest first, one per window slot
    public double[] StreakCurve { get; init; } = [];        // indexed by streak length, from 0
    public double StreakWeight { get; init; } = 0.35;
    public double TrajectoryWeight { get; init; } = 0.30;
    public double AbsoluteWeight { get; init; } = 0.20;
    public double DecayWeight { get; init; } = 0.15;
    public double PerfDecaySaturation { get; init; } = 8.0; // perf points lost per match
    public int ColdStartMatches { get; init; } = 3;         // fewer than this never locks
    public double ColdStartCap { get; init; } = 0.64;
    public double ElevatedThreshold { get; init; } = 0.40;
    public double CriticalThreshold { get; init; } = 0.65;
    public double LockThreshold { get; init; } = 0.85;

    // §5.3 prescription: clamp(Base + (T - CriticalThreshold) * PerPoint, Min, Max)
    public int BaseCooldownSeconds { get; init; } = 180;
    public int CooldownSecondsPerPoint { get; init; } = 1200;
    public int MinCooldownSeconds { get; init; } = 180;
    public int MaxCooldownSeconds { get; init; } = 900;
    public int BreathingStreak { get; init; } = 4;          // this many losses always means breathing

    // For tests: replaces the formula, and its minimum, with a fixed duration (30 s or more).
    public int? CooldownDurationOverrideSeconds { get; init; }

    // §5.4 release
    public double ComplianceFraction { get; init; } = 0.8;
    public int ReleaseGraceSeconds { get; init; } = 120;
}

// Runs at startup, so a bad value stops the deploy instead of failing the first match logged.
public sealed class TiltEngineOptionsValidator : IValidateOptions<TiltEngineOptions>
{
    // The ck_cooldown_duration CHECK constraint.
    private const int DbMinSeconds = 30;
    private const int DbMaxSeconds = 3600;

    public ValidateOptionsResult Validate(string? name, TiltEngineOptions o)
    {
        var errors = new List<string>();

        void Require(bool condition, string message)
        {
            if (!condition) errors.Add($"{TiltEngineOptions.SectionName}: {message}");
        }

        Require(o.WindowSize >= 1, "WindowSize must be at least 1.");
        Require(o.RecencyWeights.Length == o.WindowSize && o.RecencyWeights.All(w => w > 0),
            "RecencyWeights needs one positive weight per window slot.");
        Require(o.StreakCurve.Length == o.WindowSize + 1, "StreakCurve needs WindowSize + 1 entries.");
        Require(o.PerfDecaySaturation > 0, "PerfDecaySaturation must be positive.");
        Require(o.ElevatedThreshold < o.CriticalThreshold && o.CriticalThreshold < o.LockThreshold && o.LockThreshold <= 1,
            "thresholds must satisfy Elevated < Critical < Lock <= 1.");
        Require(o.ColdStartCap < o.LockThreshold, "ColdStartCap must be below LockThreshold.");
        Require(DbMinSeconds <= o.MinCooldownSeconds && o.MinCooldownSeconds <= o.MaxCooldownSeconds && o.MaxCooldownSeconds <= DbMaxSeconds,
            $"cooldown limits must satisfy {DbMinSeconds} <= Min <= Max <= {DbMaxSeconds}.");
        Require(o.CooldownDurationOverrideSeconds is null or (>= DbMinSeconds and <= DbMaxSeconds),
            $"CooldownDurationOverrideSeconds must be between {DbMinSeconds} and {DbMaxSeconds}.");
        Require(o.ComplianceFraction is > 0 and <= 1, "ComplianceFraction must be in (0, 1].");
        Require(o.ReleaseGraceSeconds >= 0, "ReleaseGraceSeconds must not be negative.");

        return errors.Count == 0 ? ValidateOptionsResult.Success : ValidateOptionsResult.Fail(errors);
    }
}
