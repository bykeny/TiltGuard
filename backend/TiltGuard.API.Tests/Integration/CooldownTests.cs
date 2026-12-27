using System.Net;
using System.Text.Json;
using Microsoft.AspNetCore.SignalR;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using TiltGuard.Hubs;
using TiltGuard.Services;
using TiltGuard.Tests.Infrastructure;

namespace TiltGuard.Tests.Integration;

[Collection(ApiCollection.Name)]
public sealed class CooldownTests(ApiFixture api)
{
    // Of a 30 s test cooldown, confirming opens at 24 s (80%) and the watchdog acts at 150 s.
    private const int Duration = ApiFactory.CooldownSeconds;
    private const int Grace = 120;

    private Task<int> CountMatchesAsync(Guid sessionId) =>
        api.WithDbAsync(db => db.MatchLogs.CountAsync(m => m.SessionId == sessionId));

    private Task<int> CountCooldownsAsync(Guid sessionId) =>
        api.WithDbAsync(db => db.Cooldowns.CountAsync(c => c.Match.SessionId == sessionId));

    [Fact]
    public async Task A_lock_refuses_new_matches_and_ending_the_session()
    {
        using var client = await TestClient.RegisterAsync(api);
        var session = await client.StartSessionAsync();
        var cooldownId = await client.LockAsync(session);

        var refused = (await client.LogAsync(session, "win", 2, 2))
            .ExpectError((HttpStatusCode)423, "COOLDOWN_LOCK_ACTIVE");
        var details = refused.Body.GetProperty("error").GetProperty("details");
        Assert.Equal(cooldownId, details.GetProperty("cooldownId").GetGuid());
        (await client.PostAsync("/api/v1/sessions/end", new { sessionId = session }))
            .ExpectError((HttpStatusCode)423, "COOLDOWN_LOCK_ACTIVE");

        var active = (await client.GetAsync("/api/v1/sessions/active")).Expect(HttpStatusCode.OK);
        var held = active.Body.GetProperty("activeCooldown");
        Assert.Equal(cooldownId, held.GetProperty("cooldownId").GetGuid());
        Assert.Equal(Duration, held.GetProperty("durationSeconds").GetInt32());
        Assert.Equal(3, await CountMatchesAsync(session));
    }

    [Fact]
    public async Task Four_parallel_lock_triggering_matches_create_one_lock()
    {
        using var client = await TestClient.RegisterAsync(api);
        var session = await client.StartSessionAsync();
        (await client.LogBadLossAsync(session)).Expect(HttpStatusCode.Created);
        (await client.LogBadLossAsync(session)).Expect(HttpStatusCode.Created);

        var results = await Task.WhenAll(
            Enumerable.Range(0, 4).Select(_ => client.LogBadLossAsync(session, Guid.NewGuid())));

        Assert.Single(results, r => r.Status == HttpStatusCode.Created);
        var refused = results.Where(r => r.Status == (HttpStatusCode)423).ToList();
        Assert.Equal(3, refused.Count);
        Assert.All(refused, r => Assert.Equal("COOLDOWN_LOCK_ACTIVE", r.ErrorCode));
        Assert.Equal(1, await CountCooldownsAsync(session));
        Assert.Equal(3, await CountMatchesAsync(session));
    }

    [Fact]
    public async Task Repeating_a_match_id_returns_the_original_without_a_row_or_a_push()
    {
        using var client = await TestClient.RegisterAsync(api);
        var session = await client.StartSessionAsync();
        await using var hub = await HubListener.ConnectAsync(api, client);
        await hub.JoinAsync(session);

        var id = Guid.NewGuid();
        var first = (await client.LogBadLossAsync(session, id)).Expect(HttpStatusCode.Created);
        var repeat = (await client.LogBadLossAsync(session, id)).Expect(HttpStatusCode.Created);

        Assert.Equal(first.Body.ToString(), repeat.Body.ToString());
        await hub.JoinAsync(session);
        Assert.Single(hub.Received<TiltAlertPayload>());
        Assert.Equal(1, await CountMatchesAsync(session));
    }

