using Microsoft.EntityFrameworkCore;
using TiltGuard.Contracts;
using TiltGuard.Domain;
using TiltGuard.Infrastructure;

namespace TiltGuard.Services;

public interface IHistoryService
{
    Task<MatchHistoryResponse> GetMatchHistoryAsync(Guid userId, int page, int pageSize, CancellationToken ct);
}

public sealed class HistoryService(TiltGuardDbContext db) : IHistoryService
{
    public const int DefaultPageSize = 20;
    private const int MaxPageSize = 50;
    private const int FreeMatchLimit = 10;

    public async Task<MatchHistoryResponse> GetMatchHistoryAsync(Guid userId, int page, int pageSize, CancellationToken ct)
    {
        var errors = new Dictionary<string, string[]>();
        if (page < 1) errors["page"] = ["Must be 1 or greater."];
        if (pageSize is < 1 or > MaxPageSize) errors["pageSize"] = [$"Must be between 1 and {MaxPageSize}."];
        if (errors.Count > 0)
            throw new SessionException("VALIDATION_FAILED", "One or more fields are invalid.", StatusCodes.Status400BadRequest, errors);

        // From the database, not the JWT's "premium" claim, which can be 15 minutes out of date.
        var status = await db.Users.AsNoTracking()
            .Where(u => u.Id == userId)
            .Select(u => (PremiumStatus?)u.PremiumStatus)
            .FirstOrDefaultAsync(ct)
            ?? throw new SessionException("NOT_FOUND", "User not found.", StatusCodes.Status404NotFound);

        int? limit = status.HasProAccess() ? null : FreeMatchLimit;

        // Id breaks ties, so a match can never land on two pages or on none.
        IQueryable<MatchLog> visible = db.MatchLogs.AsNoTracking()
            .Where(m => m.UserId == userId)
            .OrderByDescending(m => m.LoggedAt).ThenByDescending(m => m.Id);

        // The limit is applied before paging, so every page is cut from the same ten rows and no
        // combination of page and pageSize can reach past them.
        if (limit is { } max)
            visible = visible.Take(max);

        var totalCount = await visible.CountAsync(ct);
        var offset = (page - 1L) * pageSize;    // long: page can be as large as int.MaxValue

        var rows = offset >= totalCount
            ? []
            : await visible
                .OrderByDescending(m => m.LoggedAt).ThenByDescending(m => m.Id)
                .Skip((int)offset)
                .Take(pageSize)
                .Select(m => new
                {
                    m.Id,
                    m.SessionId,
                    m.Session.GameType,
                    m.MatchOutcome,
                    m.PerformanceScore,
                    m.PreMatchTiltLevel,
                    m.PostMatchTiltLevel,
                    m.LoggedAt,
                })
                .ToListAsync(ct);

        return new MatchHistoryResponse
        {
            Items = rows.Select(m => new MatchHistoryItem
            {
                MatchId = m.Id,
                SessionId = m.SessionId,
                GameType = m.GameType.ToApiString(),
                MatchOutcome = m.MatchOutcome.ToApiString(),
                PerformanceScore = m.PerformanceScore,
                PreMatchTiltLevel = m.PreMatchTiltLevel,
                PostMatchTiltLevel = m.PostMatchTiltLevel,
                LoggedAt = m.LoggedAt,
            }).ToList(),
            Page = page,
            PageSize = pageSize,
            TotalCount = totalCount,
            HasMore = offset + rows.Count < totalCount && rows.Count > 0,
            HistoryLimit = limit,
        };
    }
}
