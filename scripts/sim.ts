import { buildViableMatchQueue } from '../src/engine/matchmaker.ts';
import * as store from '../src/engine/store.ts';
import { createInitialState } from '../src/services/storage.ts';
import { DEFAULT_CONSTRAINTS, DEFAULT_WEIGHTS } from '../src/types.ts';
import type { MatchmakingConstraints, MatchmakingWeights } from '../src/types.ts';

// Deterministic Mulberry32 PRNG for reproducible Monte Carlo runs
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randNormal(rng: () => number): number {
  const u1 = Math.max(1e-9, rng());
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

function formatMinSec(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}m${s.toString().padStart(2, '0')}s`;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

interface Scenario {
  name: string;
  playerCount: number;
  tableCount: number;
  durationSec: number;
}

interface SimConfig {
  label: string;
  weights: MatchmakingWeights;
  constraints: Partial<MatchmakingConstraints>;
}

interface RunMetrics {
  tableUtilPct: number;
  p95WaitSec: number;
  maxWaitSec: number;
  medianEloGap: number;
  uniqueOppPct: number;
}

function simulateNight(
  scenario: Scenario,
  config: SimConfig,
  seed: number
): RunMetrics {
  const rng = mulberry32(seed);
  let state = createInitialState();

  // Configure tables
  while (store.getEventTables(state).length < scenario.tableCount) {
    state = store.addTable(state);
  }
  while (store.getEventTables(state).length > scenario.tableCount) {
    const tables = store.getEventTables(state);
    state = store.removeTable(state, tables[tables.length - 1]);
  }

  state = store.updateWeights(state, config.weights);
  state = store.updateConstraints(state, { ...DEFAULT_CONSTRAINTS, ...config.constraints });

  // Create players with realistic club true skill (mean 1500, sd 260, clamped 1000..2200)
  const trueSkillById = new Map<string, number>();
  for (let i = 0; i < scenario.playerCount; i++) {
    const trueSkill = Math.round(Math.max(1000, Math.min(2200, 1500 + randNormal(rng) * 260)));
    const startingElo = Math.round(trueSkill + randNormal(rng) * 50);
    state = store.addPlayer(state, `Player ${i + 1}`, startingElo, 0);
    const added = state.players[state.players.length - 1];
    trueSkillById.set(added.id, trueSkill);
  }

  // Track scheduled completion times (in event clock seconds) for live matches
  const matchEndSec = new Map<string, number>();
  const recordedWaits: number[] = [];
  const trueEloGaps: number[] = [];
  let busyTableSeconds = 0;

  const stepSec = 15;
  for (let t = 0; t <= scenario.durationSec; t += stepSec) {
    const liveMatches = store.getActiveMatches(state);
    busyTableSeconds += liveMatches.length * stepSec;

    // 1. Complete any matches scheduled to finish by `t`
    for (const m of liveMatches) {
      const endT = matchEndSec.get(m.id);
      if (endT !== undefined && t >= endT) {
        const skillA = trueSkillById.get(m.playerAId) ?? 1500;
        const skillB = trueSkillById.get(m.playerBId) ?? 1500;
        const expectedA = 1 / (1 + Math.pow(10, (skillB - skillA) / 400));
        const aWon = rng() < expectedA;

        // Closer true skill -> closer set score
        const skillGap = Math.abs(skillA - skillB);
        const closeness = Math.exp(-(skillGap * skillGap) / (2 * 300 * 300));
        const isDeuce = rng() < 0.22 * closeness;
        let winScore = 11;
        let loseScore = Math.min(9, Math.max(0, Math.round(9 * closeness * (0.4 + 0.6 * rng()))));
        if (isDeuce) {
          loseScore = 10 + Math.floor(rng() * 3);
          winScore = loseScore + 2;
        }
        const scoreA = aWon ? winScore : loseScore;
        const scoreB = aWon ? loseScore : winScore;

        const res = store.completeMatch(state, m.id, scoreA, scoreB, t * 1000);
        if (!res.error) state = res.state;
        matchEndSec.delete(m.id);
      }
    }

    // 2. Fill any open tables with globally optimal viable matches
    const openTables = store.getOpenTableNumbers(state);
    if (openTables.length > 0) {
      const { viableMatches } = buildViableMatchQueue(
        state.players,
        state.matches,
        state.currentEvent.id,
        state.weights,
        state.constraints,
        scenario.tableCount,
        state.scaledClockMs
      );
      const picks = viableMatches.slice(0, openTables.length);
      for (let i = 0; i < picks.length; i++) {
        const pick = picks[i];
        const tableNum = openTables[i];
        const pA = state.players.find((p) => p.id === pick.playerAId)!;
        const pB = state.players.find((p) => p.id === pick.playerBId)!;

        // Record actual waits for both players before starting
        const refA = pA.lastPlayedClockMs ?? pA.joinedClockMs ?? 0;
        const refB = pB.lastPlayedClockMs ?? pB.joinedClockMs ?? 0;
        if (state.scaledClockMs > 0) {
          recordedWaits.push(Math.max(0, (state.scaledClockMs - refA) / 1000));
          recordedWaits.push(Math.max(0, (state.scaledClockMs - refB) / 1000));
        }

        const skillA = trueSkillById.get(pA.id) ?? pA.rating;
        const skillB = trueSkillById.get(pB.id) ?? pB.rating;
        const gap = Math.abs(skillA - skillB);
        trueEloGaps.push(gap);

        state = store.startMatch(state, pA.id, pB.id, tableNum, t * 1000);
        const started = store.getActiveMatches(state).find((m) => m.tableNumber === tableNum);
        if (started) {
          // Set duration: 4–10 minutes (closer matches trend longer up to 10 min)
          const closeness = Math.exp(-(gap * gap) / (2 * 300 * 300));
          const minDur = 240; // 4 min
          const maxDur = 600; // 10 min
          const duration = Math.round(
            minDur + (maxDur - minDur) * (0.25 + 0.55 * closeness + 0.2 * rng())
          );
          matchEndSec.set(started.id, t + Math.min(maxDur, Math.max(minDur, duration)));
        }
      }
    }

    // 3. Advance event clock
    state = store.tickEventClock(state, stepSec * 1000);
  }

  const totalTableSeconds = scenario.tableCount * (scenario.durationSec + stepSec);
  const tableUtilPct = (busyTableSeconds / totalTableSeconds) * 100;

  // Unique opponent ratio across players who played at least 1 game
  const opponentsByPlayer = new Map<string, Set<string>>();
  for (const m of state.matches) {
    if (m.status !== 'completed') continue;
    if (!opponentsByPlayer.has(m.playerAId)) opponentsByPlayer.set(m.playerAId, new Set());
    if (!opponentsByPlayer.has(m.playerBId)) opponentsByPlayer.set(m.playerBId, new Set());
    opponentsByPlayer.get(m.playerAId)!.add(m.playerBId);
    opponentsByPlayer.get(m.playerBId)!.add(m.playerAId);
  }
  const uniqueRatios: number[] = [];
  for (const p of state.players) {
    if (p.gamesPlayed > 0) {
      const uniq = opponentsByPlayer.get(p.id)?.size ?? 0;
      uniqueRatios.push((uniq / p.gamesPlayed) * 100);
    }
  }
  const uniqueOppPct =
    uniqueRatios.length > 0
      ? uniqueRatios.reduce((a, b) => a + b, 0) / uniqueRatios.length
      : 0;

  return {
    tableUtilPct,
    p95WaitSec: percentile(recordedWaits, 95),
    maxWaitSec: recordedWaits.length > 0 ? Math.max(...recordedWaits) : 0,
    medianEloGap: percentile(trueEloGaps, 50),
    uniqueOppPct,
  };
}

const SCENARIOS: Scenario[] = [
  { name: '6p / 2t (Small)', playerCount: 6, tableCount: 2, durationSec: 7200 },
  { name: '8p / 4t (Full Tables)', playerCount: 8, tableCount: 4, durationSec: 7200 },
  { name: '12p / 3t (Medium)', playerCount: 12, tableCount: 3, durationSec: 7200 },
  { name: '20p / 4t (Crowded)', playerCount: 20, tableCount: 4, durationSec: 7200 },
];

const CONFIGS: SimConfig[] = [
  { label: 'Default (cd=2m, 50/50/50)', weights: DEFAULT_WEIGHTS, constraints: {} },
  { label: 'Cooldown 0m', weights: DEFAULT_WEIGHTS, constraints: { cooldownSeconds: 0 } },
  { label: 'Cooldown 1m', weights: DEFAULT_WEIGHTS, constraints: { cooldownSeconds: 60 } },
  { label: 'Cooldown 3m', weights: DEFAULT_WEIGHTS, constraints: { cooldownSeconds: 180 } },
  {
    label: 'Allow Rematch (cd=2m)',
    weights: DEFAULT_WEIGHTS,
    constraints: { allowImmediateRematch: true },
  },
  {
    label: 'Elo-Heavy (30/80/40)',
    weights: { waitWeight: 0.3, eloWeight: 0.8, varietyWeight: 0.4 },
    constraints: {},
  },
  {
    label: 'Wait-Heavy (80/40/40)',
    weights: { waitWeight: 0.8, eloWeight: 0.4, varietyWeight: 0.4 },
    constraints: {},
  },
  {
    label: 'Variety-Heavy (40/40/80)',
    weights: { waitWeight: 0.4, eloWeight: 0.4, varietyWeight: 0.8 },
    constraints: {},
  },
];

const RUNS = 25;

console.log(`Monte Carlo Simulation (${RUNS} runs/config, 2h club nights, 4-10m sets)\n`);

for (const scenario of SCENARIOS) {
  console.log(`=== ${scenario.name} ===`);
  const rows = CONFIGS.map((cfg) => {
    let util = 0;
    let p95 = 0;
    let maxW = 0;
    let gap = 0;
    let uniq = 0;
    for (let r = 0; r < RUNS; r++) {
      const m = simulateNight(scenario, cfg, 1000 + r * 97);
      util += m.tableUtilPct;
      p95 += m.p95WaitSec;
      maxW += m.maxWaitSec;
      gap += m.medianEloGap;
      uniq += m.uniqueOppPct;
    }
    return {
      Config: cfg.label,
      'Table Util': `${(util / RUNS).toFixed(1)}%`,
      'P95 Wait': formatMinSec(p95 / RUNS),
      'Max Wait': formatMinSec(maxW / RUNS),
      'Med Elo Gap': Math.round(gap / RUNS),
      'Unique Opp': `${(uniq / RUNS).toFixed(1)}%`,
    };
  });
  console.table(rows);
}
