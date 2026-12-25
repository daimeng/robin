import type { AppState, Match, Player, RobinEvent } from '../types.ts';
import { DEFAULT_RATING } from '../types.ts';

const SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
const SHEETS_API_BASE = 'https://sheets.googleapis.com/v4/spreadsheets';

interface GoogleTokenResponse {
  access_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

interface GoogleTokenClient {
  requestAccessToken: (overrideConfig?: { prompt?: string }) => void;
}

declare global {
  interface Window {
    google?: {
      accounts?: {
        oauth2?: {
          initTokenClient: (config: {
            client_id: string;
            scope: string;
            callback: (response: GoogleTokenResponse) => void;
            error_callback?: (err: { type: string; message?: string }) => void;
          }) => GoogleTokenClient;
          revoke: (token: string, done?: () => void) => void;
        };
      };
    };
  }
}

export function extractSpreadsheetId(input: string): string {
  const trimmed = input.trim();
  const match = trimmed.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (match && match[1]) return match[1];
  return trimmed;
}

const SHEET_TABS = ['Events', 'Players', 'Matches'] as const;

const EVENTS_HEADER = ['id', 'name', 'createdAt', 'tableCount', 'isCurrent'];
const PLAYERS_HEADER = [
  'id',
  'name',
  'rating',
  'startingRating',
  'carryOverFrom',
  'active',
  'gamesPlayed',
  'wins',
  'losses',
  'pointsFor',
  'pointsAgainst',
  'lastPlayedAt',
  'joinedAt',
];
const MATCHES_HEADER = [
  'id',
  'eventId',
  'tableNumber',
  'playerAId',
  'playerBId',
  'scoreA',
  'scoreB',
  'ratingBeforeA',
  'ratingBeforeB',
  'ratingDeltaA',
  'ratingDeltaB',
  'scoreMultiplier',
  'startedAt',
  'completedAt',
  'status',
];

export class GoogleSheetsService {
  private accessToken: string | null = null;
  private tokenExpiresAt = 0;

  get isSignedIn(): boolean {
    return Boolean(this.accessToken) && Date.now() < this.tokenExpiresAt - 30_000;
  }

  /**
   * Prompts the administrator with Google OAuth2 consent via Google Identity Services.
   */
  signIn(clientId: string): Promise<string> {
    return new Promise((resolve, reject) => {
      if (!clientId.trim()) {
        reject(new Error('Please enter a Google OAuth Client ID first.'));
        return;
      }
      const oauth2 = window.google?.accounts?.oauth2;
      if (!oauth2) {
        reject(
          new Error(
            'Google Identity Services script is not loaded yet. Check your internet connection and try again.'
          )
        );
        return;
      }

      const client = oauth2.initTokenClient({
        client_id: clientId.trim(),
        scope: SHEETS_SCOPE,
        callback: (resp) => {
          if (resp.error || !resp.access_token) {
            reject(new Error(resp.error_description || resp.error || 'Google OAuth failed.'));
            return;
          }
          this.accessToken = resp.access_token;
          this.tokenExpiresAt = Date.now() + (resp.expires_in ?? 3600) * 1000;
          resolve(resp.access_token);
        },
        error_callback: (err) => {
          reject(new Error(err.message || `OAuth error: ${err.type}`));
        },
      });

      client.requestAccessToken({ prompt: this.accessToken ? '' : 'consent' });
    });
  }

  signOut(): void {
    const token = this.accessToken;
    this.accessToken = null;
    this.tokenExpiresAt = 0;
    if (token && window.google?.accounts?.oauth2) {
      window.google.accounts.oauth2.revoke(token);
    }
  }

  private async apiFetch<T>(url: string, options: RequestInit = {}): Promise<T> {
    if (!this.accessToken) {
      throw new Error('Not signed in to Google.');
    }
    const res = await fetch(url, {
      ...options,
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        'Content-Type': 'application/json',
        ...(options.headers ?? {}),
      },
    });
    if (!res.ok) {
      const text = await res.text();
      let detail = text;
      try {
        const json = JSON.parse(text) as { error?: { message?: string } };
        if (json.error?.message) detail = json.error.message;
      } catch {
        // keep raw text
      }
      throw new Error(`Google Sheets API (${res.status}): ${detail}`);
    }
    return (await res.json()) as T;
  }

