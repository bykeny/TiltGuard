using System.Net;
using TiltGuard.Domain;
using TiltGuard.Tests.Infrastructure;

namespace TiltGuard.Tests.Integration;

[Collection(ApiCollection.Name)]
public sealed class HistoryTests(ApiFixture api)
{
    private const int Played = 12;

    // Calm wins, so nothing locks. The performance score numbers them, oldest first.
    private async Task<TestClient> PlayerWithMatchesAsync()
    {
        var client = await TestClient.RegisterAsync(api);
        var session = await client.StartSessionAsync();
        for (var i = 1; i <= Played; i++)
        {
            (await client.LogAsync(session, "win", 2, 2, performance: i)).Expect(HttpStatusCode.Created);
        }

        return client;
    }

    private static async Task<(int[] Scores, ApiResult Result)> PageAsync(TestClient client, string query)
    {
        var result = (await client.GetAsync($"/api/v1/matches/history{query}")).Expect(HttpStatusCode.OK);
        var scores = result.Body.GetProperty("items").EnumerateArray()
            .Select(item => (int)item.GetProperty("performanceScore").GetDecimal()).ToArray();
        return (scores, result);
    }

    [Fact]
    public async Task A_free_account_sees_its_last_ten_however_it_pages()
    {
        using var client = await PlayerWithMatchesAsync();
        var newestTen = Enumerable.Range(3, 10).Reverse().ToArray();

        var (all, result) = await PageAsync(client, "?pageSize=50");
        Assert.Equal(newestTen, all);
        Assert.Equal(10, result.Body.GetProperty("totalCount").GetInt32());
        Assert.Equal(10, result.Body.GetProperty("historyLimit").GetInt32());
        Assert.False(result.Body.GetProperty("hasMore").GetBoolean());

        var walked = new List<int>();
        for (var page = 1; page <= 6; page++)
        {
            walked.AddRange((await PageAsync(client, $"?page={page}&pageSize=3")).Scores);
        }
        Assert.Equal(newestTen, walked);

        Assert.Empty((await PageAsync(client, "?page=2&pageSize=10")).Scores);
        Assert.Empty((await PageAsync(client, "?page=2&pageSize=50")).Scores);
        Assert.Empty((await PageAsync(client, $"?page={int.MaxValue}&pageSize=50")).Scores);
        (await client.GetAsync("/api/v1/matches/history?pageSize=51"))
            .ExpectError(HttpStatusCode.BadRequest, "VALIDATION_FAILED");
        (await client.GetAsync("/api/v1/matches/history?page=0"))
            .ExpectError(HttpStatusCode.BadRequest, "VALIDATION_FAILED");
    }

    // Set in the database, with the access token still claiming Free: the server reads the row.
    [Theory]
    [InlineData(PremiumStatus.Premium, null, Played)]
    [InlineData(PremiumStatus.GracePeriod, null, Played)]
    [InlineData(PremiumStatus.Expired, 10, 10)]
    public async Task The_limit_follows_the_stored_plan(PremiumStatus status, int? limit, int visible)
    {
        using var client = await PlayerWithMatchesAsync();
        await api.WithDbAsync(async db =>
        {
            (await db.Users.FindAsync(client.UserId))!.PremiumStatus = status;
            await db.SaveChangesAsync();
        });

        var (scores, result) = await PageAsync(client, "?pageSize=50");

        Assert.Equal(visible, scores.Length);
        var historyLimit = result.Body.GetProperty("historyLimit");
        Assert.Equal(limit, historyLimit.ValueKind == System.Text.Json.JsonValueKind.Null ? null : historyLimit.GetInt32());
    }
}
