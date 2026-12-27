/**
 * Match history (§7). Mirrors `HistoryContracts.cs`.
 */
import { apiGet } from './client';
import { networkError } from './errors';
import type { GameType, MatchOutcome } from './sessions';

export const HISTORY_PAGE_SIZE = 20;

export type MatchHistoryItem = {
  matchId: string;
  sessionId: string;
  gameType: GameType;
  matchOutcome: MatchOutcome;
  /** 0.00-100.00 */
  performanceScore: number;
  /** int 1-5 */
  preMatchTiltLevel: number;
  /** int 1-5 */
  postMatchTiltLevel: number;
  loggedAt: string;
};

export type MatchHistoryResponse = {
  /** Newest first. */
  items: MatchHistoryItem[];
  /** 1-based. */
  page: number;
  pageSize: number;
  /** Matches visible to this user, after the limit. */
  totalCount: number;
  hasMore: boolean;
  /** 10 for free accounts, `null` for Pro. */
  historyLimit: number | null;
};

/** GET /api/v1/matches/history. */
export async function getMatchHistory(
  page: number,
  pageSize: number = HISTORY_PAGE_SIZE
): Promise<MatchHistoryResponse> {
  const { data } = await apiGet<MatchHistoryResponse>(
    `/matches/history?page=${page}&pageSize=${pageSize}`
  );
  if (!Array.isArray(data?.items)) {
    throw networkError();
  }
  return data;
}
