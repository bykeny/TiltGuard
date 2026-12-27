using System.Net;
using Microsoft.EntityFrameworkCore;
using Npgsql;
using TiltGuard.Tests.Infrastructure;

namespace TiltGuard.Tests.Integration;

[Collection(ApiCollection.Name)]
public sealed class HealthTests(ApiFixture api)
{
    [Fact]
    public async Task A_migrated_database_is_live_and_ready()
    {
        using var http = new HttpClient { BaseAddress = api.BaseAddress };

        Assert.Equal(HttpStatusCode.OK, (await http.GetAsync("/health")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await http.GetAsync("/health/ready")).StatusCode);
    }

    [Fact]
    public async Task A_database_without_the_schema_is_live_but_not_ready()
    {
        await api.WithDbAsync(db => db.Database.ExecuteSqlRawAsync("CREATE DATABASE unmigrated"));
        var connectionString = new NpgsqlConnectionStringBuilder(api.ConnectionString) { Database = "unmigrated" };

        await AssertLiveButNotReadyAsync(connectionString.ConnectionString);
    }

    [Fact]
    public async Task An_unreachable_database_is_live_but_not_ready() =>
        await AssertLiveButNotReadyAsync("Host=nowhere.invalid;Database=x;Username=x;Password=x");

    [Fact]
    public async Task The_probes_are_not_rate_limited()
    {
        using var http = new HttpClient { BaseAddress = api.BaseAddress };
        http.DefaultRequestHeaders.Add(ApiFactory.ClientIpHeader, api.NextClientIp());

        // More than the 120 a minute the default policy allows.
        for (var i = 0; i < 125; i++)
        {
            Assert.Equal(HttpStatusCode.OK, (await http.GetAsync("/health")).StatusCode);
            Assert.Equal(HttpStatusCode.OK, (await http.GetAsync("/health/ready")).StatusCode);
        }
    }

    private static async Task AssertLiveButNotReadyAsync(string connectionString)
    {
        await using var factory = new ApiFactory(connectionString);
        factory.StartServer();
        using var http = factory.CreateClient();

        Assert.Equal(HttpStatusCode.OK, (await http.GetAsync("/health")).StatusCode);
        Assert.Equal(HttpStatusCode.ServiceUnavailable, (await http.GetAsync("/health/ready")).StatusCode);
    }
}
