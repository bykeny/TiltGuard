using System.Net;
using System.Net.Http.Json;
using Microsoft.EntityFrameworkCore;
using TiltGuard.Domain;
using TiltGuard.Tests.Infrastructure;

namespace TiltGuard.Tests.Integration;

[Collection(ApiCollection.Name)]
public sealed class WebhookTests(ApiFixture api)
{
    private const string Pro = "tiltguard_pro";

    private static readonly long Now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    private static string NewId() => Guid.NewGuid().ToString("N");

    private static object Event(
        string type, Guid user, long at, string? id = null, string environment = "PRODUCTION",
        string entitlement = Pro) => new
    {
        id = id ?? NewId(),
        type,
        app_user_id = user.ToString(),
        event_timestamp_ms = at,
        environment,
        entitlement_ids = new[] { entitlement },
    };

    private static Task<ApiResult> DeliverAsync(TestClient client, object body, string secret = ApiFactory.WebhookSecret) =>
        client.SendAsync(HttpMethod.Post, "/api/v1/webhooks/revenuecat",
            JsonContent.Create(new { api_version = "1.0", @event = body }), bearer: null,
            new Dictionary<string, string> { ["Authorization"] = secret });

    private Task<PremiumStatus> StatusAsync(TestClient client) => api.WithDbAsync(db =>
        db.Users.Where(u => u.Id == client.UserId).Select(u => u.PremiumStatus).SingleAsync());

    private async Task<TestClient> SubscriberAsync(long at)
    {
        var client = await TestClient.RegisterAsync(api);
        (await DeliverAsync(client, Event("INITIAL_PURCHASE", client.UserId, at))).Expect(HttpStatusCode.OK);
        Assert.Equal(PremiumStatus.Premium, await StatusAsync(client));
        return client;
    }

    [Fact]
    public async Task A_wrong_secret_is_refused_and_changes_nothing()
    {
        using var client = await TestClient.RegisterAsync(api);

        (await DeliverAsync(client, Event("INITIAL_PURCHASE", client.UserId, Now), "Bearer guess"))
            .ExpectError(HttpStatusCode.Unauthorized, "UNAUTHORIZED");

        Assert.Equal(PremiumStatus.Free, await StatusAsync(client));
    }

    [Fact]
    public async Task An_unrelated_entitlement_is_ignored()
    {
        using var client = await SubscriberAsync(Now);

        (await DeliverAsync(client, Event("EXPIRATION", client.UserId, Now + 1, entitlement: "other_product")))
            .Expect(HttpStatusCode.OK);

        Assert.Equal(PremiumStatus.Premium, await StatusAsync(client));
    }

    [Fact]
    public async Task A_sandbox_purchase_is_ignored_when_sandbox_events_are_off()
    {
        using var client = await TestClient.RegisterAsync(api);

        (await DeliverAsync(client, Event("INITIAL_PURCHASE", client.UserId, Now, environment: "SANDBOX")))
            .Expect(HttpStatusCode.OK);

        Assert.Equal(PremiumStatus.Free, await StatusAsync(client));
    }

    [Fact]
    public async Task An_older_event_does_not_override_a_newer_one()
    {
        using var client = await SubscriberAsync(Now);

        (await DeliverAsync(client, Event("EXPIRATION", client.UserId, Now - 60_000))).Expect(HttpStatusCode.OK);
        Assert.Equal(PremiumStatus.Premium, await StatusAsync(client));

        (await DeliverAsync(client, Event("EXPIRATION", client.UserId, Now + 60_000))).Expect(HttpStatusCode.OK);
        Assert.Equal(PremiumStatus.Expired, await StatusAsync(client));
    }

    [Fact]
    public async Task A_redelivered_event_is_not_applied_again()
    {
        using var client = await TestClient.RegisterAsync(api);
        var id = NewId();
        var purchase = Event("INITIAL_PURCHASE", client.UserId, Now, id);
        (await DeliverAsync(client, purchase)).Expect(HttpStatusCode.OK);
        await api.WithDbAsync(db => db.Users.Where(u => u.Id == client.UserId)
            .ExecuteUpdateAsync(set => set.SetProperty(u => u.PremiumStatus, PremiumStatus.Free)));

        (await DeliverAsync(client, purchase)).Expect(HttpStatusCode.OK);

        Assert.Equal(PremiumStatus.Free, await StatusAsync(client));
        Assert.Equal(1, await api.WithDbAsync(db => db.ProcessedWebhookEvents.CountAsync(e => e.EventId == id)));
    }

    [Fact]
    public async Task A_transfer_moves_pro_to_the_other_account()
    {
        using var from = await SubscriberAsync(Now);
        using var to = await TestClient.RegisterAsync(api);

        (await DeliverAsync(from, new
        {
            id = NewId(),
            type = "TRANSFER",
            event_timestamp_ms = Now + 1,
            transferred_from = new[] { from.UserId.ToString() },
            transferred_to = new[] { to.UserId.ToString(), "$RCAnonymousID:abc" },
        })).Expect(HttpStatusCode.OK);

        Assert.Equal(PremiumStatus.Free, await StatusAsync(from));
        Assert.Equal(PremiumStatus.Premium, await StatusAsync(to));
    }

    [Fact]
    public async Task A_transfer_between_unknown_ids_is_accepted()
    {
        using var client = new TestClient(api);

        (await DeliverAsync(client, new
        {
            id = NewId(),
            type = "TRANSFER",
            event_timestamp_ms = Now,
            transferred_from = new[] { "$RCAnonymousID:one" },
            transferred_to = new[] { Guid.NewGuid().ToString() },
        })).Expect(HttpStatusCode.OK);
    }

    [Fact]
    public async Task A_revenuecat_id_already_linked_elsewhere_is_not_a_500()
    {
        using var first = await TestClient.RegisterAsync(api);
        using var second = await TestClient.RegisterAsync(api);
        // The first account is linked to the second's user id, which is what the second's own
        // purchase then arrives under.
        await api.WithDbAsync(db => db.Users.Where(u => u.Id == first.UserId)
            .ExecuteUpdateAsync(set => set.SetProperty(u => u.RevenueCatAppUserId, second.UserId.ToString())));

        (await DeliverAsync(second, Event("INITIAL_PURCHASE", second.UserId, Now))).Expect(HttpStatusCode.OK);

        Assert.Equal(PremiumStatus.Premium, await StatusAsync(second));
        Assert.Equal(PremiumStatus.Free, await StatusAsync(first));
    }
}
