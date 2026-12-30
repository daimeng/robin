import { DEFAULT_CONSTRAINTS } from '../types.ts';
import type {
  Match,
  MatchmakingConstraints,
  MatchmakingWeights,
  MatchSuggestion,
  Player,
} from '../types.ts';

function pairKey(a: string, b: string): string {
  return a < b ? `${a}::${b}` : `${b}::${a}`;
}

/**
 * Computes a sensible default max wait time (in seconds) based on active players and tables,
 * with a conservative upper bound of 15 minutes (900s) and minimum of 3 minutes (180s).
 *
 * Assumes an average 11-point set takes ~4.5 minutes (270s).
 */
export function computeRecommendedMaxWaitSeconds(
  activePlayerCount: number,
  tableCount: number
): number {
  const safeTables = Math.max(1, tableCount);
  const slots = safeTables * 2;
  const waitingPlayers = Math.max(0, activePlayerCount - slots);
  // Estimated rounds a player sits out before getting a table, plus a conservative buffer
  const estWaitRounds = waitingPlayers === 0 ? 1 : Math.ceil(waitingPlayers / slots) + 0.5;
  const avgSetSeconds = 270;
  const rawSeconds = Math.round((estWaitRounds * avgSetSeconds) / 30) * 30; // round to nearest 30s
  return Math.max(180, Math.min(900, rawSeconds));
}

export function getEffectiveMaxWaitSeconds(
  constraints: MatchmakingConstraints,
  activePlayerCount: number,
  tableCount: number
): number {
  if (constraints.autoMaxWait) {
    return computeRecommendedMaxWaitSeconds(activePlayerCount, tableCount);
  }
  return Math.max(0, constraints.maxWaitSeconds);
}

/**
 * Computes recent set-score performance (average point differential per set)
 * to refine Elo closeness slightly with current session form.
 */
function recentFormOffset(player: Player): number {
  if (player.gamesPlayed === 0) return 0;
  const avgDiff = (player.pointsFor - player.pointsAgainst) / player.gamesPlayed;
  return Math.max(-25, Math.min(25, avgDiff * 4));
}

export interface MatchmakingDiagnostics {
  suggestions: MatchSuggestion[];
  effectiveMaxWaitSeconds: number;
  cooldownPlayerIds: string[];
  overduePlayerIds: string[];
  lockstepFloor: number | null;
  blockedByEloGap: number;
  blockedByMaxRepeats: number;
  blockedByImmediateRematch: number;
  blockedByLockstep: number;
}

/**
 * Evaluates all candidate matchups with strict constraints + balanced heuristic scoring.
 */
