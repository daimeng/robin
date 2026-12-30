export const DEFAULT_RATING = 1500;
export const TARGET_SET_POINTS = 11;

export interface Player {
  id: string;
  name: string;
  rating: number;
  startingRating: number;
  carryOverFrom?: string;
  active: boolean;
  gamesPlayed: number;
  wins: number;
  losses: number;
  pointsFor: number;
  pointsAgainst: number;
  /** Epoch ms when the player's last completed match ended, or null if not yet played */
  lastPlayedAt: number | null;
  /** Epoch ms when the player joined/checked into the current event */
  joinedAt: number;
  /** Scaled event clock (ms) when the player's last completed match ended */
  lastPlayedClockMs?: number | null;
  /** Scaled event clock (ms) when the player joined/checked into the current event */
  joinedClockMs?: number;
}

export type MatchStatus = 'in_progress' | 'completed';

export interface Match {
  id: string;
  eventId: string;
  tableNumber: number;
  playerAId: string;
  playerBId: string;
  scoreA: number | null;
  scoreB: number | null;
  ratingBeforeA: number;
  ratingBeforeB: number;
  ratingDeltaA: number;
  ratingDeltaB: number;
  scoreMultiplier: number;
  startedAt: number;
  /** Scaled event clock (ms) when the match started */
  startedClockMs?: number;
  completedAt: number | null;
  status: MatchStatus;
}

export interface RobinEvent {
  id: string;
  name: string;
  createdAt: number;
  tableCount: number;
  /** Active table numbers (e.g. [1, 2, 4] if table 3 was removed mid-event) */
  tables?: number[];
}

export interface MatchmakingWeights {
  waitWeight: number;
  eloWeight: number;
  varietyWeight: number;
}

export const DEFAULT_WEIGHTS: MatchmakingWeights = {
  waitWeight: 0.5,
  eloWeight: 0.5,
  varietyWeight: 0.5,
};

export interface MatchmakingConstraints {
  /** Minimum cooldown in seconds after finishing a set before playing again (0 = off) */
  cooldownSeconds: number;
  /** Whether max wait time is auto-computed from players & tables */
  autoMaxWait: boolean;
  /** Manual max wait time in seconds when autoMaxWait is false (0 = disabled) */
  maxWaitSeconds: number;
  /** Maximum allowed Elo difference between matched players (0 = unlimited) */
  maxEloGap: number;
  /** Whether the 11-point set score margin exponentially scales Elo changes */
  scoreImpactEnabled: boolean;
  /** Max times any two players can meet in the same event (0 = unlimited) */
  maxMatchupRepeats: number;
  /** If true, repeat counts across legal pairs stay within a max difference of 1 */
  lockstepRepeats: boolean;
  /** If false, blocks immediate back-to-back rematches for either player */
  allowImmediateRematch: boolean;
}

export const DEFAULT_CONSTRAINTS: MatchmakingConstraints = {
  cooldownSeconds: 180,
  autoMaxWait: true,
  maxWaitSeconds: 480,
  maxEloGap: 800,
  scoreImpactEnabled: true,
  maxMatchupRepeats: 0,
  lockstepRepeats: true,
  allowImmediateRematch: false,
};

export interface MatchSuggestion {
  playerAId: string;
  playerBId: string;
  totalScore: number;
  waitScore: number;
  eloScore: number;
  varietyScore: number;
  eloDiff: number;
  priorMeetings: number;
  avgWaitSeconds: number;
  isImmediateRematch: boolean;
  hasOverduePlayer: boolean;
  lastPairScore?: string;
}

export interface AppState {
  currentEvent: RobinEvent;
  pastEvents: RobinEvent[];
  players: Player[];
  /** Historical directory of players from localStorage so they can be picked in future events */
  knownPlayers?: Player[];
  matches: Match[];
  weights: MatchmakingWeights;
  constraints: MatchmakingConstraints;
  /** Event clock in milliseconds */
  scaledClockMs: number;
}
