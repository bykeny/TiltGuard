using System.Net;
using System.Text;
using TiltGuard.Tests.Infrastructure;

namespace TiltGuard.Tests.Integration;

[Collection(ApiCollection.Name)]
public sealed class ErrorAndRateLimitTests(ApiFixture api)
{
    [Fact]
    public async Task Invalid_fields_are_a_400_that_names_them()
    {
        using var client = new TestClient(api);

        var result = (await client.PostAsync("/api/v1/auth/register", new { email = "nope", password = "short" }))
            .ExpectError(HttpStatusCode.BadRequest, "VALIDATION_FAILED");

        var details = result.Body.GetProperty("error").GetProperty("details");
        Assert.True(details.TryGetProperty("email", out _));
        Assert.True(details.TryGetProperty("password", out _));
    }

    [Theory]
    [InlineData("{ not json")]
    [InlineData("""{ "email": "a@example.com" }""")]
    [InlineData("""{ "email": null, "password": null }""")]
    public async Task A_malformed_body_is_a_400_with_a_code(string body)
    {
        using var client = new TestClient(api);

        (await client.SendAsync(HttpMethod.Post, "/api/v1/auth/login",
                new StringContent(body, Encoding.UTF8, "application/json"), bearer: null))
            .ExpectError(HttpStatusCode.BadRequest, "VALIDATION_FAILED");
    }

    [Fact]
    public async Task Missing_or_wrong_credentials_are_a_401_with_a_code()
    {
        using var client = await TestClient.RegisterAsync(api);

        (await client.SendAsync(HttpMethod.Get, "/api/v1/sessions/active", null, bearer: null))
            .ExpectError(HttpStatusCode.Unauthorized, "UNAUTHORIZED");
        (await client.PostAsync("/api/v1/auth/login", new { email = client.Email, password = "Wrong-passw0rd" }))
            .ExpectError(HttpStatusCode.Unauthorized, "INVALID_CREDENTIALS");
    }

    [Fact]
    public async Task An_unknown_route_is_a_404_with_a_code()
    {
        using var client = await TestClient.RegisterAsync(api);

        (await client.GetAsync("/api/v1/nothing-here")).ExpectError(HttpStatusCode.NotFound, "NOT_FOUND");
    }

    [Fact]
    public async Task The_eleventh_auth_request_from_one_address_is_a_429()
    {
        using var client = new TestClient(api);
        using var neighbour = new TestClient(api);
        var credentials = new { email = "nobody@example.com", password = "Wrong-passw0rd" };

        for (var i = 0; i < 10; i++)
        {
            (await client.PostAsync("/api/v1/auth/login", credentials)).Expect(HttpStatusCode.Unauthorized);
        }

        var limited = (await client.PostAsync("/api/v1/auth/login", credentials))
            .ExpectError(HttpStatusCode.TooManyRequests, "RATE_LIMITED");
        Assert.True(limited.Headers.RetryAfter?.Delta > TimeSpan.Zero);

        // With no proxy configured, claiming to be someone else changes nothing...
        (await client.SendAsync(HttpMethod.Post, "/api/v1/auth/login",
                System.Net.Http.Json.JsonContent.Create(credentials), bearer: null,
                new Dictionary<string, string> { ["X-Forwarded-For"] = "203.0.113.9" }))
            .ExpectError(HttpStatusCode.TooManyRequests, "RATE_LIMITED");

        // ...and another address has its own allowance.
        (await neighbour.PostAsync("/api/v1/auth/login", credentials))
            .ExpectError(HttpStatusCode.Unauthorized, "INVALID_CREDENTIALS");
    }
}
