import { DEFAULT_CONSTRAINTS, DEFAULT_RATING, DEFAULT_WEIGHTS } from '../types.ts';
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

export interface CsvPlayerEntry {
  name: string;
  rating: number;
}

/**
 * Parses CSV/TSV text into player entries.
 * Supports:
 * - Header-aware parsing (e.g. `Name, Elo`, `First, Last, Rating`, `ID, Player, Elo, ...`)
 * - Headerless `Name, Elo`, `FirstName, LastName, Elo`, or `Name` alone (defaults to 1500)
 * - Comma, tab, or semicolon delimiters and UTF-8 BOM
 */
export function parsePlayersCsv(raw: string): CsvPlayerEntry[] {
  const cleaned = raw.replace(/^\uFEFF/, '');
  const lines = cleaned
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return [];

  // Auto-detect delimiter from first line
  const firstLine = lines[0];
  const delimiter =
    firstLine.includes('\t') && !firstLine.includes(',')
      ? '\t'
      : firstLine.includes(';') && !firstLine.includes(',')
        ? ';'
        : ',';

  const splitRow = (line: string): string[] => {
    const cells: string[] = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        inQuotes = !inQuotes;
      } else if (ch === delimiter && !inQuotes) {
        cells.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    cells.push(cur.trim());
    return cells;
  };

  const firstCols = splitRow(lines[0]);
  const lowerCols = firstCols.map((c) => c.toLowerCase());
  const isHeader = lowerCols.some((c) =>
    /\b(name|player|first|last|elo|rating|rank)\b/.test(c)
  );

  let nameIdx = -1;
  let firstIdx = -1;
  let lastIdx = -1;
  let eloIdx = -1;

  if (isHeader) {
    for (let i = 0; i < lowerCols.length; i++) {
      const h = lowerCols[i];
      if (firstIdx === -1 && /first/.test(h)) firstIdx = i;
      else if (lastIdx === -1 && /last/.test(h)) lastIdx = i;
      else if (nameIdx === -1 && /(name|player)/.test(h)) nameIdx = i;
      else if (eloIdx === -1 && /(elo|rating|score)/.test(h)) eloIdx = i;
    }
  }

  const startIdx = isHeader ? 1 : 0;
  const results: CsvPlayerEntry[] = [];

  for (let idx = startIdx; idx < lines.length; idx++) {
    const cols = splitRow(lines[idx]);
    if (cols.length === 0) continue;

    let name = '';
    let rating = DEFAULT_RATING;

    if (isHeader && (nameIdx !== -1 || firstIdx !== -1 || lastIdx !== -1)) {
      if (firstIdx !== -1 || lastIdx !== -1) {
        name = `${cols[firstIdx] ?? ''} ${cols[lastIdx] ?? ''}`.trim();
      } else if (nameIdx !== -1) {
        name = (cols[nameIdx] ?? '').trim();
      }
      if (eloIdx !== -1 && cols[eloIdx] !== undefined && cols[eloIdx] !== '') {
        const n = Number(cols[eloIdx]);
        if (Number.isFinite(n) && n > 0) rating = Math.round(n);
      }
    } else {
      if (!cols[0]) continue;
      if (cols.length >= 3 && Number.isFinite(Number(cols[2])) && cols[2] !== '') {
        name = `${cols[0]} ${cols[1]}`.trim();
        rating = Math.round(Number(cols[2]));
      } else if (cols.length >= 2) {
        const maybeNum = Number(cols[1]);
        if (Number.isFinite(maybeNum) && cols[1] !== '') {
          name = cols[0];
          rating = Math.round(maybeNum);
        } else {
          name = `${cols[0]} ${cols[1]}`.trim();
        }
      } else {
        name = cols[0];
      }
    }

    if (name) {
      results.push({
        name,
        rating: rating > 0 ? rating : DEFAULT_RATING,
      });
    }
  }
  return results;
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
      weights: parsed.weights ?? { ...DEFAULT_WEIGHTS },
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
