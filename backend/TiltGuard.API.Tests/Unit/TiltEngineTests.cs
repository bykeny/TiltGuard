using Microsoft.Extensions.Configuration;
using TiltGuard.Domain;
using TiltGuard.Services;

namespace TiltGuard.Tests.Unit;

// The engine's pure half. Windows are newest first, as the engine reads them.
public sealed class TiltEngineTests
{
    private static readonly TiltEngineOptions Defaults = Load();

    private static TiltEngineOptions Load(params (string Key, string? Value)[] overrides) =>
        new ConfigurationBuilder()
            .AddJsonFile(Path.Combine(AppContext.BaseDirectory, "engine-defaults.json"))
            .AddInMemoryCollection(overrides.ToDictionary(o => $"TiltEngine:{o.Key}", o => o.Value))
            .Build()
            .GetSection(TiltEngineOptions.SectionName)
            .Get<TiltEngineOptions>()!;

    private static MatchWindowEntry Loss(short pre, short post, decimal performance = 50) =>
        new(MatchOutcome.Loss, performance, pre, post);

    private static MatchWindowEntry Win(short pre, short post, decimal performance = 50) =>
        new(MatchOutcome.Win, performance, pre, post);

    private static TiltAssessment Evaluate(params MatchWindowEntry[] window) =>
        TiltCalculationEngine.Evaluate(window, Defaults);

    [Fact]
    public void The_shipped_configuration_is_valid()
    {
        Assert.True(new TiltEngineOptionsValidator().Validate(null, Defaults).Succeeded);
    }

    // ---- scoring ----

    [Fact]
    public void An_empty_window_is_stable()
    {
        var result = Evaluate();

        Assert.Equal(0, result.TiltCoefficient);
        Assert.Equal(RiskFlag.Stable, result.RiskFlag);
        Assert.False(result.RequiresCooldown);
    }

    [Fact]
    public void The_composite_weighs_streak_trajectory_level_and_decay()
    {
        // Streak 2 -> 0.35; renormalized weights .4375/.3125/.25 give trajectory 0.1875 and level
        // 0.4375; performance falls 10 a match, past the saturation of 8, so decay is 1.
        // 0.35*0.35 + 0.30*0.1875 + 0.20*0.4375 + 0.15*1 = 0.41625
        var result = Evaluate(Loss(2, 3, 40), Loss(2, 3, 50), Win(2, 2, 60));

        Assert.Equal(0.42, result.TiltCoefficient);
        Assert.Equal(RiskFlag.Elevated, result.RiskFlag);
        Assert.Equal(3, result.WindowSize);
        Assert.Equal(2, result.ConsecutiveLosses);
        Assert.Equal(0.75, result.Trajectory);
        Assert.Equal(0.33, result.RollingWinRate);
        Assert.Equal(2.67, result.AvgPostMatchTilt);
    }

    [Fact]
    public void Five_calm_wins_are_stable()
    {
        var result = Evaluate(Win(3, 3), Win(3, 3), Win(3, 3), Win(3, 3), Win(3, 3));

        Assert.Equal(0.10, result.TiltCoefficient);   // only the absolute level: 0.20 * 0.5
        Assert.Equal(RiskFlag.Stable, result.RiskFlag);
    }

    [Fact]
    public void A_tilt_drop_does_not_count_against_a_rise()
    {
        var result = Evaluate(Win(5, 1), Win(5, 1), Win(5, 1));

        Assert.Equal(0, result.Trajectory);
        Assert.Equal(0, result.TiltCoefficient);
    }

    [Fact]
    public void Only_losses_since_the_last_win_make_a_streak()
    {
        Assert.Equal(1, Evaluate(Loss(2, 2), Win(2, 2), Loss(2, 2), Loss(2, 2)).ConsecutiveLosses);
        Assert.Equal(0, Evaluate(Win(2, 2), Loss(2, 2), Loss(2, 2)).ConsecutiveLosses);
    }

    // ---- thresholds ----

    // With only the streak weighted, the coefficient is the curve's value, so each side of every
    // threshold can be hit exactly.
    [Theory]
    [InlineData(0, 0.39, "Stable")]
    [InlineData(1, 0.40, "Elevated")]
    [InlineData(2, 0.64, "Elevated")]
    [InlineData(3, 0.65, "Critical")]
    [InlineData(4, 0.84, "Critical")]
    [InlineData(5, 0.85, "LockRequired")]
    public void Each_threshold_starts_its_band(int losses, double coefficient, string flag)
    {
        var options = Load(
            ("StreakWeight", "1"), ("TrajectoryWeight", "0"), ("AbsoluteWeight", "0"), ("DecayWeight", "0"),
            ("StreakCurve:0", "0.39"), ("StreakCurve:1", "0.40"), ("StreakCurve:2", "0.64"),
            ("StreakCurve:3", "0.65"), ("StreakCurve:4", "0.84"), ("StreakCurve:5", "0.85"));
        var window = Enumerable.Range(0, 5).Select(i => i < losses ? Loss(2, 2) : Win(2, 2)).ToArray();

        var result = TiltCalculationEngine.Evaluate(window, options);

        Assert.Equal(coefficient, result.TiltCoefficient);
        Assert.Equal(flag, result.RiskFlag.ToString());
        Assert.Equal(flag == "LockRequired", result.RequiresCooldown);
    }

