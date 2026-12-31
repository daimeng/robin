import { DEFAULT_CONSTRAINTS, DEFAULT_WEIGHTS } from '../types.ts';
import type { AppState, Player } from '../types.ts';

/**
 * Generates a unique slug ID formatted like `lastname-firstname-#` (punctuation stripped).
 */
export function generatePlayerSlugId(name: string, existingIds: Iterable<string>): string {
  const used = new Set(existingIds);
  const tokens = name
    .trim()
    .split(/\s+/)
    .map((t) => t.toLowerCase().replace(/[^a-z0-9]/g, ''))
    .filter(Boolean);

  let base = 'player';
  if (tokens.length >= 2) {
    const last = tokens[tokens.length - 1];
    const first = tokens.slice(0, -1).join('');
    base = `${last}-${first}`;
  } else if (tokens.length === 1) {
    base = tokens[0];
  }

  let n = 1;
  while (used.has(`${base}-${n}`)) {
    n++;
  }
  return `${base}-${n}`;
}

export function mergeKnownPlayers(existing: Player[] | undefined, current: Player[]): Player[] {
  const map = new Map<string, Player>();
  for (const p of existing ?? []) map.set(p.id, p);
  for (const p of current) map.set(p.id, p);
  return [...map.values()];
}

const STATE_KEY = 'robin_app_state_v1';
const SHEETS_CONFIG_KEY = 'robin_sheets_config_v1';

export interface SheetsConfig {
  clientId: string;
  spreadsheetId: string;
  autoSync: boolean;
}

export function createInitialState(): AppState {
  const now = Date.now();
  return {
    currentEvent: {
      id: `evt_${now}`,
      name: `Club Night ${new Date(now).toLocaleDateString()}`,
      createdAt: now,
      tableCount: 2,
      tables: [1, 2],
    },
    pastEvents: [],
    players: [],
    knownPlayers: [],
    matches: [],
    weights: { ...DEFAULT_WEIGHTS },
    constraints: { ...DEFAULT_CONSTRAINTS },
    scaledClockMs: 0,
  };
}

export function loadLocalState(): AppState {
  try {
    const raw = localStorage.getItem(STATE_KEY);
    if (!raw) return createInitialState();
    const parsed = JSON.parse(raw) as Partial<AppState>;
    const fallback = createInitialState();
    return {
      currentEvent: parsed.currentEvent ?? fallback.currentEvent,
      pastEvents: Array.isArray(parsed.pastEvents) ? parsed.pastEvents : [],
      players: Array.isArray(parsed.players) ? parsed.players : [],
      knownPlayers: Array.isArray(parsed.knownPlayers) ? parsed.knownPlayers : [],
      matches: Array.isArray(parsed.matches) ? parsed.matches : [],
      weights: { ...DEFAULT_WEIGHTS, ...(parsed.weights ?? {}) },
      constraints: { ...DEFAULT_CONSTRAINTS, ...(parsed.constraints ?? {}) },
      scaledClockMs: typeof parsed.scaledClockMs === 'number' ? parsed.scaledClockMs : 0,
    };
  } catch {
    return createInitialState();
  }
}

