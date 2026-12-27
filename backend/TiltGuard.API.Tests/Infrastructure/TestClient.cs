using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;

namespace TiltGuard.Tests.Infrastructure;

public sealed record ApiResult(HttpStatusCode Status, JsonElement Body, HttpResponseHeaders Headers)
{
    // The `code` of the error envelope; null for a body that is not one.
    public string? ErrorCode =>
        Body.ValueKind == JsonValueKind.Object && Body.TryGetProperty("error", out var error)
            ? error.GetProperty("code").GetString()
            : null;

    public ApiResult Expect(HttpStatusCode status)
    {
        Assert.True(Status == status, $"Expected {(int)status}, got {(int)Status}: {Body}");
        return this;
    }

    public ApiResult ExpectError(HttpStatusCode status, string code)
    {
        Expect(status);
        Assert.Equal(code, ErrorCode);
        Assert.False(string.IsNullOrEmpty(Body.GetProperty("error").GetProperty("traceId").GetString()));
        return this;
    }
}

// One account talking to the API from its own address.
public sealed class TestClient : IDisposable
{
    public const string Password = "Sup3rSecret!pass";

    private readonly HttpClient _http;

    public TestClient(ApiFixture api)
    {
        Ip = api.NextClientIp();
        _http = new HttpClient { BaseAddress = api.BaseAddress };
        _http.DefaultRequestHeaders.Add(ApiFactory.ClientIpHeader, Ip);
    }

    public string Ip { get; }
    public string Email { get; } = $"{Guid.NewGuid():N}@example.com";
    public Guid UserId { get; private set; }
    public string AccessToken { get; set; } = "";
    public string RefreshToken { get; set; } = "";

    public static async Task<TestClient> RegisterAsync(ApiFixture api)
    {
        var client = new TestClient(api);
        var result = (await client.PostAsync("/api/v1/auth/register",
            new { email = client.Email, password = Password }, bearer: null)).Expect(HttpStatusCode.Created);
        client.UserId = result.Body.GetProperty("userId").GetGuid();
        client.AccessToken = result.Body.GetProperty("accessToken").GetString()!;
        client.RefreshToken = result.Body.GetProperty("refreshToken").GetString()!;
        return client;
    }

    public void Dispose() => _http.Dispose();

    public Task<ApiResult> GetAsync(string path) => SendAsync(HttpMethod.Get, path, null, AccessToken);

    public Task<ApiResult> PostAsync(string path, object? body = null) => PostAsync(path, body, AccessToken);

    public Task<ApiResult> PostAsync(string path, object? body, string? bearer) =>
        SendAsync(HttpMethod.Post, path, body is null ? null : JsonContent.Create(body), bearer);

    public Task<ApiResult> RefreshAsync(string refreshToken, string? accessToken = null) =>
        PostAsync("/api/v1/auth/refresh", new { refreshToken }, accessToken ?? AccessToken);

    public async Task<ApiResult> SendAsync(
        HttpMethod method, string path, HttpContent? content, string? bearer,
        IReadOnlyDictionary<string, string>? headers = null)
    {
        using var request = new HttpRequestMessage(method, path) { Content = content };
        if (bearer is not null)
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", bearer);
        foreach (var (name, value) in headers ?? new Dictionary<string, string>())
            request.Headers.TryAddWithoutValidation(name, value);

        using var response = await _http.SendAsync(request);
        var text = await response.Content.ReadAsStringAsync();
        var body = text.Length == 0 ? default : JsonDocument.Parse(text).RootElement.Clone();
        return new ApiResult(response.StatusCode, body, response.Headers);
    }

    // ---- session journey ----

    public async Task<Guid> StartSessionAsync(string gameType = "cs2") =>
        (await PostAsync("/api/v1/sessions/start", new { gameType }))
            .Expect(HttpStatusCode.Created).Body.GetProperty("sessionId").GetGuid();

    public Task<ApiResult> LogAsync(
        Guid sessionId, string outcome, int pre, int post, decimal performance = 50, Guid? clientMatchId = null) =>
        PostAsync("/api/v1/matches/log", new
        {
            sessionId,
            matchOutcome = outcome,
            performanceScore = performance,
            preMatchTiltLevel = pre,
            postMatchTiltLevel = post,
            clientMatchId,
        });

    // A loss bad enough that the third in a row locks (override A: 3 losses, 2 of them at tilt 4+).
    public Task<ApiResult> LogBadLossAsync(Guid sessionId, Guid? clientMatchId = null) =>
        LogAsync(sessionId, "loss", pre: 3, post: 4, clientMatchId: clientMatchId);

    // Logs three bad losses and returns the cooldown the third one caused.
    public async Task<Guid> LockAsync(Guid sessionId)
    {
        (await LogBadLossAsync(sessionId)).Expect(HttpStatusCode.Created);
        (await LogBadLossAsync(sessionId)).Expect(HttpStatusCode.Created);
        var third = (await LogBadLossAsync(sessionId)).Expect(HttpStatusCode.Created);

        var cooldown = third.Body.GetProperty("tiltEvaluation").GetProperty("recommendedCooldown");
        Assert.True(cooldown.GetProperty("isMandatory").GetBoolean());
        return cooldown.GetProperty("cooldownId").GetGuid();
    }
}
