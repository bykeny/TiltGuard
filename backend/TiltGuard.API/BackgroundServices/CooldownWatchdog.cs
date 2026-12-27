using TiltGuard.Services;

namespace TiltGuard.BackgroundServices;

// Server-side authority on cooldown expiry (§1.2/§5.4): releases locks the user never confirmed,
// so nobody stays locked out just because ConfirmCooldownCompliance was never called.
public sealed class CooldownWatchdog(IServiceScopeFactory scopeFactory, ILogger<CooldownWatchdog> logger)
    : BackgroundService
{
    private static readonly TimeSpan TickInterval = TimeSpan.FromSeconds(5);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(TickInterval);

        while (await timer.WaitForNextTickAsync(stoppingToken))
        {
            try
            {
                await using var scope = scopeFactory.CreateAsyncScope();
                await scope.ServiceProvider.GetRequiredService<ICooldownService>().ReleaseExpiredAsync(stoppingToken);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                logger.LogError(ex, "CooldownWatchdog tick failed.");
            }
        }
    }
}
