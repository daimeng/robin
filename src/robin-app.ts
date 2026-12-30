import { LitElement, css, html, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';
import { getEloColor } from './engine/elo.ts';
import { buildViableMatchQueue } from './engine/matchmaker.ts';
import * as store from './engine/store.ts';
import { extractSpreadsheetId, sheetsService } from './services/google-sheets.ts';
import {
  createInitialState,
  exportStateToJson,
  loadLocalState,
  loadSheetsConfig,
  parseImportedState,
  parsePlayersCsv,
  saveLocalState,
  saveSheetsConfig,
} from './services/storage.ts';
import type { CsvPlayerEntry, SheetsConfig } from './services/storage.ts';
import { DEFAULT_CONSTRAINTS, DEFAULT_RATING, DEFAULT_WEIGHTS } from './types.ts';
import type {
  AppState,
  Match,
  MatchmakingConstraints,
  MatchSuggestion,
  Player,
} from './types.ts';

type ActiveTab = 'tables' | 'players' | 'history' | 'admin';

const SHOW_GOOGLE_SHEETS = false;

function formatWait(seconds: number): string {
  if (seconds < 60) return `${Math.max(0, Math.round(seconds))}s`;
  const mins = Math.floor(seconds / 60);
  const secs = Math.round(seconds % 60);
  return `${mins}m ${secs.toString().padStart(2, '0')}s`;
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

  // New event modal/inline form
  @state() private showNewEventForm = false;
  @state() private newEventName = '';

  // Players tab carry-over collapse & CSV import (works anytime, including mid-event)
  @state() private eloCollapsePct = 50;
  @state() private previewingCollapse = false;
  @state() private csvImportText = '';
  @state() private csvImportEntries: CsvPlayerEntry[] = [];

  // Floating testing panel (outside main page body; open by default)
  @state() private showTestingPanel = true;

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

      const next = store.tickEventClock(this.appState, dt);
      if (next !== this.appState) {
        this.appState = next;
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
    return (
      this.appState.players.find((p) => p.id === id) ??
      this.allKnownPlayers.find((p) => p.id === id)
    );
  }

  private get currentEventMatches(): Match[] {
    return store.getCurrentEventMatches(this.appState);
  }

  private get activeMatches(): Match[] {
    return store.getActiveMatches(this.appState);
  }

  private get eventTables(): number[] {
    return store.getEventTables(this.appState);
  }

  private get openTableNumbers(): number[] {
    return store.getOpenTableNumbers(this.appState);
  }

  // --- Player Management ---

  private get allKnownPlayers(): Player[] {
    return store.getAllKnownPlayers(this.appState);
  }

  private handleAddPlayer(e: Event): void {
    e.preventDefault();
    const parsedRating = Number.parseInt(this.newPlayerRating, 10);
    const next = store.addPlayer(this.appState, this.newPlayerName, parsedRating);
    if (next === this.appState) return;
    this.commitState(next);
    this.newPlayerName = '';
    this.newPlayerRating = String(DEFAULT_RATING);
  }

  private loadSamplePlayers(): void {
    const samples: Array<{ name: string; rating: number }> = [
      { name: 'Alex Chen', rating: 2380 },
      { name: 'Maya Patel', rating: 2120 },
      { name: 'Jordan Lee', rating: 1860 },
      { name: 'Sam Rivera', rating: 1580 },
      { name: 'Priya Nair', rating: 1320 },
      { name: 'Chris Kim', rating: 1040 },
    ];
    let next = this.appState;
    const existingNames = new Set(next.players.map((p) => p.name.toLowerCase()));
    const knownByName = new Map(
      store.getAllKnownPlayers(next).map((p) => [p.name.toLowerCase(), p])
    );

    for (const s of samples) {
      if (existingNames.has(s.name.toLowerCase())) continue;
      const existingKnown = knownByName.get(s.name.toLowerCase());
      if (existingKnown) {
        next = store.addKnownPlayer(next, existingKnown, 0);
      } else {
        next = store.addPlayer(next, s.name, s.rating);
      }
      existingNames.add(s.name.toLowerCase());
    }
    if (next !== this.appState) {
      this.commitState(next);
    }
  }

  private loadFakeMatchHistory(): void {
    let next = this.appState;
    if (next.players.filter((p) => p.active).length < 2) {
      this.loadSamplePlayers();
      next = this.appState;
    }
    const activeEligible = next.players.filter((p) => p.active);
    if (activeEligible.length < 2) return;

    const tables = store.getEventTables(next);
    if (tables.length === 0) {
      next = store.addTable(next);
    }
    const useTable = store.getOpenTableNumbers(next)[0] ?? store.getEventTables(next)[0];
    if (useTable === undefined) return;

    const matchCount = 12;
    const baseWallMs = Date.now() - matchCount * 4 * 60_000;

    for (let i = 0; i < matchCount; i++) {
      const pool = next.players.filter(
        (p) => p.active && !store.isPlayerInActiveMatch(next, p.id)
      );
      if (pool.length < 2) break;
      const idxA = Math.floor(Math.random() * pool.length);
      let idxB = Math.floor(Math.random() * (pool.length - 1));
      if (idxB >= idxA) idxB++;
      const pA = pool[idxA];
      const pB = pool[idxB];

      const expectedA = 1 / (1 + Math.pow(10, (pB.rating - pA.rating) / 400));
      const aWon = Math.random() < expectedA;
      const isDeuce = Math.random() < 0.18;
      let winScore = 11;
      let loseScore = Math.floor(Math.random() * 10);
      if (isDeuce) {
        const extra = Math.floor(Math.random() * 4);
        loseScore = 10 + extra;
        winScore = loseScore + 2;
      }
      const scoreA = aWon ? winScore : loseScore;
      const scoreB = aWon ? loseScore : winScore;

      const startedWall = baseWallMs + i * 4 * 60_000;
      const completedWall = startedWall + (180 + Math.floor(Math.random() * 120)) * 1000;

      next = store.startMatch(next, pA.id, pB.id, useTable, startedWall);
      const live = store.getActiveMatches(next).find((m) => m.tableNumber === useTable);
      if (!live) continue;
      next = store.tickEventClock(next, (180 + Math.floor(Math.random() * 90)) * 1000);
      const res = store.completeMatch(next, live.id, scoreA, scoreB, completedWall);
      if (!res.error) next = res.state;
    }

    this.commitState(next);
  }

  private togglePlayerActive(playerId: string): void {
    this.commitState(store.togglePlayerActive(this.appState, playerId));
  }

  private toggleAllPlayersActive(active: boolean): void {
    this.commitState(store.toggleAllPlayersActive(this.appState, active));
  }

  private markPlayerAbsent(playerId: string): void {
    this.commitState(store.markPlayerAbsent(this.appState, playerId));
  }

  private markBothAbsent(playerAId: string, playerBId: string): void {
    this.commitState(store.markBothAbsent(this.appState, playerAId, playerBId));
  }

  private removePlayer(playerId: string): void {
    this.commitState(store.removePlayer(this.appState, playerId));
  }

  // --- Event & Table Management ---

  private applyEloCollapse(rating: number, collapsePct: number): number {
    return store.applyEloCollapse(rating, collapsePct);
  }

  private handleCsvImportInput(raw: string): void {
    this.csvImportText = raw;
    this.csvImportEntries = parsePlayersCsv(raw);
  }

  private async handleCsvImportFile(e: Event): Promise<void> {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    const text = await file.text();
    this.handleCsvImportInput(text);
  }

  private addCsvPlayersToCurrentEvent(): void {
    const next = store.addPlayersFromCsv(this.appState, this.csvImportText);
    if (next === this.appState) return;
    this.commitState(next);
    this.csvImportText = '';
    this.csvImportEntries = [];
  }

  private addKnownPlayerToCurrentEvent(knownPlayer: Player): void {
    this.commitState(store.addKnownPlayer(this.appState, knownPlayer, this.eloCollapsePct));
  }

  private collapseCurrentPoolElo(): void {
    this.commitState(store.collapseCurrentPoolElo(this.appState, this.eloCollapsePct));
  }

  private addAllSavedPlayersToCurrentEvent(): void {
    this.commitState(store.addAllSavedPlayers(this.appState, this.eloCollapsePct));
  }

  private openNewEventForm(): void {
    this.showNewEventForm = !this.showNewEventForm;
  }

  private handleStartNewEvent(e: Event): void {
    e.preventDefault();
    this.scoreDrafts = {};
    this.scoreErrors = {};
    this.lastSkippedPair = null;
    this.commitState(store.startNewEvent(this.appState, this.newEventName));
    this.showNewEventForm = false;
    this.newEventName = '';
  }

  private addTable(): void {
    this.commitState(store.addTable(this.appState));
  }

  private removeTable(tableNumber: number): void {
    this.commitState(store.removeTable(this.appState, tableNumber));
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

  private handleSaveBackupFile(): void {
    const json = exportStateToJson(this.appState);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const dateTag = new Date().toISOString().slice(0, 10);
    const a = document.createElement('a');
    a.href = url;
    a.download = `speedy-robin-${dateTag}.json`;
    a.click();
    URL.revokeObjectURL(url);
    this.syncError = '';
    this.syncStatus = `Saved backup file (speedy-robin-${dateTag}.json).`;
  }

  private async handleLoadBackupFile(e: Event): Promise<void> {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;

    try {
      const text = await file.text();
      const restored = parseImportedState(text);
      this.scoreDrafts = {};
      this.scoreErrors = {};
      this.lastSkippedPair = null;
      this.commitState(restored);
      this.syncError = '';
      this.syncStatus = `Restored ${restored.players.length} players and ${restored.matches.length} matches from "${file.name}".`;
    } catch (err) {
      this.syncError = err instanceof Error ? err.message : 'Failed to read backup file.';
      this.syncStatus = '';
    }
  }

  // --- Match Lifecycle ---

  private startMatch(playerAId: string, playerBId: string, tableNumber?: number): void {
    const next = store.startMatch(this.appState, playerAId, playerBId, tableNumber);
    if (next === this.appState) return;
    this.lastSkippedPair = null;
    this.commitState(next);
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
    const next = store.cancelMatch(this.appState, matchId);
    if (next === this.appState) return;
    this.clearMatchDraft(matchId);
    this.commitState(next);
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
    const draft = this.scoreDrafts[matchId] ?? { a: '', b: '' };
    const scoreA = Number.parseInt(draft.a, 10);
    const scoreB = Number.parseInt(draft.b, 10);

    const result = store.completeMatch(this.appState, matchId, scoreA, scoreB);
    if (result.error) {
      this.scoreErrors = {
        ...this.scoreErrors,
        [matchId]: result.error,
      };
      return;
    }

    this.clearMatchDraft(matchId);
    this.commitState(result.state);
  }

  private undoMatch(matchId: string): void {
    const next = store.undoMatch(this.appState, matchId);
    if (next === this.appState) return;
    this.commitState(next);
  }

  // --- Matchmaking Weights & Constraints ---

  private updateWeight(key: 'waitWeight' | 'eloWeight' | 'varietyWeight', value: number): void {
    this.commitState(store.updateWeights(this.appState, { [key]: value }));
  }

  private updateConstraints(patch: Partial<MatchmakingConstraints>): void {
    this.commitState(store.updateConstraints(this.appState, patch));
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
            <img class="logo" src="./robin-logo.svg" alt="Speedy Robin logo" />
            <div>
              <h1>Speedy Robin</h1>
              <span class="subtitle">${this.appState.currentEvent.name}</span>
            </div>
          </div>

          <div class="topbar-actions">
            <button
              class="btn btn-secondary"
              @click=${this.openNewEventForm}
            >
              New Event
            </button>

            ${SHOW_GOOGLE_SHEETS
              ? html`
                  <button
                    class="btn ${this.googleSignedIn ? 'btn-success' : 'btn-secondary'}"
                    @click=${() => (this.activeTab = 'admin')}
                  >
                    ${this.googleSignedIn ? '● Sheets Connected' : '○ Connect Sheets'}
                  </button>
                `
              : nothing}
          </div>
        </header>

        ${this.showNewEventForm ? this.renderNewEventPanel() : nothing}

        <nav class="tabs">
          <button
            class="tab ${this.activeTab === 'tables' ? 'active' : ''}"
            @click=${() => (this.activeTab = 'tables')}
          >
            Tables & Matchmaker (${this.activeMatches.length}/${this.eventTables.length})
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
          ${SHOW_GOOGLE_SHEETS
            ? html`
                <button
                  class="tab ${this.activeTab === 'admin' ? 'active' : ''}"
                  @click=${() => (this.activeTab = 'admin')}
                >
                  Google Sheets Admin
                </button>
              `
            : nothing}
        </nav>

        <main class="content">
          ${this.activeTab === 'tables' ? this.renderTablesTab() : nothing}
          ${this.activeTab === 'players' ? this.renderPlayersTab() : nothing}
          ${this.activeTab === 'history' ? this.renderHistoryTab() : nothing}
          ${this.activeTab === 'admin' ? this.renderAdminTab() : nothing}
        </main>
      </div>

      <aside class="testing-dock" aria-label="Testing tools">
        ${this.showTestingPanel
          ? html`
              <div class="card testing-panel">
                <div class="testing-head">
                  <strong class="small">Testing Tools</strong>
                  <button
                    class="btn-x"
                    title="Close testing panel"
                    aria-label="Close testing panel"
                    @click=${() => (this.showTestingPanel = false)}
                  >
                    ×
                  </button>
                </div>
                <div class="testing-actions">
                  <button
                    class="btn btn-secondary btn-sm"
                    title="Add 6 sample players across a wide Elo range"
                    @click=${this.loadSamplePlayers}
                  >
                    Load Sample Players
                  </button>
                  <button
                    class="btn btn-secondary btn-sm"
                    title="Generate 12 random completed 11-point sets"
                    @click=${this.loadFakeMatchHistory}
                  >
                    Load Fake History
                  </button>
                  <button
                    class="btn btn-purple btn-sm"
                    title="Clear all players, matches, and events"
                    @click=${this.resetCleanState}
                  >
                    Reset State
                  </button>
                </div>
              </div>
            `
          : html`
              <button
                class="btn btn-secondary btn-sm testing-toggle"
                title="Open testing panel"
                @click=${() => (this.showTestingPanel = true)}
              >
                Testing
              </button>
            `}
      </aside>
    `;
  }

  private renderNewEventPanel() {
    return html`
      <form class="banner-form" @submit=${this.handleStartNewEvent}>
        <strong>New Event:</strong>
        <input
          type="text"
          placeholder="Event name (e.g. Friday Speedy RR)"
          .value=${this.newEventName}
          @input=${(e: Event) => (this.newEventName = (e.target as HTMLInputElement).value)}
        />
        <button type="submit" class="btn btn-primary">Start Event</button>
        <button
          type="button"
          class="btn btn-ghost"
          @click=${() => (this.showNewEventForm = false)}
        >
          Cancel
        </button>
      </form>
    `;
  }

  private renderTablesTab() {
    const openTables = this.openTableNumbers;
    const { firstDiag: diag, viableMatches } = buildViableMatchQueue(
      this.appState.players,
      this.appState.matches,
      this.appState.currentEvent.id,
      this.appState.weights,
      this.appState.constraints,
      this.eventTables.length,
      this.appState.scaledClockMs,
      this.lastSkippedPair
    );
    const autoPicks = viableMatches.slice(0, openTables.length);
    const queuedMatches = viableMatches.slice(openTables.length);

    const tableNumbers = this.eventTables;
    const lastCompleted = store.getLastCompletedEventMatch(this.appState);
    const lastA = lastCompleted ? this.getPlayer(lastCompleted.playerAId) : undefined;
    const lastB = lastCompleted ? this.getPlayer(lastCompleted.playerBId) : undefined;

    return html`
      <section class="section">
        <div class="section-header">
          <div>
            <h2>Live Tables (Single Set to 11)</h2>
            <p class="muted">
              Standard 11-point sets, win by 2. Event clock:
              <strong class="mono">
                ${this.currentEventMatches.length === 0
                  ? 'Not started'
                  : formatWait(this.appState.scaledClockMs / 1000)}
              </strong>
            </p>
          </div>
          ${lastCompleted
            ? html`
                <button
                  class="btn btn-secondary btn-sm"
                  title="Undo last completed set and revert Elo"
                  @click=${() => this.undoMatch(lastCompleted.id)}
                >
                  Undo Last (${lastA?.name ?? lastCompleted.playerAId}
                  ${lastCompleted.scoreA}-${lastCompleted.scoreB}
                  ${lastB?.name ?? lastCompleted.playerBId})
                </button>
              `
            : nothing}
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
            <span class="muted">${queuedMatches.length} up next</span>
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
            ${diag.blockedByImmediateRematch > 0
              ? html`<span class="pill">${diag.blockedByImmediateRematch} blocked as rematch</span>`
              : nothing}
            ${diag.blockedByLockstep > 0
              ? html`<span class="pill">${diag.blockedByLockstep} held by lockstep</span>`
              : nothing}
          </div>
          ${queuedMatches.length === 0
            ? html`
                <p class="empty">
                  ${autoPicks.length > 0
                    ? 'All available legal matchups are already staged on open tables above.'
                    : 'No legal matchups available right now. Check player count or constraints.'}
                </p>
              `
            : html`
                <div class="queue-list">
                  ${queuedMatches.map((s) => this.renderSuggestionRow(s))}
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
              <label>
                Player Cooldown:
                <span class="mono">
                  ${this.appState.constraints.cooldownSeconds === 0
                    ? 'Off'
                    : formatWait(this.appState.constraints.cooldownSeconds)}
                </span>
              </label>
              <input
                type="range"
                min="0"
                max="600"
                step="30"
                style="width: 100%; accent-color: var(--accent);"
                .value=${String(this.appState.constraints.cooldownSeconds)}
                @input=${(e: Event) =>
                  this.updateConstraints({
                    cooldownSeconds: Number((e.target as HTMLInputElement).value),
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
              <label>Max Meetings / Pair (0 = unlimited)</label>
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
                Keep repeat counts within a maximum difference of 1 across legal pairs.
              </span>
            </div>

            <div class="form-field" style="justify-content: center;">
              <label class="checkbox-row">
                <input
                  type="checkbox"
                  .checked=${this.appState.constraints.allowImmediateRematch}
                  @change=${(e: Event) =>
                    this.updateConstraints({
                      allowImmediateRematch: (e.target as HTMLInputElement).checked,
                    })}
                />
                <span>Allow immediate rematch</span>
              </label>
              <span class="muted small">
                Allow players to play the same opponent back-to-back.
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
              <span>Elo Balance</span>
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
              <span
                class="mono elo-val"
                style="color: ${getEloColor(pA?.rating ?? DEFAULT_RATING)}"
              >
                ${pA?.rating ?? DEFAULT_RATING}
              </span>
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
              <span
                class="mono elo-val"
                style="color: ${getEloColor(pB?.rating ?? DEFAULT_RATING)}"
              >
                ${pB?.rating ?? DEFAULT_RATING}
              </span>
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
              <span
                class="mono elo-val"
                style="color: ${getEloColor(pA?.rating ?? DEFAULT_RATING)}"
              >
                (${pA?.rating})
              </span>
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
              <span
                class="mono elo-val"
                style="color: ${getEloColor(pB?.rating ?? DEFAULT_RATING)}"
              >
                (${pB?.rating})
              </span>
            </span>
          </div>
          <div class="pill-row">
            <span class="pill pill-yellow mono">Wait ${formatWait(recommended.avgWaitSeconds)}</span>
            ${recommended.lastPairScore
              ? html`
                  <span class="pill pill-mint mono">Last: ${recommended.lastPairScore}</span>
                `
              : nothing}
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
    const playersBusy =
      store.isPlayerInActiveMatch(this.appState, s.playerAId) ||
      store.isPlayerInActiveMatch(this.appState, s.playerBId);

    return html`
      <div class="queue-row">
        <div>
          <div class="matchup-names">
            <strong>${pA?.name}</strong>
            <span class="mono elo-val" style="color: ${getEloColor(pA?.rating ?? DEFAULT_RATING)}">
              (${pA?.rating})
            </span>
            <span class="vs">vs</span>
            <strong>${pB?.name}</strong>
            <span class="mono elo-val" style="color: ${getEloColor(pB?.rating ?? DEFAULT_RATING)}">
              (${pB?.rating})
            </span>
          </div>
          <div class="pill-row">
            ${s.hasOverduePlayer
              ? html`<span class="pill pill-danger">Overdue priority</span>`
              : nothing}
            <span class="pill pill-lavender mono">Fit ${Math.round(s.totalScore * 100)}%</span>
            <span class="pill pill-yellow mono">Wait ${formatWait(s.avgWaitSeconds)}</span>
            ${s.lastPairScore
              ? html`
                  <span class="pill ${s.isImmediateRematch ? 'pill-warn' : 'pill-mint'} mono">
                    ${s.isImmediateRematch
                      ? `Rematch (${s.lastPairScore})`
                      : `Last: ${s.lastPairScore}`}
                  </span>
                `
              : nothing}
          </div>
        </div>
        <button
          class="btn btn-secondary btn-sm"
          ?disabled=${nextTable === undefined || playersBusy}
          @click=${() => this.startMatch(s.playerAId, s.playerBId, nextTable)}
        >
          ${playersBusy ? 'Playing' : nextTable !== undefined ? `Table ${nextTable}` : 'Full'}
        </button>
      </div>
    `;
  }

  private renderPlayersTab() {
    const busyTableByPlayerId = new Map<string, number>();
    for (const m of this.activeMatches) {
      busyTableByPlayerId.set(m.playerAId, m.tableNumber);
      busyTableByPlayerId.set(m.playerBId, m.tableNumber);
    }

    const sorted = [...this.appState.players].sort((a, b) => b.rating - a.rating);
    const toggleable = sorted.filter((p) => !busyTableByPlayerId.has(p.id));
    const allActive = toggleable.length > 0 && toggleable.every((p) => p.active);
    const someActive = toggleable.some((p) => p.active) && !allActive;
    const currentIds = new Set(this.appState.players.map((p) => p.id));
    const availableSaved = this.allKnownPlayers
      .filter((p) => !currentIds.has(p.id))
      .sort((a, b) => b.rating - a.rating);

    return html`
      <section class="section two-col">
        <div class="card">
          <div class="section-header">
            <h3>Add Player (Anytime)</h3>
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
              title="Starting Elo (default 1500)"
              .value=${this.newPlayerRating}
              @input=${(e: Event) => (this.newPlayerRating = (e.target as HTMLInputElement).value)}
            />
            <button type="submit" class="btn btn-primary">Add</button>
          </form>

          <hr class="divider" />
          <div class="form-field" style="margin-bottom: 0.6rem;">
            <label>
              Elo Collapse Toward 1500:
              <span class="mono">${this.eloCollapsePct}%</span>
            </label>
            <div class="inline-control">
              <input
                type="range"
                min="0"
                max="100"
                step="5"
                style="flex: 1; accent-color: var(--accent);"
                .value=${String(this.eloCollapsePct)}
                @input=${(e: Event) =>
                  (this.eloCollapsePct = Number((e.target as HTMLInputElement).value))}
              />
              <input
                type="number"
                min="0"
                max="100"
                step="5"
                style="width: 72px;"
                .value=${String(this.eloCollapsePct)}
                @input=${(e: Event) =>
                  (this.eloCollapsePct = Math.max(
                    0,
                    Math.min(100, Number((e.target as HTMLInputElement).value) || 0)
                  ))}
              />
              <button
                type="button"
                class="btn btn-secondary btn-sm"
                ?disabled=${this.appState.players.length === 0 || this.eloCollapsePct === 0}
                @mouseenter=${() => (this.previewingCollapse = true)}
                @mouseleave=${() => (this.previewingCollapse = false)}
                @focus=${() => (this.previewingCollapse = true)}
                @blur=${() => (this.previewingCollapse = false)}
                @click=${() => {
                  this.previewingCollapse = false;
                  this.collapseCurrentPoolElo();
                }}
              >
                Collapse Elo
              </button>
            </div>
          </div>

          ${availableSaved.length > 0
            ? html`
                <div class="section-header" style="margin-bottom: 0.45rem;">
                  <strong class="small">Add from Saved Pool (${availableSaved.length})</strong>
                  <button
                    type="button"
                    class="btn btn-secondary btn-sm"
                    @click=${this.addAllSavedPlayersToCurrentEvent}
                  >
                    Add All
                  </button>
                </div>
                <div class="pill-row">
                  ${availableSaved.map((p) => {
                    const previewRating = this.applyEloCollapse(p.rating, this.eloCollapsePct);
                    return html`
                      <button
                        type="button"
                        class="btn btn-secondary btn-sm"
                        title="Add ${p.name} to this event"
                        @click=${() => this.addKnownPlayerToCurrentEvent(p)}
                      >
                        + ${p.name}
                        <span class="mono muted">
                          ${previewRating !== p.rating
                            ? `(${p.rating} → ${previewRating})`
                            : `(${p.rating})`}
                        </span>
                      </button>
                    `;
                  })}
                </div>
              `
            : nothing}
        </div>

        <div class="card">
          <div class="section-header">
            <h3>Import Players from CSV</h3>
            <label class="btn btn-secondary btn-sm file-btn">
              Upload CSV
              <input
                type="file"
                accept=".csv,text/csv,text/plain"
                hidden
                @change=${this.handleCsvImportFile}
              />
            </label>
          </div>
          <textarea
            class="csv-textarea"
            rows="3"
            placeholder="Name, Elo&#10;Alex Chen, 1580&#10;Maya Patel, 1565"
            .value=${this.csvImportText}
            @input=${(e: Event) =>
              this.handleCsvImportInput((e.target as HTMLTextAreaElement).value)}
          ></textarea>
          ${this.csvImportEntries.length > 0
            ? html`
                <div class="pill-row" style="margin-top: 0.45rem;">
                  ${this.csvImportEntries.slice(0, 8).map(
                    (entry) =>
                      html`<span class="pill pill-mint">${entry.name} (${entry.rating})</span>`
                  )}
                  ${this.csvImportEntries.length > 8
                    ? html`<span class="pill">+${this.csvImportEntries.length - 8} more</span>`
                    : nothing}
                </div>
              `
            : nothing}
          <div class="row-actions" style="margin-top: 0.6rem;">
            <button
              type="button"
              class="btn btn-primary btn-sm"
              ?disabled=${this.csvImportEntries.length === 0}
              @click=${this.addCsvPlayersToCurrentEvent}
            >
              Add ${this.csvImportEntries.length} CSV Players to Event
            </button>
          </div>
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
                      <th>
                        <input
                          type="checkbox"
                          aria-label="Toggle all players active"
                          title=${allActive ? 'Deselect all players' : 'Select all players'}
                          .checked=${allActive}
                          .indeterminate=${someActive}
                          ?disabled=${toggleable.length === 0}
                          @change=${() => this.toggleAllPlayersActive(!allActive)}
                        />
                      </th>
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
                      const playingTable = busyTableByPlayerId.get(p.id);
                      const isPlaying = playingTable !== undefined;
                      const refClock =
                        p.lastPlayedClockMs !== undefined
                          ? (p.lastPlayedClockMs ?? p.joinedClockMs ?? 0)
                          : (p.joinedClockMs ?? 0);
                      const lastPlayedRef =
                        p.lastPlayedClockMs !== undefined ? p.lastPlayedClockMs : p.lastPlayedAt;
                      const cooldownRemSec =
                        !isPlaying &&
                        p.active &&
                        lastPlayedRef !== null &&
                        this.appState.constraints.cooldownSeconds > 0
                          ? Math.max(
                              0,
                              this.appState.constraints.cooldownSeconds -
                                Math.max(0, (this.appState.scaledClockMs - lastPlayedRef) / 1000)
                            )
                          : 0;
                      const waitSec =
                        !isPlaying && p.active
                          ? Math.max(0, (this.appState.scaledClockMs - refClock) / 1000)
                          : 0;
                      return html`
                        <tr class=${p.active ? '' : 'row-muted'}>
                          <td class="mono">${idx + 1}</td>
                          <td>
                            <input
                              type="checkbox"
                              aria-label="Toggle ${p.name} active"
                              title=${isPlaying
                                ? 'Cannot toggle while playing'
                                : p.active
                                  ? 'Uncheck to mark absent'
                                  : 'Check to mark active'}
                              .checked=${p.active}
                              ?disabled=${isPlaying}
                              @change=${() => this.togglePlayerActive(p.id)}
                            />
                          </td>
                          <td>
                            <strong>${p.name}</strong>
                            <div class="muted small mono">${p.id}</div>
                          </td>
                          <td class="mono rating-col">
                            <strong style="color: ${getEloColor(p.rating)}">
                              ${p.rating}
                            </strong>
                            ${this.previewingCollapse &&
                            this.eloCollapsePct > 0 &&
                            this.applyEloCollapse(p.rating, this.eloCollapsePct) !== p.rating
                              ? html`
                                  <span class="muted">→</span>
                                  <strong
                                    class="elo-collapse-flash"
                                    style="color: ${getEloColor(
                                      this.applyEloCollapse(p.rating, this.eloCollapsePct)
                                    )}"
                                  >
                                    ${this.applyEloCollapse(p.rating, this.eloCollapsePct)}
                                  </strong>
                                `
                              : html`
                                  <span
                                    class=${net > 0 ? 'delta-pos' : net < 0 ? 'delta-neg' : 'muted'}
                                  >
                                    (${net >= 0 ? `+${net}` : net})
                                  </span>
                                `}
                          </td>
                          <td class="mono">${p.wins} - ${p.losses}</td>
                          <td class="mono">
                            ${p.pointsFor}-${p.pointsAgainst}
                            <span class="muted">(${ptDiff >= 0 ? `+${ptDiff}` : ptDiff})</span>
                          </td>
                          <td>
                            ${isPlaying
                              ? html`<span class="badge badge-live mono">Table ${playingTable}</span>`
                              : p.active
                                ? cooldownRemSec > 0
                                  ? html`<span class="badge pill-warn mono">Cooldown ${formatWait(cooldownRemSec)}</span>`
                                  : html`<span class="badge mono">Waiting ${formatWait(waitSec)}</span>`
                                : html`<span class="badge badge-muted">Absent</span>`}
                          </td>
                          <td class="row-actions">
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
    const lastCompleted = store.getLastCompletedEventMatch(this.appState);

    return html`
      <section class="section">
        <div class="card table-wrap">
          <div class="section-header">
            <h3>Completed 11-Point Sets</h3>
            <div class="row-actions">
              ${lastCompleted
                ? html`
                    <button
                      class="btn btn-secondary btn-sm"
                      title="Undo most recent completed set in this event"
                      @click=${() => this.undoMatch(lastCompleted.id)}
                    >
                      Undo Last Match
                    </button>
                  `
                : nothing}
              <button
                class="btn btn-secondary btn-sm"
                title="Download progress as a JSON backup file"
                @click=${this.handleSaveBackupFile}
              >
                Save File
              </button>
              <label
                class="btn btn-secondary btn-sm file-btn"
                title="Restore progress from a JSON backup file"
              >
                Load File
                <input
                  type="file"
                  accept=".json,application/json"
                  hidden
                  @change=${this.handleLoadBackupFile}
                />
              </label>
            </div>
          </div>
          ${this.syncStatus ? html`<p class="status-ok" style="margin-bottom: 0.5rem;">${this.syncStatus}</p>` : nothing}
          ${this.syncError ? html`<p class="error-text" style="margin-bottom: 0.5rem;">${this.syncError}</p>` : nothing}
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
                      <th>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${completed.map((m) => {
                      const pA = this.getPlayer(m.playerAId);
                      const pB = this.getPlayer(m.playerBId);
                      const aWon = (m.scoreA ?? 0) > (m.scoreB ?? 0);
                      const canUndo = m.eventId === this.appState.currentEvent.id;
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
                          <td>
                            ${canUndo
                              ? html`
                                  <button
                                    class="btn btn-ghost btn-sm"
                                    title="Undo this match and recalculate Elo"
                                    @click=${() => this.undoMatch(m.id)}
                                  >
                                    Undo
                                  </button>
                                `
                              : html`<span class="muted small">Past event</span>`}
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
              Open
              <a href="https://console.cloud.google.com/" target="_blank" rel="noopener noreferrer"
                >Google Cloud Console</a
              >, create or select a project, and enable the
              <a
                href="https://console.cloud.google.com/apis/library/sheets.googleapis.com"
                target="_blank"
                rel="noopener noreferrer"
                >Google Sheets API</a
              >.
            </li>
            <li>
              In the
              <a
                href="https://console.cloud.google.com/apis/credentials/consent"
                target="_blank"
                rel="noopener noreferrer"
                >OAuth Consent Screen</a
              >, choose <em>External</em> and add your admin email(s) under <strong>Test users</strong>.
            </li>
            <li>
              In
              <a
                href="https://console.cloud.google.com/apis/credentials"
                target="_blank"
                rel="noopener noreferrer"
                >Credentials</a
              >, click <strong>Create Credentials → OAuth client ID</strong> (<em>Web application</em>)
              and add your site origin to <strong>Authorized JavaScript origins</strong> (e.g.
              <code>https://&lt;username&gt;.github.io</code> and
              <code>http://localhost:5173</code>).
            </li>
            <li>
              Create a blank sheet at
              <a href="https://sheets.new" target="_blank" rel="noopener noreferrer">sheets.new</a>,
              paste its URL above, and click <strong>Sign in with Google</strong>. Speedy Robin will
              automatically create <code>Events</code>, <code>Players</code>, and
              <code>Matches</code> tabs.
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
      background: var(--bg);
    }

    .shell {
      max-width: 1160px;
      margin: 0 auto;
      padding: 0.9rem 1rem 3rem;
    }

    .topbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
      margin: -0.9rem -1rem 1rem;
      padding: 0.8rem 1.15rem;
      background: var(--header-bg);
      color: var(--header-text);
      border-bottom: 1px solid var(--border);
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 0.65rem;
    }

    .logo {
      width: 38px;
      height: 38px;
      object-fit: contain;
    }

    h1 {
      margin: 0;
      font-size: 1.25rem;
      font-weight: 700;
      letter-spacing: 0.02em;
      line-height: 1.2;
      color: var(--header-text);
    }

    h2 {
      margin: 0;
      font-size: 1.05rem;
      font-weight: 700;
      color: var(--navy);
    }

    h3 {
      margin: 0 0 0.7rem;
      font-size: 0.96rem;
      font-weight: 700;
      color: var(--navy);
    }

    .subtitle {
      font-size: 0.8rem;
      color: var(--text-muted);
    }

    .topbar-actions,
    .row-actions {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.45rem;
    }

    .topbar .btn-secondary {
      background: rgba(255, 255, 255, 0.78);
      color: var(--header-text);
      border-color: rgba(255, 255, 255, 0.9);
    }

    .topbar .btn-secondary:hover:not(:disabled) {
      background: #ffffff;
    }

    .topbar .btn-ghost {
      color: var(--text-muted);
    }

    .topbar .btn-ghost:hover:not(:disabled) {
      color: var(--header-text);
      background: rgba(255, 255, 255, 0.55);
    }

    .topbar .btn-success {
      background: #d8f5ea;
      color: #2b7a60;
      border-color: #a9e5cf;
    }

    .banner-form {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.55rem;
      margin: 0.5rem 0 0.9rem;
      padding: 0.75rem 1rem;
      background: #fff9e6;
      border: 1px solid #f7d996;
      border-radius: 6px;
      font-size: 0.86rem;
    }

    .tabs {
      display: flex;
      flex-wrap: wrap;
      gap: 0.4rem;
      margin: 0.4rem 0 1.1rem;
    }

    .tab {
      background: #ffffff;
      color: var(--text-muted);
      border: 1px solid var(--border);
      border-radius: 5px;
      padding: 0.45rem 0.95rem;
      font-size: 0.85rem;
      font-weight: 600;
      cursor: pointer;
      transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease;
    }

    .tab:hover {
      background: var(--bg-elevated);
      color: var(--navy);
    }

    .tab.active {
      color: #ffffff;
      background: var(--navy);
      border-color: var(--navy);
    }

    .section {
      margin-bottom: 1.25rem;
    }

    .section-header {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 0.6rem;
      margin-bottom: 0.75rem;
    }

    .tables-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
      gap: 0.85rem;
    }

    .two-col {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(310px, 1fr));
      gap: 0.85rem;
    }

    .card {
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 0.9rem 1rem;
    }

    .table-card.live {
      border-color: var(--live);
      background: #ffffff;
    }

    .table-card.open {
      border-color: var(--border-strong);
      background: #ffffff;
    }

    .table-card-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 0.7rem;
      padding-bottom: 0.5rem;
      border-bottom: 1px dashed var(--border);
    }

    .table-card-head-right {
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
    }

    .add-table-card {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 0.25rem;
      min-height: 148px;
      border: 2px dashed var(--border-strong);
      border-radius: 6px;
      background: rgba(255, 255, 255, 0.65);
      color: var(--text-muted);
      cursor: pointer;
      box-shadow: none;
      transition: border-color 0.15s ease, background 0.15s ease, color 0.15s ease;
    }

    .add-table-card:hover {
      border-color: var(--mint);
      background: var(--mint-bg);
      color: var(--mint);
    }

    .add-table-plus {
      font-size: 1.85rem;
      line-height: 1;
      font-weight: 400;
    }

    .table-card-foot {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.4rem;
      margin-top: 0.8rem;
      padding-top: 0.6rem;
      border-top: 1px dashed var(--border);
    }

    .player-name-row,
    .player-chip {
      display: inline-flex;
      align-items: center;
      gap: 0.22rem;
    }

    .btn-x {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 20px;
      height: 20px;
      padding: 0;
      border: 1px solid var(--border);
      border-radius: 4px;
      background: var(--bg-elevated);
      color: var(--text-muted);
      font-size: 0.85rem;
      line-height: 1;
      cursor: pointer;
    }

    .btn-x:hover {
      color: #ffffff;
      background: var(--danger);
      border-color: var(--danger);
    }

    .score-entry {
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
    }

    .player-score-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.6rem;
    }

    .player-info {
      display: flex;
      flex-direction: column;
    }

    .score-input {
      width: 68px;
      text-align: center;
      font-size: 1.05rem;
      font-weight: 700;
      font-family: var(--font-mono);
    }

    .recommended-match {
      display: flex;
      flex-direction: column;
      gap: 0.45rem;
    }

    .matchup-names {
      font-size: 0.92rem;
    }

    .vs {
      color: var(--pink);
      font-weight: 700;
      margin: 0 0.3rem;
      font-size: 0.82rem;
    }

    .pill-row {
      display: flex;
      flex-wrap: wrap;
      gap: 0.32rem;
      margin-top: 0.2rem;
    }

    .pill {
      font-size: 0.73rem;
      padding: 0.14rem 0.55rem;
      border-radius: 4px;
      background: var(--bg-elevated);
      border: 1px solid var(--border);
      color: var(--text-muted);
    }

    .pill-warn {
      background: var(--yellow-bg);
      border-color: var(--yellow-border);
      color: var(--yellow);
    }

    .pill-danger {
      background: var(--pink-bg);
      border-color: var(--pink-border);
      color: var(--danger);
    }

    .pill-yellow {
      background: var(--yellow-bg);
      border-color: var(--yellow-border);
      color: var(--yellow);
    }

    .pill-peach {
      background: var(--peach-bg);
      border-color: var(--peach-border);
      color: var(--peach);
    }

    .pill-mint {
      background: var(--mint-bg);
      border-color: var(--mint-border);
      color: var(--mint);
    }

    .pill-lavender {
      background: var(--lavender-bg);
      border-color: var(--lavender-border);
      color: var(--lavender);
    }

    .pill-pink {
      background: var(--pink-bg);
      border-color: var(--pink-border);
      color: var(--pink);
    }

    .constraints-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(175px, 1fr));
      gap: 0.65rem;
    }

    .inline-control {
      display: flex;
      align-items: center;
      gap: 0.4rem;
    }

    .inline-control input[type='number'] {
      width: 100%;
    }

    .select-input {
      background: #ffffff;
      color: var(--text);
      border: 1px solid var(--border-strong);
      border-radius: 5px;
      padding: 0.42rem 0.6rem;
      font-size: 0.85rem;
    }

    .divider {
      border: none;
      border-top: 1px dashed var(--border);
      margin: 0.8rem 0;
    }

    .queue-list {
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
    }

    .queue-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.6rem;
      padding: 0.55rem 0.75rem;
      border-radius: 5px;
      background: var(--bg-elevated);
      border: 1px solid var(--border);
    }

    .slider-group {
      margin-top: 0.65rem;
    }

    .slider-group label {
      display: flex;
      justify-content: space-between;
      font-size: 0.82rem;
      margin-bottom: 0.2rem;
    }

    .slider-group input[type='range'] {
      width: 100%;
      accent-color: var(--accent);
    }

    .add-player-form {
      display: grid;
      grid-template-columns: 2fr 1fr auto;
      gap: 0.5rem;
    }

    @media (max-width: 720px) {
      .add-player-form {
        grid-template-columns: 1fr;
      }
    }

    input[type='text'],
    input[type='number'] {
      background: #ffffff;
      color: var(--text);
      border: 1px solid var(--border-strong);
      border-radius: 5px;
      padding: 0.45rem 0.65rem;
      font-size: 0.86rem;
    }

    input:focus {
      outline: none;
      border-color: var(--accent);
      box-shadow: 0 0 0 3px rgba(85, 146, 207, 0.18);
    }

    .form-field {
      display: flex;
      flex-direction: column;
      gap: 0.28rem;
      margin-bottom: 0.7rem;
    }

    .form-field label {
      font-size: 0.8rem;
      font-weight: 600;
      color: var(--text-muted);
    }

    .checkbox-row {
      display: flex;
      align-items: center;
      gap: 0.45rem;
      font-size: 0.85rem;
      cursor: pointer;
    }

    .btn {
      border: 1px solid transparent;
      border-radius: 5px;
      padding: 0.44rem 0.95rem;
      font-size: 0.84rem;
      font-weight: 600;
      cursor: pointer;
      transition: background 0.15s ease, border-color 0.15s ease, transform 0.1s ease;
    }

    .btn:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }

    .file-btn {
      display: inline-flex;
      align-items: center;
    }

    .new-event-panel {
      margin: 0.5rem 0 1rem;
      border-color: var(--accent);
    }

    .pool-checklist {
      display: flex;
      flex-direction: column;
      gap: 0.35rem;
      max-height: 150px;
      overflow-y: auto;
      padding: 0.5rem;
      background: var(--bg-elevated);
      border: 1px solid var(--border);
      border-radius: 5px;
    }

    .pool-item {
      font-size: 0.84rem;
    }

    .csv-textarea {
      width: 100%;
      background: #ffffff;
      color: var(--text);
      border: 1px solid var(--border-strong);
      border-radius: 5px;
      padding: 0.45rem 0.6rem;
      font-family: var(--font-mono);
      font-size: 0.82rem;
      resize: vertical;
    }

    .btn-sm {
      padding: 0.3rem 0.7rem;
      font-size: 0.78rem;
    }

    .btn-primary {
      background: var(--accent);
      color: #ffffff;
      border-color: var(--accent);
    }

    .btn-primary:hover:not(:disabled) {
      background: var(--accent-hover);
    }

    .btn-purple {
      background: var(--lavender);
      color: #ffffff;
      border-color: var(--lavender);
    }

    .btn-purple:hover:not(:disabled) {
      background: var(--navy-hover);
      border-color: var(--navy-hover);
    }

    .btn-secondary {
      background: var(--bg-elevated);
      color: var(--navy);
      border-color: var(--border-strong);
    }

    .btn-secondary:hover:not(:disabled) {
      background: var(--bg-hover);
    }

    .btn-success {
      background: #dff7ee;
      color: #2b7a60;
      border-color: #a9e5cf;
    }

    .btn-ghost {
      background: transparent;
      color: var(--text-muted);
    }

    .btn-ghost:hover:not(:disabled) {
      color: var(--navy);
      background: var(--bg-hover);
    }

    .badge {
      display: inline-block;
      font-size: 0.74rem;
      font-weight: 700;
      padding: 0.18rem 0.6rem;
      border-radius: 4px;
      background: var(--lavender-bg);
      border: 1px solid var(--lavender-border);
      color: var(--lavender);
    }

    .badge-live {
      background: var(--pink);
      border-color: var(--pink);
      color: #ffffff;
    }

    .badge-muted {
      background: #f1f4f7;
      border-color: var(--border);
      color: var(--text-muted);
    }

    .table-wrap {
      overflow-x: auto;
    }

    table {
      width: 100%;
      border-collapse: separate;
      border-spacing: 0;
      font-size: 0.86rem;
    }

    th,
    td {
      text-align: left;
      padding: 0.55rem 0.6rem;
      border-bottom: 1px solid var(--border);
    }

    th {
      background: var(--bg-elevated);
      color: var(--navy);
      font-weight: 700;
      font-size: 0.78rem;
    }

    th:first-child {
      border-top-left-radius: 5px;
    }

    th:last-child {
      border-top-right-radius: 5px;
    }

    tbody tr:nth-child(even) {
      background: #fafcfd;
    }

    .row-muted {
      opacity: 0.58;
    }

    .winner {
      color: var(--accent);
      font-weight: 700;
    }

    .delta-pos {
      color: var(--success);
      font-weight: 600;
    }

    .delta-neg {
      color: var(--danger);
      font-weight: 600;
    }

    .rating-col {
      min-width: 136px;
      white-space: nowrap;
    }

    @keyframes collapseFlashOnce {
      0% {
        opacity: 0.25;
      }
      100% {
        opacity: 1;
      }
    }

    .elo-collapse-flash {
      animation: collapseFlashOnce 0.35s ease-out 1;
    }

    .muted {
      color: var(--text-muted);
    }

    .small {
      font-size: 0.78rem;
    }

    .mono {
      font-family: var(--font-mono);
      font-variant-numeric: tabular-nums;
    }

    .elo-val {
      font-weight: 700;
    }

    .empty {
      color: var(--text-muted);
      font-size: 0.86rem;
      margin: 0.4rem 0;
    }

    .error-text {
      color: var(--danger);
      font-size: 0.82rem;
      margin: 0.5rem 0 0;
    }

    .status-ok {
      color: var(--success);
      font-size: 0.82rem;
      margin: 0.5rem 0 0;
    }

    .guide-list {
      margin: 0;
      padding-left: 1.2rem;
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
      font-size: 0.85rem;
      line-height: 1.45;
      color: var(--text-muted);
    }

    .guide-list strong {
      color: var(--text);
    }

    .guide-list a {
      color: var(--accent);
      font-weight: 600;
      text-decoration: underline;
    }

    .guide-list a:hover {
      color: var(--accent-hover);
    }

    code {
      font-family: var(--font-mono);
      font-size: 0.8rem;
      background: var(--bg-elevated);
      border: 1px solid var(--border);
      padding: 0.08rem 0.3rem;
      border-radius: 2px;
      color: var(--navy);
    }

    .testing-dock {
      position: fixed;
      right: 1rem;
      bottom: 1rem;
      z-index: 50;
    }

    .testing-panel {
      width: 210px;
      padding: 0.7rem 0.8rem;
      border-color: var(--border-strong);
      box-shadow: 0 4px 14px rgba(43, 52, 64, 0.12);
    }

    .testing-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 0.55rem;
      padding-bottom: 0.4rem;
      border-bottom: 1px dashed var(--border);
      color: var(--navy);
    }

    .testing-actions {
      display: flex;
      flex-direction: column;
      gap: 0.4rem;
    }

    .testing-toggle {
      box-shadow: 0 2px 8px rgba(43, 52, 64, 0.1);
    }
  `;
}

declare global {
  interface HTMLElementTagNameMap {
    'robin-app': RobinApp;
  }
}
