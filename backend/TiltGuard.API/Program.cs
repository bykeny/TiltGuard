using System.IdentityModel.Tokens.Jwt;
using System.Net;
using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using System.Threading.RateLimiting;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.AspNetCore.Diagnostics.HealthChecks;
using Microsoft.AspNetCore.HttpOverrides;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.AspNetCore.SignalR;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;
using Microsoft.IdentityModel.Tokens;
using Npgsql;
using TiltGuard.BackgroundServices;
using TiltGuard.Contracts;
using TiltGuard.Domain;
using TiltGuard.Hubs;
using TiltGuard.Infrastructure;
using TiltGuard.Services;

var builder = WebApplication.CreateBuilder(args);

// Add services to the container.
// Learn more about configuring OpenAPI at https://aka.ms/aspnet/openapi
builder.Services.AddOpenApi();

builder.Services.AddExceptionHandler<ApiExceptionHandler>();
// Off by default outside Development, where a malformed body would become a bare 400 instead of
// reaching ApiExceptionHandler and getting an error code.
builder.Services.Configure<RouteHandlerOptions>(o => o.ThrowOnBadRequest = true);
// An explicit null for a non-nullable field is a 400, not a NullReferenceException further in.
builder.Services.ConfigureHttpJsonOptions(o => o.SerializerOptions.RespectNullableAnnotations = true);

// X-Forwarded-* is honoured only when the direct peer is a configured proxy. With nothing
// configured the headers are ignored, so a client cannot spoof its way around the per-IP limit.
var knownProxies = builder.Configuration.GetSection("ForwardedHeaders:KnownProxies").Get<string[]>() ?? [];
var knownNetworks = builder.Configuration.GetSection("ForwardedHeaders:KnownNetworks").Get<string[]>() ?? [];
var trustForwardedHeaders = knownProxies.Length + knownNetworks.Length > 0;
if (trustForwardedHeaders)
{
    builder.Services.Configure<ForwardedHeadersOptions>(options =>
    {
        options.ForwardedHeaders = ForwardedHeaders.XForwardedFor | ForwardedHeaders.XForwardedProto;
        options.KnownProxies.Clear();       // drop the implicit loopback trust
        options.KnownIPNetworks.Clear();
        foreach (var proxy in knownProxies) options.KnownProxies.Add(IPAddress.Parse(proxy));
        foreach (var network in knownNetworks) options.KnownIPNetworks.Add(System.Net.IPNetwork.Parse(network));
    });
}

var dataSourceBuilder = new NpgsqlDataSourceBuilder(
    builder.Configuration.GetConnectionString("TiltGuard"));
dataSourceBuilder.MapEnum<PremiumStatus>("premium_status");
dataSourceBuilder.MapEnum<GameType>("game_type");
dataSourceBuilder.MapEnum<MatchOutcome>("match_outcome");
dataSourceBuilder.MapEnum<StrategyType>("strategy_type");
var dataSource = dataSourceBuilder.Build();

builder.Services.AddDbContextPool<TiltGuardDbContext>(o =>
    o.UseNpgsql(dataSource, npgsql =>
     {
         // When using a pre-built NpgsqlDataSource, Npgsql requires the enum mapping to be
         // registered a second time here (in addition to the NpgsqlDataSourceBuilder calls
         // above) - otherwise the EF layer silently falls back to sending enum values as
         // plain integers at runtime, even though HasPostgresEnum<T>() is declared in
         // OnModelCreating and the column's real Postgres type is the native enum.
         npgsql.MapEnum<PremiumStatus>("premium_status");
         npgsql.MapEnum<GameType>("game_type");
         npgsql.MapEnum<MatchOutcome>("match_outcome");
         npgsql.MapEnum<StrategyType>("strategy_type");
         npgsql.EnableRetryOnFailure(3);
     })
     .UseSnakeCaseNamingConvention());