    [Fact]
    public async Task Retrying_the_match_that_caused_the_lock_is_not_refused_by_it()
    {
        using var client = await TestClient.RegisterAsync(api);
        var session = await client.StartSessionAsync();
        await using var hub = await HubListener.ConnectAsync(api, client);
        await hub.JoinAsync(session);
        (await client.LogBadLossAsync(session)).Expect(HttpStatusCode.Created);
        (await client.LogBadLossAsync(session)).Expect(HttpStatusCode.Created);

        var id = Guid.NewGuid();
        var first = (await client.LogBadLossAsync(session, id)).Expect(HttpStatusCode.Created);
        var repeat = (await client.LogBadLossAsync(session, id)).Expect(HttpStatusCode.Created);

        Assert.Equal(first.Body.ToString(), repeat.Body.ToString());
        Assert.NotEqual(JsonValueKind.Null,
            repeat.Body.GetProperty("tiltEvaluation").GetProperty("recommendedCooldown").GetProperty("cooldownId").ValueKind);
        await hub.JoinAsync(session);
        Assert.Equal(3, hub.Received<TiltAlertPayload>().Count);
        Assert.Single(hub.Received<CooldownLockPayload>());
        Assert.Equal(3, await CountMatchesAsync(session));
        Assert.Equal(1, await CountCooldownsAsync(session));
    }

    [Fact]
    public async Task Confirming_is_refused_before_80_percent_and_releases_after()
    {
        using var client = await TestClient.RegisterAsync(api);
        var session = await client.StartSessionAsync();
        await using var hub = await HubListener.ConnectAsync(api, client);
        await hub.JoinAsync(session);
        var cooldownId = await client.LockAsync(session);

        var engaged = (await hub.WaitForAsync<CooldownLockPayload>())[0];
        Assert.Equal(cooldownId, engaged.CooldownId);
        Assert.Equal(Duration * 0.8, (engaged.UnlockAtUtc - engaged.StartedAtUtc).TotalSeconds, precision: 3);

        foreach (var elapsed in new[] { 0.0, Duration * 0.7 })
        {
            await api.SetElapsedAsync(cooldownId, elapsed);
            var error = await Assert.ThrowsAsync<HubException>(() => hub.ConfirmAsync(cooldownId));
            Assert.Contains("COOLDOWN_NOT_READY", error.Message);
        }

        await api.SetElapsedAsync(cooldownId, Duration * 0.8);
        var released = await hub.ConfirmAsync(cooldownId);
        var again = await hub.ConfirmAsync(cooldownId);

        Assert.True(released.ComplianceVerified);
        Assert.Equal(released, again);
        await hub.JoinAsync(session);
        Assert.Equal(released, Assert.Single(hub.Received<CooldownReleasePayload>()));

        (await client.LogAsync(session, "win", 2, 2)).Expect(HttpStatusCode.Created);
        var summary = (await client.PostAsync("/api/v1/sessions/end", new { sessionId = session }))
            .Expect(HttpStatusCode.OK).Body.GetProperty("summary");
        Assert.Equal(1, summary.GetProperty("cooldownsTriggered").GetInt32());
        Assert.Equal(1, summary.GetProperty("cooldownsComplied").GetInt32());
    }

