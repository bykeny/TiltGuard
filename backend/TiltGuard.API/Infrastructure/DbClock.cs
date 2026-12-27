namespace TiltGuard.Infrastructure;

public static class DbClock
{
    // The current time at timestamptz precision (microseconds). .NET ticks are ten times finer, so
    // an untruncated value would change once it had been saved and read back - and a retried
    // request would then return a slightly different timestamp than the original did.
    public static DateTimeOffset UtcNow
    {
        get
        {
            var now = DateTimeOffset.UtcNow;
            return now.AddTicks(-(now.Ticks % TimeSpan.TicksPerMicrosecond));
        }
    }
}
