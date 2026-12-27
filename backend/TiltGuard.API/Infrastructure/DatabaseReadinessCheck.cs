using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Diagnostics.HealthChecks;

namespace TiltGuard.Infrastructure;

// Behind GET /health/ready: can the database be reached, and does it have every migration this
// build knows about?
public sealed class DatabaseReadinessCheck(TiltGuardDbContext db) : IHealthCheck
{
    public async Task<HealthCheckResult> CheckHealthAsync(
        HealthCheckContext context, CancellationToken cancellationToken = default)
    {
        // An unreachable database throws here (or lists every migration as pending), and the
        // health check service reports either as unhealthy.
        var pending = (await db.Database.GetPendingMigrationsAsync(cancellationToken)).Count();

        return pending == 0
            ? HealthCheckResult.Healthy()
            : new HealthCheckResult(context.Registration.FailureStatus, $"{pending} migration(s) not applied.");
    }
}