  /**
   * Ensures the spreadsheet has Events, Players, and Matches tabs.
   */
  async ensureSchema(rawSpreadsheetId: string): Promise<string> {
    const spreadsheetId = extractSpreadsheetId(rawSpreadsheetId);
    if (!spreadsheetId) {
      throw new Error('Please enter a valid Google Spreadsheet ID or URL.');
    }

    const meta = await this.apiFetch<{
      properties?: { title?: string };
      sheets?: Array<{ properties?: { title?: string } }>;
    }>(`${SHEETS_API_BASE}/${encodeURIComponent(spreadsheetId)}?fields=properties.title,sheets.properties.title`);

    const existingTabs = new Set(
      (meta.sheets ?? []).map((s) => s.properties?.title).filter((t): t is string => Boolean(t))
    );

    const missingTabs = SHEET_TABS.filter((tab) => !existingTabs.has(tab));
    if (missingTabs.length > 0) {
      await this.apiFetch(`${SHEETS_API_BASE}/${encodeURIComponent(spreadsheetId)}:batchUpdate`, {
        method: 'POST',
        body: JSON.stringify({
          requests: missingTabs.map((title) => ({
            addSheet: { properties: { title } },
          })),
        }),
      });
    }

    return meta.properties?.title ?? spreadsheetId;
  }

  /**
   * Loads Events, Players, and Matches from the connected Google Sheet.
   */
  async loadFromSheet(rawSpreadsheetId: string, fallbackState: AppState): Promise<AppState> {
    const spreadsheetId = extractSpreadsheetId(rawSpreadsheetId);
    await this.ensureSchema(spreadsheetId);

    const ranges = SHEET_TABS.map((t) => `ranges=${encodeURIComponent(`${t}!A1:Z5000`)}`).join('&');
    const data = await this.apiFetch<{
      valueRanges?: Array<{ range?: string; values?: string[][] }>;
    }>(`${SHEETS_API_BASE}/${encodeURIComponent(spreadsheetId)}/values:batchGet?${ranges}`);

    const [eventsRange, playersRange, matchesRange] = data.valueRanges ?? [];

    const eventRows = (eventsRange?.values ?? []).slice(1);
    let currentEvent: RobinEvent = fallbackState.currentEvent;
    const pastEvents: RobinEvent[] = [];

    if (eventRows.length > 0) {
      let foundCurrent = false;
      for (const row of eventRows) {
        if (!row[0]) continue;
        const evt: RobinEvent = {
          id: row[0],
          name: row[1] || 'Untitled Event',
          createdAt: Number(row[2]) || Date.now(),
          tableCount: Math.max(1, Number(row[3]) || 2),
        };
        if (row[4] === 'TRUE' && !foundCurrent) {
          currentEvent = evt;
          foundCurrent = true;
        } else {
          pastEvents.push(evt);
        }
      }
      if (!foundCurrent && pastEvents.length > 0) {
        currentEvent = pastEvents.pop()!;
      }
    }

    const playerRows = (playersRange?.values ?? []).slice(1);
    const players: Player[] = playerRows
      .filter((r) => Boolean(r[0]) && Boolean(r[1]))
      .map((r) => ({
        id: r[0],
        name: r[1],
        rating: Number(r[2]) || DEFAULT_RATING,
        startingRating: Number(r[3]) || DEFAULT_RATING,
        carryOverFrom: r[4] || undefined,
        active: r[5] !== 'FALSE',
        gamesPlayed: Number(r[6]) || 0,
        wins: Number(r[7]) || 0,
        losses: Number(r[8]) || 0,
        pointsFor: Number(r[9]) || 0,
        pointsAgainst: Number(r[10]) || 0,
        lastPlayedAt: r[11] ? Number(r[11]) : null,
        joinedAt: Number(r[12]) || Date.now(),
      }));

    const matchRows = (matchesRange?.values ?? []).slice(1);
    const matches: Match[] = matchRows
      .filter((r) => Boolean(r[0]) && Boolean(r[3]) && Boolean(r[4]))
      .map((r) => ({
        id: r[0],
        eventId: r[1] || currentEvent.id,
        tableNumber: Number(r[2]) || 1,
        playerAId: r[3],
        playerBId: r[4],
        scoreA: r[5] !== undefined && r[5] !== '' ? Number(r[5]) : null,
        scoreB: r[6] !== undefined && r[6] !== '' ? Number(r[6]) : null,
        ratingBeforeA: Number(r[7]) || DEFAULT_RATING,
        ratingBeforeB: Number(r[8]) || DEFAULT_RATING,
        ratingDeltaA: Number(r[9]) || 0,
        ratingDeltaB: Number(r[10]) || 0,
        scoreMultiplier: Number(r[11]) || 1,
        startedAt: Number(r[12]) || Date.now(),
        completedAt: r[13] ? Number(r[13]) : null,
        status: r[14] === 'completed' ? 'completed' : 'in_progress',
      }));

    return {
      currentEvent,
      pastEvents,
      players,
      matches,
      weights: fallbackState.weights,
      constraints: fallbackState.constraints,
      scaledClockMs: fallbackState.scaledClockMs,
    };
  }