builder.Services.Configure<JwtOptions>(builder.Configuration.GetSection(JwtOptions.SectionName));
builder.Services.Configure<RevenueCatOptions>(builder.Configuration.GetSection(RevenueCatOptions.SectionName));
builder.Services.AddSingleton<IValidateOptions<TiltEngineOptions>, TiltEngineOptionsValidator>();
builder.Services.AddOptions<TiltEngineOptions>()
    .BindConfiguration(TiltEngineOptions.SectionName)
    .ValidateOnStart();
builder.Services.AddScoped<IAuthService, AuthService>();
builder.Services.AddScoped<IEntitlementService, EntitlementService>();
builder.Services.AddScoped<ITiltCalculationEngine, TiltCalculationEngine>();
builder.Services.AddScoped<ISessionService, SessionService>();
builder.Services.AddScoped<IHistoryService, HistoryService>();
builder.Services.AddScoped<ICooldownService, CooldownService>();
builder.Services.AddHostedService<CooldownWatchdog>();

builder.Services.AddSignalR();

// Only /health/ready runs this; /health runs no checks at all (see the mappings below).
builder.Services.AddHealthChecks()
    .AddCheck<DatabaseReadinessCheck>("database", failureStatus: null, tags: ["ready"], timeout: TimeSpan.FromSeconds(5));

// Must be registered for Context.UserIdentifier to resolve at all - see SubClaimUserIdProvider
// for why the default NameIdentifier-based provider comes back null in this app (§4.4).
builder.Services.AddSingleton<IUserIdProvider, SubClaimUserIdProvider>();

var jwtSection = builder.Configuration.GetSection(JwtOptions.SectionName);
var jwtSecret = jwtSection["Secret"]
    ?? throw new InvalidOperationException("Jwt:Secret is not configured.");
var jwtIssuer = jwtSection["Issuer"]
    ?? throw new InvalidOperationException("Jwt:Issuer is not configured.");
var jwtAudience = jwtSection["Audience"]
    ?? throw new InvalidOperationException("Jwt:Audience is not configured.");

builder.Services.AddAuthentication(JwtBearerDefaults.AuthenticationScheme)
    .AddJwtBearer(options =>
    {
        // Keep short claim names ("sub", not the long ClaimTypes.NameIdentifier URI) on the
        // resulting ClaimsPrincipal - Context.UserIdentifier (SignalR, §4.3) and any future
        // [Authorize]-protected handler that reads the "sub" claim depend on this.
        options.MapInboundClaims = false;
        options.TokenValidationParameters = new TokenValidationParameters
        {
            ValidateIssuer = true,
            ValidIssuer = jwtIssuer,
            ValidateAudience = true,
            ValidAudience = jwtAudience,
            ValidateIssuerSigningKey = true,
            IssuerSigningKey = new SymmetricSecurityKey(Convert.FromBase64String(jwtSecret)),
            ValidateLifetime = true,
            ClockSkew = TimeSpan.Zero,
        };

        // SignalR's browser/mobile clients can't set an Authorization header on the WebSocket
        // handshake, so the JWT travels as an "access_token" query string param instead;
        // intercept it here and hand it to the bearer handler as if it were the header value.
        options.Events = new JwtBearerEvents
        {
            OnMessageReceived = context =>
            {
                if (context.HttpContext.Request.Path.StartsWithSegments("/hubs/tilt"))
                {
                    string? accessToken = context.HttpContext.Request.Query["access_token"];
                    if (!string.IsNullOrEmpty(accessToken))
                    {
                        context.Token = accessToken;
                    }
                }

                return Task.CompletedTask;
            },
            OnAuthenticationFailed = context =>
            {
                if (context.Exception is SecurityTokenExpiredException)
                    context.HttpContext.Items[ApiErrors.AuthFailureCodeKey] = "TOKEN_EXPIRED";

                return Task.CompletedTask;
            },
        };
    });

builder.Services.AddAuthorization();

