namespace TiltGuard.Contracts;

// GET /api/v1/matches/history?page=1&pageSize=20

public sealed record MatchHistoryItem
{
    public required Guid MatchId { get; init; }
    public required Guid SessionId { get; init; }
    public required string GameType { get; init; }
    public required string MatchOutcome { get; init; }
    public required decimal PerformanceScore { get; init; }
    public required short PreMatchTiltLevel { get; init; }
    public required short PostMatchTiltLevel { get; init; }
    public required DateTimeOffset LoggedAt { get; init; }
}

public sealed record MatchHistoryResponse
{
    public required IReadOnlyList<MatchHistoryItem> Items { get; init; }   // newest first
    public required int Page { get; init; }                                // 1-based
    public required int PageSize { get; init; }
    public required int TotalCount { get; init; }                          // matches visible to this user, after the limit
    public required bool HasMore { get; init; }
    public required int? HistoryLimit { get; init; }                       // 10 for free accounts, null for Pro
}