  /**
   * Saves the full Events, Players, and Matches state to Google Sheets.
   */
  async saveToSheet(rawSpreadsheetId: string, state: AppState): Promise<void> {
    const spreadsheetId = extractSpreadsheetId(rawSpreadsheetId);
    await this.ensureSchema(spreadsheetId);

    // Clear existing ranges first so deleted rows don't linger
    await this.apiFetch(`${SHEETS_API_BASE}/${encodeURIComponent(spreadsheetId)}/values:batchClear`, {
      method: 'POST',
      body: JSON.stringify({
        ranges: SHEET_TABS.map((t) => `${t}!A1:Z5000`),
      }),
    });

    const eventsValues = [
      EVENTS_HEADER,
      ...state.pastEvents.map((e) => [e.id, e.name, String(e.createdAt), String(e.tableCount), 'FALSE']),
      [
        state.currentEvent.id,
        state.currentEvent.name,
        String(state.currentEvent.createdAt),
        String(state.currentEvent.tableCount),
        'TRUE',
      ],
    ];

    const playersValues = [
      PLAYERS_HEADER,
      ...state.players.map((p) => [
        p.id,
        p.name,
        String(p.rating),
        String(p.startingRating),
        p.carryOverFrom ?? '',
        p.active ? 'TRUE' : 'FALSE',
        String(p.gamesPlayed),
        String(p.wins),
        String(p.losses),
        String(p.pointsFor),
        String(p.pointsAgainst),
        p.lastPlayedAt !== null ? String(p.lastPlayedAt) : '',
        String(p.joinedAt),
      ]),
    ];

    const matchesValues = [
      MATCHES_HEADER,
      ...state.matches.map((m) => [
        m.id,
        m.eventId,
        String(m.tableNumber),
        m.playerAId,
        m.playerBId,
        m.scoreA !== null ? String(m.scoreA) : '',
        m.scoreB !== null ? String(m.scoreB) : '',
        String(m.ratingBeforeA),
        String(m.ratingBeforeB),
        String(m.ratingDeltaA),
        String(m.ratingDeltaB),
        String(m.scoreMultiplier),
        String(m.startedAt),
        m.completedAt !== null ? String(m.completedAt) : '',
        m.status,
      ]),
    ];

    await this.apiFetch(`${SHEETS_API_BASE}/${encodeURIComponent(spreadsheetId)}/values:batchUpdate`, {
      method: 'POST',
      body: JSON.stringify({
        valueInputOption: 'RAW',
        data: [
          { range: 'Events!A1', values: eventsValues },
          { range: 'Players!A1', values: playersValues },
          { range: 'Matches!A1', values: matchesValues },
        ],
      }),
    });
  }
}

export const sheetsService = new GoogleSheetsService();
