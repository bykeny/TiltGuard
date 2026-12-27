using Microsoft.Extensions.DependencyInjection;
using TiltGuard.Domain;
using TiltGuard.Services;
using TiltGuard.Tests.Infrastructure;

namespace TiltGuard.Tests.Integration;

// Which matches the engine reads is decided by its queries, so these run them on real Postgres.
[Collection(ApiCollection.Name)]
public sealed class TiltEngineWindowTests(ApiFixture api)
{
    private static readonly DateTimeOffset Start = new(2026, 1, 1, 12, 0, 0, TimeSpan.Zero);

    private readonly User _user = new() { Email = $"{Guid.NewGuid():N}@example.com", PasswordHash = "x" };

    private GamingSession NewSession() => new() { UserId = _user.Id, GameType = GameType.Cs2, IsActive = false };

    private MatchLog Loss(GamingSession session, int minute) => new()
    {
        SessionId = session.Id,
        UserId = _user.Id,
        MatchOutcome = MatchOutcome.Loss,
        PerformanceScore = 50,
        PreMatchTiltLevel = 3,
        PostMatchTiltLevel = 4,
        LoggedAt = Start.AddMinutes(minute),
    };

    private static CooldownProtocol Cooldown(MatchLog match, StrategyType strategy, int? releasedAtMinute) => new()
    {
        MatchId = match.Id,
        DurationSeconds = 30,
        StrategyType = strategy,
        StartedAt = match.LoggedAt,
        ReleasedAt = releasedAtMinute is { } minute ? Start.AddMinutes(minute) : null,
    };

    private Task SeedAsync(params object[] entities) => api.WithDbAsync(async db =>
    {
        db.AddRange(entities);
        await db.SaveChangesAsync();
    });

    private async Task<TiltAssessment> AssessAsync(MatchLog match)
    {
        await using var scope = api.Factory.Services.CreateAsyncScope();
        return await scope.ServiceProvider.GetRequiredService<ITiltCalculationEngine>()
            .AssessAsync(match, CancellationToken.None);
    }

    [Fact]
    public async Task Matches_before_the_last_release_are_left_out_even_across_sessions()
    {
        var earlier = NewSession();
        var later = NewSession();
        var before = new[] { Loss(earlier, 1), Loss(earlier, 2), Loss(earlier, 3) };
        var after = Loss(later, 10);
        await SeedAsync(_user, earlier, later, before[0], before[1], before[2],
            Cooldown(before[2], StrategyType.Breathing, releasedAtMinute: 5), after);

        var result = await AssessAsync(after);

        Assert.Equal(1, result.WindowSize);
        Assert.Equal(1, result.ConsecutiveLosses);
        Assert.False(result.RequiresCooldown);
    }

    [Fact]
    public async Task Assessing_the_locking_match_again_gives_the_same_answer_after_its_release()
    {
        var session = NewSession();
        var losses = new[] { Loss(session, 1), Loss(session, 2), Loss(session, 3) };
        await SeedAsync(_user, session, losses[0], losses[1], losses[2],
            Cooldown(losses[2], StrategyType.Breathing, releasedAtMinute: 5));

        var result = await AssessAsync(losses[2]);

        Assert.Equal(3, result.WindowSize);
        Assert.True(result.RequiresCooldown);
    }

    [Fact]
    public async Task The_window_holds_only_the_five_newest_matches_and_none_from_the_future()
    {
        var session = NewSession();
        var losses = Enumerable.Range(1, 8).Select(i => Loss(session, i)).ToArray();
        await SeedAsync([_user, session, .. losses]);

        Assert.Equal(5, (await AssessAsync(losses[6])).WindowSize);
        Assert.Equal(2, (await AssessAsync(losses[1])).WindowSize);
    }

    [Fact]
    public async Task The_next_lock_in_a_session_rotates_to_another_strategy()
    {
        var session = NewSession();
        var first = new[] { Loss(session, 1), Loss(session, 2), Loss(session, 3) };
        var second = new[] { Loss(session, 10), Loss(session, 11), Loss(session, 12) };
        await SeedAsync(_user, session, first[0], first[1], first[2],
            Cooldown(first[2], StrategyType.Breathing, releasedAtMinute: 5),
            second[0], second[1], second[2]);

        var result = await AssessAsync(second[2]);

        Assert.Equal(StrategyType.Stretching, result.RecommendedCooldown!.StrategyType);
    }
}