builder.Services.AddRateLimiter(options =>
{
    // §1.3 rate limiting table. "auth": 10 requests/minute per client IP.
    options.AddPolicy("auth", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(ClientIp(httpContext), _ => PerMinute(10)));

    // "default": 120 requests/minute per user. Requests without a valid token are partitioned by
    // IP, so they are still bounded and never consume a real user's budget.
    options.AddPolicy("default", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            httpContext.User.FindFirstValue(JwtRegisteredClaimNames.Sub) is { } userId
                ? $"user:{userId}"
                : $"ip:{ClientIp(httpContext)}",
            _ => PerMinute(120)));

    options.RejectionStatusCode = StatusCodes.Status429TooManyRequests;
    options.OnRejected = async (context, ct) =>
    {
        if (context.Lease.TryGetMetadata(MetadataName.RetryAfter, out var retryAfter))
            context.HttpContext.Response.Headers.RetryAfter = ((int)Math.Ceiling(retryAfter.TotalSeconds)).ToString();

        await ApiErrors.WriteForStatusCodeAsync(context.HttpContext);
    };
});

var app = builder.Build();

// `dotnet TiltGuard.API.dll --migrate` brings the schema up to date and exits without serving;
// production compose runs it before the API starts. With nothing pending it changes nothing.
if (args.Contains("--migrate"))
{
    try
    {
        await using var scope = app.Services.CreateAsyncScope();
        await scope.ServiceProvider.GetRequiredService<TiltGuardDbContext>().Database.MigrateAsync();
        app.Logger.LogInformation("Database schema is up to date.");
    }
    catch (Exception ex)
    {
        app.Logger.LogCritical(ex, "Database migration failed.");
        Environment.ExitCode = 1;   // keeps the API from starting
    }

    await app.DisposeAsync();   // flushes the console logger
    return;
}

// Configure the HTTP request pipeline.
if (app.Environment.IsDevelopment())
{
    app.MapOpenApi();
}

if (trustForwardedHeaders)
{
    app.UseForwardedHeaders();
}

app.UseExceptionHandler(_ => { });
app.UseStatusCodePages(context => ApiErrors.WriteForStatusCodeAsync(context.HttpContext));
app.UseHttpsRedirection();
app.UseAuthentication();
// After authentication (unlike §1.3's listed order): the per-user policy needs the user's id.
app.UseRateLimiter();
app.UseAuthorization();

// Both probes are anonymous and sit outside the "/api/v1" group, so they never inherit its
// RequireAuthorization() or a rate limit.
// Liveness: 200 whenever the process can serve a request. Deliberately blind to the database, so a
// Postgres blip is never read as "the API needs restarting".
app.MapHealthChecks("/health", new HealthCheckOptions { Predicate = _ => false }).AllowAnonymous();
// Readiness: 503 until the database is reachable and fully migrated.
app.MapHealthChecks("/health/ready", new HealthCheckOptions { Predicate = check => check.Tags.Contains("ready") })
    .AllowAnonymous();

app.MapHub<TiltHub>("/hubs/tilt").RequireRateLimiting("default");

var auth = app.MapGroup("/api/v1/auth").RequireRateLimiting("auth");

auth.MapPost("/register", async (RegisterRequest request, IAuthService authService, HttpContext httpContext, CancellationToken ct) =>
{
    try
    {
        var result = await authService.RegisterAsync(request, ct);
        return Results.Created($"/api/v1/users/{result.UserId}", result);
    }
    catch (AuthException ex)
    {
        return ToErrorResult(ex, httpContext);
    }
});

auth.MapPost("/login", async (LoginRequest request, IAuthService authService, HttpContext httpContext, CancellationToken ct) =>
{
    try
    {
        var result = await authService.LoginAsync(request, ct);
        return Results.Ok(result);
    }
    catch (AuthException ex)
    {
        return ToErrorResult(ex, httpContext);
    }
});

auth.MapPost("/refresh", async (RefreshRequest request, IAuthService authService, HttpContext httpContext, CancellationToken ct) =>
{
    try
    {
        var result = await authService.RefreshAsync(request, ReadBearerToken(httpContext), ct);
        return Results.Ok(result);
    }
    catch (AuthException ex)
    {
        return ToErrorResult(ex, httpContext);
    }
});

