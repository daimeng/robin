import { TARGET_SET_POINTS } from '../types.ts';
import type { Match, Player } from '../types.ts';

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

export interface EventAwards {
  /** Top 3 players in weighted leaderboard order (Gold, Silver, Bronze) */
  podium: LeaderboardEntry[];
  /** Player(s) with the highest positive Elo gain during the event */
  mostEloGained: { players: Player[]; eloGain: number } | null;
  /** Player(s) with the most wins during the event */
  mostWins: { players: Player[]; wins: number } | null;
  /** Single set with the highest combined points */
  marathonSet: {
    playerA: Player;
    playerB: Player;
    scoreA: number;
    scoreB: number;
    totalPoints: number;
  } | null;
  /** Opponent(s) with the highest win rate (min 1 win) against the #1 champion */
  archNemesis: {
    players: Player[];
    champion: Player;
    wins: number;
    games: number;
    winRate: number;
  } | null;
  /** Winner who overcame the largest pre-match Elo deficit */
  giantSlayer: {
    winner: Player;
    opponent: Player;
    eloGap: number;
    score: string;
  } | null;
  /** Player(s) with the most wins in tight 2-point sets */
  clutchFinisher: { players: Player[]; clutchWins: number } | null;
  /** Player(s) with the longest consecutive win streak (>= 2) */
  hotStreak: { players: Player[]; streak: number } | null;
  /** Player(s) who played the most sets */
  ironPaddle: { players: Player[]; games: number } | null;
  /** Single set with the largest point margin (tiebreak: lowest loser score, highest loser Elo) */
  biggestBlowout: {
    winner: Player;
    loser: Player;
    margin: number;
    score: string;
    loserRatingBefore: number;
  } | null;
  /** Player(s) with the highest positive net point differential */
  pointMachine: { players: Player[]; pointDiff: number } | null;
}

/**
 * Computes the end-of-event podium (top 3) plus all club-night achievement callouts.
 */
