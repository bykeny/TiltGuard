using System.Net;
using System.Security.Cryptography;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.DependencyInjection;

namespace TiltGuard.Tests.Infrastructure;

// The real API on a loopback Kestrel port, pointed at a throwaway database.
public sealed class ApiFactory : WebApplicationFactory<Program>
{
    public const string ClientIpHeader = "X-Test-Client-IP";
    public const string Issuer = "https://tests.tiltguard.invalid";
    public const string Audience = "tiltguard-tests";
    public const string WebhookSecret = "Bearer test-webhook-secret";
    public const int CooldownSeconds = 30;   // the shortest the database accepts

    private readonly string _connectionString;

    public ApiFactory(string connectionString)
    {
        _connectionString = connectionString;
        UseKestrel(0);
    }

    public string JwtSecret { get; } = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32));

    protected override void ConfigureWebHost(IWebHostBuilder builder)
    {
        // Not "Development": that would load the developer's own appsettings.Development.json.
        builder.UseEnvironment("Testing");

        // UseSetting, because Program.cs reads these before the host is built.
        builder.UseSetting("ConnectionStrings:TiltGuard", _connectionString);
        builder.UseSetting("Jwt:Secret", JwtSecret);
        builder.UseSetting("Jwt:Issuer", Issuer);
        builder.UseSetting("Jwt:Audience", Audience);
        builder.UseSetting("RevenueCat:WebhookAuthHeader", WebhookSecret);
        builder.UseSetting("RevenueCat:AllowSandboxEvents", "false");
        builder.UseSetting("TiltEngine:CooldownDurationOverrideSeconds", CooldownSeconds.ToString());
        builder.UseSetting("Logging:LogLevel:Default", "Warning");
        // Every refused hub call is logged as a failure, and several tests are about refusals.
        builder.UseSetting("Logging:LogLevel:Microsoft.AspNetCore.SignalR.Internal.DefaultHubDispatcher", "None");

        builder.ConfigureServices(services => services.AddSingleton<IStartupFilter, ClientIpFilter>());
    }

    // Every test connection comes from 127.0.0.1, which would put them all in one rate-limit
    // partition. This lets each test client say which address it stands for.
    private sealed class ClientIpFilter : IStartupFilter
    {
        public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next) => app =>
        {
            app.Use((context, proceed) =>
            {
                if (IPAddress.TryParse(context.Request.Headers[ClientIpHeader], out var address))
                    context.Connection.RemoteIpAddress = address;

                return proceed(context);
            });
            next(app);
        };
    }
}
