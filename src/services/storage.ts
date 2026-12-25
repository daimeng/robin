import { DEFAULT_CONSTRAINTS, DEFAULT_WEIGHTS } from '../types.ts';
import type { AppState } from '../types.ts';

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