export function computeEventAwards(
  players: Player[],
  eventMatches: Match[] = []
): EventAwards {
  const leaderboard = computeEventLeaderboard(players, 'weighted');
  const podium = leaderboard.slice(0, 3);
  const played = players.filter((p) => p.gamesPlayed > 0);
  const playerById = new Map(players.map((p) => [p.id, p]));

  const completed = [...eventMatches]
    .filter((m) => m.status === 'completed' && m.scoreA !== null && m.scoreB !== null)
    .sort((a, b) => (a.completedAt ?? a.startedAt) - (b.completedAt ?? b.startedAt));

  // Most Elo Gained
  let mostEloGained: EventAwards['mostEloGained'] = null;
  let maxGain = 0;
  for (const p of played) {
    const gain = p.rating - p.startingRating;
    if (gain > maxGain) {
      maxGain = gain;
      mostEloGained = { players: [p], eloGain: gain };
    } else if (gain > 0 && gain === maxGain && mostEloGained) {
      mostEloGained.players.push(p);
    }
  }

  // Most Wins
  let mostWins: EventAwards['mostWins'] = null;
  let maxW = 0;
  for (const p of played) {
    if (p.wins > maxW) {
      maxW = p.wins;
      mostWins = { players: [p], wins: p.wins };
    } else if (p.wins > 0 && p.wins === maxW && mostWins) {
      mostWins.players.push(p);
    }
  }

  // Iron Paddle (Most Sets Played)
  let ironPaddle: EventAwards['ironPaddle'] = null;
  let maxGames = 0;
  for (const p of played) {
    if (p.gamesPlayed > maxGames) {
      maxGames = p.gamesPlayed;
      ironPaddle = { players: [p], games: p.gamesPlayed };
    } else if (p.gamesPlayed > 0 && p.gamesPlayed === maxGames && ironPaddle) {
      ironPaddle.players.push(p);
    }
  }

  // Point Machine (Best Net Point Differential)
  let pointMachine: EventAwards['pointMachine'] = null;
  let maxPtDiff = 0;
  for (const p of played) {
    const diff = p.pointsFor - p.pointsAgainst;
    if (diff > maxPtDiff) {
      maxPtDiff = diff;
      pointMachine = { players: [p], pointDiff: diff };
    } else if (diff > 0 && diff === maxPtDiff && pointMachine) {
      pointMachine.players.push(p);
    }
  }

  // Match-derived awards
  let marathonSet: EventAwards['marathonSet'] = null;
  let giantSlayer: EventAwards['giantSlayer'] = null;
  let biggestBlowout: EventAwards['biggestBlowout'] = null;
  const clutchCounts = new Map<string, number>();
  const curStreak = new Map<string, number>();
  const bestStreak = new Map<string, number>();
  const champ = podium[0]?.player;
  const vsChamp = new Map<string, { wins: number; games: number }>();

  for (const m of completed) {
    const pA = playerById.get(m.playerAId);
    const pB = playerById.get(m.playerBId);
    if (!pA || !pB) continue;
    const scoreA = m.scoreA!;
    const scoreB = m.scoreB!;
    const aWon = scoreA > scoreB;
    const winner = aWon ? pA : pB;
    const loser = aWon ? pB : pA;
    const winScore = aWon ? scoreA : scoreB;
    const loseScore = aWon ? scoreB : scoreA;
    const totalPoints = scoreA + scoreB;
    const margin = winScore - loseScore;

    // Marathon Set (only awarded for deuce sets past 11 points)
    if (
      winScore > TARGET_SET_POINTS &&
      (!marathonSet || totalPoints > marathonSet.totalPoints)
    ) {
      marathonSet = { playerA: pA, playerB: pB, scoreA, scoreB, totalPoints };
    }

    // Giant Slayer (underdog beat higher-rated opponent)
    const winnerRatingBefore = aWon ? m.ratingBeforeA : m.ratingBeforeB;
    const loserRatingBefore = aWon ? m.ratingBeforeB : m.ratingBeforeA;
    const eloGap = loserRatingBefore - winnerRatingBefore;
    if (eloGap > 0 && (!giantSlayer || eloGap > giantSlayer.eloGap)) {
      giantSlayer = {
        winner,
        opponent: loser,
        eloGap,
        score: `${winScore}-${loseScore}`,
      };
    }

    // Biggest Blowout (only when loser scored <= 3; tiebreak: largest margin, lowest loser score, highest loser Elo)
    const prevBlowoutLoseScore: number = biggestBlowout
      ? Number(biggestBlowout.score.split('-')[1])
      : Infinity;
    if (
      loseScore <= 3 &&
      (!biggestBlowout ||
        margin > biggestBlowout.margin ||
        (margin === biggestBlowout.margin && loseScore < prevBlowoutLoseScore) ||
        (margin === biggestBlowout.margin &&
          loseScore === prevBlowoutLoseScore &&
          loserRatingBefore > biggestBlowout.loserRatingBefore))
    ) {
      biggestBlowout = {
        winner,
        loser,
        margin,
        score: `${winScore}-${loseScore}`,
        loserRatingBefore,
      };
    }

    // Clutch Finisher (2-point margin win)
    if (margin === 2) {
      clutchCounts.set(winner.id, (clutchCounts.get(winner.id) ?? 0) + 1);
    }

    // Hot Streak
    const nextW = (curStreak.get(winner.id) ?? 0) + 1;
    curStreak.set(winner.id, nextW);
    curStreak.set(loser.id, 0);
    if (nextW > (bestStreak.get(winner.id) ?? 0)) {
      bestStreak.set(winner.id, nextW);
    }

    // Arch-Nemesis (record against #1 champion)
    if (champ && (pA.id === champ.id || pB.id === champ.id)) {
      const opp = pA.id === champ.id ? pB : pA;
      const rec = vsChamp.get(opp.id) ?? { wins: 0, games: 0 };
      rec.games += 1;
      if (winner.id === opp.id) rec.wins += 1;
      vsChamp.set(opp.id, rec);
    }
  }

  // Resolve Clutch Finisher
  let clutchFinisher: EventAwards['clutchFinisher'] = null;
  let maxClutch = 0;
  for (const [id, count] of clutchCounts) {
    const p = playerById.get(id);
    if (!p) continue;
    if (count > maxClutch) {
      maxClutch = count;
      clutchFinisher = { players: [p], clutchWins: count };
    } else if (count === maxClutch && clutchFinisher) {
      clutchFinisher.players.push(p);
    }
  }

  // Resolve Hot Streak (min 2 consecutive wins)
  let hotStreak: EventAwards['hotStreak'] = null;
  let maxStreak = 1;
  for (const [id, streak] of bestStreak) {
    const p = playerById.get(id);
    if (!p) continue;
    if (streak > maxStreak) {
      maxStreak = streak;
      hotStreak = { players: [p], streak };
    } else if (streak >= 2 && streak === maxStreak && hotStreak) {
      hotStreak.players.push(p);
    }
  }

  // Resolve Arch-Nemesis (min 1 win vs #1 champion, best win rate then most wins)
  let archNemesis: EventAwards['archNemesis'] = null;
  if (champ) {
    let bestRate = 0;
    let bestWinsVs = 0;
    for (const [oppId, rec] of vsChamp) {
      if (rec.wins <= 0) continue;
      const opp = playerById.get(oppId);
      if (!opp) continue;
      const rate = rec.wins / rec.games;
      if (
        rate > bestRate + 1e-9 ||
        (Math.abs(rate - bestRate) <= 1e-9 && rec.wins > bestWinsVs)
      ) {
        bestRate = rate;
        bestWinsVs = rec.wins;
        archNemesis = {
          players: [opp],
          champion: champ,
          wins: rec.wins,
          games: rec.games,
          winRate: rate,
        };
      } else if (
        Math.abs(rate - bestRate) <= 1e-9 &&
        rec.wins === bestWinsVs &&
        archNemesis
      ) {
        archNemesis.players.push(opp);
      }
    }
  }

  // If more than 2 players tie for a multi-winner achievement, omit it
  const capTies = <T extends { players: Player[] }>(award: T | null): T | null =>
    award && award.players.length > 2 ? null : award;

  return {
    podium,
    mostEloGained: capTies(mostEloGained),
    mostWins: capTies(mostWins),
    marathonSet,
    archNemesis: capTies(archNemesis),
    giantSlayer,
    clutchFinisher: capTies(clutchFinisher),
    hotStreak: capTies(hotStreak),
    ironPaddle: capTies(ironPaddle),
    biggestBlowout,
    pointMachine: capTies(pointMachine),
  };
}
