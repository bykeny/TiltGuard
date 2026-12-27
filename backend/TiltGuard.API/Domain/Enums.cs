namespace TiltGuard.Domain;

public enum PremiumStatus { Free, Premium, GracePeriod, Expired }
public enum GameType { Cs2, Lol, Valorant, Dota2, TankiOnline, RocketLeague, ApexLegends, Fortnite, Other }
public enum MatchOutcome { Win, Loss }
public enum StrategyType { Breathing, Stretching, Hydration }

public static class PremiumStatusExtensions
{
    // §6.5's RequirePremium definition. A grace period still has access - that is the entire point
    // of one - so it must not be treated as lapsed.
    public static bool HasProAccess(this PremiumStatus status) =>
        status is PremiumStatus.Premium or PremiumStatus.GracePeriod;
}
