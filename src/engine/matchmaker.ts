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
    const base = computeRecommendedMaxWaitSeconds(activePlayerCount, tableCount);
    const minAboveCooldown =
      constraints.cooldownSeconds > 0 ? constraints.cooldownSeconds + 180 : 0;
    return Math.max(base, minAboveCooldown);
  }
  return Math.max(0, constraints.maxWaitSeconds);
}

export interface MatchmakingDiagnostics {
  suggestions: MatchSuggestion[];
  effectiveMaxWaitSeconds: number;
  cooldownPlayerIds: string[];
  overduePlayerIds: string[];
  /** Actual wait seconds per eligible player ID (used to break ties among overdue players) */
  waitSecondsByPlayerId: Record<string, number>;
  blockedByImmediateRematch: number;
  blockedRematchPairs: Array<[string, string]>;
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

    if (!p.cooldownSkipped && lastPlayedRef !== null && constraints.cooldownSeconds > 0) {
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
      waitSecondsByPlayerId: Object.fromEntries(actualWaitById),
      blockedByImmediateRematch: 0,
      blockedRematchPairs: [],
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

  // Compute wait time & individual player games-played priority (0.9^(gamesPlayed - minGames))
  const waitScoreSecById = new Map<string, number>();
  let maxWait = 1;
  let minGames = Infinity;
  for (const p of eligible) {
    if (p.gamesPlayed < minGames) minGames = p.gamesPlayed;
    const baseWait = actualWaitById.get(p.id) ?? 0;
    const neverPlayedBonus = p.gamesPlayed === 0 ? 90 : 0;
    const w = baseWait + neverPlayedBonus;
    waitScoreSecById.set(p.id, w);
    if (w > maxWait) maxWait = w;
  }
  if (!Number.isFinite(minGames)) minGames = 0;

  const wSum = weights.waitWeight + weights.eloWeight + weights.varietyWeight || 1;
  const wWait = weights.waitWeight / wSum;
  const wElo = weights.eloWeight / wSum;
  const wVariety = weights.varietyWeight / wSum;
  const eloSigma = 160;

  let blockedByImmediateRematch = 0;
  const blockedRematchPairs: Array<[string, string]> = [];

  interface LegalPair {
    suggestion: MatchSuggestion;
    overdueCount: number;
    overdueWaitSec: number;
  }

  const legalPairs: LegalPair[] = [];

  for (let i = 0; i < eligible.length; i++) {
    for (let j = i + 1; j < eligible.length; j++) {
      const a = eligible[i];
      const b = eligible[j];

      const eloDiff = Math.abs(a.rating - b.rating);

      const key = pairKey(a.id, b.id);
      const priorMeetings = pairCounts.get(key) ?? 0;

      const waitA = waitScoreSecById.get(a.id) ?? 0;
      const waitB = waitScoreSecById.get(b.id) ?? 0;
      const avgWait = (waitA + waitB) / 2;
      const maxPairWait = Math.max(waitA, waitB);
      const waitScore = Math.min(1, 0.65 * (avgWait / maxWait) + 0.35 * (maxPairWait / maxWait));

      const eloScore = Math.exp(-(eloDiff * eloDiff) / (2 * eloSigma * eloSigma));

      const isImmediateRematch =
        lastOpponent.get(a.id) === b.id || lastOpponent.get(b.id) === a.id;

      if (!constraints.allowImmediateRematch && isImmediateRematch) {
        blockedByImmediateRematch++;
        blockedRematchPairs.push([a.id, b.id]);
        continue;
      }

      let varietyScore = 1 / (1 + priorMeetings * 1.75);
      if (isImmediateRematch) {
        varietyScore *= 0.25;
      }

      const baseScore = wWait * waitScore + wElo * eloScore + wVariety * varietyScore;

      // Built-in stacking decays (soft lockstep + individual player games-played fairness):
      // - Individual player priority: 0.9^(gamesPlayed - minGames) averaged across the pair
      // - Pair repeat decay: 0.85^priorMeetings so fresh matchups strongly outrank repeats without stalling tables
      const priorityA = Math.pow(0.9, Math.max(0, a.gamesPlayed - minGames));
      const priorityB = Math.pow(0.9, Math.max(0, b.gamesPlayed - minGames));
      const gamesPriority = (priorityA + priorityB) / 2;
      const repeatDecay = Math.pow(0.85, priorMeetings);

      const totalScore = baseScore * gamesPriority * repeatDecay;
      const overdueA = overdueSet.has(a.id);
      const overdueB = overdueSet.has(b.id);
      const overdueCount = (overdueA ? 1 : 0) + (overdueB ? 1 : 0);
      const overdueWaitSec =
        (overdueA ? actualWaitById.get(a.id) ?? 0 : 0) +
        (overdueB ? actualWaitById.get(b.id) ?? 0 : 0);

      const lastH2H = lastPairResult.get(key);
      const lastPairScore = lastH2H
        ? lastH2H.playerAId === a.id
          ? `${lastH2H.scoreA}-${lastH2H.scoreB}`
          : `${lastH2H.scoreB}-${lastH2H.scoreA}`
        : undefined;

      legalPairs.push({
        overdueCount,
        overdueWaitSec,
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

  // Sort: overdue count desc, longest overdue wait desc, then composite score desc
  legalPairs.sort((a, b) => {
    if (b.overdueCount !== a.overdueCount) return b.overdueCount - a.overdueCount;
    if (b.overdueWaitSec !== a.overdueWaitSec) return b.overdueWaitSec - a.overdueWaitSec;
    return b.suggestion.totalScore - a.suggestion.totalScore;
  });

  return {
    suggestions: legalPairs.map((p) => p.suggestion),
    effectiveMaxWaitSeconds,
    cooldownPlayerIds,
    overduePlayerIds: [...overdueSet],
    waitSecondsByPlayerId: Object.fromEntries(actualWaitById),
    blockedByImmediateRematch,
    blockedRematchPairs,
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
  /** Non-overlapping currently viable matchups maximizing average fit % across all available players */
  viableMatches: MatchSuggestion[];
}

interface MatchObjective {
  pairs: number;
  overdue: number;
  overdueWaitSec: number;
  score: number;
}

function isBetterObjective(a: MatchObjective, b: MatchObjective): boolean {
  if (a.pairs !== b.pairs) return a.pairs > b.pairs;
  if (a.overdue !== b.overdue) return a.overdue > b.overdue;
  if (Math.abs(a.overdueWaitSec - b.overdueWaitSec) > 1e-6) {
    return a.overdueWaitSec > b.overdueWaitSec;
  }
  return a.score > b.score + 1e-9;
}

/**
 * Finds the maximum-cardinality, maximum-average-fit disjoint matching over `candidates`.
 * - Uses exact bitmask DP when <= 16 distinct players appear in candidate pairs (provably optimal).
 * - Uses greedy + 2-opt/augmenting swap local search when > 16 players (fast & near-optimal).
 */
function solveMaxAverageFitMatching(
  candidates: MatchSuggestion[],
  overdueSet: Set<string>,
  waitById: Record<string, number>
): MatchSuggestion[] {
  if (candidates.length === 0) return [];

  // Collect distinct players participating in at least one legal candidate pair
  const playerIds: string[] = [];
  const indexById = new Map<string, number>();
  for (const s of candidates) {
    if (!indexById.has(s.playerAId)) {
      indexById.set(s.playerAId, playerIds.length);
      playerIds.push(s.playerAId);
    }
    if (!indexById.has(s.playerBId)) {
      indexById.set(s.playerBId, playerIds.length);
      playerIds.push(s.playerBId);
    }
  }

  const pairOverdueWait = (aId: string, bId: string): number =>
    (overdueSet.has(aId) ? waitById[aId] ?? 0 : 0) +
    (overdueSet.has(bId) ? waitById[bId] ?? 0 : 0);

  const pairMaxOverdueWait = (aId: string, bId: string): number =>
    Math.max(
      overdueSet.has(aId) ? waitById[aId] ?? 0 : 0,
      overdueSet.has(bId) ? waitById[bId] ?? 0 : 0
    );

  const n = playerIds.length;
  const edgeMap = new Map<string, MatchSuggestion>();
  const adj: Array<
    Array<{ to: number; edge: MatchSuggestion; overdue: number; overdueWaitSec: number }>
  > = Array.from({ length: n }, () => []);

  for (const s of candidates) {
    const u = indexById.get(s.playerAId)!;
    const v = indexById.get(s.playerBId)!;
    const ov = (overdueSet.has(s.playerAId) ? 1 : 0) + (overdueSet.has(s.playerBId) ? 1 : 0);
    const ovWait = pairOverdueWait(s.playerAId, s.playerBId);
    const key = u < v ? `${u}:${v}` : `${v}:${u}`;
    if (!edgeMap.has(key)) {
      edgeMap.set(key, s);
      adj[u].push({ to: v, edge: s, overdue: ov, overdueWaitSec: ovWait });
      adj[v].push({ to: u, edge: s, overdue: ov, overdueWaitSec: ovWait });
    }
  }

  const sortResult = (picked: MatchSuggestion[]): MatchSuggestion[] => {
    return picked.slice().sort((a, b) => {
      const ovA = (overdueSet.has(a.playerAId) ? 1 : 0) + (overdueSet.has(a.playerBId) ? 1 : 0);
      const ovB = (overdueSet.has(b.playerAId) ? 1 : 0) + (overdueSet.has(b.playerBId) ? 1 : 0);
      if (ovB !== ovA) return ovB - ovA;
      // Break ties among overdue matches by longest waiting overdue player first
      const maxWaitA = pairMaxOverdueWait(a.playerAId, a.playerBId);
      const maxWaitB = pairMaxOverdueWait(b.playerAId, b.playerBId);
      if (Math.abs(maxWaitB - maxWaitA) > 1e-6) return maxWaitB - maxWaitA;
      const sumWaitA = pairOverdueWait(a.playerAId, a.playerBId);
      const sumWaitB = pairOverdueWait(b.playerAId, b.playerBId);
      if (Math.abs(sumWaitB - sumWaitA) > 1e-6) return sumWaitB - sumWaitA;
      return b.totalScore - a.totalScore;
    });
  };

  // Exact bitmask DP for <= 16 players (<= 65,536 states)
  if (n <= 16) {
    const totalStates = 1 << n;
    const dpPairs = new Int8Array(totalStates);
    const dpOverdue = new Int8Array(totalStates);
    const dpOverdueWait = new Float64Array(totalStates);
    const dpScore = new Float64Array(totalStates);
    const dpChoice = new Int8Array(totalStates); // -1 = skip first unset, >=0 = partner index
    dpPairs.fill(-1);

    const solve = (mask: number): void => {
      if (dpPairs[mask] !== -1) return;
      let first = -1;
      for (let i = 0; i < n; i++) {
        if ((mask & (1 << i)) === 0) {
          first = i;
          break;
        }
      }
      if (first === -1) {
        dpPairs[mask] = 0;
        dpOverdue[mask] = 0;
        dpOverdueWait[mask] = 0;
        dpScore[mask] = 0;
        dpChoice[mask] = -1;
        return;
      }

      const skipMask = mask | (1 << first);
      solve(skipMask);
      let best: MatchObjective = {
        pairs: dpPairs[skipMask],
        overdue: dpOverdue[skipMask],
        overdueWaitSec: dpOverdueWait[skipMask],
        score: dpScore[skipMask],
      };
      let bestPartner = -1;

      for (const { to, edge, overdue, overdueWaitSec } of adj[first]) {
        if ((mask & (1 << to)) !== 0) continue;
        const nextMask = mask | (1 << first) | (1 << to);
        solve(nextMask);
        const cand: MatchObjective = {
          pairs: dpPairs[nextMask] + 1,
          overdue: dpOverdue[nextMask] + overdue,
          overdueWaitSec: dpOverdueWait[nextMask] + overdueWaitSec,
          score: dpScore[nextMask] + edge.totalScore,
        };
        if (isBetterObjective(cand, best)) {
          best = cand;
          bestPartner = to;
        }
      }

      dpPairs[mask] = best.pairs;
      dpOverdue[mask] = best.overdue;
      dpOverdueWait[mask] = best.overdueWaitSec;
      dpScore[mask] = best.score;
      dpChoice[mask] = bestPartner;
    };

    solve(0);

    const picked: MatchSuggestion[] = [];
    let mask = 0;
    while (true) {
      let first = -1;
      for (let i = 0; i < n; i++) {
        if ((mask & (1 << i)) === 0) {
          first = i;
          break;
        }
      }
      if (first === -1) break;
      const partner = dpChoice[mask];
      if (partner === -1) {
        mask |= 1 << first;
      } else {
        const key = first < partner ? `${first}:${partner}` : `${partner}:${first}`;
        const edge = edgeMap.get(key);
        if (edge) picked.push(edge);
        mask |= (1 << first) | (1 << partner);
      }
    }
    return sortResult(picked);
  }

  // Scalable fallback for > 16 players: greedy init + 2-opt pairwise & 1-opt unmatched swap refinement
  const getEdge = (u: number, v: number): MatchSuggestion | undefined =>
    edgeMap.get(u < v ? `${u}:${v}` : `${v}:${u}`);
  const edgeWeight = (u: number, v: number, e: MatchSuggestion): number => {
    const aId = playerIds[u];
    const bId = playerIds[v];
    const ov = (overdueSet.has(aId) ? 1 : 0) + (overdueSet.has(bId) ? 1 : 0);
    const ovWait = pairOverdueWait(aId, bId);
    // Lexicographic weight: overdue count >> overdue wait seconds >> fit score
    return ov * 1_000_000 + ovWait * 10 + e.totalScore;
  };

  const mate = new Int32Array(n).fill(-1);
  for (const s of candidates) {
    const u = indexById.get(s.playerAId)!;
    const v = indexById.get(s.playerBId)!;
    if (mate[u] === -1 && mate[v] === -1) {
      mate[u] = v;
      mate[v] = u;
    }
  }

  let improved = true;
  let iter = 0;
  while (improved && iter < 50) {
    improved = false;
    iter++;

    // 1. Try pairing two unmatched players via a 3-edge augmenting path or swapping an unmatched player in
    for (let u = 0; u < n; u++) {
      if (mate[u] !== -1) continue;
      for (const { to: v, edge: eUV } of adj[u]) {
        const w = mate[v];
        if (w === -1) {
          mate[u] = v;
          mate[v] = u;
          improved = true;
          break;
        }
        // Check if w has an unmatched neighbor x -> augmenting path u-v-w-x increases cardinality by 1!
        let augmented = false;
        for (const { to: x } of adj[w]) {
          if (x !== u && mate[x] === -1) {
            mate[u] = v;
            mate[v] = u;
            mate[w] = x;
            mate[x] = w;
            improved = true;
            augmented = true;
            break;
          }
        }
        if (augmented) break;

        // Otherwise check if replacing (v, w) with (u, v) improves weight
        const eVW = getEdge(v, w);
        if (eVW && edgeWeight(u, v, eUV) > edgeWeight(v, w, eVW) + 1e-9) {
          mate[w] = -1;
          mate[u] = v;
          mate[v] = u;
          improved = true;
          break;
        }
      }
    }

    // 2. Try 2-opt swaps between two matched pairs (a, b) and (c, d)
    for (let a = 0; a < n; a++) {
      const b = mate[a];
      if (b === -1 || a > b) continue;
      const eAB = getEdge(a, b);
      if (!eAB) continue;
      const wAB = edgeWeight(a, b, eAB);

      for (let c = a + 1; c < n; c++) {
        const d = mate[c];
        if (d === -1 || c > d || c === b || d === b) continue;
        const eCD = getEdge(c, d);
        if (!eCD) continue;
        const curW = wAB + edgeWeight(c, d, eCD);

        const eAC = getEdge(a, c);
        const eBD = getEdge(b, d);
        if (eAC && eBD && edgeWeight(a, c, eAC) + edgeWeight(b, d, eBD) > curW + 1e-9) {
          mate[a] = c;
          mate[c] = a;
          mate[b] = d;
          mate[d] = b;
          improved = true;
          break;
        }

        const eAD = getEdge(a, d);
        const eBC = getEdge(b, c);
        if (eAD && eBC && edgeWeight(a, d, eAD) + edgeWeight(b, c, eBC) > curW + 1e-9) {
          mate[a] = d;
          mate[d] = a;
          mate[b] = c;
          mate[c] = b;
          improved = true;
          break;
        }
      }
    }
  }

  const picked: MatchSuggestion[] = [];
  for (let u = 0; u < n; u++) {
    const v = mate[u];
    if (v > u) {
      const e = getEdge(u, v);
      if (e) picked.push(e);
    }
  }
  return sortResult(picked);
}

/**
 * Solves globally across all currently available, non-cooldown players to maximize
 * the number of legal pairings and the average fit % across the full batch.
 *
 * Once players are slotted onto a live table they leave the available batch,
 * while the remaining batch naturally re-solves whenever tables finish or players come off cooldown.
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
  const firstDiag = evaluateMatchups(
    players,
    matches,
    eventId,
    weights,
    constraints,
    tableCount,
    now
  );

  const candidates =
    skipPairKey !== null
      ? firstDiag.suggestions.filter((s) => pairKey(s.playerAId, s.playerBId) !== skipPairKey)
      : firstDiag.suggestions;

  const overdueSet = new Set(firstDiag.overduePlayerIds);
  const viableMatches = solveMaxAverageFitMatching(
    candidates,
    overdueSet,
    firstDiag.waitSecondsByPlayerId
  );

  return {
    firstDiag,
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