    [Fact]
    public async Task Another_account_cannot_confirm_the_lock_or_join_the_session()
    {
        using var owner = await TestClient.RegisterAsync(api);
        using var stranger = await TestClient.RegisterAsync(api);
        var session = await owner.StartSessionAsync();
        var cooldownId = await owner.LockAsync(session);
        await api.SetElapsedAsync(cooldownId, Duration);
        await using var hub = await HubListener.ConnectAsync(api, stranger);

        var confirm = await Assert.ThrowsAsync<HubException>(() => hub.ConfirmAsync(cooldownId));
        var join = await Assert.ThrowsAsync<HubException>(() => hub.JoinAsync(session));

        Assert.Contains("COOLDOWN_NOT_FOUND", confirm.Message);
        Assert.Contains("SESSION_NOT_FOUND_OR_NOT_OWNED", join.Message);
        (await owner.LogAsync(session, "win", 2, 2)).Expect((HttpStatusCode)423);
    }

    [Fact]
    public async Task The_watchdog_releases_only_after_the_duration_and_the_grace_period()
    {
        using var client = await TestClient.RegisterAsync(api);
        var session = await client.StartSessionAsync();
        await using var hub = await HubListener.ConnectAsync(api, client);
        await hub.JoinAsync(session);
        var cooldownId = await client.LockAsync(session);

        // Past 100% but inside the grace period: a sweep releases nothing and the lock still holds.
        await api.SetElapsedAsync(cooldownId, Duration + Grace - 10);
        await using (var scope = api.Factory.Services.CreateAsyncScope())
        {
            await scope.ServiceProvider.GetRequiredService<ICooldownService>().ReleaseExpiredAsync(default);
        }
        (await client.LogAsync(session, "win", 2, 2)).ExpectError((HttpStatusCode)423, "COOLDOWN_LOCK_ACTIVE");

        // Past the grace period: the hosted watchdog (every 5 s) releases it on its own.
        await api.SetElapsedAsync(cooldownId, Duration + Grace + 1);
        var released = Assert.Single(await hub.WaitForAsync<CooldownReleasePayload>());

        Assert.Equal(cooldownId, released.CooldownId);
        Assert.False(released.ComplianceVerified);
        Assert.False((await hub.ConfirmAsync(cooldownId)).ComplianceVerified);   // too late to count
        (await client.LogAsync(session, "win", 2, 2)).Expect(HttpStatusCode.Created);
    }

    [Fact]
    public async Task One_loss_after_a_release_does_not_lock_again()
    {
        using var client = await TestClient.RegisterAsync(api);
        var session = await client.StartSessionAsync();
        var cooldownId = await client.LockAsync(session);
        await api.SetElapsedAsync(cooldownId, Duration);
        await using var hub = await HubListener.ConnectAsync(api, client);
        await hub.ConfirmAsync(cooldownId);

        // The worst single match there is.
        var next = (await client.LogAsync(session, "loss", pre: 1, post: 5)).Expect(HttpStatusCode.Created);

        var evaluation = next.Body.GetProperty("tiltEvaluation");
        Assert.NotEqual("lockRequired", evaluation.GetProperty("riskFlag").GetString());
        Assert.Equal(1, evaluation.GetProperty("windowSize").GetInt32());
        Assert.Equal(1, await CountCooldownsAsync(session));
    }

    [Fact]
    public async Task Critical_tilt_gives_advice_and_no_lock()
    {
        using var client = await TestClient.RegisterAsync(api);
        var session = await client.StartSessionAsync();
        ApiResult last = null!;
        foreach (var performance in new[] { 80, 60, 40, 20 })
        {
            last = (await client.LogAsync(session, "loss", pre: 1, post: 3, performance))
                .Expect(HttpStatusCode.Created);
        }

        var evaluation = last.Body.GetProperty("tiltEvaluation");
        var advice = evaluation.GetProperty("recommendedCooldown");
        Assert.Equal("critical", evaluation.GetProperty("riskFlag").GetString());
        Assert.False(advice.GetProperty("isMandatory").GetBoolean());
        Assert.Equal(JsonValueKind.Null, advice.GetProperty("cooldownId").ValueKind);
        Assert.Equal(0, await CountCooldownsAsync(session));
        (await client.LogAsync(session, "win", 2, 2)).Expect(HttpStatusCode.Created);
    }
}