auth.MapPost("/logout", async (IAuthService authService, HttpContext httpContext, CancellationToken ct) =>
{
    try
    {
        await authService.LogoutAsync(ReadBearerToken(httpContext), ct);
        return Results.NoContent();
    }
    catch (AuthException ex)
    {
        return ToErrorResult(ex, httpContext);
    }
});

var api = app.MapGroup("/api/v1").RequireAuthorization().RequireRateLimiting("default");

api.MapPost("/sessions/start", async (StartSessionRequest request, ISessionService sessionService, ClaimsPrincipal user, HttpContext httpContext, CancellationToken ct) =>
{
    try
    {
        var result = await sessionService.StartSessionAsync(GetUserId(user), request, ct);
        return Results.Created($"/api/v1/sessions/{result.SessionId}", result);
    }
    catch (SessionException ex)
    {
        return ToSessionErrorResult(ex, httpContext);
    }
});

api.MapGet("/sessions/active", async (ISessionService sessionService, ClaimsPrincipal user, CancellationToken ct) =>
{
    var result = await sessionService.GetActiveSessionAsync(GetUserId(user), ct);

    // 204, not 404: "you have no session open" is a valid answer to a valid question, not a
    // missing resource, and it saves the client from parsing an error envelope on the happy path.
    return result is null ? Results.NoContent() : Results.Ok(result);
});

api.MapPost("/sessions/end", async (EndSessionRequest request, ISessionService sessionService, ClaimsPrincipal user, HttpContext httpContext, CancellationToken ct) =>
{
    try
    {
        var result = await sessionService.EndSessionAsync(GetUserId(user), request, ct);
        return Results.Ok(result);
    }
    catch (SessionException ex)
    {
        return ToSessionErrorResult(ex, httpContext);
    }
});

api.MapPost("/matches/log", async (LogMatchRequest request, ISessionService sessionService, ClaimsPrincipal user, HttpContext httpContext, CancellationToken ct) =>
{
    try
    {
        var result = await sessionService.LogMatchAsync(GetUserId(user), request, ct);
        return Results.Created($"/api/v1/matches/{result.MatchId}", result);
    }
    catch (SessionException ex)
    {
        return ToSessionErrorResult(ex, httpContext);
    }
});

api.MapGet("/matches/history", async (IHistoryService history, ClaimsPrincipal user, HttpContext httpContext, CancellationToken ct,
    int page = 1, int pageSize = HistoryService.DefaultPageSize) =>
{
    try
    {
        return Results.Ok(await history.GetMatchHistoryAsync(GetUserId(user), page, pageSize, ct));
    }
    catch (SessionException ex)
    {
        return ToSessionErrorResult(ex, httpContext);
    }
});

api.MapGet("/me/entitlements", async (IEntitlementService entitlements, ClaimsPrincipal user, HttpContext httpContext, CancellationToken ct) =>
{
    // Read from the database, not from the JWT's "premium" claim: the claim is a snapshot taken
    // at login and an access token lives 15 minutes, so a webhook that just upgraded (or expired)
    // an account would not be reflected until the next refresh. §6.1 makes the server's stored
    // status the source of truth for gating.
    var result = await entitlements.GetEntitlementsAsync(GetUserId(user), ct);

    return result is null
        ? Results.Json(ApiErrors.Envelope("NOT_FOUND", "User not found.", httpContext), statusCode: StatusCodes.Status404NotFound)
        : Results.Ok(result);
});