    [Fact]
    public void Three_losses_with_two_at_high_tilt_force_a_lock()
    {
        var result = Evaluate(Loss(4, 4), Loss(4, 4), Loss(3, 3));

        Assert.Equal(0.85, result.TiltCoefficient);   // about 0.40 before the override
        Assert.True(result.RequiresCooldown);
    }

    [Fact]
    public void Three_losses_with_one_at_high_tilt_do_not()
    {
        Assert.False(Evaluate(Loss(4, 4), Loss(3, 3), Loss(3, 3)).RequiresCooldown);
    }

    [Fact]
    public void A_single_match_spike_to_five_forces_a_lock()
    {
        Assert.True(Evaluate(Loss(3, 5), Win(2, 2), Win(2, 2)).RequiresCooldown);
        Assert.False(Evaluate(Loss(4, 5), Win(2, 2), Win(2, 2)).RequiresCooldown);   // rose by 1 only
    }

    [Fact]
    public void Fewer_than_three_matches_never_lock()
    {
        foreach (var window in new[] { new[] { Loss(1, 5) }, [Loss(1, 5), Loss(1, 5)] })
        {
            var result = TiltCalculationEngine.Evaluate(window, Defaults);

            Assert.True(result.TiltCoefficient <= 0.64);
            Assert.False(result.RequiresCooldown);
        }
    }

    // ---- Critical is advice ----

    [Fact]
    public void Critical_recommends_a_break_that_is_not_mandatory()
    {
        // 0.35*0.9 + 0.30*0.5 + 0.20*0.5 + 0.15*1 = 0.715
        var result = Evaluate(Loss(1, 3, 20), Loss(1, 3, 40), Loss(1, 3, 60), Loss(1, 3, 80));
        var cooldown = TiltCalculationEngine.PrescribeCooldown(result, [], Defaults);

        Assert.Equal(RiskFlag.Critical, result.RiskFlag);
        Assert.False(result.RequiresCooldown);
        Assert.False(cooldown.IsMandatory);
    }

    // ---- duration ----

    private static TiltAssessment At(double coefficient, int losses = 3) => new()
    {
        TiltCoefficient = coefficient,
        RiskFlag = RiskFlag.LockRequired,
        WindowSize = 5,
        ConsecutiveLosses = losses,
        Trajectory = 0,
        RollingWinRate = 0,
        AvgPostMatchTilt = 0,
        RequiresCooldown = true,
    };

    [Theory]
    [InlineData(0.00, 180)]   // below the floor
    [InlineData(0.65, 180)]
    [InlineData(0.70, 240)]
    [InlineData(0.85, 420)]
    [InlineData(1.00, 600)]
    [InlineData(1.25, 900)]
    [InlineData(2.00, 900)]   // above the ceiling
    public void Duration_follows_the_formula_between_180_and_900_seconds(double coefficient, int seconds)
    {
        var cooldown = TiltCalculationEngine.PrescribeCooldown(At(coefficient), [], Defaults);

        Assert.Equal(seconds, cooldown.DurationSeconds);
    }

    [Theory]
    [InlineData(0.85)]
    [InlineData(1.00)]
    public void The_test_override_replaces_the_formula_and_its_minimum(double coefficient)
    {
        var options = Load(("CooldownDurationOverrideSeconds", "30"));

        Assert.Equal(30, TiltCalculationEngine.PrescribeCooldown(At(coefficient), [], options).DurationSeconds);
    }

    [Theory]
    [InlineData(29)]
    [InlineData(3601)]
    public void An_override_the_database_would_reject_fails_validation(int seconds)
    {
        var options = Load(("CooldownDurationOverrideSeconds", seconds.ToString()));

        Assert.True(new TiltEngineOptionsValidator().Validate(null, options).Failed);
    }

    // ---- strategy rotation ----

    [Theory]
    [InlineData("", "Breathing")]
    [InlineData("Breathing", "Stretching")]
    [InlineData("Breathing,Stretching", "Hydration")]
    [InlineData("Breathing,Stretching,Hydration", "Breathing")]
    [InlineData("Stretching", "Breathing")]
    [InlineData("Breathing,Breathing,Stretching,Hydration", "Stretching")]
    public void The_least_used_strategy_comes_next(string used, string expected)
    {
        var usedStrategies = used.Split(',', StringSplitOptions.RemoveEmptyEntries)
            .Select(Enum.Parse<StrategyType>).ToArray();

        var cooldown = TiltCalculationEngine.PrescribeCooldown(At(0.85), usedStrategies, Defaults);

        Assert.Equal(expected, cooldown.StrategyType.ToString());
    }

    [Theory]
    [InlineData(4)]
    [InlineData(5)]
    public void Four_or_more_losses_always_mean_breathing(int losses)
    {
        var cooldown = TiltCalculationEngine.PrescribeCooldown(
            At(0.9, losses), [StrategyType.Breathing, StrategyType.Breathing], Defaults);

        Assert.Equal(StrategyType.Breathing, cooldown.StrategyType);
    }
}
