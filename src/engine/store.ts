import { pickDistinctAvatar } from './avatars.ts';
import { calculateSetElo, validateSetScore } from './elo.ts';
import {
  generatePlayerSlugId,
  mergeKnownPlayers,
  parsePlayersCsv,
} from '../services/storage.ts';
import { DEFAULT_RATING } from '../types.ts';
import type {
  AppState,
  Match,
  MatchmakingConstraints,
  MatchmakingWeights,
  Player,
  RobinEvent,
} from '../types.ts';

function uid(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

// --- Selectors ---

export function getEventTables(state: AppState): number[] {
  const evt = state.currentEvent;
  if (Array.isArray(evt.tables)) return evt.tables;
  return Array.from({ length: Math.max(0, evt.tableCount) }, (_, i) => i + 1);
}

export function getCurrentEventMatches(state: AppState): Match[] {
  return state.matches.filter((m) => m.eventId === state.currentEvent.id);
}

export function getActiveMatches(state: AppState): Match[] {
  return getCurrentEventMatches(state).filter((m) => m.status === 'in_progress');
}

export function getLastCompletedEventMatch(state: AppState): Match | undefined {
  const completed = getCurrentEventMatches(state)
    .filter((m) => m.status === 'completed')
    .sort((a, b) => (b.completedAt ?? b.startedAt) - (a.completedAt ?? a.startedAt));
  return completed[0];
}

export function getOpenTableNumbers(state: AppState): number[] {
  const busyTables = new Set(getActiveMatches(state).map((m) => m.tableNumber));
  return getEventTables(state).filter((t) => !busyTables.has(t));
}

export function getAllKnownPlayers(state: AppState): Player[] {
  return mergeKnownPlayers(state.knownPlayers, state.players);
}

export function isPlayerInActiveMatch(state: AppState, playerId: string): boolean {
  return getActiveMatches(state).some(
    (m) => m.playerAId === playerId || m.playerBId === playerId
  );
}

/**
 * Collapses a rating toward 1500 by `collapsePct` (0-100), always rounding toward 1500.
 */
export function applyEloCollapse(rating: number, collapsePct: number): number {
  const pct = Math.max(0, Math.min(100, collapsePct));
  return DEFAULT_RATING + Math.trunc((rating - DEFAULT_RATING) * (1 - pct / 100));
}

// --- Clock ---

/**
 * Advances the event clock by `dtMs` only after the event has started (at least 1 match exists).
 */
export function tickEventClock(state: AppState, dtMs: number): AppState {
  if (dtMs <= 0 || getCurrentEventMatches(state).length === 0) {
    return state;
  }
  return {
    ...state,
    scaledClockMs: state.scaledClockMs + dtMs,
  };
}

// --- Player Actions ---

export function addPlayer(
  state: AppState,
  name: string,
  startingRating: number = DEFAULT_RATING,
  now: number = Date.now(),
  explicitId?: string,
  explicitAvatar?: { avatarIcon?: string; avatarColor?: string }
): AppState {
  const trimmed = name.trim();
  if (!trimmed) return state;
  const rating =
    Number.isFinite(startingRating) && startingRating > 0
      ? Math.round(startingRating)
      : DEFAULT_RATING;

  const customId = explicitId?.trim();
  if (customId) {
    const existingIdx = state.players.findIndex((p) => p.id === customId);
    if (existingIdx !== -1) {
      const nextPlayers = state.players.map((p, idx) =>
        idx === existingIdx
          ? {
              ...p,
              name: trimmed,
              rating,
              startingRating: p.gamesPlayed === 0 ? rating : p.startingRating,
              ...(explicitAvatar?.avatarIcon ? { avatarIcon: explicitAvatar.avatarIcon } : {}),
              ...(explicitAvatar?.avatarColor ? { avatarColor: explicitAvatar.avatarColor } : {}),
            }
          : p
      );
      return {
        ...state,
        players: nextPlayers,
        knownPlayers: mergeKnownPlayers(state.knownPlayers, nextPlayers),
      };
    }
  }

  const existingIds = getAllKnownPlayers(state).map((p) => p.id);
  const autoAvatar = pickDistinctAvatar(state.players);
  const player: Player = {
    id: customId || generatePlayerSlugId(trimmed, existingIds),
    name: trimmed,
    rating,
    startingRating: rating,
    active: true,
    gamesPlayed: 0,
    wins: 0,
    losses: 0,
    pointsFor: 0,
    pointsAgainst: 0,
    lastPlayedAt: null,
    joinedAt: now,
    lastPlayedClockMs: null,
    joinedClockMs: state.scaledClockMs,
    avatarIcon: explicitAvatar?.avatarIcon || autoAvatar.avatarIcon,
    avatarColor: explicitAvatar?.avatarColor || autoAvatar.avatarColor,
  };

  const nextPlayers = [...state.players, player];
  return {
    ...state,
    players: nextPlayers,
    knownPlayers: mergeKnownPlayers(state.knownPlayers, nextPlayers),
  };
}

export function addPlayersFromCsv(
  state: AppState,
  csvText: string,
  now: number = Date.now(),
  deleteMissing = false
): AppState {
  const entries = parsePlayersCsv(csvText);
  if (entries.length === 0) return state;

  let nextPlayers = [...state.players];
  const usedIds = new Set(getAllKnownPlayers(state).map((p) => p.id));
  const keptIds = new Set<string>();

  for (const entry of entries) {
    const customId = entry.id?.trim();
    if (customId) {
      keptIds.add(customId);
      const existingIdx = nextPlayers.findIndex((p) => p.id === customId);
      if (existingIdx !== -1) {
        const prev = nextPlayers[existingIdx];
        nextPlayers[existingIdx] = {
          ...prev,
          name: entry.name,
          rating: entry.rating,
          startingRating: prev.gamesPlayed === 0 ? entry.rating : prev.startingRating,
        };
        continue;
      }
      usedIds.add(customId);
      const autoAvatar = pickDistinctAvatar(nextPlayers);
      nextPlayers.push({
        id: customId,
        name: entry.name,
        rating: entry.rating,
        startingRating: entry.rating,
        active: true,
        gamesPlayed: 0,
        wins: 0,
        losses: 0,
        pointsFor: 0,
        pointsAgainst: 0,
        lastPlayedAt: null,
        joinedAt: now,
        lastPlayedClockMs: null,
        joinedClockMs: state.scaledClockMs,
        ...autoAvatar,
      });
    } else {
      const id = generatePlayerSlugId(entry.name, usedIds);
      usedIds.add(id);
      keptIds.add(id);
      const autoAvatar = pickDistinctAvatar(nextPlayers);
      nextPlayers.push({
        id,
        name: entry.name,
        rating: entry.rating,
        startingRating: entry.rating,
        active: true,
        gamesPlayed: 0,
        wins: 0,
        losses: 0,
        pointsFor: 0,
        pointsAgainst: 0,
        lastPlayedAt: null,
        joinedAt: now,
        lastPlayedClockMs: null,
        joinedClockMs: state.scaledClockMs,
        ...autoAvatar,
      });
    }
  }

  if (deleteMissing) {
    nextPlayers = nextPlayers.filter(
      (p) => keptIds.has(p.id) || isPlayerInActiveMatch(state, p.id)
    );
  }

  return {
    ...state,
    players: nextPlayers,
    knownPlayers: mergeKnownPlayers(state.knownPlayers, nextPlayers),
  };
}

export function addKnownPlayer(
  state: AppState,
  knownPlayer: Player,
  collapsePct: number,
  now: number = Date.now()
): AppState {
  if (state.players.some((p) => p.id === knownPlayer.id)) return state;
  const nextRating = applyEloCollapse(knownPlayer.rating, collapsePct);
  const joined: Player = {
    ...knownPlayer,
    rating: nextRating,
    startingRating: nextRating,
    active: true,
    gamesPlayed: 0,
    wins: 0,
    losses: 0,
    pointsFor: 0,
    pointsAgainst: 0,
    lastPlayedAt: null,
    joinedAt: now,
    lastPlayedClockMs: null,
    joinedClockMs: state.scaledClockMs,
    cooldownSkipped: false,
  };
  const nextPlayers = [...state.players, joined];
  return {
    ...state,
    players: nextPlayers,
    knownPlayers: mergeKnownPlayers(state.knownPlayers, nextPlayers),
  };
}

export function addAllSavedPlayers(
  state: AppState,
  collapsePct: number,
  now: number = Date.now()
): AppState {
  const currentIds = new Set(state.players.map((p) => p.id));
  const available = getAllKnownPlayers(state).filter((p) => !currentIds.has(p.id));
  if (available.length === 0) return state;

  const toAdd: Player[] = available.map((knownPlayer) => {
    const nextRating = applyEloCollapse(knownPlayer.rating, collapsePct);
    return {
      ...knownPlayer,
      rating: nextRating,
      startingRating: nextRating,
      active: true,
      gamesPlayed: 0,
      wins: 0,
      losses: 0,
      pointsFor: 0,
      pointsAgainst: 0,
      lastPlayedAt: null,
      joinedAt: now,
      lastPlayedClockMs: null,
      joinedClockMs: state.scaledClockMs,
      cooldownSkipped: false,
    };
  });

  const nextPlayers = [...state.players, ...toAdd];
  return {
    ...state,
    players: nextPlayers,
    knownPlayers: mergeKnownPlayers(state.knownPlayers, nextPlayers),
  };
}

export function collapseCurrentPoolElo(state: AppState, collapsePct: number): AppState {
  if (state.players.length === 0) return state;
  const pct = Math.max(0, Math.min(100, collapsePct));
  if (pct === 0) return state;
  const nextPlayers = state.players.map((p) => {
    const nextRating = applyEloCollapse(p.rating, pct);
    return {
      ...p,
      rating: nextRating,
      startingRating: nextRating,
    };
  });
  return {
    ...state,
    players: nextPlayers,
    knownPlayers: mergeKnownPlayers(state.knownPlayers, nextPlayers),
  };
}

export function togglePlayerActive(state: AppState, playerId: string): AppState {
  if (isPlayerInActiveMatch(state, playerId)) return state;
  return {
    ...state,
    players: state.players.map((p) =>
      p.id === playerId ? { ...p, active: !p.active } : p
    ),
  };
}

export function toggleAllPlayersActive(state: AppState, active: boolean): AppState {
  const busyIds = new Set<string>();
  for (const m of getActiveMatches(state)) {
    busyIds.add(m.playerAId);
    busyIds.add(m.playerBId);
  }
  return {
    ...state,
    players: state.players.map((p) => (busyIds.has(p.id) ? p : { ...p, active })),
  };
}

export function markPlayerAbsent(state: AppState, playerId: string): AppState {
  if (isPlayerInActiveMatch(state, playerId)) return state;
  return {
    ...state,
    players: state.players.map((p) =>
      p.id === playerId ? { ...p, active: false } : p
    ),
  };
}

export function markBothAbsent(
  state: AppState,
  playerAId: string,
  playerBId: string
): AppState {
  return {
    ...state,
    players: state.players.map((p) =>
      (p.id === playerAId || p.id === playerBId) && !isPlayerInActiveMatch(state, p.id)
        ? { ...p, active: false }
        : p
    ),
  };
}

export function removePlayer(state: AppState, playerId: string): AppState {
  if (isPlayerInActiveMatch(state, playerId)) return state;
  return {
    ...state,
    players: state.players.filter((p) => p.id !== playerId),
  };
}

export function updatePlayer(
  state: AppState,
  playerId: string,
  name: string,
  rating: number
): AppState {
  if (isPlayerInActiveMatch(state, playerId)) return state;
  const trimmed = name.trim();
  if (!trimmed) return state;
  const parsedRating = Number.isFinite(rating) && rating > 0 ? Math.round(rating) : null;
  if (parsedRating === null) return state;

  const nextPlayers = state.players.map((p) =>
    p.id === playerId
      ? {
          ...p,
          name: trimmed,
          rating: parsedRating,
          startingRating: p.gamesPlayed === 0 ? parsedRating : p.startingRating,
        }
      : p
  );
  return {
    ...state,
    players: nextPlayers,
    knownPlayers: mergeKnownPlayers(state.knownPlayers, nextPlayers),
  };
}

export function updatePlayerAvatar(
  state: AppState,
  playerId: string,
  avatarIcon: string,
  avatarColor: string
): AppState {
  const nextPlayers = state.players.map((p) =>
    p.id === playerId ? { ...p, avatarIcon, avatarColor } : p
  );
  return {
    ...state,
    players: nextPlayers,
    knownPlayers: mergeKnownPlayers(state.knownPlayers, nextPlayers),
  };
}

export function reorderPlayers(
  state: AppState,
  draggedId: string,
  targetId: string
): AppState {
  if (draggedId === targetId) return state;
  const fromIdx = state.players.findIndex((p) => p.id === draggedId);
  const toIdx = state.players.findIndex((p) => p.id === targetId);
  if (fromIdx === -1 || toIdx === -1) return state;

  const nextPlayers = [...state.players];
  const [moved] = nextPlayers.splice(fromIdx, 1);
  nextPlayers.splice(toIdx, 0, moved);
  return {
    ...state,
    players: nextPlayers,
  };
}

export function sortPlayersByElo(state: AppState): AppState {
  const nextPlayers = [...state.players].sort((a, b) => b.rating - a.rating);
  return {
    ...state,
    players: nextPlayers,
  };
}

export function skipPlayerCooldown(state: AppState, playerId: string): AppState {
  if (isPlayerInActiveMatch(state, playerId)) return state;
  return {
    ...state,
    players: state.players.map((p) =>
      p.id === playerId ? { ...p, cooldownSkipped: true } : p
    ),
  };
}

/**
 * Defers both players by placing them on cooldown from the current event clock.
 */
export function deferPlayers(
  state: AppState,
  playerAId: string,
  playerBId: string,
  now: number = Date.now()
): AppState {
  return {
    ...state,
    players: state.players.map((p) =>
      (p.id === playerAId || p.id === playerBId) && !isPlayerInActiveMatch(state, p.id)
        ? {
            ...p,
            lastPlayedAt: now,
            lastPlayedClockMs: state.scaledClockMs,
            cooldownSkipped: false,
          }
        : p
    ),
  };
}

// --- Event & Table Actions ---

export function startNewEvent(
  state: AppState,
  eventName: string,
  now: number = Date.now()
): AppState {
  const name = eventName.trim() || `Club Night ${new Date(now).toLocaleDateString()}`;
  const prevEvent = state.currentEvent;
  const tables = getEventTables(state);
  const newEvent: RobinEvent = {
    id: uid('evt'),
    name,
    createdAt: now,
    tableCount: tables.length,
    tables: [...tables],
  };

  const carriedPlayers: Player[] = state.players.map((p) => ({
    ...p,
    startingRating: p.rating,
    gamesPlayed: 0,
    wins: 0,
    losses: 0,
    pointsFor: 0,
    pointsAgainst: 0,
    lastPlayedAt: null,
    joinedAt: now,
    lastPlayedClockMs: null,
    joinedClockMs: 0,
    cooldownSkipped: false,
  }));

  return {
    ...state,
    pastEvents: [...state.pastEvents, prevEvent],
    currentEvent: newEvent,
    players: carriedPlayers,
    knownPlayers: mergeKnownPlayers(state.knownPlayers, carriedPlayers),
    matches: [],
    scaledClockMs: 0,
  };
}

export function addTable(state: AppState): AppState {
  const current = getEventTables(state);
  const nextNum = current.length === 0 ? 1 : Math.max(...current) + 1;
  const nextTables = [...current, nextNum];
  return {
    ...state,
    currentEvent: {
      ...state.currentEvent,
      tables: nextTables,
      tableCount: nextTables.length,
    },
  };
}

export function removeTable(state: AppState, tableNumber: number): AppState {
  const activeOnTable = getActiveMatches(state).find((m) => m.tableNumber === tableNumber);
  if (activeOnTable) return state;
  const nextTables = getEventTables(state).filter((t) => t !== tableNumber);
  return {
    ...state,
    currentEvent: {
      ...state.currentEvent,
      tables: nextTables,
      tableCount: nextTables.length,
    },
  };
}

// --- Match Actions ---

export function startMatch(
  state: AppState,
  playerAId: string,
  playerBId: string,
  tableNumber?: number,
  now: number = Date.now()
): AppState {
  const open = getOpenTableNumbers(state);
  const targetTable = tableNumber ?? open[0];
  if (targetTable === undefined || !open.includes(targetTable)) return state;
  if (playerAId === playerBId) return state;

  const pA = state.players.find((p) => p.id === playerAId);
  const pB = state.players.find((p) => p.id === playerBId);
  if (!pA || !pB) return state;
  if (isPlayerInActiveMatch(state, playerAId) || isPlayerInActiveMatch(state, playerBId)) {
    return state;
  }

  const match: Match = {
    id: uid('mat'),
    eventId: state.currentEvent.id,
    tableNumber: targetTable,
    playerAId,
    playerBId,
    scoreA: null,
    scoreB: null,
    ratingBeforeA: pA.rating,
    ratingBeforeB: pB.rating,
    ratingDeltaA: 0,
    ratingDeltaB: 0,
    scoreMultiplier: 1,
    startedAt: now,
    startedClockMs: state.scaledClockMs,
    completedAt: null,
    status: 'in_progress',
  };

  return {
    ...state,
    matches: [...state.matches, match],
  };
}

export function cancelMatch(state: AppState, matchId: string): AppState {
  const match = state.matches.find((m) => m.id === matchId);
  if (!match || match.status !== 'in_progress') return state;
  return {
    ...state,
    matches: state.matches.filter((m) => m.id !== matchId),
  };
}

export interface CompleteMatchResult {
  state: AppState;
  error?: string;
}

export function completeMatch(
  state: AppState,
  matchId: string,
  scoreA: number,
  scoreB: number,
  now: number = Date.now()
): CompleteMatchResult {
  const match = state.matches.find((m) => m.id === matchId);
  if (!match || match.status !== 'in_progress') {
    return { state, error: 'Match is not in progress.' };
  }

  const check = validateSetScore(scoreA, scoreB);
  if (!check.valid) {
    return { state, error: check.error ?? 'Invalid set score.' };
  }

  const pA = state.players.find((p) => p.id === match.playerAId);
  const pB = state.players.find((p) => p.id === match.playerBId);
  if (!pA || !pB) {
    return { state, error: 'Players not found.' };
  }

  const elo = calculateSetElo(
    pA.rating,
    pB.rating,
    scoreA,
    scoreB,
    state.constraints.scoreImpactEnabled
  );
  const aWon = scoreA > scoreB;

  const updatedMatch: Match = {
    ...match,
    scoreA,
    scoreB,
    ratingBeforeA: pA.rating,
    ratingBeforeB: pB.rating,
    ratingDeltaA: elo.deltaA,
    ratingDeltaB: elo.deltaB,
    scoreMultiplier: elo.scoreMultiplier,
    completedAt: now,
    status: 'completed',
  };

  const updatedPlayers = state.players.map((p) => {
    if (p.id === pA.id) {
      return {
        ...p,
        rating: p.rating + elo.deltaA,
        gamesPlayed: p.gamesPlayed + 1,
        wins: p.wins + (aWon ? 1 : 0),
        losses: p.losses + (aWon ? 0 : 1),
        pointsFor: p.pointsFor + scoreA,
        pointsAgainst: p.pointsAgainst + scoreB,
        lastPlayedAt: now,
        lastPlayedClockMs: state.scaledClockMs,
        cooldownSkipped: false,
      };
    }
    if (p.id === pB.id) {
      return {
        ...p,
        rating: p.rating + elo.deltaB,
        gamesPlayed: p.gamesPlayed + 1,
        wins: p.wins + (aWon ? 0 : 1),
        losses: p.losses + (aWon ? 1 : 0),
        pointsFor: p.pointsFor + scoreB,
        pointsAgainst: p.pointsAgainst + scoreA,
        lastPlayedAt: now,
        lastPlayedClockMs: state.scaledClockMs,
        cooldownSkipped: false,
      };
    }
    return p;
  });

  return {
    state: {
      ...state,
      players: updatedPlayers,
      knownPlayers: mergeKnownPlayers(state.knownPlayers, updatedPlayers),
      matches: state.matches.map((m) => (m.id === matchId ? updatedMatch : m)),
    },
  };
}

/**
 * Undoes a completed match from the current event, reverting Elo, W-L, points,
 * and last-played timestamps. If an earlier match is undone, remaining event matches
 * are replayed in chronological order to keep Elo history consistent.
 */
export function undoMatch(state: AppState, matchId: string): AppState {
  const target = state.matches.find((m) => m.id === matchId);
  if (!target || target.status !== 'completed' || target.eventId !== state.currentEvent.id) {
    return state;
  }

  const remainingMatches = state.matches.filter((m) => m.id !== matchId);
  const eventCompleted = getCurrentEventMatches(state)
    .filter((m) => m.status === 'completed')
    .sort((a, b) => (a.completedAt ?? a.startedAt) - (b.completedAt ?? b.startedAt));

  const isLatest =
    eventCompleted.length > 0 && eventCompleted[eventCompleted.length - 1].id === matchId;

  const remainingEventCompleted = eventCompleted.filter((m) => m.id !== matchId);

  const findLastPlayed = (
    playerId: string
  ): { lastPlayedAt: number | null; lastPlayedClockMs: number | null } => {
    for (let i = remainingEventCompleted.length - 1; i >= 0; i--) {
      const m = remainingEventCompleted[i];
      if (m.playerAId === playerId || m.playerBId === playerId) {
        return {
          lastPlayedAt: m.completedAt ?? m.startedAt,
          lastPlayedClockMs: m.startedClockMs ?? null,
        };
      }
    }
    return { lastPlayedAt: null, lastPlayedClockMs: null };
  };

  if (isLatest) {
    const scoreA = target.scoreA ?? 0;
    const scoreB = target.scoreB ?? 0;
    const aWon = scoreA > scoreB;

    const updatedPlayers = state.players.map((p) => {
      if (p.id === target.playerAId) {
        const prevPlayed = findLastPlayed(p.id);
        return {
          ...p,
          rating: p.rating - target.ratingDeltaA,
          gamesPlayed: Math.max(0, p.gamesPlayed - 1),
          wins: Math.max(0, p.wins - (aWon ? 1 : 0)),
          losses: Math.max(0, p.losses - (aWon ? 0 : 1)),
          pointsFor: Math.max(0, p.pointsFor - scoreA),
          pointsAgainst: Math.max(0, p.pointsAgainst - scoreB),
          lastPlayedAt: prevPlayed.lastPlayedAt,
          lastPlayedClockMs: prevPlayed.lastPlayedClockMs,
          cooldownSkipped: false,
        };
      }
      if (p.id === target.playerBId) {
        const prevPlayed = findLastPlayed(p.id);
        return {
          ...p,
          rating: p.rating - target.ratingDeltaB,
          gamesPlayed: Math.max(0, p.gamesPlayed - 1),
          wins: Math.max(0, p.wins - (aWon ? 0 : 1)),
          losses: Math.max(0, p.losses - (aWon ? 1 : 0)),
          pointsFor: Math.max(0, p.pointsFor - scoreB),
          pointsAgainst: Math.max(0, p.pointsAgainst - scoreA),
          lastPlayedAt: prevPlayed.lastPlayedAt,
          lastPlayedClockMs: prevPlayed.lastPlayedClockMs,
          cooldownSkipped: false,
        };
      }
      return p;
    });

    return {
      ...state,
      players: updatedPlayers,
      knownPlayers: mergeKnownPlayers(state.knownPlayers, updatedPlayers),
      matches: remainingMatches,
    };
  }

  // Earlier match undone: replay remaining completed matches in this event from startingRating
  const playerMap = new Map<string, Player>();
  for (const p of state.players) {
    playerMap.set(p.id, {
      ...p,
      rating: p.startingRating,
      gamesPlayed: 0,
      wins: 0,
      losses: 0,
      pointsFor: 0,
      pointsAgainst: 0,
      lastPlayedAt: null,
      lastPlayedClockMs: null,
      cooldownSkipped: false,
    });
  }

  const replayedById = new Map<string, Match>();
  for (const m of remainingEventCompleted) {
    const pA = playerMap.get(m.playerAId);
    const pB = playerMap.get(m.playerBId);
    if (!pA || !pB || m.scoreA === null || m.scoreB === null) {
      replayedById.set(m.id, m);
      continue;
    }
    const elo = calculateSetElo(
      pA.rating,
      pB.rating,
      m.scoreA,
      m.scoreB,
      state.constraints.scoreImpactEnabled
    );
    const aWon = m.scoreA > m.scoreB;
    const updatedM: Match = {
      ...m,
      ratingBeforeA: pA.rating,
      ratingBeforeB: pB.rating,
      ratingDeltaA: elo.deltaA,
      ratingDeltaB: elo.deltaB,
      scoreMultiplier: elo.scoreMultiplier,
    };
    replayedById.set(m.id, updatedM);

    const playedAt = m.completedAt ?? m.startedAt;
    const playedClock = m.startedClockMs ?? null;
    pA.rating += elo.deltaA;
    pA.gamesPlayed += 1;
    pA.wins += aWon ? 1 : 0;
    pA.losses += aWon ? 0 : 1;
    pA.pointsFor += m.scoreA;
    pA.pointsAgainst += m.scoreB;
    pA.lastPlayedAt = playedAt;
    pA.lastPlayedClockMs = playedClock;

    pB.rating += elo.deltaB;
    pB.gamesPlayed += 1;
    pB.wins += aWon ? 0 : 1;
    pB.losses += aWon ? 1 : 0;
    pB.pointsFor += m.scoreB;
    pB.pointsAgainst += m.scoreA;
    pB.lastPlayedAt = playedAt;
    pB.lastPlayedClockMs = playedClock;
  }

  const updatedPlayers = state.players.map((p) => playerMap.get(p.id) ?? p);
  const updatedMatches = remainingMatches.map((m) => replayedById.get(m.id) ?? m);

  return {
    ...state,
    players: updatedPlayers,
    knownPlayers: mergeKnownPlayers(state.knownPlayers, updatedPlayers),
    matches: updatedMatches,
  };
}

// --- Settings Actions ---

export function updateWeights(
  state: AppState,
  patch: Partial<MatchmakingWeights>
): AppState {
  return {
    ...state,
    weights: { ...state.weights, ...patch },
  };
}

export function updateConstraints(
  state: AppState,
  patch: Partial<MatchmakingConstraints>
): AppState {
  return {
    ...state,
    constraints: { ...state.constraints, ...patch },
  };
}