// Anonymous, secret-gated (§6.2). Deliberately outside every rate-limit policy: throttling
// RevenueCat's delivery retries by IP would drop legitimate billing events on the floor.
app.MapPost("/api/v1/webhooks/revenuecat", async (
    RevenueCatEvent envelope,
    IEntitlementService entitlements,
    IOptions<RevenueCatOptions> revenueCatOptions,
    HttpContext httpContext,
    ILoggerFactory loggerFactory,
    CancellationToken ct) =>
{
    const long MaxUnixMilliseconds = 253_402_300_799_999; // DateTimeOffset.MaxValue

    var logger = loggerFactory.CreateLogger("RevenueCatWebhook");
    var configured = revenueCatOptions.Value.WebhookAuthHeader;

    // Fail closed. With no secret configured, `expected` would be empty and the constant-time
    // compare below would match an absent Authorization header - i.e. a misconfigured deployment
    // would silently expose entitlement writes to the internet.
    if (string.IsNullOrEmpty(configured))
    {
        logger.LogError("RevenueCat:WebhookAuthHeader is not configured; rejecting webhook delivery.");
        return Results.StatusCode(StatusCodes.Status503ServiceUnavailable);
    }

    var expected = Encoding.UTF8.GetBytes(configured);
    var actual = Encoding.UTF8.GetBytes(httpContext.Request.Headers.Authorization.ToString());
    if (actual.Length != expected.Length || !CryptographicOperations.FixedTimeEquals(actual, expected))
        return Results.Unauthorized();

    // Structural validation happens after auth so an unauthenticated caller cannot probe the
    // parser for shape differences.
    if (string.IsNullOrWhiteSpace(envelope.Event?.Id) || string.IsNullOrWhiteSpace(envelope.Event.Type))
        return Results.Json(
            ApiErrors.Envelope("VALIDATION_FAILED", "event.id and event.type are required.", httpContext),
            statusCode: StatusCodes.Status400BadRequest);

    if (envelope.Event.Id.Length > 64 || envelope.Event.Type.Length > 48)
        return Results.Json(
            ApiErrors.Envelope("VALIDATION_FAILED", "event.id or event.type exceeds the supported length.", httpContext),
            statusCode: StatusCodes.Status400BadRequest);

    // Always sent by RevenueCat. Without it an event cannot be ordered against the others, and
    // guessing could let a stale one overwrite a newer status.
    if (envelope.Event.EventTimestampMs is not (> 0 and <= MaxUnixMilliseconds))
        return Results.Json(
            ApiErrors.Envelope("VALIDATION_FAILED", "event.event_timestamp_ms is required and must be a valid timestamp.", httpContext),
            statusCode: StatusCodes.Status400BadRequest);

    var result = await entitlements.ProcessAsync(envelope, ct);

    // 200 for everything the ledger settled - redeliveries are absorbed by idempotency, so there
    // is nothing for RevenueCat to retry. A lost concurrency race is the one case where nothing
    // was committed, so it answers 503 to *ask* for the redelivery.
    return result == WebhookProcessingResult.Conflict
        ? Results.StatusCode(StatusCodes.Status503ServiceUnavailable)
        : Results.Ok();
})
.AllowAnonymous();

app.Run();

static Guid GetUserId(ClaimsPrincipal user) =>
    Guid.Parse(user.FindFirstValue(JwtRegisteredClaimNames.Sub)!);

static string? ReadBearerToken(HttpContext httpContext)
{
    var header = httpContext.Request.Headers.Authorization.ToString();
    return header.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase) ? header["Bearer ".Length..] : null;
}

static string ClientIp(HttpContext httpContext)
{
    var address = httpContext.Connection.RemoteIpAddress;
    // A dual-stack socket reports IPv4 clients as ::ffff:a.b.c.d; both spellings are one client.
    return (address is { IsIPv4MappedToIPv6: true } ? address.MapToIPv4() : address)?.ToString() ?? "unknown";
}

static FixedWindowRateLimiterOptions PerMinute(int permits) => new()
{
    PermitLimit = permits,
    Window = TimeSpan.FromMinutes(1),
    QueueLimit = 0,
};

static IResult ToErrorResult(AuthException ex, HttpContext httpContext) =>
    Results.Json(ApiErrors.Envelope(ex.Code, ex.Message, httpContext, ex.Details), statusCode: ex.StatusCode);

static IResult ToSessionErrorResult(SessionException ex, HttpContext httpContext) =>
    Results.Json(ApiErrors.Envelope(ex.Code, ex.Message, httpContext, ex.Details), statusCode: ex.StatusCode);