export function evaluateMatchups(
  players: Player[],
  matches: Match[],
  eventId: string,
  weights: MatchmakingWeights,
  constraints: MatchmakingConstraints = DEFAULT_CONSTRAINTS,
  tableCount = 2,
  now: number = Date.now()
): MatchmakingDiagnostics {
  const busyPlayerIds = new Set<string>();
  const eventMatches = matches.filter((m) => m.eventId === eventId);

  for (const m of eventMatches) {
    if (m.status === 'in_progress') {
      busyPlayerIds.add(m.playerAId);
      busyPlayerIds.add(m.playerBId);
    }
  }

  const activePlayers = players.filter((p) => p.active);
  const effectiveMaxWaitSeconds = getEffectiveMaxWaitSeconds(
    constraints,
    activePlayers.length,
    tableCount
  );

  const cooldownPlayerIds: string[] = [];
  const eligible: Player[] = [];
  const actualWaitById = new Map<string, number>();

  for (const p of activePlayers) {
    if (busyPlayerIds.has(p.id)) continue;

    const lastPlayedRef =
      p.lastPlayedClockMs !== undefined ? p.lastPlayedClockMs : p.lastPlayedAt;
    const joinedRef = p.joinedClockMs !== undefined ? p.joinedClockMs : p.joinedAt;

    if (lastPlayedRef !== null && constraints.cooldownSeconds > 0) {
      const sinceLastSec = Math.max(0, (now - lastPlayedRef) / 1000);
      if (sinceLastSec < constraints.cooldownSeconds) {
        cooldownPlayerIds.push(p.id);
        continue;
      }
      actualWaitById.set(p.id, sinceLastSec);
    } else {
      const refTime = lastPlayedRef ?? joinedRef;
      actualWaitById.set(p.id, Math.max(0, (now - refTime) / 1000));
    }
    eligible.push(p);
  }

  const overdueSet = new Set<string>();
  if (effectiveMaxWaitSeconds > 0) {
    for (const p of eligible) {
      if ((actualWaitById.get(p.id) ?? 0) >= effectiveMaxWaitSeconds) {
        overdueSet.add(p.id);
      }
    }
  }

  if (eligible.length < 2) {
    return {
      suggestions: [],
      effectiveMaxWaitSeconds,
      cooldownPlayerIds,
      overduePlayerIds: [...overdueSet],
      lockstepFloor: null,
      blockedByEloGap: 0,
      blockedByMaxRepeats: 0,
      blockedByImmediateRematch: 0,
      blockedByLockstep: 0,
    };
  }

  // Count prior meetings in this event & track each pair's most recent head-to-head score
  const pairCounts = new Map<string, number>();
  const lastOpponent = new Map<string, string>();
  const lastPairResult = new Map<string, { playerAId: string; scoreA: number; scoreB: number }>();

  const completedSorted = eventMatches
    .filter((m) => m.status === 'completed')
    .sort((a, b) => (a.completedAt ?? a.startedAt) - (b.completedAt ?? b.startedAt));

  for (const m of completedSorted) {
    const key = pairKey(m.playerAId, m.playerBId);
    pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1);
    lastOpponent.set(m.playerAId, m.playerBId);
    lastOpponent.set(m.playerBId, m.playerAId);
    if (m.scoreA !== null && m.scoreB !== null) {
      lastPairResult.set(key, {
        playerAId: m.playerAId,
        scoreA: m.scoreA,
        scoreB: m.scoreB,
      });
    }
  }

  // Compute virtual wait (with +90s newcomer boost) for heuristic scoring
  const waitScoreSecById = new Map<string, number>();
  let maxWait = 1;
  for (const p of eligible) {
    const baseWait = actualWaitById.get(p.id) ?? 0;
    const neverPlayedBonus = p.gamesPlayed === 0 ? 90 : 0;
    const w = baseWait + neverPlayedBonus;
    waitScoreSecById.set(p.id, w);
    if (w > maxWait) maxWait = w;
  }

  const wSum = weights.waitWeight + weights.eloWeight + weights.varietyWeight || 1;
  const wWait = weights.waitWeight / wSum;
  const wElo = weights.eloWeight / wSum;
  const wVariety = weights.varietyWeight / wSum;
  const eloSigma = 160;

  let blockedByEloGap = 0;
  let blockedByMaxRepeats = 0;
  let blockedByImmediateRematch = 0;

  interface LegalPair {
    suggestion: MatchSuggestion;
    overdueCount: number;
  }

  const legalPairs: LegalPair[] = [];

  for (let i = 0; i < eligible.length; i++) {
    for (let j = i + 1; j < eligible.length; j++) {
      const a = eligible[i];
      const b = eligible[j];

      const eloDiff = Math.abs(a.rating - b.rating);
      if (constraints.maxEloGap > 0 && eloDiff > constraints.maxEloGap) {
        blockedByEloGap++;
        continue;
      }

      const key = pairKey(a.id, b.id);
      const priorMeetings = pairCounts.get(key) ?? 0;
      if (constraints.maxMatchupRepeats > 0 && priorMeetings >= constraints.maxMatchupRepeats) {
        blockedByMaxRepeats++;
        continue;
      }

      const waitA = waitScoreSecById.get(a.id) ?? 0;
      const waitB = waitScoreSecById.get(b.id) ?? 0;
      const avgWait = (waitA + waitB) / 2;
      const maxPairWait = Math.max(waitA, waitB);
      const waitScore = Math.min(1, 0.65 * (avgWait / maxWait) + 0.35 * (maxPairWait / maxWait));

      const effA = a.rating + recentFormOffset(a);
      const effB = b.rating + recentFormOffset(b);
      const effDiff = Math.abs(effA - effB);
      const eloScore = Math.exp(-(effDiff * effDiff) / (2 * eloSigma * eloSigma));

      const isImmediateRematch =
        lastOpponent.get(a.id) === b.id || lastOpponent.get(b.id) === a.id;

      if (!constraints.allowImmediateRematch && isImmediateRematch) {
        blockedByImmediateRematch++;
        continue;
      }

      let varietyScore = 1 / (1 + priorMeetings * 1.75);
      if (isImmediateRematch) {
        varietyScore *= 0.25;
      }

      const totalScore = wWait * waitScore + wElo * eloScore + wVariety * varietyScore;
      const overdueCount = (overdueSet.has(a.id) ? 1 : 0) + (overdueSet.has(b.id) ? 1 : 0);

      const lastH2H = lastPairResult.get(key);
      const lastPairScore = lastH2H
        ? lastH2H.playerAId === a.id
          ? `${lastH2H.scoreA}-${lastH2H.scoreB}`
          : `${lastH2H.scoreB}-${lastH2H.scoreA}`
        : undefined;

      legalPairs.push({
        overdueCount,
        suggestion: {
          playerAId: a.id,
          playerBId: b.id,
          totalScore,
          waitScore,
          eloScore,
          varietyScore,
          eloDiff,
          priorMeetings,
          avgWaitSeconds: Math.round(((actualWaitById.get(a.id) ?? 0) + (actualWaitById.get(b.id) ?? 0)) / 2),
          isImmediateRematch,
          hasOverduePlayer: overdueCount > 0,
          lastPairScore,
        },
      });
    }
  }

  // Apply lockstep repeats constraint: allow pairs within +1 of the minimum priorMeetings across legal pairs
  let lockstepFloor: number | null = null;
  let blockedByLockstep = 0;
  let filtered = legalPairs;

  if (constraints.lockstepRepeats && legalPairs.length > 0) {
    lockstepFloor = Math.min(...legalPairs.map((p) => p.suggestion.priorMeetings));
    filtered = legalPairs.filter((p) => p.suggestion.priorMeetings <= lockstepFloor! + 1);
    blockedByLockstep = legalPairs.length - filtered.length;
  }

  // Sort: overdue players first (2 overdue > 1 overdue > 0 overdue), then by composite score
  filtered.sort((a, b) => {
    if (b.overdueCount !== a.overdueCount) return b.overdueCount - a.overdueCount;
    return b.suggestion.totalScore - a.suggestion.totalScore;
  });

  return {
    suggestions: filtered.map((p) => p.suggestion),
    effectiveMaxWaitSeconds,
    cooldownPlayerIds,
    overduePlayerIds: [...overdueSet],
    lockstepFloor,
    blockedByEloGap,
    blockedByMaxRepeats,
    blockedByImmediateRematch,
    blockedByLockstep,
  };
}

