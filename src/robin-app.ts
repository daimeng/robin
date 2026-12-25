import { LitElement, css, html, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';
import { calculateSetElo, validateSetScore } from './engine/elo.ts';
import { evaluateMatchups } from './engine/matchmaker.ts';
import { extractSpreadsheetId, sheetsService } from './services/google-sheets.ts';
import {
  createInitialState,
  loadLocalState,
  loadSheetsConfig,
  saveLocalState,
  saveSheetsConfig,
} from './services/storage.ts';
import type { SheetsConfig } from './services/storage.ts';
import { DEFAULT_CONSTRAINTS, DEFAULT_RATING, DEFAULT_WEIGHTS } from './types.ts';
import type {
  AppState,
  Match,
  MatchmakingConstraints,
  MatchSuggestion,
  Player,
  RobinEvent,
} from './types.ts';

type ActiveTab = 'tables' | 'players' | 'history' | 'admin';

function formatWait(seconds: number): string {
  if (seconds < 60) return `${Math.max(0, Math.round(seconds))}s`;
  const mins = Math.floor(seconds / 60);
  const secs = Math.round(seconds % 60);
  return `${mins}m ${secs.toString().padStart(2, '0')}s`;
}

function uid(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

@customElement('robin-app')
export class RobinApp extends LitElement {
  @state() private appState: AppState = loadLocalState();
  @state() private sheetsConfig: SheetsConfig = loadSheetsConfig();
  @state() private activeTab: ActiveTab = 'tables';

  // Score input drafts keyed by matchId
  @state() private scoreDrafts: Record<string, { a: string; b: string }> = {};
  @state() private scoreErrors: Record<string, string> = {};
  @state() private lastSkippedPair: string | null = null;

  // Add player form
  @state() private newPlayerName = '';
  @state() private newPlayerRating = String(DEFAULT_RATING);
  @state() private newPlayerCarryOver = '';

  // New event modal/inline form
  @state() private showNewEventForm = false;
  @state() private newEventName = '';

  // Google Sheets sync status
  @state() private googleSignedIn = false;
  @state() private sheetTitle = '';
  @state() private syncStatus = '';
  @state() private syncError = '';
  @state() private isSyncing = false;

  private tickTimer?: number;
  private lastTickRealMs: number = Date.now();

  override connectedCallback(): void {
    super.connectedCallback();
    this.lastTickRealMs = Date.now();
    this.tickTimer = window.setInterval(() => {
      const realNow = Date.now();
      const dt = Math.max(0, realNow - this.lastTickRealMs);
      this.lastTickRealMs = realNow;

      const activeCount = this.activeMatches.length;
      const tableCount = Math.max(1, this.appState.currentEvent.tableCount);
      const rate = Math.min(1, activeCount / tableCount);

      if (rate > 0 && dt > 0) {
        const nextClock = this.appState.scaledClockMs + dt * rate;
        this.appState = { ...this.appState, scaledClockMs: nextClock };
        saveLocalState(this.appState);
      }
    }, 1000);
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    if (this.tickTimer !== undefined) {
      window.clearInterval(this.tickTimer);
    }
  }

  private commitState(next: AppState): void {
    this.appState = next;
    saveLocalState(next);
    if (
      this.googleSignedIn &&
      this.sheetsConfig.autoSync &&
      this.sheetsConfig.spreadsheetId.trim()
    ) {
      void this.pushToSheet(true);
    }
  }

  private getPlayer(id: string): Player | undefined {
    return this.appState.players.find((p) => p.id === id);
  }

  private get currentEventMatches(): Match[] {
    return this.appState.matches.filter((m) => m.eventId === this.appState.currentEvent.id);
  }

  private get activeMatches(): Match[] {
    return this.currentEventMatches.filter((m) => m.status === 'in_progress');
  }

  private get eventTables(): number[] {
    const evt = this.appState.currentEvent;
    if (Array.isArray(evt.tables)) return evt.tables;
    return Array.from({ length: Math.max(0, evt.tableCount) }, (_, i) => i + 1);
  }

  private get openTableNumbers(): number[] {
    const busyTables = new Set(this.activeMatches.map((m) => m.tableNumber));
    return this.eventTables.filter((t) => !busyTables.has(t));
  }

  // --- Player Management ---

  private handleAddPlayer(e: Event): void {
    e.preventDefault();
    const name = this.newPlayerName.trim();
    if (!name) return;
    const parsedRating = Number.parseInt(this.newPlayerRating, 10);
    const startingRating = Number.isFinite(parsedRating) && parsedRating > 0 ? parsedRating : DEFAULT_RATING;

    const player: Player = {
      id: uid('plr'),
      name,
      rating: startingRating,
      startingRating,
      carryOverFrom: this.newPlayerCarryOver.trim() || undefined,
      active: true,
      gamesPlayed: 0,
      wins: 0,
      losses: 0,
      pointsFor: 0,
      pointsAgainst: 0,
      lastPlayedAt: null,
      joinedAt: Date.now(),
      lastPlayedClockMs: null,
      joinedClockMs: this.appState.scaledClockMs,
    };

    this.commitState({
      ...this.appState,
      players: [...this.appState.players, player],
    });
    this.newPlayerName = '';
    this.newPlayerRating = String(DEFAULT_RATING);
    this.newPlayerCarryOver = '';
  }

  private loadSamplePlayers(): void {
    const now = Date.now();
    const samples: Array<{ name: string; rating: number; carryOverFrom?: string }> = [
      { name: 'Alex Chen', rating: 1580, carryOverFrom: 'Last Week' },
      { name: 'Maya Patel', rating: 1565, carryOverFrom: 'Last Week' },
      { name: 'Jordan Lee', rating: 1500 },
      { name: 'Sam Rivera', rating: 1500 },
      { name: 'Priya Nair', rating: 1450, carryOverFrom: 'Last Week' },
      { name: 'Chris Kim', rating: 1420, carryOverFrom: 'Last Week' },
    ];
    const existingNames = new Set(this.appState.players.map((p) => p.name.toLowerCase()));
    const toAdd: Player[] = samples
      .filter((s) => !existingNames.has(s.name.toLowerCase()))
      .map((s, idx) => ({
        id: uid(`plr${idx}`),
        name: s.name,
        rating: s.rating,
        startingRating: s.rating,
        carryOverFrom: s.carryOverFrom,
        active: true,
        gamesPlayed: 0,
        wins: 0,
        losses: 0,
        pointsFor: 0,
        pointsAgainst: 0,
        lastPlayedAt: null,
        joinedAt: now - (samples.length - idx) * 10_000,
        lastPlayedClockMs: null,
        joinedClockMs: this.appState.scaledClockMs,
      }));

    if (toAdd.length > 0) {
      this.commitState({
        ...this.appState,
        players: [...this.appState.players, ...toAdd],
      });
    }
  }

  private togglePlayerActive(playerId: string): void {
    this.commitState({
      ...this.appState,
      players: this.appState.players.map((p) =>
        p.id === playerId ? { ...p, active: !p.active } : p
      ),
    });
  }

  private markPlayerAbsent(playerId: string): void {
    const isPlaying = this.activeMatches.some(
      (m) => m.playerAId === playerId || m.playerBId === playerId
    );
    if (isPlaying) return;
    this.commitState({
      ...this.appState,
      players: this.appState.players.map((p) =>
        p.id === playerId ? { ...p, active: false } : p
      ),
    });
  }

  private markBothAbsent(playerAId: string, playerBId: string): void {
    this.commitState({
      ...this.appState,
      players: this.appState.players.map((p) =>
        p.id === playerAId || p.id === playerBId ? { ...p, active: false } : p
      ),
    });
  }

  private removePlayer(playerId: string): void {
    const isPlaying = this.activeMatches.some(
      (m) => m.playerAId === playerId || m.playerBId === playerId
    );
    if (isPlaying) return;
    this.commitState({
      ...this.appState,
      players: this.appState.players.filter((p) => p.id !== playerId),
    });
  }

  // --- Event Management (Carry Over Rankings) ---

  private handleStartNewEvent(e: Event): void {
    e.preventDefault();
    const name = this.newEventName.trim() || `Club Night ${new Date().toLocaleDateString()}`;
    const now = Date.now();
    const prevEvent = this.appState.currentEvent;

    const newEvent: RobinEvent = {
      id: uid('evt'),
      name,
      createdAt: now,
      tableCount: prevEvent.tableCount,
    };

    // Carry over current ratings from the previous event, reset session counters
    const carriedPlayers: Player[] = this.appState.players.map((p) => ({
      ...p,
      startingRating: p.rating,
      carryOverFrom: prevEvent.name,
      gamesPlayed: 0,
      wins: 0,
      losses: 0,
      pointsFor: 0,
      pointsAgainst: 0,
      lastPlayedAt: null,
      joinedAt: now,
      lastPlayedClockMs: null,
      joinedClockMs: 0,
    }));

    this.commitState({
      ...this.appState,
      pastEvents: [...this.appState.pastEvents, prevEvent],
      currentEvent: newEvent,
      players: carriedPlayers,
      scaledClockMs: 0,
    });
    this.showNewEventForm = false;
    this.newEventName = '';
  }

  private addTable(): void {
    const current = this.eventTables;
    const nextNum = current.length === 0 ? 1 : Math.max(...current) + 1;
    const nextTables = [...current, nextNum];
    this.commitState({
      ...this.appState,
      currentEvent: {
        ...this.appState.currentEvent,
        tables: nextTables,
        tableCount: nextTables.length,
      },
    });
  }

  private removeTable(tableNumber: number): void {
    const activeOnTable = this.activeMatches.find((m) => m.tableNumber === tableNumber);
    if (activeOnTable) return;
    const nextTables = this.eventTables.filter((t) => t !== tableNumber);
    this.commitState({
      ...this.appState,
      currentEvent: {
        ...this.appState.currentEvent,
        tables: nextTables,
        tableCount: nextTables.length,
      },
    });
  }

  private pairKey(a: string, b: string): string {
    return a < b ? `${a}::${b}` : `${b}::${a}`;
  }

  private skipSuggestion(playerAId: string, playerBId: string): void {
    this.lastSkippedPair = this.pairKey(playerAId, playerBId);
  }

  private resetCleanState(): void {
    if (
      !window.confirm(
        'Reset all players, matches, events, and settings to a clean state? This will clear local data.'
      )
    ) {
      return;
    }
    this.scoreDrafts = {};
    this.scoreErrors = {};
    this.lastSkippedPair = null;
    this.showNewEventForm = false;
    this.commitState(createInitialState());
  }

  // --- Match Lifecycle ---

  private startMatch(playerAId: string, playerBId: string, tableNumber?: number): void {
    const targetTable = tableNumber ?? this.openTableNumbers[0];
    if (!targetTable) return;
    const pA = this.getPlayer(playerAId);
    const pB = this.getPlayer(playerBId);
    if (!pA || !pB) return;

    const match: Match = {
      id: uid('mat'),
      eventId: this.appState.currentEvent.id,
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
      startedAt: Date.now(),
      startedClockMs: this.appState.scaledClockMs,
      completedAt: null,
      status: 'in_progress',
    };

    this.lastSkippedPair = null;
    this.commitState({
      ...this.appState,
      matches: [...this.appState.matches, match],
    });
  }

  private clearMatchDraft(matchId: string): void {
    if (this.scoreDrafts[matchId]) {
      const nextDrafts = { ...this.scoreDrafts };
      delete nextDrafts[matchId];
      this.scoreDrafts = nextDrafts;
    }
    if (this.scoreErrors[matchId]) {
      const nextErrors = { ...this.scoreErrors };
      delete nextErrors[matchId];
      this.scoreErrors = nextErrors;
    }
  }

  private cancelMatch(matchId: string): void {
    const match = this.appState.matches.find((m) => m.id === matchId);
    if (!match || match.status !== 'in_progress') return;
    this.clearMatchDraft(matchId);
    this.commitState({
      ...this.appState,
      matches: this.appState.matches.filter((m) => m.id !== matchId),
    });
  }

  private setDraftScore(matchId: string, side: 'a' | 'b', value: string): void {
    const prev = this.scoreDrafts[matchId] ?? { a: '', b: '' };
    this.scoreDrafts = {
      ...this.scoreDrafts,
      [matchId]: { ...prev, [side]: value },
    };
    if (this.scoreErrors[matchId]) {
      const nextErr = { ...this.scoreErrors };
      delete nextErr[matchId];
      this.scoreErrors = nextErr;
    }
  }

  private completeMatch(matchId: string): void {
    const match = this.appState.matches.find((m) => m.id === matchId);
    if (!match || match.status !== 'in_progress') return;

    const draft = this.scoreDrafts[matchId] ?? { a: '', b: '' };
    const scoreA = Number.parseInt(draft.a, 10);
    const scoreB = Number.parseInt(draft.b, 10);

    const check = validateSetScore(scoreA, scoreB);
    if (!check.valid) {
      this.scoreErrors = {
        ...this.scoreErrors,
        [matchId]: check.error ?? 'Invalid set score.',
      };
      return;
    }

    const pA = this.getPlayer(match.playerAId);
    const pB = this.getPlayer(match.playerBId);
    if (!pA || !pB) return;

    const elo = calculateSetElo(
      pA.rating,
      pB.rating,
      scoreA,
      scoreB,
      this.appState.constraints.scoreImpactEnabled
    );
    const now = Date.now();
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

    const updatedPlayers = this.appState.players.map((p) => {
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
          lastPlayedClockMs: this.appState.scaledClockMs,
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
          lastPlayedClockMs: this.appState.scaledClockMs,
        };
      }
      return p;
    });

    const nextDrafts = { ...this.scoreDrafts };
    delete nextDrafts[matchId];
    this.scoreDrafts = nextDrafts;

    this.commitState({
      ...this.appState,
      players: updatedPlayers,
      matches: this.appState.matches.map((m) => (m.id === matchId ? updatedMatch : m)),
    });
  }

  // --- Matchmaking Weights & Constraints ---

  private updateWeight(key: 'waitWeight' | 'eloWeight' | 'varietyWeight', value: number): void {
    this.commitState({
      ...this.appState,
      weights: {
        ...this.appState.weights,
        [key]: value,
      },
    });
  }

  private updateConstraints(patch: Partial<MatchmakingConstraints>): void {
    this.commitState({
      ...this.appState,
      constraints: {
        ...this.appState.constraints,
        ...patch,
      },
    });
  }

  // --- Google OAuth & Sheets Sync ---

  private updateSheetsConfig(patch: Partial<SheetsConfig>): void {
    this.sheetsConfig = { ...this.sheetsConfig, ...patch };
    saveSheetsConfig(this.sheetsConfig);
  }

  private async handleGoogleSignIn(): Promise<void> {
    this.syncError = '';
    this.syncStatus = 'Signing in with Google...';
    this.isSyncing = true;
    try {
      await sheetsService.signIn(this.sheetsConfig.clientId);
      this.googleSignedIn = true;
      if (this.sheetsConfig.spreadsheetId.trim()) {
        this.sheetTitle = await sheetsService.ensureSchema(this.sheetsConfig.spreadsheetId);
        this.syncStatus = `Connected to "${this.sheetTitle}"`;
      } else {
        this.syncStatus = 'Signed in. Enter a Google Spreadsheet ID or URL to sync.';
      }
    } catch (err) {
      this.syncError = err instanceof Error ? err.message : String(err);
      this.syncStatus = '';
    } finally {
      this.isSyncing = false;
    }
  }

  private handleGoogleSignOut(): void {
    sheetsService.signOut();
    this.googleSignedIn = false;
    this.sheetTitle = '';
    this.syncStatus = 'Signed out (Local Mode)';
    this.syncError = '';
  }

  private async pullFromSheet(): Promise<void> {
    this.syncError = '';
    this.syncStatus = 'Loading from Google Sheets...';
    this.isSyncing = true;
    try {
      const loaded = await sheetsService.loadFromSheet(
        this.sheetsConfig.spreadsheetId,
        this.appState
      );
      this.appState = loaded;
      saveLocalState(loaded);
      this.syncStatus = `Loaded ${loaded.players.length} players and ${loaded.matches.length} matches from Sheets.`;
    } catch (err) {
      this.syncError = err instanceof Error ? err.message : String(err);
      this.syncStatus = '';
    } finally {
      this.isSyncing = false;
    }
  }

  private async pushToSheet(silent = false): Promise<void> {
    if (!silent) {
      this.syncError = '';
      this.syncStatus = 'Saving to Google Sheets...';
    }
    this.isSyncing = true;
    try {
      await sheetsService.saveToSheet(this.sheetsConfig.spreadsheetId, this.appState);
      this.syncStatus = `Synced to Google Sheets at ${new Date().toLocaleTimeString()}`;
      this.syncError = '';
    } catch (err) {
      this.syncError = err instanceof Error ? err.message : String(err);
      if (!silent) this.syncStatus = '';
    } finally {
      this.isSyncing = false;
    }
  }

  // --- Rendering ---

  override render() {
    return html`
      <div class="shell">
        <header class="topbar">
          <div class="brand">
            <span class="logo">🏓</span>
            <div>
              <h1>Speedy Robin</h1>
              <span class="subtitle">${this.appState.currentEvent.name}</span>
            </div>
          </div>

          <div class="topbar-actions">
            <button
              class="btn btn-secondary"
              @click=${() => (this.showNewEventForm = !this.showNewEventForm)}
            >
              New Event
            </button>

            <button
              class="btn btn-ghost"
              title="Clear all players, matches, and events"
              @click=${this.resetCleanState}
            >
              Reset State
            </button>

            <button
              class="btn ${this.googleSignedIn ? 'btn-success' : 'btn-secondary'}"
              @click=${() => (this.activeTab = 'admin')}
            >
              ${this.googleSignedIn ? '● Sheets Connected' : '○ Connect Sheets'}
            </button>
          </div>
        </header>

        ${this.showNewEventForm
          ? html`
              <form class="banner-form" @submit=${this.handleStartNewEvent}>
                <span>Start a new event and carry over all players' current Elo ratings:</span>
                <input
                  type="text"
                  placeholder="Event name (e.g. Friday Speedy RR)"
                  .value=${this.newEventName}
                  @input=${(e: Event) => (this.newEventName = (e.target as HTMLInputElement).value)}
                />
                <button type="submit" class="btn btn-primary">Start & Carry Over</button>
                <button
                  type="button"
                  class="btn btn-ghost"
                  @click=${() => (this.showNewEventForm = false)}
                >
                  Cancel
                </button>
              </form>
            `
          : nothing}

        <nav class="tabs">
          <button
            class="tab ${this.activeTab === 'tables' ? 'active' : ''}"
            @click=${() => (this.activeTab = 'tables')}
          >
            Tables & Matchmaker (${this.activeMatches.length}/${this.appState.currentEvent.tableCount})
          </button>
          <button
            class="tab ${this.activeTab === 'players' ? 'active' : ''}"
            @click=${() => (this.activeTab = 'players')}
          >
            Players & Standings (${this.appState.players.length})
          </button>
          <button
            class="tab ${this.activeTab === 'history' ? 'active' : ''}"
            @click=${() => (this.activeTab = 'history')}
          >
            Match History (${this.currentEventMatches.filter((m) => m.status === 'completed').length})
          </button>
          <button
            class="tab ${this.activeTab === 'admin' ? 'active' : ''}"
            @click=${() => (this.activeTab = 'admin')}
          >
            Google Sheets Admin
          </button>
        </nav>

        <main class="content">
          ${this.activeTab === 'tables' ? this.renderTablesTab() : nothing}
          ${this.activeTab === 'players' ? this.renderPlayersTab() : nothing}
          ${this.activeTab === 'history' ? this.renderHistoryTab() : nothing}
          ${this.activeTab === 'admin' ? this.renderAdminTab() : nothing}
        </main>
      </div>
    `;
  }

  private renderTablesTab() {
    const diag = evaluateMatchups(
      this.appState.players,
      this.appState.matches,
      this.appState.currentEvent.id,
      this.appState.weights,
      this.appState.constraints,
      this.appState.currentEvent.tableCount,
      this.appState.scaledClockMs
    );
    const suggestions =
      this.lastSkippedPair !== null
        ? diag.suggestions.filter(
            (s) => this.pairKey(s.playerAId, s.playerBId) !== this.lastSkippedPair
          )
        : diag.suggestions;
    const openTables = this.openTableNumbers;
    const autoPicks: MatchSuggestion[] = [];
    const usedForTables = new Set<string>();
    for (const s of suggestions) {
      if (autoPicks.length >= openTables.length) break;
      if (usedForTables.has(s.playerAId) || usedForTables.has(s.playerBId)) continue;
      autoPicks.push(s);
      usedForTables.add(s.playerAId);
      usedForTables.add(s.playerBId);
    }

    const tableNumbers = this.eventTables;

    return html`
      <section class="section">
        <div class="section-header">
          <div>
            <h2>Live Tables (Single Set to 11)</h2>
            <p class="muted">
              Standard 11-point sets, win by 2. Timer speed:
              <strong class="mono">
                ${this.activeMatches.length === 0
                  ? `Paused (0/${tableNumbers.length})`
                  : `${this.activeMatches.length}/${Math.max(1, tableNumbers.length)}x`}
              </strong>
            </p>
          </div>
          <div class="row-actions">
            ${this.appState.players.length < 2
              ? html`
                  <button class="btn btn-secondary" @click=${this.loadSamplePlayers}>
                    Load 6 Sample Players
                  </button>
                `
              : nothing}
          </div>
        </div>

        <div class="tables-grid">
          ${tableNumbers.map((tableNum) => {
            const active = this.activeMatches.find((m) => m.tableNumber === tableNum);
            if (active) {
              return this.renderActiveTableCard(active);
            }
            const openIdx = openTables.indexOf(tableNum);
            const recommended = openIdx >= 0 ? autoPicks[openIdx] : undefined;
            return this.renderOpenTableCard(tableNum, recommended);
          })}
          <button
            class="card table-card add-table-card"
            title="Add a new table"
            @click=${this.addTable}
          >
            <span class="add-table-plus">+</span>
            <span class="muted small">Add Table</span>
          </button>
        </div>
      </section>

      <section class="section two-col">
        <div class="card">
          <div class="section-header">
            <h3>Curated Matchmaking Queue</h3>
            <span class="muted">${suggestions.length} legal pairs</span>
          </div>
          <div class="pill-row" style="margin-bottom: 0.75rem;">
            ${diag.cooldownPlayerIds.length > 0
              ? html`<span class="pill pill-warn">
                  ${diag.cooldownPlayerIds.length} on cooldown
                </span>`
              : nothing}
            ${diag.overduePlayerIds.length > 0
              ? html`<span class="pill pill-danger">
                  ${diag.overduePlayerIds.length} overdue (&ge; ${formatWait(diag.effectiveMaxWaitSeconds)})
                </span>`
              : nothing}
            ${diag.lockstepFloor !== null
              ? html`<span class="pill">Lockstep floor: ${diag.lockstepFloor} prior</span>`
              : nothing}
            ${diag.blockedByEloGap > 0
              ? html`<span class="pill">${diag.blockedByEloGap} blocked by Elo gap</span>`
              : nothing}
            ${diag.blockedByMaxRepeats > 0
              ? html`<span class="pill">${diag.blockedByMaxRepeats} at max repeats</span>`
              : nothing}
            ${diag.blockedByLockstep > 0
              ? html`<span class="pill">${diag.blockedByLockstep} held by lockstep</span>`
              : nothing}
          </div>
          ${suggestions.length === 0
            ? html`
                <p class="empty">
                  No legal matchups available right now. Check player count, cooldowns, or
                  constraints.
                </p>
              `
            : html`
                <div class="queue-list">
                  ${suggestions.slice(0, 8).map((s) => this.renderSuggestionRow(s))}
                </div>
              `}
        </div>

        <div class="card">
          <div class="section-header">
            <h3>Constraints &amp; Elo Rules</h3>
            <button
              class="btn btn-ghost btn-sm"
              @click=${() =>
                this.commitState({
                  ...this.appState,
                  weights: { ...DEFAULT_WEIGHTS },
                  constraints: { ...DEFAULT_CONSTRAINTS },
                })}
            >
              Reset All
            </button>
          </div>

          <div class="constraints-grid">
            <div class="form-field">
              <label>Min Wait Cooldown (sec, 0 = off)</label>
              <input
                type="number"
                min="0"
                max="1800"
                step="15"
                .value=${String(this.appState.constraints.minWaitSeconds)}
                @input=${(e: Event) =>
                  this.updateConstraints({
                    minWaitSeconds: Math.max(0, Number((e.target as HTMLInputElement).value) || 0),
                  })}
              />
            </div>

            <div class="form-field">
              <label>
                Max Wait Time
                ${this.appState.constraints.autoMaxWait
                  ? html`<span class="mono">(Auto: ${formatWait(diag.effectiveMaxWaitSeconds)})</span>`
                  : nothing}
              </label>
              <div class="inline-control">
                <label class="checkbox-row small">
                  <input
                    type="checkbox"
                    .checked=${this.appState.constraints.autoMaxWait}
                    @change=${(e: Event) =>
                      this.updateConstraints({
                        autoMaxWait: (e.target as HTMLInputElement).checked,
                      })}
                  />
                  <span>Auto</span>
                </label>
                <input
                  type="number"
                  min="0"
                  max="3600"
                  step="30"
                  ?disabled=${this.appState.constraints.autoMaxWait}
                  .value=${String(
                    this.appState.constraints.autoMaxWait
                      ? diag.effectiveMaxWaitSeconds
                      : this.appState.constraints.maxWaitSeconds
                  )}
                  @input=${(e: Event) =>
                    this.updateConstraints({
                      maxWaitSeconds: Math.max(0, Number((e.target as HTMLInputElement).value) || 0),
                    })}
                />
              </div>
            </div>

            <div class="form-field">
              <label>Max Elo Gap (0 = unlimited)</label>
              <input
                type="number"
                min="0"
                max="3000"
                step="50"
                .value=${String(this.appState.constraints.maxEloGap)}
                @input=${(e: Event) =>
                  this.updateConstraints({
                    maxEloGap: Math.max(0, Number((e.target as HTMLInputElement).value) || 0),
                  })}
              />
            </div>

            <div class="form-field" style="justify-content: center;">
              <label class="checkbox-row">
                <input
                  type="checkbox"
                  .checked=${this.appState.constraints.scoreImpactEnabled}
                  @change=${(e: Event) =>
                    this.updateConstraints({
                      scoreImpactEnabled: (e.target as HTMLInputElement).checked,
                    })}
                />
                <span>Score-aware Elo</span>
              </label>
              <span class="muted small">
                Exponentially scale Elo by set point difference (tight 11-9 sets move less than
                11-6).
              </span>
            </div>

            <div class="form-field">
              <label>Max Matchup Repeats / Event (0 = unlimited)</label>
              <input
                type="number"
                min="0"
                max="20"
                step="1"
                .value=${String(this.appState.constraints.maxMatchupRepeats)}
                @input=${(e: Event) =>
                  this.updateConstraints({
                    maxMatchupRepeats: Math.max(
                      0,
                      Number((e.target as HTMLInputElement).value) || 0
                    ),
                  })}
              />
            </div>

            <div class="form-field" style="justify-content: center;">
              <label class="checkbox-row">
                <input
                  type="checkbox"
                  .checked=${this.appState.constraints.lockstepRepeats}
                  @change=${(e: Event) =>
                    this.updateConstraints({
                      lockstepRepeats: (e.target as HTMLInputElement).checked,
                    })}
                />
                <span>Lockstep repeats</span>
              </label>
              <span class="muted small">
                Require all legal, non-time-blocked pairs to play once before any repeat.
              </span>
            </div>
          </div>

          <hr class="divider" />

          <div class="slider-group">
            <label>
              <span>Wait Time Fairness</span>
              <span class="mono">${Math.round(this.appState.weights.waitWeight * 100)}%</span>
            </label>
            <input
              type="range"
              min="0"
              max="1"
              step="0.05"
              .value=${String(this.appState.weights.waitWeight)}
              @input=${(e: Event) =>
                this.updateWeight('waitWeight', Number((e.target as HTMLInputElement).value))}
            />
          </div>

          <div class="slider-group">
            <label>
              <span>Set-Score-Aware Elo Balance</span>
              <span class="mono">${Math.round(this.appState.weights.eloWeight * 100)}%</span>
            </label>
            <input
              type="range"
              min="0"
              max="1"
              step="0.05"
              .value=${String(this.appState.weights.eloWeight)}
              @input=${(e: Event) =>
                this.updateWeight('eloWeight', Number((e.target as HTMLInputElement).value))}
            />
          </div>

          <div class="slider-group">
            <label>
              <span>Opponent Variety (Anti-Repeat)</span>
              <span class="mono">${Math.round(this.appState.weights.varietyWeight * 100)}%</span>
            </label>
            <input
              type="range"
              min="0"
              max="1"
              step="0.05"
              .value=${String(this.appState.weights.varietyWeight)}
              @input=${(e: Event) =>
                this.updateWeight('varietyWeight', Number((e.target as HTMLInputElement).value))}
            />
          </div>
        </div>
      </section>
    `;
  }

  private renderActiveTableCard(match: Match) {
    const pA = this.getPlayer(match.playerAId);
    const pB = this.getPlayer(match.playerBId);
    const draft = this.scoreDrafts[match.id] ?? { a: '', b: '' };
    const err = this.scoreErrors[match.id];
    const startedClock = match.startedClockMs ?? this.appState.scaledClockMs;
    const elapsedSec = Math.max(0, (this.appState.scaledClockMs - startedClock) / 1000);

    return html`
      <div class="card table-card live">
        <div class="table-card-head">
          <span class="badge badge-live">Table ${match.tableNumber} • Live</span>
          <span class="mono muted">${formatWait(elapsedSec)}</span>
        </div>

        <div class="score-entry">
          <div class="player-score-row">
            <div class="player-info">
              <strong>${pA?.name ?? 'Unknown'}</strong>
              <span class="mono muted">${pA?.rating ?? DEFAULT_RATING}</span>
            </div>
            <input
              type="number"
              min="0"
              max="99"
              placeholder="11"
              class="score-input"
              .value=${draft.a}
              @input=${(e: Event) =>
                this.setDraftScore(match.id, 'a', (e.target as HTMLInputElement).value)}
            />
          </div>

          <div class="player-score-row">
            <div class="player-info">
              <strong>${pB?.name ?? 'Unknown'}</strong>
              <span class="mono muted">${pB?.rating ?? DEFAULT_RATING}</span>
            </div>
            <input
              type="number"
              min="0"
              max="99"
              placeholder="7"
              class="score-input"
              .value=${draft.b}
              @input=${(e: Event) =>
                this.setDraftScore(match.id, 'b', (e.target as HTMLInputElement).value)}
            />
          </div>
        </div>

        ${err ? html`<p class="error-text">${err}</p>` : nothing}

        <div class="table-card-foot">
          <button class="btn btn-primary" @click=${() => this.completeMatch(match.id)}>
            Record Set
          </button>
          <button class="btn btn-ghost btn-sm" @click=${() => this.cancelMatch(match.id)}>
            Cancel
          </button>
        </div>
      </div>
    `;
  }

  private renderOpenTableCard(tableNumber: number, recommended?: MatchSuggestion) {
    if (!recommended) {
      return html`
        <div class="card table-card open">
          <div class="table-card-head">
            <span class="badge">Table ${tableNumber} • Open</span>
            <button
              class="btn-x"
              title="Remove Table ${tableNumber}"
              aria-label="Remove Table ${tableNumber}"
              @click=${() => this.removeTable(tableNumber)}
            >
              ×
            </button>
          </div>
          <p class="empty">Waiting for available players...</p>
        </div>
      `;
    }

    const pA = this.getPlayer(recommended.playerAId);
    const pB = this.getPlayer(recommended.playerBId);

    return html`
      <div class="card table-card open">
        <div class="table-card-head">
          <span class="badge">Table ${tableNumber} • Open</span>
          <div class="table-card-head-right">
            <span class="mono muted">${Math.round(recommended.totalScore * 100)}% fit</span>
            <button
              class="btn-x"
              title="Remove Table ${tableNumber}"
              aria-label="Remove Table ${tableNumber}"
              @click=${() => this.removeTable(tableNumber)}
            >
              ×
            </button>
          </div>
        </div>

        <div class="recommended-match">
          <div class="matchup-names">
            <span class="player-chip">
              <strong>${pA?.name}</strong>
              <button
                class="btn-x"
                title="Mark ${pA?.name ?? 'Player A'} absent & skip"
                aria-label="Mark ${pA?.name ?? 'Player A'} absent"
                @click=${() => this.markPlayerAbsent(recommended.playerAId)}
              >
                ×
              </button>
              <span class="mono muted">(${pA?.rating})</span>
            </span>
            <span class="vs">vs</span>
            <span class="player-chip">
              <strong>${pB?.name}</strong>
              <button
                class="btn-x"
                title="Mark ${pB?.name ?? 'Player B'} absent & skip"
                aria-label="Mark ${pB?.name ?? 'Player B'} absent"
                @click=${() => this.markPlayerAbsent(recommended.playerBId)}
              >
                ×
              </button>
              <span class="mono muted">(${pB?.rating})</span>
            </span>
          </div>
          <div class="pill-row">
            <span class="pill">Wait ${formatWait(recommended.avgWaitSeconds)}</span>
            <span class="pill">Δ Elo ${recommended.eloDiff}</span>
            <span class="pill">
              ${recommended.priorMeetings === 0
                ? 'Fresh matchup'
                : `${recommended.priorMeetings} prior`}
            </span>
          </div>
        </div>

        <div class="table-card-foot">
          <button
            class="btn btn-primary"
            @click=${() =>
              this.startMatch(recommended.playerAId, recommended.playerBId, tableNumber)}
          >
            Start
          </button>
          <button
            class="btn btn-secondary btn-sm"
            title="Mark both players absent"
            @click=${() => this.markBothAbsent(recommended.playerAId, recommended.playerBId)}
          >
            Absent
          </button>
          <button
            class="btn btn-ghost btn-sm"
            @click=${() => this.skipSuggestion(recommended.playerAId, recommended.playerBId)}
          >
            Defer
          </button>
        </div>
      </div>
    `;
  }

  private renderSuggestionRow(s: MatchSuggestion) {
    const pA = this.getPlayer(s.playerAId);
    const pB = this.getPlayer(s.playerBId);
    const nextTable = this.openTableNumbers[0];

    return html`
      <div class="queue-row">
        <div>
          <div class="matchup-names">
            <strong>${pA?.name}</strong> <span class="mono muted">(${pA?.rating})</span>
            <span class="vs">vs</span>
            <strong>${pB?.name}</strong> <span class="mono muted">(${pB?.rating})</span>
          </div>
          <div class="pill-row">
            ${s.hasOverduePlayer
              ? html`<span class="pill pill-danger">Overdue priority</span>`
              : nothing}
            <span class="pill">Fit ${Math.round(s.totalScore * 100)}%</span>
            <span class="pill">Wait ${formatWait(s.avgWaitSeconds)}</span>
            <span class="pill">Δ Elo ${s.eloDiff}</span>
            <span class="pill ${s.isImmediateRematch ? 'pill-warn' : ''}">
              ${s.isImmediateRematch
                ? 'Immediate rematch'
                : s.priorMeetings === 0
                  ? 'New pairing'
                  : `${s.priorMeetings} prior`}
            </span>
          </div>
        </div>
        <button
          class="btn btn-secondary btn-sm"
          ?disabled=${nextTable === undefined}
          @click=${() => this.startMatch(s.playerAId, s.playerBId, nextTable)}
        >
          ${nextTable !== undefined ? `Table ${nextTable}` : 'Full'}
        </button>
      </div>
    `;
  }

  private renderPlayersTab() {
    const busyIds = new Set<string>();
    for (const m of this.activeMatches) {
      busyIds.add(m.playerAId);
      busyIds.add(m.playerBId);
    }

    const sorted = [...this.appState.players].sort((a, b) => b.rating - a.rating);

    return html`
      <section class="section">
        <div class="card">
          <div class="section-header">
            <h3>Add Player to Pool</h3>
            <button class="btn btn-secondary btn-sm" @click=${this.loadSamplePlayers}>
              Load Sample Players
            </button>
          </div>
          <form class="add-player-form" @submit=${this.handleAddPlayer}>
            <input
              type="text"
              required
              placeholder="Player name"
              .value=${this.newPlayerName}
              @input=${(e: Event) => (this.newPlayerName = (e.target as HTMLInputElement).value)}
            />
            <input
              type="number"
              min="100"
              max="3500"
              placeholder="1500"
              title="Starting Elo (default 1500, or carry-over rating)"
              .value=${this.newPlayerRating}
              @input=${(e: Event) => (this.newPlayerRating = (e.target as HTMLInputElement).value)}
            />
            <input
              type="text"
              placeholder="Carry-over event (optional)"
              .value=${this.newPlayerCarryOver}
              @input=${(e: Event) =>
                (this.newPlayerCarryOver = (e.target as HTMLInputElement).value)}
            />
            <button type="submit" class="btn btn-primary">Add Player</button>
          </form>
        </div>
      </section>

      <section class="section">
        <div class="card table-wrap">
          <h3>Standings & Player Pool</h3>
          ${sorted.length === 0
            ? html`<p class="empty">No players yet. Add players above or load sample players.</p>`
            : html`
                <table>
                  <thead>
                    <tr>
                      <th>#</th>
                      <th>Player</th>
                      <th>Rating</th>
                      <th>W - L</th>
                      <th>Pts (+/-)</th>
                      <th>Status</th>
                      <th>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${sorted.map((p, idx) => {
                      const net = p.rating - p.startingRating;
                      const ptDiff = p.pointsFor - p.pointsAgainst;
                      const isPlaying = busyIds.has(p.id);
                      const refClock =
                        p.lastPlayedClockMs !== undefined
                          ? (p.lastPlayedClockMs ?? p.joinedClockMs ?? 0)
                          : (p.joinedClockMs ?? 0);
                      const waitSec =
                        !isPlaying && p.active
                          ? Math.max(0, (this.appState.scaledClockMs - refClock) / 1000)
                          : 0;
                      return html`
                        <tr class=${p.active ? '' : 'row-muted'}>
                          <td class="mono">${idx + 1}</td>
                          <td>
                            <strong>${p.name}</strong>
                            ${p.carryOverFrom
                              ? html`<div class="muted small">Carry-over: ${p.carryOverFrom}</div>`
                              : nothing}
                          </td>
                          <td class="mono">
                            <strong>${p.rating}</strong>
                            <span class=${net > 0 ? 'delta-pos' : net < 0 ? 'delta-neg' : 'muted'}>
                              (${net >= 0 ? `+${net}` : net})
                            </span>
                          </td>
                          <td class="mono">${p.wins} - ${p.losses}</td>
                          <td class="mono">
                            ${p.pointsFor}-${p.pointsAgainst}
                            <span class="muted">(${ptDiff >= 0 ? `+${ptDiff}` : ptDiff})</span>
                          </td>
                          <td>
                            ${isPlaying
                              ? html`<span class="badge badge-live">Playing</span>`
                              : p.active
                                ? html`<span class="badge">Waiting ${formatWait(waitSec)}</span>`
                                : html`<span class="badge badge-muted">Absent</span>`}
                          </td>
                          <td class="row-actions">
                            <button
                              class="btn btn-ghost btn-sm"
                              ?disabled=${isPlaying}
                              @click=${() => this.togglePlayerActive(p.id)}
                            >
                              ${p.active ? 'Mark Absent' : 'Mark Present'}
                            </button>
                            <button
                              class="btn btn-ghost btn-sm"
                              ?disabled=${isPlaying}
                              @click=${() => this.removePlayer(p.id)}
                            >
                              Remove
                            </button>
                          </td>
                        </tr>
                      `;
                    })}
                  </tbody>
                </table>
              `}
        </div>
      </section>
    `;
  }

  private renderHistoryTab() {
    const completed = [...this.appState.matches]
      .filter((m) => m.status === 'completed')
      .sort((a, b) => (b.completedAt ?? b.startedAt) - (a.completedAt ?? a.startedAt));

    return html`
      <section class="section">
        <div class="card table-wrap">
          <h3>Completed 11-Point Sets</h3>
          ${completed.length === 0
            ? html`<p class="empty">No completed sets recorded yet.</p>`
            : html`
                <table>
                  <thead>
                    <tr>
                      <th>Time</th>
                      <th>Table</th>
                      <th>Matchup</th>
                      <th>Score</th>
                      <th>Score Mult</th>
                      <th>Elo Change</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${completed.map((m) => {
                      const pA = this.getPlayer(m.playerAId);
                      const pB = this.getPlayer(m.playerBId);
                      const aWon = (m.scoreA ?? 0) > (m.scoreB ?? 0);
                      return html`
                        <tr>
                          <td class="mono muted">
                            ${new Date(m.completedAt ?? m.startedAt).toLocaleTimeString([], {
                              hour: '2-digit',
                              minute: '2-digit',
                            })}
                          </td>
                          <td class="mono">T${m.tableNumber}</td>
                          <td>
                            <span class=${aWon ? 'winner' : ''}>${pA?.name ?? m.playerAId}</span>
                            <span class="vs">vs</span>
                            <span class=${!aWon ? 'winner' : ''}>${pB?.name ?? m.playerBId}</span>
                          </td>
                          <td class="mono">
                            <strong>${m.scoreA} - ${m.scoreB}</strong>
                          </td>
                          <td class="mono muted">${m.scoreMultiplier.toFixed(2)}x</td>
                          <td class="mono">
                            <span class=${m.ratingDeltaA >= 0 ? 'delta-pos' : 'delta-neg'}>
                              ${m.ratingDeltaA >= 0 ? `+${m.ratingDeltaA}` : m.ratingDeltaA}
                            </span>
                            /
                            <span class=${m.ratingDeltaB >= 0 ? 'delta-pos' : 'delta-neg'}>
                              ${m.ratingDeltaB >= 0 ? `+${m.ratingDeltaB}` : m.ratingDeltaB}
                            </span>
                          </td>
                        </tr>
                      `;
                    })}
                  </tbody>
                </table>
              `}
        </div>
      </section>
    `;
  }

  private renderAdminTab() {
    const parsedId = extractSpreadsheetId(this.sheetsConfig.spreadsheetId);
    return html`
      <section class="section two-col">
        <div class="card">
          <h3>Google OAuth & Sheets Database</h3>
          <p class="muted small">
            Sign in with Google to use a Google Sheet as your live club database directly from
            GitHub Pages (no backend required).
          </p>

          <div class="form-field">
            <label>Google OAuth 2.0 Client ID</label>
            <input
              type="text"
              placeholder="1234567890-abc...apps.googleusercontent.com"
              .value=${this.sheetsConfig.clientId}
              @input=${(e: Event) =>
                this.updateSheetsConfig({ clientId: (e.target as HTMLInputElement).value })}
            />
          </div>

          <div class="form-field">
            <label>Google Spreadsheet URL or ID</label>
            <input
              type="text"
              placeholder="https://docs.google.com/spreadsheets/d/..."
              .value=${this.sheetsConfig.spreadsheetId}
              @input=${(e: Event) =>
                this.updateSheetsConfig({ spreadsheetId: (e.target as HTMLInputElement).value })}
            />
            ${parsedId
              ? html`<span class="muted small mono">Sheet ID: ${parsedId}</span>`
              : nothing}
          </div>

          <label class="checkbox-row">
            <input
              type="checkbox"
              .checked=${this.sheetsConfig.autoSync}
              @change=${(e: Event) =>
                this.updateSheetsConfig({ autoSync: (e.target as HTMLInputElement).checked })}
            />
            <span>Auto-sync to Google Sheets after every change</span>
          </label>

          <div class="row-actions" style="margin-top: 1rem;">
            ${!this.googleSignedIn
              ? html`
                  <button
                    class="btn btn-primary"
                    ?disabled=${this.isSyncing}
                    @click=${this.handleGoogleSignIn}
                  >
                    Sign in with Google
                  </button>
                `
              : html`
                  <button
                    class="btn btn-primary"
                    ?disabled=${this.isSyncing || !parsedId}
                    @click=${() => this.pullFromSheet()}
                  >
                    Pull from Sheet
                  </button>
                  <button
                    class="btn btn-secondary"
                    ?disabled=${this.isSyncing || !parsedId}
                    @click=${() => this.pushToSheet(false)}
                  >
                    Push to Sheet
                  </button>
                  <button class="btn btn-ghost" @click=${this.handleGoogleSignOut}>
                    Sign Out
                  </button>
                `}
          </div>

          ${this.syncStatus ? html`<p class="status-ok">${this.syncStatus}</p>` : nothing}
          ${this.syncError ? html`<p class="error-text">${this.syncError}</p>` : nothing}
        </div>

        <div class="card">
          <h3>Setup Guide (GitHub Pages + Sheets)</h3>
          <ol class="guide-list">
            <li>
              In <strong>Google Cloud Console</strong>, create or select a project and enable the
              <strong>Google Sheets API</strong>.
            </li>
            <li>
              Under <strong>APIs & Services → Credentials</strong>, create an
              <strong>OAuth 2.0 Client ID</strong> of type <em>Web application</em>.
            </li>
            <li>
              Add your site origin to <strong>Authorized JavaScript origins</strong> (e.g.
              <code>https://&lt;username&gt;.github.io</code> and
              <code>http://localhost:5173</code> for local dev).
            </li>
            <li>
              Create a blank Google Sheet, paste its URL above, and click
              <strong>Sign in with Google</strong>. Speedy Robin will automatically create
              <code>Events</code>, <code>Players</code>, and <code>Matches</code> tabs.
            </li>
          </ol>
        </div>
      </section>
    `;
  }

  static override styles = css`
    :host {
      display: block;
      min-height: 100svh;
      color: var(--text);
    }

    .shell {
      max-width: 1180px;
      margin: 0 auto;
      padding: 1rem 1.25rem 3rem;
    }

    .topbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 1rem;
      padding-bottom: 1rem;
      border-bottom: 1px solid var(--border);
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 0.75rem;
    }

    .logo {
      font-size: 1.75rem;
    }

    h1 {
      margin: 0;
      font-size: 1.35rem;
      line-height: 1.2;
    }

    h2 {
      margin: 0;
      font-size: 1.15rem;
    }

    h3 {
      margin: 0 0 0.75rem;
      font-size: 1rem;
    }

    .subtitle {
      font-size: 0.85rem;
      color: var(--text-muted);
    }

    .topbar-actions,
    .row-actions {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.5rem;
    }

    .table-picker {
      display: flex;
      align-items: center;
      gap: 0.4rem;
      font-size: 0.85rem;
      color: var(--text-muted);
      background: var(--bg-elevated);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 0.25rem 0.45rem 0.25rem 0.65rem;
    }

    .stepper-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 24px;
      height: 24px;
      border: 1px solid var(--border);
      border-radius: 6px;
      background: var(--bg-card);
      color: var(--text);
      font-size: 0.95rem;
      font-weight: 600;
      line-height: 1;
      cursor: pointer;
    }

    .stepper-btn:hover:not(:disabled) {
      background: var(--bg-hover);
      border-color: var(--accent);
    }

    .stepper-btn:disabled {
      opacity: 0.4;
      cursor: not-allowed;
    }

    .stepper-value {
      min-width: 1.5rem;
      text-align: center;
      color: var(--text);
      font-weight: 700;
      font-size: 0.92rem;
    }

    .banner-form {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.6rem;
      margin-top: 1rem;
      padding: 0.85rem 1rem;
      background: var(--bg-elevated);
      border: 1px solid var(--accent);
      border-radius: 10px;
      font-size: 0.9rem;
    }

    .tabs {
      display: flex;
      flex-wrap: wrap;
      gap: 0.4rem;
      margin: 1rem 0 1.25rem;
      border-bottom: 1px solid var(--border);
      padding-bottom: 0.6rem;
    }

    .tab {
      background: transparent;
      color: var(--text-muted);
      border: 1px solid transparent;
      border-radius: 8px;
      padding: 0.5rem 0.9rem;
      font-size: 0.9rem;
      font-weight: 500;
      cursor: pointer;
    }

    .tab:hover {
      color: var(--text);
      background: var(--bg-elevated);
    }

    .tab.active {
      color: var(--text);
      background: var(--bg-card);
      border-color: var(--border);
    }

    .section {
      margin-bottom: 1.5rem;
    }

    .section-header {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
      margin-bottom: 0.9rem;
    }

    .tables-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(290px, 1fr));
      gap: 1rem;
    }

    .two-col {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
      gap: 1rem;
    }

    .card {
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 1rem 1.1rem;
    }

    .table-card.live {
      border-color: var(--accent);
    }

    .table-card-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 0.85rem;
    }

    .table-card-head-right {
      display: inline-flex;
      align-items: center;
      gap: 0.4rem;
    }

    .add-table-card {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 0.35rem;
      min-height: 150px;
      border: 1px dashed var(--border);
      background: transparent;
      color: var(--text-muted);
      cursor: pointer;
      transition: border-color 0.15s ease, background 0.15s ease, color 0.15s ease;
    }

    .add-table-card:hover {
      border-color: var(--accent);
      background: var(--bg-elevated);
      color: var(--text);
    }

    .add-table-plus {
      font-size: 2rem;
      line-height: 1;
      font-weight: 300;
    }

    .table-card-foot {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.5rem;
      margin-top: 0.9rem;
    }

    .player-name-row,
    .player-chip {
      display: inline-flex;
      align-items: center;
      gap: 0.25rem;
    }

    .btn-x {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 18px;
      height: 18px;
      padding: 0;
      border: 1px solid transparent;
      border-radius: 4px;
      background: transparent;
      color: var(--text-muted);
      font-size: 0.9rem;
      line-height: 1;
      cursor: pointer;
    }

    .btn-x:hover {
      color: var(--danger);
      background: rgba(239, 68, 68, 0.14);
      border-color: rgba(239, 68, 68, 0.35);
    }

    .score-entry {
      display: flex;
      flex-direction: column;
      gap: 0.6rem;
    }

    .player-score-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
    }

    .player-info {
      display: flex;
      flex-direction: column;
    }

    .score-input {
      width: 72px;
      text-align: center;
      font-size: 1.1rem;
      font-weight: 700;
      font-family: var(--font-mono);
    }

    .recommended-match {
      display: flex;
      flex-direction: column;
      gap: 0.55rem;
    }

    .matchup-names {
      font-size: 0.95rem;
    }

    .vs {
      color: var(--text-muted);
      margin: 0 0.35rem;
      font-size: 0.85rem;
    }

    .pill-row {
      display: flex;
      flex-wrap: wrap;
      gap: 0.35rem;
      margin-top: 0.25rem;
    }

    .pill {
      font-size: 0.75rem;
      padding: 0.15rem 0.5rem;
      border-radius: 999px;
      background: var(--bg-elevated);
      border: 1px solid var(--border);
      color: var(--text-muted);
    }

    .pill-warn {
      border-color: var(--warning);
      color: var(--warning);
    }

    .pill-danger {
      border-color: var(--danger);
      color: var(--danger);
    }

    .constraints-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
      gap: 0.75rem;
    }

    .inline-control {
      display: flex;
      align-items: center;
      gap: 0.5rem;
    }

    .inline-control input[type='number'] {
      width: 100%;
    }

    .select-input {
      background: var(--bg-elevated);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 0.5rem 0.7rem;
      font-size: 0.9rem;
    }

    .divider {
      border: none;
      border-top: 1px solid var(--border);
      margin: 0.9rem 0;
    }

    .queue-list {
      display: flex;
      flex-direction: column;
      gap: 0.6rem;
    }

    .queue-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
      padding: 0.65rem 0.75rem;
      border-radius: 8px;
      background: var(--bg-elevated);
      border: 1px solid var(--border);
    }

    .slider-group {
      margin-top: 0.85rem;
    }

    .slider-group label {
      display: flex;
      justify-content: space-between;
      font-size: 0.85rem;
      margin-bottom: 0.25rem;
    }

    .slider-group input[type='range'] {
      width: 100%;
    }

    .add-player-form {
      display: grid;
      grid-template-columns: 2fr 1fr 1.5fr auto;
      gap: 0.6rem;
    }

    @media (max-width: 720px) {
      .add-player-form {
        grid-template-columns: 1fr;
      }
    }

    input[type='text'],
    input[type='number'] {
      background: var(--bg-elevated);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 0.5rem 0.7rem;
      font-size: 0.9rem;
    }

    input:focus {
      outline: none;
      border-color: var(--accent);
    }

    .form-field {
      display: flex;
      flex-direction: column;
      gap: 0.35rem;
      margin-bottom: 0.9rem;
    }

    .form-field label {
      font-size: 0.85rem;
      color: var(--text-muted);
    }

    .checkbox-row {
      display: flex;
      align-items: center;
      gap: 0.5rem;
      font-size: 0.9rem;
      cursor: pointer;
    }

    .btn {
      border: 1px solid transparent;
      border-radius: 8px;
      padding: 0.5rem 0.9rem;
      font-size: 0.88rem;
      font-weight: 600;
      cursor: pointer;
      transition: background 0.15s ease;
    }

    .btn:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }

    .btn-sm {
      padding: 0.32rem 0.65rem;
      font-size: 0.8rem;
    }

    .btn-primary {
      background: var(--accent);
      color: #fff;
    }

    .btn-primary:hover:not(:disabled) {
      background: var(--accent-hover);
    }

    .btn-secondary {
      background: var(--bg-elevated);
      color: var(--text);
      border-color: var(--border);
    }

    .btn-secondary:hover:not(:disabled) {
      background: var(--bg-hover);
    }

    .btn-success {
      background: rgba(34, 197, 94, 0.15);
      color: var(--success);
      border-color: rgba(34, 197, 94, 0.4);
    }

    .btn-ghost {
      background: transparent;
      color: var(--text-muted);
    }

    .btn-ghost:hover:not(:disabled) {
      color: var(--text);
      background: var(--bg-elevated);
    }

    .badge {
      display: inline-block;
      font-size: 0.76rem;
      font-weight: 600;
      padding: 0.2rem 0.55rem;
      border-radius: 999px;
      background: var(--bg-elevated);
      border: 1px solid var(--border);
      color: var(--text);
    }

    .badge-live {
      background: rgba(59, 130, 246, 0.18);
      border-color: rgba(59, 130, 246, 0.5);
      color: #93c5fd;
    }

    .badge-muted {
      color: var(--text-muted);
    }

    .table-wrap {
      overflow-x: auto;
    }

    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 0.9rem;
    }

    th,
    td {
      text-align: left;
      padding: 0.65rem 0.6rem;
      border-bottom: 1px solid var(--border);
    }

    th {
      color: var(--text-muted);
      font-weight: 600;
      font-size: 0.8rem;
      text-transform: uppercase;
      letter-spacing: 0.03em;
    }

    .row-muted {
      opacity: 0.6;
    }

    .winner {
      color: var(--success);
      font-weight: 700;
    }

    .delta-pos {
      color: var(--success);
    }

    .delta-neg {
      color: var(--danger);
    }

    .muted {
      color: var(--text-muted);
    }

    .small {
      font-size: 0.82rem;
    }

    .mono {
      font-family: var(--font-mono);
    }

    .empty {
      color: var(--text-muted);
      font-size: 0.9rem;
      margin: 0.5rem 0;
    }

    .error-text {
      color: var(--danger);
      font-size: 0.85rem;
      margin: 0.6rem 0 0;
    }

    .status-ok {
      color: var(--success);
      font-size: 0.85rem;
      margin: 0.6rem 0 0;
    }

    .guide-list {
      margin: 0;
      padding-left: 1.2rem;
      display: flex;
      flex-direction: column;
      gap: 0.65rem;
      font-size: 0.9rem;
      line-height: 1.45;
      color: var(--text-muted);
    }

    .guide-list strong {
      color: var(--text);
    }

    code {
      font-family: var(--font-mono);
      font-size: 0.82rem;
      background: var(--bg-elevated);
      padding: 0.1rem 0.35rem;
      border-radius: 4px;
      color: var(--text);
    }
  `;
}

declare global {
  interface HTMLElementTagNameMap {
    'robin-app': RobinApp;
  }
}
