import type { Player } from '../types.ts';

export type LeaderboardMode = 'weighted' | 'elo_gain';

export interface LeaderboardEntry {
  player: Player;
  /** Final 1-based leaderboard placement */
  rank: number;
  /** Smoothed win-loss score (higher is better; 3-0 > 1-0) */
  winScore: number;
  /** 1-based rank on win-loss ratio (average rank for ties) */
  winRank: number;
  /** Elo gained during the current event (rating - startingRating) */
  eloGain: number;
  /** 1-based rank on Elo gained during the event (average rank for ties) */
  eloGainRank: number;
  /** Weighted average rank position: (2/3)*winRank + (1/3)*eloGainRank (lower is better) */
  weightedRank: number;
}

/**
 * Computes a win-loss score with a minor Bayesian modifier favoring more games played,
 * so e.g. 3-0 (0.929) > 2-0 (0.900) > 1-0 (0.833) while staying faithful to win-loss ratio.
 */
export function computeWinLossScore(wins: number, losses: number): number {
  const games = wins + losses;
  if (games <= 0) return 0;
  const prior = 0.5;
  return (wins + prior * 0.5) / (games + prior);
}

function assignFractionalRanks<T>(
  items: T[],
  compare: (a: T, b: T) => number
): Map<T, number> {
  const sorted = [...items].sort(compare);
  const ranks = new Map<T, number>();
  let i = 0;
  while (i < sorted.length) {
    let j = i;
    while (j + 1 < sorted.length && compare(sorted[i], sorted[j + 1]) === 0) {
      j++;
    }
    const avgRank = (i + 1 + (j + 1)) / 2;
    for (let k = i; k <= j; k++) {
      ranks.set(sorted[k], avgRank);
    }
    i = j + 1;
  }
  return ranks;
}

/**
 * Computes the event leaderboard for all players who have played at least 1 set.
 *
 * - `weighted` mode (default):
 *   1) Win-loss ranking (with minor games-played modifier: 3-0 > 1-0) -> weight 2/3
 *   2) Event Elo gained ranking (rating - startingRating)             -> weight 1/3
 *   Final order: lowest weighted average rank position first.
 * - `elo_gain` mode:
 *   Pure ranking by most Elo gained during the event.
 */
export function computeEventLeaderboard(
  players: Player[],
  mode: LeaderboardMode = 'weighted'
): LeaderboardEntry[] {
  const eligible = players.filter((p) => p.gamesPlayed > 0);
  if (eligible.length === 0) return [];

  const meta = eligible.map((player) => ({
    player,
    winScore: computeWinLossScore(player.wins, player.losses),
    eloGain: player.rating - player.startingRating,
    pointDiff: player.pointsFor - player.pointsAgainst,
  }));

  // Ranking 1: Win-loss ratio with minor games-played modifier (higher is better)
  const winRankMap = assignFractionalRanks(meta, (a, b) => {
    if (Math.abs(b.winScore - a.winScore) > 1e-9) return b.winScore - a.winScore;
    if (b.player.gamesPlayed !== a.player.gamesPlayed) {
      return b.player.gamesPlayed - a.player.gamesPlayed;
    }
    return b.player.wins - b.player.losses - (a.player.wins - a.player.losses);
  });

  // Ranking 2: Elo gained during the event (higher is better)
  const eloGainRankMap = assignFractionalRanks(meta, (a, b) => b.eloGain - a.eloGain);

  const entries: LeaderboardEntry[] = meta.map((m) => {
    const winRank = winRankMap.get(m)!;
    const eloGainRank = eloGainRankMap.get(m)!;
    const weightedRank = (2 / 3) * winRank + (1 / 3) * eloGainRank;
    return {
      player: m.player,
      rank: 0,
      winScore: m.winScore,
      winRank,
      eloGain: m.eloGain,
      eloGainRank,
      weightedRank,
    };
  });

  entries.sort((a, b) => {
    if (mode === 'elo_gain') {
      if (b.eloGain !== a.eloGain) return b.eloGain - a.eloGain;
      if (a.weightedRank !== b.weightedRank) return a.weightedRank - b.weightedRank;
    } else {
      if (Math.abs(a.weightedRank - b.weightedRank) > 1e-9) {
        return a.weightedRank - b.weightedRank;
      }
      if (Math.abs(a.winRank - b.winRank) > 1e-9) return a.winRank - b.winRank;
      if (b.eloGain !== a.eloGain) return b.eloGain - a.eloGain;
    }
    const diffA = a.player.pointsFor - a.player.pointsAgainst;
    const diffB = b.player.pointsFor - b.player.pointsAgainst;
    if (diffB !== diffA) return diffB - diffA;
    return b.player.rating - a.player.rating;
  });

  return entries.map((e, idx) => ({
    ...e,
    rank: idx + 1,
  }));
}