export function rankCandidateMatchups(
  players: Player[],
  matches: Match[],
  eventId: string,
  weights: MatchmakingWeights,
  constraints: MatchmakingConstraints = DEFAULT_CONSTRAINTS,
  tableCount = 2,
  now: number = Date.now()
): MatchSuggestion[] {
  return evaluateMatchups(players, matches, eventId, weights, constraints, tableCount, now)
    .suggestions;
}

export interface ViableQueueResult {
  firstDiag: MatchmakingDiagnostics;
  /** Non-overlapping currently viable matchups (only free, non-cooldown players; no future-wave projection) */
  viableMatches: MatchSuggestion[];
}

/**
 * Builds the non-overlapping queue of currently viable matchups from available,
 * non-cooldown players right now (no future-wave simulation/projection).
 *
 * Each step treats earlier picked matches as started (`in_progress`), so starting
 * the first open table leaves every remaining table and queued match identical.
 */
export function buildViableMatchQueue(
  players: Player[],
  matches: Match[],
  eventId: string,
  weights: MatchmakingWeights,
  constraints: MatchmakingConstraints = DEFAULT_CONSTRAINTS,
  tableCount = 2,
  now: number = Date.now(),
  skipPairKey: string | null = null
): ViableQueueResult {
  const simMatches: Match[] = [...matches];
  const viableMatches: MatchSuggestion[] = [];
  let firstDiag: MatchmakingDiagnostics | null = null;
  let step = 0;

  while (true) {
    const diag = evaluateMatchups(
      players,
      simMatches,
      eventId,
      weights,
      constraints,
      tableCount,
      now
    );
    if (firstDiag === null) {
      firstDiag = diag;
    }

    const candidates =
      step === 0 && skipPairKey !== null
        ? diag.suggestions.filter((s) => pairKey(s.playerAId, s.playerBId) !== skipPairKey)
        : diag.suggestions;

    if (candidates.length === 0) break;

    const pick = candidates[0];
    viableMatches.push(pick);

    simMatches.push({
      id: `__viable_${step}`,
      eventId,
      tableNumber: 0,
      playerAId: pick.playerAId,
      playerBId: pick.playerBId,
      scoreA: null,
      scoreB: null,
      ratingBeforeA: 0,
      ratingBeforeB: 0,
      ratingDeltaA: 0,
      ratingDeltaB: 0,
      scoreMultiplier: 1,
      startedAt: now,
      startedClockMs: now,
      completedAt: null,
      status: 'in_progress',
    });
    step++;
  }

  return {
    firstDiag:
      firstDiag ??
      evaluateMatchups(players, matches, eventId, weights, constraints, tableCount, now),
    viableMatches,
  };
}

/**
 * Picks non-overlapping top matchups to fill up to `openTableCount` tables simultaneously.
 */
export function suggestMatchesForTables(
  players: Player[],
  matches: Match[],
  eventId: string,
  weights: MatchmakingWeights,
  openTableCount: number,
  constraints: MatchmakingConstraints = DEFAULT_CONSTRAINTS,
  tableCount = 2,
  now: number = Date.now()
): MatchSuggestion[] {
  if (openTableCount <= 0) return [];
  const ranked = rankCandidateMatchups(
    players,
    matches,
    eventId,
    weights,
    constraints,
    tableCount,
    now
  );
  const picked: MatchSuggestion[] = [];
  const used = new Set<string>();

  for (const s of ranked) {
    if (picked.length >= openTableCount) break;
    if (used.has(s.playerAId) || used.has(s.playerBId)) continue;
    picked.push(s);
    used.add(s.playerAId);
    used.add(s.playerBId);
  }
  return picked;
}
