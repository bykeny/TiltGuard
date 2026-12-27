using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Testcontainers.PostgreSql;
using TiltGuard.Infrastructure;

namespace TiltGuard.Tests.Infrastructure;

// One Postgres container and one API host for every test that needs them. Testcontainers
// publishes Postgres on a random host port and removes the container afterwards, so a
// developer's own database is never involved.
public sealed class ApiFixture : IAsyncLifetime
{
    private readonly PostgreSqlContainer _postgres = new PostgreSqlBuilder("postgres:16").Build();
    private ApiFactory? _factory;
    private int _nextAddress;

    public ApiFactory Factory => _factory ?? throw new InvalidOperationException("Not started.");

    public Uri BaseAddress { get; private set; } = null!;

    public string ConnectionString => _postgres.GetConnectionString();

    public async Task InitializeAsync()
    {
        await _postgres.StartAsync();

        _factory = new ApiFactory(_postgres.GetConnectionString());
        _factory.StartServer();
        using (var client = _factory.CreateClient())
            BaseAddress = client.BaseAddress!;

        await WithDbAsync(db => db.Database.MigrateAsync());
    }

    public async Task DisposeAsync()
    {
        if (_factory is not null)
            await _factory.DisposeAsync();
        await _postgres.DisposeAsync();
    }

    // A client address no other test has used, so no test spends another's rate limit.
    public string NextClientIp()
    {
        var n = Interlocked.Increment(ref _nextAddress);
        return $"10.{(n >> 16) & 255}.{(n >> 8) & 255}.{n & 255}";
    }

    public async Task<T> WithDbAsync<T>(Func<TiltGuardDbContext, Task<T>> work)
    {
        await using var scope = Factory.Services.CreateAsyncScope();
        return await work(scope.ServiceProvider.GetRequiredService<TiltGuardDbContext>());
    }

    public Task WithDbAsync(Func<TiltGuardDbContext, Task> work) =>
        WithDbAsync(async db =>
        {
            await work(db);
            return true;
        });

    // Makes a cooldown look as if it started this long ago. The server reads the clock against
    // started_at, so this stands in for waiting.
    public Task SetElapsedAsync(Guid cooldownId, double seconds) => WithDbAsync(db => db.Cooldowns
        .Where(c => c.Id == cooldownId)
        .ExecuteUpdateAsync(set => set.SetProperty(c => c.StartedAt, DateTimeOffset.UtcNow.AddSeconds(-seconds))));
}

[CollectionDefinition(Name)]
public sealed class ApiCollection : ICollectionFixture<ApiFixture>
{
    public const string Name = "api";
}