export function saveLocalState(state: AppState): void {
  try {
    localStorage.setItem(STATE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota errors
  }
}

function escapeCsvCell(value: string | number | null | undefined): string {
  const str = value === null || value === undefined ? '' : String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function exportMatchesToCsv(state: AppState): string {
  const eventNameById = new Map<string, string>();
  eventNameById.set(state.currentEvent.id, state.currentEvent.name);
  for (const evt of state.pastEvents) {
    eventNameById.set(evt.id, evt.name);
  }

  const playerNameById = new Map<string, string>();
  for (const p of mergeKnownPlayers(state.knownPlayers, state.players)) {
    playerNameById.set(p.id, p.name);
  }

  const header = [
    'Event',
    'Completed At',
    'Table',
    'Player A',
    'Player A ID',
    'Player B',
    'Player B ID',
    'Score A',
    'Score B',
    'Winner',
    'Rating Before A',
    'Rating Delta A',
    'Rating Before B',
    'Rating Delta B',
    'Score Multiplier',
  ];

  const completed = [...state.matches]
    .filter((m) => m.status === 'completed')
    .sort((a, b) => (a.completedAt ?? a.startedAt) - (b.completedAt ?? b.startedAt));

  const rows = completed.map((m) => {
    const nameA = playerNameById.get(m.playerAId) ?? m.playerAId;
    const nameB = playerNameById.get(m.playerBId) ?? m.playerBId;
    const winner = (m.scoreA ?? 0) > (m.scoreB ?? 0) ? nameA : nameB;
    return [
      eventNameById.get(m.eventId) ?? m.eventId,
      new Date(m.completedAt ?? m.startedAt).toISOString(),
      m.tableNumber,
      nameA,
      m.playerAId,
      nameB,
      m.playerBId,
      m.scoreA ?? '',
      m.scoreB ?? '',
      winner,
      m.ratingBeforeA,
      m.ratingDeltaA,
      m.ratingBeforeB,
      m.ratingDeltaB,
      m.scoreMultiplier.toFixed(2),
    ]
      .map(escapeCsvCell)
      .join(',');
  });

  return [header.map(escapeCsvCell).join(','), ...rows].join('\r\n');
}

export function exportStateToJson(state: AppState): string {
  return JSON.stringify(
    {
      format: 'speedy-robin-backup',
      version: 1,
      exportedAt: new Date().toISOString(),
      state,
    },
    null,
    2
  );
}

export function parseImportedState(raw: string): AppState {
  const parsed = JSON.parse(raw) as { state?: Partial<AppState> } & Partial<AppState>;
  const candidate: Partial<AppState> =
    parsed && typeof parsed === 'object' && parsed.state && typeof parsed.state === 'object'
      ? parsed.state
      : parsed;

  if (!candidate || typeof candidate !== 'object' || !Array.isArray(candidate.players)) {
    throw new Error('Invalid Speedy Robin backup file.');
  }

  const fallback = createInitialState();
  return {
    currentEvent: candidate.currentEvent ?? fallback.currentEvent,
    pastEvents: Array.isArray(candidate.pastEvents) ? candidate.pastEvents : [],
    players: candidate.players,
    knownPlayers: Array.isArray(candidate.knownPlayers) ? candidate.knownPlayers : [],
    matches: Array.isArray(candidate.matches) ? candidate.matches : [],
    weights: { ...DEFAULT_WEIGHTS, ...(candidate.weights ?? {}) },
    constraints: { ...DEFAULT_CONSTRAINTS, ...(candidate.constraints ?? {}) },
    scaledClockMs: typeof candidate.scaledClockMs === 'number' ? candidate.scaledClockMs : 0,
  };
}

export function loadSheetsConfig(): SheetsConfig {
  const envClientId = (import.meta.env.VITE_GOOGLE_CLIENT_ID as string | undefined) ?? '';
  const envSpreadsheetId = (import.meta.env.VITE_GOOGLE_SPREADSHEET_ID as string | undefined) ?? '';
  try {
    const raw = localStorage.getItem(SHEETS_CONFIG_KEY);
    if (!raw) {
      return {
        clientId: envClientId,
        spreadsheetId: envSpreadsheetId,
        autoSync: true,
      };
    }
    const parsed = JSON.parse(raw) as Partial<SheetsConfig>;
    return {
      clientId: parsed.clientId ?? envClientId,
      spreadsheetId: parsed.spreadsheetId ?? envSpreadsheetId,
      autoSync: parsed.autoSync ?? true,
    };
  } catch {
    return {
      clientId: envClientId,
      spreadsheetId: envSpreadsheetId,
      autoSync: true,
    };
  }
}

export function saveSheetsConfig(config: SheetsConfig): void {
  try {
    localStorage.setItem(SHEETS_CONFIG_KEY, JSON.stringify(config));
  } catch {
    // Ignore storage errors
  }
}
