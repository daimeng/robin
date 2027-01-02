import { LitElement, css, html, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';
import { repeat } from 'lit/directives/repeat.js';
import { unsafeSVG } from 'lit/directives/unsafe-svg.js';
import {
  AVATAR_COLORS,
  AVATAR_ICONS,
  getAvatarColorById,
  getAvatarIconById,
  getPlayerAvatar,
  pickDistinctAvatar,
} from './engine/avatars.ts';
import { getEloColor } from './engine/elo.ts';
import { computeEventAwards, computeEventLeaderboard } from './engine/leaderboard.ts';
import { buildViableMatchQueue } from './engine/matchmaker.ts';
import * as store from './engine/store.ts';
import { extractSpreadsheetId, sheetsService } from './services/google-sheets.ts';
import {
  createInitialState,
  exportMatchesToCsv,
  exportPlayersToCsv,
  generatePlayerSlugId,
  loadLocalState,
  loadSheetsConfig,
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
  @state() private scoreDrafts: Record<string, { a: string; b: string; autoSide?: 'a' | 'b' }> = {};
  @state() private scoreErrors: Record<string, string> = {};
  @state() private lastSkippedPair: string | null = null;
  @state() private confirmingActionKey: string | null = null;
  private confirmActionTimer?: number;

  // Players tab inline add, drag-reorder, inline edit & collapsible CSV import
  @state() private showCsvImport: boolean | null = null;
  @state() private newPlayerName = '';
  @state() private newPlayerId = '';
  @state() private newPlayerIdTouched = false;
  @state() private newPlayerRating = String(DEFAULT_RATING);
  @state() private draggingPlayerId: string | null = null;
  @state() private dragOverPlayerId: string | null = null;
  /** Player ID whose avatar picker is currently open, or '__new__' for the inline Add Player row */
  @state() private avatarPickerTarget: string | null = null;
  @state() private avatarPickerPos: { top: number; left: number } | null = null;
  @state() private newPlayerAvatarIcon: string | null = null;
  @state() private newPlayerAvatarColor: string | null = null;

  // New event modal/inline form, event leaderboard & end-event splash
  @state() private showNewEventForm = false;
  @state() private newEventName = '';
  @state() private newEventInputFocused = false;
  @state() private showLeaderboard = false;
  @state() private showEndEventSplash = false;
  @state() private showRobinSpeech = false;
  private robinSpeechTimer?: number;

  // Players tab carry-over collapse, inline edit & CSV import
  @state() private eloCollapsePct = 50;
  @state() private editingPlayerId: string | null = null;
  @state() private editPlayerName = '';
  @state() private editPlayerRating = '';
  @state() private csvImportText = '';
  @state() private csvImportEntries: CsvPlayerEntry[] = [];
  @state() private csvDeleteMissing = false;

  // Floating testing panel (minimized by default everywhere)
  @state() private showTestingPanel = false;

  // Collapsible constraints card (null = default open before event starts)
  @state() private showConstraints: boolean | null = null;

  // Google Sheets sync status
  @state() private googleSignedIn = false;
  @state() private sheetTitle = '';
  @state() private syncStatus = '';
  @state() private syncError = '';
  @state() private isSyncing = false;

  private tickTimer?: number;
  private lastTickRealMs: number = Date.now();
  private boundPointerMove = (e: PointerEvent) => this.handlePlayerPointerMove(e);
  private boundPointerUp = () => this.handlePlayerPointerUp();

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
    if (this.confirmActionTimer !== undefined) {
      window.clearTimeout(this.confirmActionTimer);
    }
    if (this.robinSpeechTimer !== undefined) {
      window.clearTimeout(this.robinSpeechTimer);
    }
    for (const timer of this.settingTrackTimers.values()) {
      window.clearTimeout(timer);
    }
    this.settingTrackTimers.clear();
    this.cleanupPointerDrag();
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

  private get eventHasStarted(): boolean {
    return this.currentEventMatches.length > 0;
  }

  private get isCsvImportOpen(): boolean {
    return this.showCsvImport ?? !this.eventHasStarted;
  }

  private get isConstraintsOpen(): boolean {
    return this.showConstraints ?? !this.eventHasStarted;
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

  private get suggestedNewPlayerId(): string {
    const trimmed = this.newPlayerName.trim();
    if (!trimmed) return '';
    return generatePlayerSlugId(
      trimmed,
      this.allKnownPlayers.map((p) => p.id)
    );
  }

  private settingTrackTimers = new Map<string, number>();

  private trackEvent(
    eventName: string,
    params?: Record<string, string | number | boolean>
  ): void {
    if (typeof window === 'undefined') return;
    if (location.hostname === 'localhost' || location.hostname === '127.0.0.1') return;
    const gtag = (window as Window & { gtag?: (...args: unknown[]) => void }).gtag;
    if (typeof gtag === 'function') {
      gtag('event', eventName, params ?? {});
    }
  }

  private trackMatchmakingSetting(
    setting: string,
    value: string | number | boolean,
    debounceMs = 0
  ): void {
    const prev = this.settingTrackTimers.get(setting);
    if (prev !== undefined) {
      window.clearTimeout(prev);
      this.settingTrackTimers.delete(setting);
    }
    const send = () => {
      this.settingTrackTimers.delete(setting);
      this.trackEvent('matchmaking_setting_changed', { setting, value });
    };
    if (debounceMs > 0 && typeof window !== 'undefined') {
      this.settingTrackTimers.set(setting, window.setTimeout(send, debounceMs));
    } else {
      send();
    }
  }

  private handleAddPlayer(e: Event): void {
    e.preventDefault();
    const parsedRating = Number.parseInt(this.newPlayerRating, 10);
    const explicitId = (
      this.newPlayerIdTouched ? this.newPlayerId : this.suggestedNewPlayerId
    ).trim();
    const explicitAvatar =
      this.newPlayerAvatarIcon || this.newPlayerAvatarColor
        ? {
            avatarIcon: this.newPlayerAvatarIcon ?? undefined,
            avatarColor: this.newPlayerAvatarColor ?? undefined,
          }
        : undefined;
    const next = store.addPlayer(
      this.appState,
      this.newPlayerName,
      parsedRating,
      Date.now(),
      explicitId || undefined,
      explicitAvatar
    );
    if (next === this.appState) return;
    this.commitState(next);
    this.newPlayerName = '';
    this.newPlayerId = '';
    this.newPlayerIdTouched = false;
    this.newPlayerRating = String(DEFAULT_RATING);
    this.newPlayerAvatarIcon = null;
    this.newPlayerAvatarColor = null;
    if (this.avatarPickerTarget === '__new__') {
      this.avatarPickerTarget = null;
    }
  }

  private openAvatarPicker(target: string, e: Event): void {
    e.stopPropagation();
    if (this.avatarPickerTarget === target) {
      this.avatarPickerTarget = null;
      this.avatarPickerPos = null;
      return;
    }
    const el = e.currentTarget as HTMLElement | null;
    const rect = el?.getBoundingClientRect();
    const pickerW = 228;
    const pickerH = 260;
    const vw = typeof window !== 'undefined' ? window.innerWidth : 375;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 700;
    if (rect) {
      const left = Math.max(8, Math.min(rect.left, vw - pickerW - 8));
      const fitsBelow = rect.bottom + 8 + pickerH <= vh - 8;
      const top = fitsBelow
        ? rect.bottom + 6
        : Math.max(8, rect.top - pickerH - 6);
      this.avatarPickerPos = { top, left };
    } else {
      this.avatarPickerPos = { top: 100, left: Math.max(8, (vw - pickerW) / 2) };
    }
    this.avatarPickerTarget = target;
  }

  private closeAvatarPicker(): void {
    this.avatarPickerTarget = null;
    this.avatarPickerPos = null;
  }

  private selectAvatarForTarget(iconId: string, colorId: string): void {
    if (!this.avatarPickerTarget) return;
    if (this.avatarPickerTarget === '__new__') {
      this.newPlayerAvatarIcon = iconId;
      this.newPlayerAvatarColor = colorId;
      return;
    }
    this.commitState(
      store.updatePlayerAvatar(this.appState, this.avatarPickerTarget, iconId, colorId)
    );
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

  private togglePlayerActive(
    playerId: string,
    source: 'waiting_list' | 'at_tables_list' | 'players_tab' = 'players_tab'
  ): void {
    const wasActive = this.getPlayer(playerId)?.active ?? false;
    const next = store.togglePlayerActive(this.appState, playerId);
    if (next === this.appState) return;
    this.commitState(next);
    if (wasActive) {
      this.trackEvent('player_marked_absent', { source, count: 1 });
    }
  }

  private toggleAllPlayersActive(active: boolean): void {
    const prevActiveCount = this.appState.players.filter((p) => p.active).length;
    const next = store.toggleAllPlayersActive(this.appState, active);
    if (next === this.appState) return;
    this.commitState(next);
    if (!active && prevActiveCount > 0) {
      this.trackEvent('player_marked_absent', { source: 'toggle_all', count: prevActiveCount });
    }
  }

  private markPlayerAbsent(
    playerId: string,
    source: 'table_card' | 'at_tables_list' = 'table_card'
  ): void {
    const next = store.markPlayerAbsent(this.appState, playerId);
    if (next === this.appState) return;
    this.commitState(next);
    this.trackEvent('player_marked_absent', { source, count: 1 });
  }

  private markBothAbsent(playerAId: string, playerBId: string): void {
    const next = store.markBothAbsent(this.appState, playerAId, playerBId);
    if (next === this.appState) return;
    this.commitState(next);
    this.trackEvent('player_marked_absent', { source: 'table_both_absent', count: 2 });
  }

  private removePlayer(playerId: string): void {
    if (this.editingPlayerId === playerId) {
      this.editingPlayerId = null;
    }
    this.commitState(store.removePlayer(this.appState, playerId));
  }

  private startEditPlayer(player: Player): void {
    this.editingPlayerId = player.id;
    this.editPlayerName = player.name;
    this.editPlayerRating = String(player.rating);
  }

  private cancelEditPlayer(): void {
    this.editingPlayerId = null;
    this.editPlayerName = '';
    this.editPlayerRating = '';
  }

  private saveEditPlayer(playerId: string): void {
    const parsedRating = Number.parseInt(this.editPlayerRating, 10);
    const next = store.updatePlayer(this.appState, playerId, this.editPlayerName, parsedRating);
    if (next !== this.appState) {
      this.commitState(next);
    }
    this.cancelEditPlayer();
  }

  private sortPlayersByElo(): void {
    this.commitState(store.sortPlayersByElo(this.appState));
  }

  private cleanupPointerDrag(): void {
    window.removeEventListener('pointermove', this.boundPointerMove);
    window.removeEventListener('pointerup', this.boundPointerUp);
    window.removeEventListener('pointercancel', this.boundPointerUp);
  }

  private handlePlayerPointerDown(e: PointerEvent, playerId: string): void {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    e.preventDefault();
    this.draggingPlayerId = playerId;
    this.dragOverPlayerId = playerId;
    window.addEventListener('pointermove', this.boundPointerMove);
    window.addEventListener('pointerup', this.boundPointerUp);
    window.addEventListener('pointercancel', this.boundPointerUp);
  }

  private handlePlayerPointerMove(e: PointerEvent): void {
    if (!this.draggingPlayerId) return;
    const hit = this.shadowRoot?.elementFromPoint(e.clientX, e.clientY);
    const row = hit?.closest('tr[data-player-id]') as HTMLElement | null;
    const targetId = row?.dataset.playerId;
    if (targetId && targetId !== this.dragOverPlayerId) {
      this.dragOverPlayerId = targetId;
    }
  }

  private handlePlayerPointerUp(): void {
    const draggedId = this.draggingPlayerId;
    const targetId = this.dragOverPlayerId;
    this.draggingPlayerId = null;
    this.dragOverPlayerId = null;
    this.cleanupPointerDrag();
    if (!draggedId || !targetId || draggedId === targetId) return;
    const next = store.reorderPlayers(this.appState, draggedId, targetId);
    if (next !== this.appState) {
      this.commitState(next);
    }
  }

  private skipPlayerCooldown(playerId: string): void {
    this.commitState(store.skipPlayerCooldown(this.appState, playerId));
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
    const next = store.addPlayersFromCsv(
      this.appState,
      this.csvImportText,
      Date.now(),
      this.csvDeleteMissing
    );
    if (next === this.appState) return;
    const importedCount = this.csvImportEntries.length;
    const deleteMissing = this.csvDeleteMissing;
    this.commitState(next);
    this.trackEvent('csv_players_imported', {
      count: importedCount,
      delete_missing: deleteMissing,
    });
    this.csvImportText = '';
    this.csvImportEntries = [];
    this.csvDeleteMissing = false;
  }

  private handleExportPlayersCsv(): void {
    const csv = exportPlayersToCsv(this.appState);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const dateTag = new Date().toISOString().slice(0, 10);
    const a = document.createElement('a');
    a.href = url;
    a.download = `speedy-robin-players-${dateTag}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    this.trackEvent('csv_exported', { type: 'players' });
  }

  private collapseCurrentPoolElo(): void {
    this.commitState(store.collapseCurrentPoolElo(this.appState, this.eloCollapsePct));
  }

  private savedScrollY = 0;

  private openEndEventSplash(): void {
    this.savedScrollY = typeof window !== 'undefined' ? window.scrollY : 0;
    this.showLeaderboard = false;
    this.showNewEventForm = false;
    this.showEndEventSplash = true;
    this.trackEvent('end_event_viewed', {
      player_count: this.appState.players.filter((p) => p.gamesPlayed > 0).length,
      match_count: this.currentEventMatches.filter((m) => m.status === 'completed').length,
    });
    if (typeof window !== 'undefined') {
      window.scrollTo(0, 0);
    }
  }

  private closeEndEventSplash(): void {
    const restoreY = this.savedScrollY;
    this.showEndEventSplash = false;
    if (typeof window !== 'undefined') {
      requestAnimationFrame(() => window.scrollTo(0, restoreY));
    }
  }

  private triggerRobinSpeech(): void {
    this.showRobinSpeech = true;
    if (this.robinSpeechTimer !== undefined) {
      window.clearTimeout(this.robinSpeechTimer);
    }
    this.robinSpeechTimer = window.setTimeout(() => {
      this.showRobinSpeech = false;
      this.robinSpeechTimer = undefined;
    }, 2400);
  }

  private openNewEventForm(): void {
    this.showNewEventForm = !this.showNewEventForm;
    if (this.showNewEventForm) {
      this.showLeaderboard = false;
    } else {
      this.newEventInputFocused = false;
    }
  }

  private toggleLeaderboard(): void {
    this.showLeaderboard = !this.showLeaderboard;
    if (this.showLeaderboard) {
      this.showNewEventForm = false;
    }
  }

  private handleStartNewEvent(e: Event): void {
    e.preventDefault();
    this.scoreDrafts = {};
    this.scoreErrors = {};
    this.lastSkippedPair = null;
    this.commitState(store.startNewEvent(this.appState, this.newEventName));
    this.trackEvent('new_event_started', { player_count: this.appState.players.length });
    this.showNewEventForm = false;
    this.newEventName = '';
    this.showCsvImport = null;
    this.showConstraints = null;
  }

  private addTable(): void {
    this.commitState(store.addTable(this.appState));
  }

  private clearActionConfirm(): void {
    this.confirmingActionKey = null;
    if (this.confirmActionTimer !== undefined) {
      window.clearTimeout(this.confirmActionTimer);
      this.confirmActionTimer = undefined;
    }
  }

  private runWithConfirm(confirmKey: string, action: () => void, timeoutMs = 4000): void {
    if (this.confirmingActionKey !== confirmKey) {
      this.clearActionConfirm();
      this.confirmingActionKey = confirmKey;
      this.confirmActionTimer = window.setTimeout(() => {
        this.confirmingActionKey = null;
        this.confirmActionTimer = undefined;
      }, timeoutMs);
      return;
    }
    this.clearActionConfirm();
    action();
  }

  private handleFoldEloClick(): void {
    this.runWithConfirm('fold-elo', () => this.collapseCurrentPoolElo(), 6000);
  }

  private handleRemoveTableClick(tableNumber: number): void {
    this.runWithConfirm(`remove-table:${tableNumber}`, () => this.removeTable(tableNumber));
  }

  private handleRemovePlayerClick(playerId: string): void {
    this.runWithConfirm(`remove-player:${playerId}`, () => this.removePlayer(playerId));
  }

  private handleCancelMatchClick(matchId: string): void {
    this.runWithConfirm(`cancel-match:${matchId}`, () => this.cancelMatch(matchId));
  }

  private handleMarkAbsentClick(playerId: string, confirmKey: string): void {
    const source = confirmKey.startsWith('ingame-absent:') ? 'at_tables_list' : 'table_card';
    this.runWithConfirm(confirmKey, () => this.markPlayerAbsent(playerId, source));
  }

  private handleMarkBothAbsentClick(
    playerAId: string,
    playerBId: string,
    confirmKey: string
  ): void {
    this.runWithConfirm(confirmKey, () => this.markBothAbsent(playerAId, playerBId));
  }

  private handleDeferClick(
    playerAId: string,
    playerBId: string,
    confirmKey: string
  ): void {
    this.runWithConfirm(confirmKey, () => this.skipSuggestion(playerAId, playerBId));
  }

  private removeTable(tableNumber: number): void {
    this.commitState(store.removeTable(this.appState, tableNumber));
  }

  private pairKey(a: string, b: string): string {
    return a < b ? `${a}::${b}` : `${b}::${a}`;
  }

  private skipSuggestion(playerAId: string, playerBId: string): void {
    this.lastSkippedPair = this.pairKey(playerAId, playerBId);
    this.commitState(store.deferPlayers(this.appState, playerAId, playerBId));
  }

  private handleResetStateClick(): void {
    this.runWithConfirm('reset-state', () => this.resetCleanState());
  }

  private resetCleanState(): void {
    this.scoreDrafts = {};
    this.scoreErrors = {};
    this.lastSkippedPair = null;
    this.showNewEventForm = false;
    this.showCsvImport = null;
    this.showConstraints = null;
    this.commitState(createInitialState());
  }

  private handleExportMatchesCsv(): void {
    const csv = exportMatchesToCsv(this.appState);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const dateTag = new Date().toISOString().slice(0, 10);
    const a = document.createElement('a');
    a.href = url;
    a.download = `speedy-robin-matches-${dateTag}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    this.trackEvent('csv_exported', { type: 'matches' });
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
    this.trackEvent('match_cancelled');
  }

  private setDraftScore(matchId: string, side: 'a' | 'b', value: string): void {
    const prev = this.scoreDrafts[matchId] ?? { a: '', b: '' };
    const other: 'a' | 'b' = side === 'a' ? 'b' : 'a';
    const next: { a: string; b: string; autoSide?: 'a' | 'b' } = {
      ...prev,
      [side]: value,
    };

    const canAutoFillOther = prev[other] === '' || prev.autoSide === other;
    if (canAutoFillOther) {
      const trimmed = value.trim();
      if (trimmed === '') {
        next[other] = '';
        next.autoSide = undefined;
      } else {
        const num = Number.parseInt(trimmed, 10);
        if (Number.isInteger(num) && num >= 0) {
          next[other] = String(num >= 10 ? num + 2 : 11);
          next.autoSide = other;
        }
      }
    } else if (prev.autoSide === side) {
      next.autoSide = undefined;
    }

    this.scoreDrafts = {
      ...this.scoreDrafts,
      [matchId]: next,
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
    const scoreWinner = Math.max(scoreA, scoreB);
    const scoreLoser = Math.min(scoreA, scoreB);
    this.trackEvent('match_completed', {
      score_winner: scoreWinner,
      score_loser: scoreLoser,
      is_deuce: scoreWinner > 11,
    });
  }

  private handleUndoClick(matchId: string, confirmKey: string): void {
    this.runWithConfirm(confirmKey, () => {
      const next = store.undoMatch(this.appState, matchId);
      if (next === this.appState) return;
      this.commitState(next);
      this.trackEvent('match_undone');
    });
  }

  // --- Matchmaking Weights & Constraints ---

  private updateWeight(key: 'waitWeight' | 'eloWeight' | 'varietyWeight', value: number): void {
    this.commitState(store.updateWeights(this.appState, { [key]: value }));
    this.trackMatchmakingSetting(key, Math.round(value * 100), 800);
  }

  private updateConstraints(patch: Partial<MatchmakingConstraints>): void {
    this.commitState(store.updateConstraints(this.appState, patch));
    for (const [key, val] of Object.entries(patch)) {
      if (val === undefined) continue;
      const isSliderOrNumber = key === 'cooldownSeconds' || key === 'maxWaitSeconds';
      this.trackMatchmakingSetting(key, val, isSliderOrNumber ? 800 : 0);
    }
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

  private renderTrophyCupIcon(medal: 'gold' | 'silver' | 'bronze' = 'gold', size = 18) {
    const palette =
      medal === 'gold'
        ? { fill: '#f4c430', stroke: '#b8860b', shine: '#fff7cc' }
        : medal === 'silver'
          ? { fill: '#d6dee8', stroke: '#6c7a89', shine: '#ffffff' }
          : { fill: '#e09a60', stroke: '#94521d', shine: '#fde5cf' };
    return html`
      <svg
        class="gold-cup-icon"
        width=${size}
        height=${size}
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
      >
        <path
          d="M7 4h10v5a5 5 0 0 1-10 0V4Z"
          fill=${palette.fill}
          stroke=${palette.stroke}
          stroke-width="1.6"
          stroke-linejoin="round"
        />
        <path
          d="M8.8 5.4h2v3.6c0 .8.3 1.4.8 1.9-.7-.2-2.8-.8-2.8-2.7V5.4Z"
          fill=${palette.shine}
          opacity="0.5"
        />
        <path
          d="M7 6H4.5a1.5 1.5 0 0 0-1.5 1.5v1A3.5 3.5 0 0 0 6.5 12H7M17 6h2.5A1.5 1.5 0 0 1 21 7.5v1a3.5 3.5 0 0 1-3.5 3.5H17"
          stroke=${palette.stroke}
          stroke-width="1.6"
          stroke-linecap="round"
        />
        <path
          d="M12 14v4M8.5 20h7M9.5 18h5l.5 2H9l.5-2Z"
          fill=${palette.fill}
          stroke=${palette.stroke}
          stroke-width="1.6"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      </svg>
    `;
  }

  private renderGoldCupIcon(size = 18) {
    return this.renderTrophyCupIcon('gold', size);
  }

  private renderGoldShieldIcon() {
    return html`
      <svg
        class="gold-shield-svg"
        width="66"
        height="72"
        viewBox="0 0 54 58"
        fill="none"
        aria-hidden="true"
      >
        <defs>
          <clipPath id="shieldInnerClip">
            <path d="M27 7.5L44.5 13.5V27.2C44.5 38.4 36.9 46.2 27 50C17.1 46.2 9.5 38.4 9.5 27.2V13.5L27 7.5Z" />
          </clipPath>
        </defs>
        <path
          d="M27 3L49 10.5V27.5C49 41.2 39.6 50.6 27 55C14.4 50.6 5 41.2 5 27.5V10.5L27 3Z"
          fill="#fff3bf"
          stroke="#c8920e"
          stroke-width="2.3"
          stroke-linejoin="round"
        />
        <path
          d="M27 7.5L44.5 13.5V27.2C44.5 38.4 36.9 46.2 27 50C17.1 46.2 9.5 38.4 9.5 27.2V13.5L27 7.5Z"
          fill="#ffe68a"
          stroke="#e3b63a"
          stroke-width="1.2"
          stroke-linejoin="round"
        />
        <!-- Very subtle top-left sheen -->
        <path
          d="M6 16L34 4L40 10L8 34Z"
          fill="#ffffff"
          opacity="0.16"
          clip-path="url(#shieldInnerClip)"
        />
        <g transform="translate(13, 12) scale(1.17)">
          <path
            d="M7 4h10v5a5 5 0 0 1-10 0V4Z"
            fill="#f4c430"
            stroke="#9f7005"
            stroke-width="1.6"
            stroke-linejoin="round"
          />
          <path
            d="M8.8 5.2h2v4c0 .9.3 1.6.9 2.1-.8-.2-2.9-.9-2.9-3V5.2Z"
            fill="#fff8d4"
            opacity="0.3"
          />
          <path
            d="M7 6H4.5a1.5 1.5 0 0 0-1.5 1.5v1A3.5 3.5 0 0 0 6.5 12H7M17 6h2.5A1.5 1.5 0 0 1 21 7.5v1a3.5 3.5 0 0 1-3.5 3.5H17"
            stroke="#9f7005"
            stroke-width="1.6"
            stroke-linecap="round"
          />
          <path
            d="M12 14v4M8.5 20h7M9.5 18h5l.5 2H9l.5-2Z"
            fill="#f4c430"
            stroke="#9f7005"
            stroke-width="1.6"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </g>
      </svg>
    `;
  }

  private renderAvatarBadge(
    iconId: string,
    colorId: string,
    size = 22
  ) {
    const icon = getAvatarIconById(iconId);
    const color = getAvatarColorById(colorId);
    const svgSize = Math.round(size * 0.82);
    return html`
      <span
        class="player-avatar"
        style="width: ${size}px; height: ${size}px; background: ${color.bg}; color: ${color.fg}; border-color: ${color.border};"
        title=${icon.label}
        aria-hidden="true"
      >
        <svg width=${svgSize} height=${svgSize} viewBox="0 0 24 24" fill="none">
          ${unsafeSVG(icon.paths)}
        </svg>
      </span>
    `;
  }

  private renderPlayerAvatar(player?: Player, size = 22) {
    const { icon, color } = getPlayerAvatar(player);
    return this.renderAvatarBadge(icon.id, color.id, size);
  }

  private renderAvatarPickerOverlay() {
    if (!this.avatarPickerTarget || !this.avatarPickerPos) return nothing;

    let currentIconId: string;
    let currentColorId: string;
    if (this.avatarPickerTarget === '__new__') {
      const autoNext = pickDistinctAvatar(this.appState.players);
      currentIconId = this.newPlayerAvatarIcon ?? autoNext.avatarIcon;
      currentColorId = this.newPlayerAvatarColor ?? autoNext.avatarColor;
    } else {
      const player = this.appState.players.find((p) => p.id === this.avatarPickerTarget);
      if (!player) return nothing;
      const resolved = getPlayerAvatar(player);
      currentIconId = resolved.icon.id;
      currentColorId = resolved.color.id;
    }

    return html`
      <div class="avatar-picker-backdrop" @click=${this.closeAvatarPicker}>
        <div
          class="avatar-picker card"
          style="top: ${this.avatarPickerPos.top}px; left: ${this.avatarPickerPos.left}px;"
          @click=${(e: Event) => e.stopPropagation()}
        >
          <button
            type="button"
            class="btn-x panel-close-x"
            title="Close icon picker"
            aria-label="Close icon picker"
            @click=${this.closeAvatarPicker}
          >
            ×
          </button>
          <div class="avatar-picker-title small">
            <strong>Choose Icon &amp; Color</strong>
          </div>
          <div class="avatar-color-row">
            ${AVATAR_COLORS.map(
              (c) => html`
                <button
                  type="button"
                  class="avatar-color-swatch ${c.id === currentColorId ? 'selected' : ''}"
                  style="background: ${c.bg}; border-color: ${c.id === currentColorId ? c.fg : c.border};"
                  title=${c.label}
                  aria-label="Color ${c.label}"
                  @click=${() => this.selectAvatarForTarget(currentIconId, c.id)}
                ></button>
              `
            )}
          </div>
          <div class="avatar-icon-grid">
            ${AVATAR_ICONS.map((icon) => {
              const c = getAvatarColorById(currentColorId);
              const active = icon.id === currentIconId;
              return html`
                <button
                  type="button"
                  class="avatar-icon-opt ${active ? 'selected' : ''}"
                  style=${active
                    ? `background: ${c.bg}; color: ${c.fg}; border-color: ${c.fg};`
                    : ''}
                  title=${icon.label}
                  aria-label="Icon ${icon.label}"
                  @click=${() => this.selectAvatarForTarget(icon.id, currentColorId)}
                >
                  <svg width="26" height="26" viewBox="0 0 24 24" fill="none">
                    ${unsafeSVG(icon.paths)}
                  </svg>
                </button>
              `;
            })}
          </div>
        </div>
      </div>
    `;
  }

  private renderUndoIcon(size = 15) {
    return html`
      <svg
        width=${size}
        height=${size}
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
        style="flex-shrink: 0; display: block;"
      >
        <path
          d="M9 14L4 9L9 4"
          stroke="currentColor"
          stroke-width="2.2"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
        <path
          d="M4 9H14.5C17.8 9 20 11.2 20 14.5C20 17.8 17.8 20 14.5 20H11"
          stroke="currentColor"
          stroke-width="2.2"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      </svg>
    `;
  }

  private renderTabTablesIcon() {
    return html`
      <svg class="tab-icon tab-icon-table" width="38" height="38" viewBox="0 0 36 36" fill="none" aria-hidden="true">
        <!-- Wooden legs -->
        <path d="M6.5 18.5V26.5M29.5 18.5V26.5M18 24V32.5" stroke="#8f5b28" stroke-width="2.1" stroke-linecap="round" />
        <!-- Isometric tabletop side thickness -->
        <path d="M3 14.5L18 22V24.5L3 17V14.5Z" fill="#3174b8" />
        <path d="M33 14.5L18 22V24.5L33 17V14.5Z" fill="#24588f" />
        <!-- Isometric blue tabletop surface -->
        <path d="M18 7L33 14.5L18 22L3 14.5L18 7Z" fill="#4d9be6" stroke="#24588f" stroke-width="1.4" stroke-linejoin="round" />
        <!-- Crisp white court border & center line -->
        <path d="M18 8.7L30.2 14.5L18 20.3L5.8 14.5L18 8.7Z" stroke="#ffffff" stroke-width="0.95" opacity="0.88" />
        <path d="M11.9 11.6L24.1 17.4" stroke="#ffffff" stroke-width="1.1" opacity="0.92" />
        <!-- Isometric net across center -->
        <path d="M10.5 18.25L25.5 10.75V7.5L10.5 15V18.25Z" fill="#2c3a4b" opacity="0.82" />
        <path d="M10.5 15L25.5 7.5" stroke="#ffffff" stroke-width="1.3" stroke-linecap="round" />
        <path d="M10.5 15V18.5M25.5 7.5V11" stroke="#2c3a4b" stroke-width="1.7" stroke-linecap="round" />
        <!-- Orange ping-pong ball -->
        <circle cx="24" cy="5.2" r="2.4" fill="#f7a05b" stroke="#c4682d" stroke-width="1.1" />
      </svg>
    `;
  }

  private renderTabPlayersIcon() {
    return html`
      <svg class="tab-icon" width="32" height="32" viewBox="0 0 32 32" fill="none" aria-hidden="true">
        <!-- Back player (lavender) -->
        <circle cx="21.5" cy="10.5" r="4.2" fill="#f6d5b8" stroke="#6f5ca3" stroke-width="1.5" />
        <path d="M15 24.5C15.4 19.8 18 17 21.5 17C25 17 27.6 19.8 28 24.5H15Z" fill="#8f7cc4" stroke="#5a488c" stroke-width="1.5" stroke-linejoin="round" />
        <!-- Front player (mint) -->
        <circle cx="12" cy="11.5" r="4.8" fill="#ffe2c6" stroke="#277557" stroke-width="1.6" />
        <path d="M4.2 26.5C4.7 21.1 7.8 18 12 18C16.2 18 19.3 21.1 19.8 26.5H4.2Z" fill="#46b388" stroke="#277557" stroke-width="1.6" stroke-linejoin="round" />
        <!-- Small collar accent -->
        <path d="M10.2 18.4L12 20.8L13.8 18.4" stroke="#ffffff" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    `;
  }

  private renderTabHistoryIcon() {
    return html`
      <svg class="tab-icon" width="32" height="32" viewBox="0 0 32 32" fill="none" aria-hidden="true">
        <!-- Peach clipboard -->
        <rect x="4.5" y="6.5" width="18" height="21.5" rx="3" fill="#f7b267" stroke="#b36522" stroke-width="1.5" />
        <!-- White scorecard -->
        <rect x="7" y="9.5" width="13" height="16" rx="1.5" fill="#ffffff" />
        <!-- Top clip -->
        <rect x="9.5" y="4" width="8" height="4" rx="1.5" fill="#ffd97d" stroke="#b36522" stroke-width="1.4" />
        <!-- Score lines -->
        <path d="M9.5 13.5H16.5" stroke="#46b388" stroke-width="2" stroke-linecap="round" />
        <path d="M9.5 17.5H15" stroke="#e06c92" stroke-width="2" stroke-linecap="round" />
        <path d="M9.5 21.5H13.5" stroke="#4d9be6" stroke-width="2" stroke-linecap="round" />
        <!-- Clock badge in bottom-right -->
        <circle cx="22.5" cy="21.5" r="5.5" fill="#eaf4fd" stroke="#3b7bbd" stroke-width="1.6" />
        <path d="M22.5 18.7V21.5L24.6 22.8" stroke="#3b7bbd" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    `;
  }

  override render() {
    const leaderboard = computeEventLeaderboard(this.appState.players);
    const leader = leaderboard[0];

    return html`
      <div
        class="shell ${this.showEndEventSplash ? 'splash-bg-locked' : ''}"
        style=${this.showEndEventSplash ? `top: -${this.savedScrollY}px;` : ''}
      >
        <header class="topbar">
          <div class="topbar-inner">
            <div class="brand">
              <span
                class="logo-wrap ${this.showRobinSpeech ? 'speaking' : ''}"
                @pointerdown=${this.triggerRobinSpeech}
              >
                <img class="logo" src="./robin-logo.svg" alt="Speedy Robin logo" />
                <span class="robin-speech" role="status">Gotta go fast!</span>
              </span>
              <div>
                <h1>Speedy Robin</h1>
                <span class="subtitle">${this.appState.currentEvent.name}</span>
              </div>
            </div>

            <button
              type="button"
              class="gold-shield-btn ${this.showLeaderboard ? 'active' : ''}"
              title=${leader
                ? `Event Leaderboard — #1 ${leader.player.name}`
                : 'Event Leaderboard'}
              aria-expanded=${String(this.showLeaderboard)}
              @click=${this.toggleLeaderboard}
            >
              ${this.renderGoldShieldIcon()}
              <span class="gold-shield-name">
                ${leader ? leader.player.name : 'Leaders'}
              </span>
            </button>

            <div class="topbar-actions">
              <button
                type="button"
                class="btn btn-new-event ${this.showNewEventForm ? 'active' : ''}"
                aria-expanded=${String(this.showNewEventForm)}
                @click=${this.openNewEventForm}
              >
                <svg
                  class="new-event-icon"
                  width="24"
                  height="24"
                  viewBox="0 0 28 28"
                  fill="none"
                  aria-hidden="true"
                >
                  <!-- Wooden blade rim -->
                  <circle cx="12" cy="11.5" r="8.2" fill="#e6be8a" stroke="#8f5b28" stroke-width="1.4" />
                  <!-- Rubber face -->
                  <circle cx="12" cy="11.5" r="6.7" fill="#d9636c" />
                  <!-- Wooden flared handle -->
                  <path
                    d="M16.2 17.5L18.4 15.3L23.8 21.4C24.4 22.1 24.3 23.1 23.6 23.8L23.4 24C22.7 24.6 21.7 24.6 21.1 23.9L16.2 17.5Z"
                    fill="#c88d52"
                    stroke="#7f4e1f"
                    stroke-width="1.4"
                    stroke-linejoin="round"
                  />
                  <!-- Wood grain highlight on handle -->
                  <path d="M18.3 17.8L22 22.2" stroke="#e9c496" stroke-width="1.2" stroke-linecap="round" />
                  <!-- Table tennis ball -->
                  <circle cx="22.5" cy="7.5" r="3.1" fill="#fff4dc" stroke="#c47a2c" stroke-width="1.3" />
                </svg>
                <span>New Event</span>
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
          </div>
        </header>

        ${this.showLeaderboard ? this.renderLeaderboardPanel(leaderboard) : nothing}
        ${this.showNewEventForm ? this.renderNewEventPanel() : nothing}

        <nav class="tabs" aria-label="Main navigation">
          <button
            class="tab ${this.activeTab === 'tables' ? 'active' : ''}"
            @click=${() => (this.activeTab = 'tables')}
          >
            ${this.renderTabTablesIcon()}
            <span class="tab-label">Tables</span>
            <span class="tab-count mono">${this.activeMatches.length}/${this.eventTables.length}</span>
          </button>
          <button
            class="tab ${this.activeTab === 'players' ? 'active' : ''}"
            @click=${() => (this.activeTab = 'players')}
          >
            ${this.renderTabPlayersIcon()}
            <span class="tab-label">Players</span>
            <span class="tab-count mono">${this.appState.players.filter((p) => p.active).length}</span>
          </button>
          <button
            class="tab ${this.activeTab === 'history' ? 'active' : ''}"
            @click=${() => (this.activeTab = 'history')}
          >
            ${this.renderTabHistoryIcon()}
            <span class="tab-label">History</span>
            <span class="tab-count mono">
              ${this.currentEventMatches.filter((m) => m.status === 'completed').length}
            </span>
          </button>
          ${SHOW_GOOGLE_SHEETS
            ? html`
                <button
                  class="tab ${this.activeTab === 'admin' ? 'active' : ''}"
                  @click=${() => (this.activeTab = 'admin')}
                >
                  <span class="tab-label">Sheets</span>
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

        <footer class="app-footer">
          <p>
            <strong>Speedy Robin</strong> — Free table tennis &amp; ping pong round robin generator
            and club night scheduler. Manage multi-table 11-point sets with live score-aware Elo
            ratings, fair wait-time &amp; opponent-variety matchmaking, CSV player and match
            exports, and end-of-night podium awards. Works offline, no sign-up required.
          </p>
        </footer>
      </div>

      ${this.renderAvatarPickerOverlay()}
      ${this.showEndEventSplash ? this.renderEndEventOverlay() : nothing}

      <aside class="testing-dock" aria-label="Testing tools">
        ${this.showTestingPanel
          ? html`
              <div class="card testing-panel">
                <button
                  type="button"
                  class="btn-x panel-close-x"
                  title="Close testing panel"
                  aria-label="Close testing panel"
                  @click=${() => (this.showTestingPanel = false)}
                >
                  ×
                </button>
                <div class="testing-head">
                  <strong class="small">Testing Tools</strong>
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
                    class="btn ${this.confirmingActionKey === 'reset-state'
                      ? 'btn-danger'
                      : 'btn-purple'} btn-sm"
                    title="Clear all players, matches, and events"
                    @click=${this.handleResetStateClick}
                  >
                    ${this.confirmingActionKey === 'reset-state' ? 'Confirm Reset?' : 'Reset State'}
                  </button>
                </div>
              </div>
            `
          : html`
              <button
                type="button"
                class="btn btn-secondary testing-toggle"
                title="Testing Tools"
                aria-label="Open testing tools"
                @click=${() => (this.showTestingPanel = true)}
              >
                <svg
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="none"
                  aria-hidden="true"
                >
                  <path
                    d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76Z"
                    stroke="currentColor"
                    stroke-width="2"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                  />
                </svg>
              </button>
            `}
      </aside>
    `;
  }

  private renderLeaderboardPanel(
    entries: ReturnType<typeof computeEventLeaderboard>
  ) {
    return html`
      <section class="leaderboard-panel card" aria-label="Event Leaderboard">
        <button
          type="button"
          class="btn-x panel-close-x"
          title="Close leaderboard"
          aria-label="Close leaderboard"
          @click=${() => (this.showLeaderboard = false)}
        >
          ×
        </button>
        <div class="section-header" style="margin-bottom: 0.5rem;">
          <div class="leaderboard-title">
            ${this.renderGoldCupIcon(20)}
            <h3>Event Leaderboard</h3>
          </div>
        </div>

        ${entries.length === 0
          ? html`
              <p class="empty">
                Complete at least one set to populate the event leaderboard.
              </p>
            `
          : html`
              <div class="leaderboard-list">
                ${entries.map((entry) => {
                  const p = entry.player;
                  const eloDeltaStr = entry.eloGain >= 0 ? `+${entry.eloGain}` : `${entry.eloGain}`;
                  return html`
                    <div class="leaderboard-row ${entry.rank === 1 ? 'is-first' : ''}">
                      <div class="leaderboard-player">
                        <span class="leaderboard-rank mono ${entry.rank === 1 ? 'rank-gold' : ''}">
                          ${entry.rank === 1 ? this.renderGoldCupIcon(14) : `#${entry.rank}`}
                        </span>
                        ${this.renderPlayerAvatar(p, 22)}
                        <strong>${p.name}</strong>
                        <span
                          class="mono elo-val small"
                          style="color: ${getEloColor(p.rating)}"
                        >
                          (${p.rating})
                        </span>
                      </div>
                      <div class="leaderboard-metrics mono">
                        <span class="pill">${p.wins}-${p.losses}</span>
                        <span
                          class="pill ${entry.eloGain > 0
                            ? 'pill-mint'
                            : entry.eloGain < 0
                              ? 'pill-danger'
                              : ''}"
                        >
                          ${eloDeltaStr}
                        </span>
                      </div>
                    </div>
                  `;
                })}
              </div>
            `}
      </section>
    `;
  }

  private buildAwardDisplayItems(
    awards: ReturnType<typeof computeEventAwards>
  ): Array<{ label: string; players: Player[]; stat: string; color: string }> {
    const items: Array<{ label: string; players: Player[]; stat: string; color: string }> = [];
    if (awards.mostEloGained) {
      items.push({
        label: 'Most Elo Gained',
        players: awards.mostEloGained.players,
        stat: `+${awards.mostEloGained.eloGain} Elo`,
        color: '#2f8a67',
      });
    }
    if (awards.mostWins) {
      items.push({
        label: 'Most Wins',
        players: awards.mostWins.players,
        stat: `${awards.mostWins.wins} ${awards.mostWins.wins === 1 ? 'win' : 'wins'}`,
        color: '#3b7bbd',
      });
    }
    if (awards.archNemesis) {
      const pct = Math.round(awards.archNemesis.winRate * 100);
      items.push({
        label: 'Arch-Nemesis',
        players: awards.archNemesis.players,
        stat: `${awards.archNemesis.wins}-${awards.archNemesis.games - awards.archNemesis.wins} (${pct}%) vs ${awards.archNemesis.champion.name}`,
        color: '#d65567',
      });
    }
    if (awards.giantSlayer) {
      items.push({
        label: 'Giant Slayer',
        players: [awards.giantSlayer.winner],
        stat: `Beat ${awards.giantSlayer.opponent.name} (+${awards.giantSlayer.eloGap} Elo, ${awards.giantSlayer.score})`,
        color: '#6f5ca3',
      });
    }
    if (awards.marathonSet) {
      items.push({
        label: 'Marathon Set',
        players: [awards.marathonSet.playerA, awards.marathonSet.playerB],
        stat: `${awards.marathonSet.scoreA}-${awards.marathonSet.scoreB} (${awards.marathonSet.totalPoints} pts)`,
        color: '#c4682d',
      });
    }
    if (awards.clutchFinisher) {
      items.push({
        label: 'Clutch Finisher',
        players: awards.clutchFinisher.players,
        stat: `${awards.clutchFinisher.clutchWins} close ${awards.clutchFinisher.clutchWins === 1 ? 'win' : 'wins'}`,
        color: '#a87414',
      });
    }
    if (awards.hotStreak) {
      items.push({
        label: 'Hot Streak',
        players: awards.hotStreak.players,
        stat: `${awards.hotStreak.streak} wins in a row`,
        color: '#e06c92',
      });
    }
    if (awards.ironPaddle) {
      items.push({
        label: 'Iron Paddle',
        players: awards.ironPaddle.players,
        stat: `${awards.ironPaddle.games} ${awards.ironPaddle.games === 1 ? 'set' : 'sets'} played`,
        color: '#4d8fd1',
      });
    }
    if (awards.biggestBlowout) {
      const [winPts, losePts] = awards.biggestBlowout.score.split('-');
      items.push({
        label: 'Biggest Blowout',
        players: [awards.biggestBlowout.loser],
        stat: `Lost ${losePts}-${winPts} to ${awards.biggestBlowout.winner.name}`,
        color: '#d65567',
      });
    }
    if (awards.pointMachine) {
      items.push({
        label: 'Point Machine',
        players: awards.pointMachine.players,
        stat: `+${awards.pointMachine.pointDiff} net pts`,
        color: '#6f5ca3',
      });
    }
    return items;
  }

  private handleSnapshotSplash(): void {
    const awards = computeEventAwards(this.appState.players, this.currentEventMatches);
    const awardItems = this.buildAwardDisplayItems(awards);
    const completedCount = this.currentEventMatches.filter((m) => m.status === 'completed').length;
    const playedCount = this.appState.players.filter((p) => p.gamesPlayed > 0).length;

    const awardRowsCount = Math.ceil(awardItems.length / 2);
    const W = 820;
    const podiumStartY = 148;
    const podiumRowH = 92;
    const awardsStartY = podiumStartY + awards.podium.length * podiumRowH + 34;
    const awardRowH = 84;
    const H = Math.max(540, awardsStartY + awardRowsCount * awardRowH + 74);

    const scale = 2;
    const canvas = document.createElement('canvas');
    canvas.width = W * scale;
    canvas.height = H * scale;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    this.trackEvent('snapshot_saved', { match_count: completedCount });
    ctx.scale(scale, scale);

    // Soft celebratory pastel background
    const bgGrad = ctx.createRadialGradient(W / 2, 120, 40, W / 2, H / 2, W * 0.85);
    bgGrad.addColorStop(0, '#fffbef');
    bgGrad.addColorStop(0.55, '#f2f8fe');
    bgGrad.addColorStop(1, '#f7f4fe');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, W, H);

    // Confetti accents across the whole snapshot
    const confettiColors = ['#f4c430', '#e06c92', '#4d9be6', '#46b388', '#8f7cc4', '#f7a05b'];
    for (let i = 0; i < 36; i++) {
      const cx = ((i * 97 + 31) % (W - 40)) + 20;
      const cy = ((i * 131 + 23) % (H - 40)) + 20;
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(((i * 37) % 180) * (Math.PI / 180));
      ctx.fillStyle = confettiColors[i % confettiColors.length];
      ctx.globalAlpha = 0.55;
      ctx.fillRect(-5, -3, 10, 6);
      ctx.restore();
    }

    // Header
    ctx.textAlign = 'center';
    ctx.fillStyle = '#8a6200';
    ctx.font = '800 15px system-ui, sans-serif';
    ctx.fillText('EVENT COMPLETE', W / 2, 46);
    ctx.fillStyle = '#2c3a4b';
    ctx.font = '700 34px system-ui, sans-serif';
    ctx.fillText(this.appState.currentEvent.name, W / 2, 86);
    ctx.fillStyle = '#626f7f';
    ctx.font = '600 16px system-ui, sans-serif';
    ctx.fillText(
      `${completedCount} ${completedCount === 1 ? 'set' : 'sets'}  ·  ${playedCount} ${playedCount === 1 ? 'player' : 'players'}`,
      W / 2,
      114
    );

    const drawCup = (cx: number, cy: number, s: number, fill: string, stroke: string, glow: string) => {
      ctx.save();
      ctx.translate(cx, cy);
      ctx.scale(s, s);
      ctx.shadowColor = glow;
      ctx.shadowBlur = 16;
      ctx.fillStyle = fill;
      ctx.strokeStyle = stroke;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(-10, -4, 5, Math.PI * 0.5, Math.PI * 1.5);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(10, -4, 5, -Math.PI * 0.5, Math.PI * 0.5);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(-10, -11);
      ctx.lineTo(10, -11);
      ctx.lineTo(8, 0);
      ctx.quadraticCurveTo(0, 7, -8, 0);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, 4);
      ctx.lineTo(0, 12);
      ctx.stroke();
      ctx.beginPath();
      ctx.roundRect(-7, 11, 14, 4, 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    };

    // Vertically aligned podium down the middle (matching splash screen!)
    const podiumStyles = [
      { label: '1ST', cupFill: '#f4c430', cupStroke: '#b8860b', glow: 'rgba(244,196,48,0.75)', labelColor: '#8a6200', cupScale: 2.0, nameFont: '700 28px system-ui, sans-serif' },
      { label: '2ND', cupFill: '#d6dee8', cupStroke: '#6c7a89', glow: 'rgba(148,163,184,0.6)', labelColor: '#52606d', cupScale: 1.55, nameFont: '700 23px system-ui, sans-serif' },
      { label: '3RD', cupFill: '#e09a60', cupStroke: '#94521d', glow: 'rgba(224,154,96,0.6)', labelColor: '#8c4c19', cupScale: 1.38, nameFont: '700 21px system-ui, sans-serif' },
    ];

    const cupColX = W / 2 - 120;
    const textColX = W / 2 - 54;

    awards.podium.forEach((entry, idx) => {
      const st = podiumStyles[idx];
      const rowY = podiumStartY + idx * podiumRowH + 40;
      const p = entry.player;
      const avatar = getPlayerAvatar(p);
      const eloStr = entry.eloGain >= 0 ? `+${entry.eloGain}` : `${entry.eloGain}`;

      drawCup(cupColX, rowY, st.cupScale, st.cupFill, st.cupStroke, st.glow);

      // Colored avatar circle
      const avR = idx === 0 ? 15 : 12;
      ctx.fillStyle = avatar.color.bg;
      ctx.strokeStyle = avatar.color.border;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(textColX + 16, rowY + 2, avR, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.textAlign = 'center';
      ctx.fillStyle = avatar.color.fg;
      ctx.font = '700 12px system-ui, sans-serif';
      ctx.fillText(p.name.charAt(0).toUpperCase(), textColX + 16, rowY + 6);

      // Place, name, stats
      ctx.textAlign = 'left';
      ctx.fillStyle = st.labelColor;
      ctx.font = '800 13px ui-monospace, monospace';
      ctx.fillText(st.label, textColX + 42, rowY - 14);

      ctx.fillStyle = '#2c3a4b';
      ctx.font = st.nameFont;
      ctx.fillText(p.name, textColX + 42, rowY + 12);

      ctx.fillStyle = '#626f7f';
      ctx.font = '700 15px ui-monospace, monospace';
      ctx.fillText(`${p.wins}-${p.losses}`, textColX + 42, rowY + 34);
      ctx.fillStyle = entry.eloGain >= 0 ? '#2f8a67' : '#d65567';
      ctx.fillText(`${eloStr} Elo`, textColX + 98, rowY + 34);
    });

    // Subtle divider before awards
    if (awardItems.length > 0) {
      ctx.strokeStyle = '#dce2e8';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([5, 5]);
      ctx.beginPath();
      ctx.moveTo(90, awardsStartY - 18);
      ctx.lineTo(W - 90, awardsStartY - 18);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // All earned awards in a clean 2-column centered layout
    const colW = 340;
    const colGap = 28;
    const gridLeft = (W - (colW * 2 + colGap)) / 2;

    awardItems.forEach((item, i) => {
      const col = i % 2;
      const row = Math.floor(i / 2);
      const cx =
        awardItems.length % 2 === 1 && i === awardItems.length - 1
          ? W / 2
          : gridLeft + col * (colW + colGap) + colW / 2;
      const y = awardsStartY + row * awardRowH + 10;

      // Colored ribbon banner behind achievement title
      const labelText = item.label.toUpperCase();
      ctx.font = '800 11px system-ui, sans-serif';
      const textW = ctx.measureText(labelText).width;
      const ribW = Math.min(colW - 12, textW + 34);
      const ribH = 22;
      const rx = cx - ribW / 2;
      const ry = y - 14;
      ctx.fillStyle = item.color;
      ctx.beginPath();
      ctx.moveTo(rx, ry);
      ctx.lineTo(rx + ribW, ry);
      ctx.lineTo(rx + ribW - 7, ry + ribH / 2);
      ctx.lineTo(rx + ribW, ry + ribH);
      ctx.lineTo(rx, ry + ribH);
      ctx.lineTo(rx + 7, ry + ribH / 2);
      ctx.closePath();
      ctx.fill();

      ctx.textAlign = 'center';
      ctx.fillStyle = '#ffffff';
      ctx.fillText(labelText, cx, ry + 15);

      ctx.fillStyle = '#2b3440';
      ctx.font = '700 17px system-ui, sans-serif';
      const names = item.players.map((p) => p.name).join(' & ');
      ctx.fillText(names.length > 30 ? `${names.slice(0, 29)}…` : names, cx, y + 28);

      ctx.fillStyle = item.color;
      ctx.font = '700 14px ui-monospace, monospace';
      ctx.fillText(item.stat, cx, y + 48);
    });

    // Footer watermark
    ctx.textAlign = 'center';
    ctx.fillStyle = '#8b97a6';
    ctx.font = '600 13px system-ui, sans-serif';
    ctx.fillText('Speedy Robin — Table Tennis Round Robin', W / 2, H - 24);

    const dateTag = new Date().toISOString().slice(0, 10);
    const a = document.createElement('a');
    a.href = canvas.toDataURL('image/png');
    a.download = `speedy-robin-results-${dateTag}.png`;
    a.click();
  }

  private renderEndEventOverlay() {
    const awards = computeEventAwards(this.appState.players, this.currentEventMatches);
    const awardItems = this.buildAwardDisplayItems(awards);
    const completedCount = this.currentEventMatches.filter((m) => m.status === 'completed').length;
    const playedCount = this.appState.players.filter((p) => p.gamesPlayed > 0).length;
    const medals: Array<'gold' | 'silver' | 'bronze'> = ['gold', 'silver', 'bronze'];
    const placeLabels = ['1st', '2nd', '3rd'];

    const confettiPieces = [
      { left: 2, delay: 0.0, dur: 3.6, color: '#f4c430', rot: 25, w: 10, h: 14 },
      { left: 6, delay: 0.7, dur: 4.2, color: '#e06c92', rot: -40, w: 8, h: 12 },
      { left: 10, delay: 0.25, dur: 3.4, color: '#4d9be6', rot: 60, w: 10, h: 14 },
      { left: 14, delay: 1.4, dur: 4.0, color: '#46b388', rot: -20, w: 9, h: 13 },
      { left: 18, delay: 0.5, dur: 3.7, color: '#8f7cc4', rot: 45, w: 10, h: 14 },
      { left: 22, delay: 1.9, dur: 4.3, color: '#f7a05b', rot: -55, w: 8, h: 12 },
      { left: 26, delay: 0.15, dur: 3.5, color: '#f4c430', rot: 15, w: 11, h: 15 },
      { left: 30, delay: 1.1, dur: 3.9, color: '#e06c92', rot: -30, w: 9, h: 13 },
      { left: 34, delay: 0.4, dur: 3.3, color: '#46b388', rot: 70, w: 10, h: 14 },
      { left: 38, delay: 1.7, dur: 4.1, color: '#4d9be6', rot: -45, w: 8, h: 12 },
      { left: 42, delay: 0.85, dur: 3.6, color: '#f7a05b', rot: 35, w: 10, h: 14 },
      { left: 46, delay: 2.1, dur: 4.4, color: '#8f7cc4', rot: -25, w: 9, h: 13 },
      { left: 50, delay: 0.05, dur: 3.5, color: '#f4c430', rot: 50, w: 11, h: 15 },
      { left: 54, delay: 1.25, dur: 3.8, color: '#e06c92', rot: -60, w: 9, h: 13 },
      { left: 58, delay: 0.6, dur: 3.7, color: '#4d9be6', rot: 30, w: 10, h: 14 },
      { left: 62, delay: 1.6, dur: 4.2, color: '#46b388', rot: -35, w: 8, h: 12 },
      { left: 66, delay: 0.3, dur: 3.4, color: '#f7a05b', rot: 55, w: 10, h: 14 },
      { left: 70, delay: 1.8, dur: 4.0, color: '#f4c430', rot: -15, w: 11, h: 15 },
      { left: 74, delay: 0.9, dur: 3.6, color: '#8f7cc4', rot: 40, w: 9, h: 13 },
      { left: 78, delay: 2.3, dur: 4.3, color: '#e06c92', rot: -50, w: 8, h: 12 },
      { left: 82, delay: 0.2, dur: 3.5, color: '#46b388', rot: 20, w: 10, h: 14 },
      { left: 86, delay: 1.35, dur: 3.9, color: '#4d9be6', rot: -25, w: 9, h: 13 },
      { left: 90, delay: 0.55, dur: 3.7, color: '#f4c430', rot: 65, w: 11, h: 15 },
      { left: 94, delay: 1.5, dur: 4.1, color: '#f7a05b', rot: -40, w: 9, h: 13 },
      { left: 97, delay: 0.8, dur: 3.6, color: '#8f7cc4', rot: 30, w: 8, h: 12 },
    ];

    return html`
      <div
        class="splash-backdrop"
        role="dialog"
        aria-modal="true"
        aria-label="Event Results"
        @click=${this.closeEndEventSplash}
      >
        <div class="splash-scrim" aria-hidden="true"></div>
        <div class="splash-confetti" aria-hidden="true">
          ${confettiPieces.map(
            (c) => html`
              <span
                class="confetti-piece"
                style="left: ${c.left}%; width: ${c.w}px; height: ${c.h}px; background: ${c.color}; animation-delay: ${c.delay}s; animation-duration: ${c.dur}s; --rot: ${c.rot}deg;"
              ></span>
            `
          )}
        </div>

        <button
          type="button"
          class="btn-x splash-close-btn"
          title="Close"
          aria-label="Close event results"
          @click=${this.closeEndEventSplash}
        >
          ×
        </button>

        <div class="event-splash" @click=${(e: Event) => e.stopPropagation()}>
          <div class="splash-head">
            <span class="splash-kicker">Event Complete</span>
            <h2>${this.appState.currentEvent.name}</h2>
            <p class="splash-sub">
              ${completedCount} ${completedCount === 1 ? 'set' : 'sets'} ·
              ${playedCount} ${playedCount === 1 ? 'player' : 'players'}
            </p>
          </div>

          ${awards.podium.length === 0
            ? html`
                <p class="splash-sub" style="margin: 1.5rem 0;">
                  No completed sets recorded for this event yet.
                </p>
              `
            : html`
                <div class="podium-list">
                  ${awards.podium.map((entry, idx) => {
                    const medal = medals[idx];
                    const p = entry.player;
                    const eloStr = entry.eloGain >= 0 ? `+${entry.eloGain}` : `${entry.eloGain}`;
                    return html`
                      <div class="podium-entry podium-entry-${medal}">
                        <div class="podium-cup cup-shine-${medal}">
                          ${this.renderTrophyCupIcon(medal, idx === 0 ? 78 : idx === 1 ? 58 : 50)}
                        </div>
                        <div class="podium-entry-info">
                          <span class="podium-place mono">${placeLabels[idx]}</span>
                          <div class="podium-entry-name">
                            ${this.renderPlayerAvatar(p, idx === 0 ? 34 : 26)}
                            <strong>${p.name}</strong>
                          </div>
                          <div class="podium-stats mono">
                            <span>${p.wins}-${p.losses}</span>
                            <span class=${entry.eloGain >= 0 ? 'delta-pos' : 'delta-neg'}>
                              ${eloStr} Elo
                            </span>
                          </div>
                        </div>
                      </div>
                    `;
                  })}
                </div>

                <div class="awards-list">
                  ${awardItems.map(
                    (item) => html`
                      <div class="award-line">
                        <span class="award-label" style="background: ${item.color};">
                          ${item.label}
                        </span>
                        <div class="award-winners">
                          ${item.players.map(
                            (p) => html`
                              <span class="award-winner-chip">
                                ${this.renderPlayerAvatar(p, 22)}
                                <strong>${p.name}</strong>
                              </span>
                            `
                          )}
                        </div>
                        <span class="mono award-stat" style="color: ${item.color};">
                          ${item.stat}
                        </span>
                      </div>
                    `
                  )}
                </div>
              `}

          <div class="splash-actions">
            <button
              type="button"
              class="btn btn-primary"
              @click=${() => {
                this.closeEndEventSplash();
                this.showNewEventForm = true;
                this.showLeaderboard = false;
              }}
            >
              Start New Event
            </button>
            <button
              type="button"
              class="btn btn-secondary"
              ?disabled=${awards.podium.length === 0}
              @click=${this.handleSnapshotSplash}
            >
              Save Snapshot
            </button>
            <button
              type="button"
              class="btn btn-secondary"
              ?disabled=${completedCount === 0}
              @click=${this.handleExportMatchesCsv}
            >
              Export Matches
            </button>
            <button
              type="button"
              class="btn btn-secondary"
              @click=${this.closeEndEventSplash}
            >
              Close
            </button>
          </div>
        </div>
      </div>
    `;
  }

  private renderNewEventPanel() {
    const defaultPlaceholder = `Club Night ${new Date().toLocaleDateString()}`;
    return html`
      <form class="banner-form" @submit=${this.handleStartNewEvent}>
        <strong>New Event:</strong>
        <input
          type="text"
          placeholder=${this.newEventInputFocused ? '' : defaultPlaceholder}
          .value=${this.newEventName}
          @focus=${() => (this.newEventInputFocused = true)}
          @blur=${() => (this.newEventInputFocused = false)}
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
        <span class="banner-note">
          Note: Starting a new event will wipe the current event's match history and tables (players
          and their ratings will carry over).
        </span>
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
    const stagedTableByPlayerId = new Map<string, number>();
    for (let i = 0; i < autoPicks.length; i++) {
      const pick = autoPicks[i];
      const tbl = openTables[i];
      if (tbl !== undefined) {
        stagedTableByPlayerId.set(pick.playerAId, tbl);
        stagedTableByPlayerId.set(pick.playerBId, tbl);
      }
    }
    const queuedOverdueCount = diag.overduePlayerIds.filter(
      (id) => !stagedTableByPlayerId.has(id)
    ).length;
    const queuedBlockedRematchCount = diag.blockedRematchPairs.filter(
      ([a, b]) => !stagedTableByPlayerId.has(a) && !stagedTableByPlayerId.has(b)
    ).length;

    const busyTableByPlayerId = new Map<string, number>();
    for (const m of this.activeMatches) {
      busyTableByPlayerId.set(m.playerAId, m.tableNumber);
      busyTableByPlayerId.set(m.playerBId, m.tableNumber);
    }

    const activeWaitingPlayers = this.appState.players
      .filter(
        (p) => p.active && !busyTableByPlayerId.has(p.id) && !stagedTableByPlayerId.has(p.id)
      )
      .map((p) => {
        const lastPlayedRef =
          p.lastPlayedClockMs !== undefined ? p.lastPlayedClockMs : p.lastPlayedAt;
        const joinedRef = p.joinedClockMs !== undefined ? p.joinedClockMs : p.joinedAt;
        const refClock = lastPlayedRef ?? joinedRef;
        const waitSec = Math.max(0, (this.appState.scaledClockMs - refClock) / 1000);
        const cooldownRemSec =
          !p.cooldownSkipped &&
          lastPlayedRef !== null &&
          this.appState.constraints.cooldownSeconds > 0
            ? Math.max(0, this.appState.constraints.cooldownSeconds - waitSec)
            : 0;
        const isOverdue =
          cooldownRemSec === 0 &&
          diag.effectiveMaxWaitSeconds > 0 &&
          waitSec >= diag.effectiveMaxWaitSeconds;
        return { player: p, waitSec, cooldownRemSec, isOverdue };
      })
      .sort((a, b) => b.waitSec - a.waitSec || b.player.rating - a.player.rating);

    const absentPlayers = this.appState.players
      .filter((p) => !p.active && !busyTableByPlayerId.has(p.id))
      .sort((a, b) => b.rating - a.rating);

    const inGamePlayers = this.appState.players
      .filter((p) => busyTableByPlayerId.has(p.id) || stagedTableByPlayerId.has(p.id))
      .map((p) => {
        const liveTable = busyTableByPlayerId.get(p.id);
        const isLive = liveTable !== undefined;
        const tableNumber = liveTable ?? stagedTableByPlayerId.get(p.id)!;
        return { player: p, tableNumber, isLive };
      })
      .sort(
        (a, b) =>
          a.tableNumber - b.tableNumber ||
          Number(b.isLive) - Number(a.isLive) ||
          b.player.rating - a.player.rating
      );

    const tableNumbers = this.eventTables;
    const lastCompleted = store.getLastCompletedEventMatch(this.appState);
    const lastA = lastCompleted ? this.getPlayer(lastCompleted.playerAId) : undefined;
    const lastB = lastCompleted ? this.getPlayer(lastCompleted.playerBId) : undefined;

    return html`
      <section class="section">
        <div class="section-header">
          <div>
            <h2>${this.appState.currentEvent.name}</h2>
            <p class="muted">
              Event clock:
              <strong class="mono">
                ${this.currentEventMatches.length === 0
                  ? 'Not started'
                  : formatWait(this.appState.scaledClockMs / 1000)}
              </strong>
            </p>
          </div>
          <div class="row-actions">
            ${lastCompleted
              ? html`
                  <button
                    class="btn btn-with-icon ${this.confirmingActionKey === `tables:${lastCompleted.id}`
                      ? 'btn-danger'
                      : 'btn-secondary'} btn-sm"
                    title="Undo last completed set and revert Elo"
                    @click=${() => this.handleUndoClick(lastCompleted.id, `tables:${lastCompleted.id}`)}
                  >
                    ${this.renderUndoIcon(15)}
                    <span>
                      ${this.confirmingActionKey === `tables:${lastCompleted.id}`
                        ? 'Confirm Undo?'
                        : 'Undo Last'}
                      (${lastA?.name ?? lastCompleted.playerAId}
                      ${lastCompleted.scoreA}-${lastCompleted.scoreB}
                      ${lastB?.name ?? lastCompleted.playerBId})
                    </span>
                  </button>
                `
              : nothing}
            ${lastCompleted
              ? html`
                  <button
                    type="button"
                    class="btn btn-purple btn-sm"
                    title="End this event and view top 3 podium & awards"
                    @click=${this.openEndEventSplash}
                  >
                    End Event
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
            <span class="add-table-label">Add Table</span>
          </button>
        </div>
      </section>

      <section class="section two-col">
        <div>
          <div class="section-header">
            <h3>Matchmaking Queue</h3>
            <span class="muted">${queuedMatches.length} up next</span>
          </div>
          <div class="pill-row" style="margin-bottom: 0.75rem;">
            ${diag.cooldownPlayerIds.length > 0
              ? html`<span class="pill pill-warn">
                  ${diag.cooldownPlayerIds.length}
                  ${diag.cooldownPlayerIds.length === 1 ? 'player' : 'players'} on cooldown
                </span>`
              : nothing}
            ${queuedOverdueCount > 0
              ? html`<span class="pill pill-danger">
                  ${queuedOverdueCount}
                  ${queuedOverdueCount === 1 ? 'player' : 'players'} overdue
                  (&ge; ${formatWait(diag.effectiveMaxWaitSeconds)})
                </span>`
              : nothing}
            ${queuedBlockedRematchCount > 0
              ? html`<span class="pill">
                  ${queuedBlockedRematchCount}
                  ${queuedBlockedRematchCount === 1 ? 'pair' : 'pairs'} blocked as rematch
                </span>`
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

          <hr class="divider" />
          <div class="section-header" style="margin-bottom: 0.45rem;">
            <strong class="small">Waiting Players</strong>
            <span class="muted small">${activeWaitingPlayers.length} waiting</span>
          </div>
          ${activeWaitingPlayers.length === 0
            ? html`<p class="empty">No players waiting.</p>`
            : html`
                <div class="waiting-list">
                  ${repeat(
                    activeWaitingPlayers,
                    ({ player }) => player.id,
                    ({ player, waitSec, cooldownRemSec, isOverdue }, idx) => html`
                      <div class="waiting-row">
                        <div class="waiting-player">
                          <span class="mono muted small">#${idx + 1}</span>
                          ${this.renderPlayerAvatar(player, 22)}
                          <strong>${player.name}</strong>
                          <span
                            class="mono elo-val small"
                            style="color: ${getEloColor(player.rating)}"
                          >
                            (${player.rating})
                          </span>
                        </div>
                        <div class="waiting-actions">
                          ${cooldownRemSec > 0
                            ? html`
                                <span class="pill pill-warn mono">
                                  Cooldown ${formatWait(cooldownRemSec)}
                                </span>
                                <button
                                  type="button"
                                  class="btn btn-secondary btn-xs"
                                  title="Mark ${player.name} ready now (skip cooldown)"
                                  @click=${() => this.skipPlayerCooldown(player.id)}
                                >
                                  Ready
                                </button>
                              `
                            : html`
                                <span class="pill ${isOverdue ? 'pill-danger' : 'pill-yellow'} mono">
                                  ${isOverdue ? 'Overdue ' : ''}${formatWait(waitSec)}
                                </span>
                              `}
                          <button
                            type="button"
                            class="btn-x"
                            title="Mark ${player.name} absent"
                            aria-label="Mark ${player.name} absent"
                            @click=${() => this.togglePlayerActive(player.id, 'waiting_list')}
                          >
                            ${this.renderAbsentPersonIcon()}
                          </button>
                        </div>
                      </div>
                    `
                  )}
                </div>
              `}

          ${inGamePlayers.length > 0 || absentPlayers.length > 0
            ? html`
                <hr class="divider" />
                <div class="section-header" style="margin-bottom: 0.45rem;">
                  <strong class="small">At Tables &amp; Absent</strong>
                  <span class="muted small">
                    ${inGamePlayers.length > 0 ? `${inGamePlayers.length} at tables` : ''}${inGamePlayers.length >
                      0 && absentPlayers.length > 0
                      ? ' · '
                      : ''}${absentPlayers.length > 0 ? `${absentPlayers.length} absent` : ''}
                  </span>
                </div>
                <div class="waiting-list">
                  ${repeat(
                    inGamePlayers,
                    ({ player }) => player.id,
                    ({ player, tableNumber, isLive }) => {
                      const absentKey = `ingame-absent:${tableNumber}:${player.id}`;
                      return html`
                        <div class="waiting-row">
                          <div class="waiting-player">
                            ${this.renderPlayerAvatar(player, 22)}
                            <strong>${player.name}</strong>
                            <span
                              class="mono elo-val small"
                              style="color: ${getEloColor(player.rating)}"
                            >
                              (${player.rating})
                            </span>
                          </div>
                          <div class="waiting-actions">
                            ${isLive
                              ? html`
                                  <span class="badge badge-live badge-live-with-dot mono">
                                    <span class="live-dot" aria-hidden="true"></span>
                                    Table ${tableNumber}
                                  </span>
                                `
                              : html`
                                  <span class="badge mono">Table ${tableNumber}</span>
                                  <button
                                    type="button"
                                    class="btn-x ${this.confirmingActionKey === absentKey
                                      ? 'btn-x-danger'
                                      : ''}"
                                    title=${this.confirmingActionKey === absentKey
                                      ? `Click again to mark ${player.name} absent`
                                      : `Mark ${player.name} absent`}
                                    aria-label="Mark ${player.name} absent"
                                    @click=${() => this.handleMarkAbsentClick(player.id, absentKey)}
                                  >
                                    ${this.renderAbsentPersonIcon()}
                                  </button>
                                `}
                          </div>
                        </div>
                      `;
                    }
                  )}
                  ${repeat(
                    absentPlayers,
                    (player) => player.id,
                    (player) => html`
                      <div class="waiting-row is-absent">
                        <div class="waiting-player">
                          ${this.renderPlayerAvatar(player, 22)}
                          <strong>${player.name}</strong>
                          <span
                            class="mono elo-val small"
                            style="color: ${getEloColor(player.rating)}"
                          >
                            (${player.rating})
                          </span>
                        </div>
                        <div class="waiting-actions">
                          <span class="badge badge-muted">Absent</span>
                          <button
                            type="button"
                            class="btn-x btn-x-present"
                            title="Mark ${player.name} present"
                            aria-label="Mark ${player.name} present"
                            @click=${() => this.togglePlayerActive(player.id, 'at_tables_list')}
                          >
                            ${this.renderPresentPersonIcon()}
                          </button>
                        </div>
                      </div>
                    `
                  )}
                </div>
              `
            : nothing}
        </div>

        <div
          class="card collapsible-card ${this.isConstraintsOpen ? '' : 'is-collapsed'}"
          @click=${!this.isConstraintsOpen ? () => (this.showConstraints = true) : nothing}
        >
          <div class="section-header" style=${this.isConstraintsOpen ? '' : 'margin-bottom: 0;'}>
            <button
              type="button"
              class="collapse-heading"
              aria-expanded=${String(this.isConstraintsOpen)}
              @click=${(e: Event) => {
                e.stopPropagation();
                this.showConstraints = !this.isConstraintsOpen;
              }}
            >
              <h3>Matchmaking Constraints</h3>
              <span class="muted small">${this.isConstraintsOpen ? '▾' : '▸'}</span>
            </button>
            ${this.isConstraintsOpen
              ? html`
                  <button
                    class="btn btn-ghost btn-sm"
                    @click=${(e: Event) => {
                      e.stopPropagation();
                      this.commitState({
                        ...this.appState,
                        weights: { ...DEFAULT_WEIGHTS },
                        constraints: { ...DEFAULT_CONSTRAINTS },
                      });
                    }}
                  >
                    Reset All
                  </button>
                `
              : nothing}
          </div>

          ${this.isConstraintsOpen
            ? html`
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
              <div class="inline-control cooldown-control">
                <button
                  type="button"
                  class="btn btn-secondary btn-step"
                  aria-label="Decrease cooldown by 30 seconds"
                  ?disabled=${this.appState.constraints.cooldownSeconds <= 0}
                  @click=${() =>
                    this.updateConstraints({
                      cooldownSeconds: Math.max(0, this.appState.constraints.cooldownSeconds - 30),
                    })}
                >
                  −
                </button>
                <input
                  type="range"
                  min="0"
                  max="600"
                  step="30"
                  class="cooldown-range"
                  .value=${String(this.appState.constraints.cooldownSeconds)}
                  @input=${(e: Event) =>
                    this.updateConstraints({
                      cooldownSeconds: Number((e.target as HTMLInputElement).value),
                    })}
                />
                <button
                  type="button"
                  class="btn btn-secondary btn-step"
                  aria-label="Increase cooldown by 30 seconds"
                  ?disabled=${this.appState.constraints.cooldownSeconds >= 600}
                  @click=${() =>
                    this.updateConstraints({
                      cooldownSeconds: Math.min(600, this.appState.constraints.cooldownSeconds + 30),
                    })}
                >
                  +
                </button>
              </div>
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
          `
            : nothing}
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
      <form
        class="card table-card live"
        @submit=${(e: Event) => {
          e.preventDefault();
          this.completeMatch(match.id);
        }}
      >
        <span class="badge badge-live table-corner-badge">Table ${match.tableNumber} • Live</span>
        <div class="table-card-head">
          <span class="mono muted">${formatWait(elapsedSec)}</span>
        </div>

        <div class="score-entry">
          <div class="player-score-row">
            <div class="player-info">
              ${this.renderPlayerAvatar(pA, 24)}
              <strong>${pA?.name ?? 'Unknown'}</strong>
              <span
                class="mono elo-val"
                style="color: ${getEloColor(pA?.rating ?? DEFAULT_RATING)}"
              >
                (${pA?.rating ?? DEFAULT_RATING})
              </span>
            </div>
            <input
              type="number"
              inputmode="numeric"
              min="0"
              max="99"
              class="score-input"
              .value=${draft.a}
              @input=${(e: Event) =>
                this.setDraftScore(match.id, 'a', (e.target as HTMLInputElement).value)}
            />
          </div>

          <div class="player-score-row">
            <div class="player-info">
              ${this.renderPlayerAvatar(pB, 24)}
              <strong>${pB?.name ?? 'Unknown'}</strong>
              <span
                class="mono elo-val"
                style="color: ${getEloColor(pB?.rating ?? DEFAULT_RATING)}"
              >
                (${pB?.rating ?? DEFAULT_RATING})
              </span>
            </div>
            <input
              type="number"
              inputmode="numeric"
              min="0"
              max="99"
              class="score-input"
              .value=${draft.b}
              @input=${(e: Event) =>
                this.setDraftScore(match.id, 'b', (e.target as HTMLInputElement).value)}
            />
          </div>
        </div>

        ${err ? html`<p class="error-text">${err}</p>` : nothing}

        <div class="table-card-foot table-card-foot-live">
          <button type="submit" class="btn btn-primary">Record Set</button>
          <button
            type="button"
            class="btn ${this.confirmingActionKey === `cancel-match:${match.id}`
              ? 'btn-danger'
              : 'btn-ghost'} btn-sm"
            @click=${() => this.handleCancelMatchClick(match.id)}
          >
            ${this.confirmingActionKey === `cancel-match:${match.id}` ? 'Confirm?' : 'Cancel'}
          </button>
        </div>
      </form>
    `;
  }

  private renderAbsentPersonIcon() {
    return html`
      <svg
        width="17"
        height="17"
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
      >
        <circle
          cx="9.5"
          cy="7.5"
          r="3.6"
          stroke="currentColor"
          stroke-width="2"
        />
        <path
          d="M3 19.5c.6-3.4 3.1-5.5 6.5-5.5s5.9 2.1 6.5 5.5"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
        />
        <path
          d="M16.5 10.5h5"
          stroke="currentColor"
          stroke-width="2.2"
          stroke-linecap="round"
        />
      </svg>
    `;
  }

  private renderPresentPersonIcon() {
    return html`
      <svg
        width="17"
        height="17"
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
      >
        <circle
          cx="9.5"
          cy="7.5"
          r="3.6"
          stroke="currentColor"
          stroke-width="2"
        />
        <path
          d="M3 19.5c.6-3.4 3.1-5.5 6.5-5.5s5.9 2.1 6.5 5.5"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
        />
        <path
          d="M19 8v5M16.5 10.5h5"
          stroke="currentColor"
          stroke-width="2.2"
          stroke-linecap="round"
        />
      </svg>
    `;
  }

  private renderOpenTableCard(tableNumber: number, recommended?: MatchSuggestion) {
    const removeBtn = html`
      <button
        type="button"
        class="btn-x panel-close-x ${this.confirmingActionKey === `remove-table:${tableNumber}`
          ? 'btn-x-danger'
          : ''}"
        title=${this.confirmingActionKey === `remove-table:${tableNumber}`
          ? `Click again to remove Table ${tableNumber}`
          : `Remove Table ${tableNumber}`}
        aria-label="Remove Table ${tableNumber}"
        @click=${() => this.handleRemoveTableClick(tableNumber)}
      >
        ×
      </button>
    `;

    if (!recommended) {
      return html`
        <div class="card table-card open">
          <span class="badge table-corner-badge">Table ${tableNumber}</span>
          ${removeBtn}
          <div class="table-card-head"></div>
          <p class="empty">Waiting for available players...</p>
        </div>
      `;
    }

    const pA = this.getPlayer(recommended.playerAId);
    const pB = this.getPlayer(recommended.playerBId);
    const absentAKey = `absent-one:${tableNumber}:${recommended.playerAId}`;
    const absentBKey = `absent-one:${tableNumber}:${recommended.playerBId}`;
    const absentBothKey = `absent-both:${tableNumber}:${recommended.playerAId}:${recommended.playerBId}`;
    const deferKey = `defer:${tableNumber}:${recommended.playerAId}:${recommended.playerBId}`;

    return html`
      <div class="card table-card open">
        <span class="badge table-corner-badge">Table ${tableNumber}</span>
        ${removeBtn}
        <div class="table-card-head"></div>

        <div class="recommended-match">
          <div class="open-match-players">
            <div class="player-score-row open-player-row">
              <div class="player-info">
                ${this.renderPlayerAvatar(pA, 24)}
                <strong>${pA?.name}</strong>
                <span
                  class="mono elo-val"
                  style="color: ${getEloColor(pA?.rating ?? DEFAULT_RATING)}"
                >
                  (${pA?.rating})
                </span>
              </div>
              <button
                type="button"
                class="btn-x ${this.confirmingActionKey === absentAKey ? 'btn-x-danger' : ''}"
                title=${this.confirmingActionKey === absentAKey
                  ? `Click again to mark ${pA?.name ?? 'Player A'} absent`
                  : `Mark ${pA?.name ?? 'Player A'} absent & skip`}
                aria-label="Mark ${pA?.name ?? 'Player A'} absent"
                @click=${() => this.handleMarkAbsentClick(recommended.playerAId, absentAKey)}
              >
                ${this.renderAbsentPersonIcon()}
              </button>
            </div>
            <div class="player-score-row open-player-row">
              <div class="player-info">
                ${this.renderPlayerAvatar(pB, 24)}
                <strong>${pB?.name}</strong>
                <span
                  class="mono elo-val"
                  style="color: ${getEloColor(pB?.rating ?? DEFAULT_RATING)}"
                >
                  (${pB?.rating})
                </span>
              </div>
              <button
                type="button"
                class="btn-x ${this.confirmingActionKey === absentBKey ? 'btn-x-danger' : ''}"
                title=${this.confirmingActionKey === absentBKey
                  ? `Click again to mark ${pB?.name ?? 'Player B'} absent`
                  : `Mark ${pB?.name ?? 'Player B'} absent & skip`}
                aria-label="Mark ${pB?.name ?? 'Player B'} absent"
                @click=${() => this.handleMarkAbsentClick(recommended.playerBId, absentBKey)}
              >
                ${this.renderAbsentPersonIcon()}
              </button>
            </div>
          </div>
          <div class="pill-row table-badges-row">
            <span class="pill pill-lavender mono">
              Fit ${Math.round(recommended.totalScore * 100)}%
            </span>
            ${recommended.lastPairScore
              ? html`
                  <span class="pill pill-mint mono">Last: ${recommended.lastPairScore}</span>
                `
              : nothing}
          </div>
        </div>

        <div class="table-card-foot table-card-foot-open">
          <button
            type="button"
            class="btn btn-start"
            @click=${() =>
              this.startMatch(recommended.playerAId, recommended.playerBId, tableNumber)}
          >
            <span class="start-play-icon" aria-hidden="true">▶</span>
            <span>Start</span>
          </button>
          <button
            type="button"
            class="btn ${this.confirmingActionKey === absentBothKey
              ? 'btn-danger'
              : 'btn-secondary'} btn-sm btn-stacked"
            title="Mark both players absent"
            @click=${() =>
              this.handleMarkBothAbsentClick(
                recommended.playerAId,
                recommended.playerBId,
                absentBothKey
              )}
          >
            ${this.confirmingActionKey === absentBothKey
              ? html`<span>Confirm?</span>`
              : html`<span>Both</span><span>Absent</span>`}
          </button>
          <button
            type="button"
            class="btn ${this.confirmingActionKey === deferKey
              ? 'btn-danger'
              : 'btn-ghost'} btn-sm"
            @click=${() =>
              this.handleDeferClick(recommended.playerAId, recommended.playerBId, deferKey)}
          >
            ${this.confirmingActionKey === deferKey ? 'Confirm?' : 'Skip'}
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
            ${this.renderPlayerAvatar(pA, 20)}
            <strong>${pA?.name}</strong>
            <span class="mono elo-val" style="color: ${getEloColor(pA?.rating ?? DEFAULT_RATING)}">
              (${pA?.rating})
            </span>
            <span class="vs">vs</span>
            ${this.renderPlayerAvatar(pB, 20)}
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

    const playersList = this.appState.players;
    const toggleable = playersList.filter((p) => !busyTableByPlayerId.has(p.id));
    const allActive = toggleable.length > 0 && toggleable.every((p) => p.active);
    const someActive = toggleable.some((p) => p.active) && !allActive;
    const currentIds = new Set(this.appState.players.map((p) => p.id));
    const csvIds = new Set(
      this.csvImportEntries.map((e) => e.id?.trim()).filter((id): id is string => Boolean(id))
    );
    const csvPlayersToDelete =
      this.csvDeleteMissing && this.csvImportEntries.length > 0
        ? this.appState.players.filter(
            (p) => !csvIds.has(p.id) && !busyTableByPlayerId.has(p.id)
          )
        : [];
    const newIdMatchesExisting =
      this.newPlayerIdTouched && currentIds.has(this.newPlayerId.trim());

    return html`
      <section class="section">
        <div class="table-wrap">
          <div class="section-header">
            <h3>Standings & Player Pool</h3>
            <div class="row-actions">
              ${playersList.length > 0
                ? html`
                    <label class="checkbox-row small mobile-only">
                      <input
                        type="checkbox"
                        aria-label="Toggle all players active"
                        .checked=${allActive}
                        .indeterminate=${someActive}
                        ?disabled=${toggleable.length === 0}
                        @change=${() => this.toggleAllPlayersActive(!allActive)}
                      />
                      <span>All Active</span>
                    </label>
                    <button
                      type="button"
                      class="btn btn-ghost btn-sm"
                      title="Sort player list by Elo descending"
                      @click=${this.sortPlayersByElo}
                    >
                      Sort by Elo
                    </button>
                  `
                : nothing}
              <button
                class="btn btn-secondary btn-sm"
                title="Export current players as CSV"
                ?disabled=${playersList.length === 0}
                @click=${this.handleExportPlayersCsv}
              >
                Export CSV
              </button>
            </div>
          </div>
          <table class="responsive-table players-table">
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
              ${playersList.map((p, idx) => {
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
                  !p.cooldownSkipped &&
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
                const isEditing = this.editingPlayerId === p.id && !isPlaying;
                const isDragging = this.draggingPlayerId === p.id;
                const isDragOver =
                  this.dragOverPlayerId === p.id && this.draggingPlayerId !== p.id;
                return html`
                  <tr
                    data-player-id=${p.id}
                    class="${p.active ? '' : 'row-muted'} ${isDragging ? 'is-dragging' : ''} ${isDragOver
                      ? 'drag-over'
                      : ''}"
                  >
                    <td class="mono" data-label="Rank">
                      <span
                        class="drag-handle"
                        title="Drag to reorder"
                        aria-label="Drag to reorder ${p.name}"
                        @pointerdown=${(e: PointerEvent) => this.handlePlayerPointerDown(e, p.id)}
                      >⋮⋮</span>
                      ${idx + 1}
                    </td>
                    <td data-label="Active">
                      <label class="checkbox-hit">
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
                      </label>
                    </td>
                    <td data-label="Player">
                      ${(() => {
                        const resolved = getPlayerAvatar(p);
                        return html`
                          <div class="player-cell-wrap">
                            <button
                              type="button"
                              class="avatar-btn"
                              title="Change icon & color for ${p.name}"
                              aria-label="Change icon for ${p.name}"
                              @click=${(e: Event) => this.openAvatarPicker(p.id, e)}
                            >
                              ${this.renderAvatarBadge(resolved.icon.id, resolved.color.id, 28)}
                            </button>
                            <div class="player-cell-text">
                              ${isEditing
                                ? html`
                                    <input
                                      type="text"
                                      class="inline-edit-input"
                                      aria-label="Edit player name"
                                      .value=${this.editPlayerName}
                                      @input=${(e: Event) =>
                                        (this.editPlayerName = (e.target as HTMLInputElement).value)}
                                      @keydown=${(e: KeyboardEvent) => {
                                        if (e.key === 'Enter') this.saveEditPlayer(p.id);
                                        if (e.key === 'Escape') this.cancelEditPlayer();
                                      }}
                                    />
                                  `
                                : html`
                                    <strong>${p.name}</strong>
                                    <div class="muted small mono">${p.id}</div>
                                  `}
                            </div>
                          </div>
                        `;
                      })()}
                    </td>
                    <td class="mono rating-col" data-label="Rating">
                      ${isEditing
                        ? html`
                            <input
                              type="number"
                              min="100"
                              max="3500"
                              class="inline-edit-rating"
                              aria-label="Edit player Elo"
                              .value=${this.editPlayerRating}
                              @input=${(e: Event) =>
                                (this.editPlayerRating = (e.target as HTMLInputElement).value)}
                              @keydown=${(e: KeyboardEvent) => {
                                if (e.key === 'Enter') this.saveEditPlayer(p.id);
                                if (e.key === 'Escape') this.cancelEditPlayer();
                              }}
                            />
                          `
                        : html`
                            <strong style="color: ${getEloColor(p.rating)}">
                              ${p.rating}
                            </strong>
                            ${this.confirmingActionKey === 'fold-elo' &&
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
                                    class=${net > 0
                                      ? 'delta-pos'
                                      : net < 0
                                        ? 'delta-neg'
                                        : 'muted'}
                                  >
                                    (${net >= 0 ? `+${net}` : net})
                                  </span>
                                `}
                          `}
                    </td>
                    <td class="mono" data-label="W - L">${p.wins} - ${p.losses}</td>
                    <td class="mono" data-label="Pts">
                      ${p.pointsFor}-${p.pointsAgainst}
                      <span class="muted">(${ptDiff >= 0 ? `+${ptDiff}` : ptDiff})</span>
                    </td>
                    <td data-label="Status">
                      ${isPlaying
                        ? html`<span class="badge badge-live mono">Table ${playingTable}</span>`
                        : p.active
                          ? cooldownRemSec > 0
                            ? html`<span class="badge pill-warn mono">Cooldown ${formatWait(cooldownRemSec)}</span>`
                            : html`<span class="badge mono">Waiting ${formatWait(waitSec)}</span>`
                          : html`<span class="badge badge-muted">Absent</span>`}
                    </td>
                    <td class="row-actions" data-label="Action">
                      ${isEditing
                        ? html`
                            <button
                              type="button"
                              class="btn btn-primary btn-sm"
                              @click=${() => this.saveEditPlayer(p.id)}
                            >
                              Save
                            </button>
                            <button
                              type="button"
                              class="btn btn-ghost btn-sm"
                              @click=${this.cancelEditPlayer}
                            >
                              Cancel
                            </button>
                          `
                        : html`
                            <button
                              type="button"
                              class="btn btn-ghost btn-sm"
                              ?disabled=${isPlaying}
                              @click=${() => this.startEditPlayer(p)}
                            >
                              Edit
                            </button>
                            <button
                              type="button"
                              class="btn ${this.confirmingActionKey === `remove-player:${p.id}`
                                ? 'btn-danger'
                                : 'btn-ghost'} btn-sm"
                              ?disabled=${isPlaying}
                              @click=${() => this.handleRemovePlayerClick(p.id)}
                            >
                              ${this.confirmingActionKey === `remove-player:${p.id}`
                                ? 'Confirm?'
                                : 'Remove'}
                            </button>
                          `}
                    </td>
                  </tr>
                `;
              })}
              <tr class="add-player-row">
                <td colspan="8" class="add-player-cell">
                  ${(() => {
                    const autoNext = pickDistinctAvatar(this.appState.players);
                    const nextIcon = this.newPlayerAvatarIcon ?? autoNext.avatarIcon;
                    const nextColor = this.newPlayerAvatarColor ?? autoNext.avatarColor;
                    return html`
                      <div class="add-player-bar">
                        <button
                          type="button"
                          class="avatar-btn"
                          title="Choose icon & color for new player"
                          aria-label="Choose icon for new player"
                          @click=${(e: Event) => this.openAvatarPicker('__new__', e)}
                        >
                          ${this.renderAvatarBadge(nextIcon, nextColor, 30)}
                        </button>
                        <input
                          type="text"
                          class="inline-edit-input"
                          placeholder="Add player name..."
                          aria-label="New player name"
                          .value=${this.newPlayerName}
                          @input=${(e: Event) =>
                            (this.newPlayerName = (e.target as HTMLInputElement).value)}
                          @keydown=${(e: KeyboardEvent) => {
                            if (e.key === 'Enter') this.handleAddPlayer(e);
                          }}
                        />
                        <input
                          type="text"
                          class="inline-edit-id mono"
                          placeholder="ID (auto)"
                          title="Player ID (defaults from name; matching an existing ID updates that player)"
                          aria-label="New player ID"
                          .value=${this.newPlayerIdTouched
                            ? this.newPlayerId
                            : this.suggestedNewPlayerId}
                          @input=${(e: Event) => {
                            const val = (e.target as HTMLInputElement).value;
                            this.newPlayerId = val;
                            this.newPlayerIdTouched = val.trim().length > 0;
                          }}
                          @keydown=${(e: KeyboardEvent) => {
                            if (e.key === 'Enter') this.handleAddPlayer(e);
                          }}
                        />
                        <input
                          type="number"
                          min="100"
                          max="3500"
                          class="inline-edit-rating"
                          placeholder="1500"
                          title="Starting Elo (default 1500)"
                          aria-label="New player Elo"
                          .value=${this.newPlayerRating}
                          @input=${(e: Event) =>
                            (this.newPlayerRating = (e.target as HTMLInputElement).value)}
                          @keydown=${(e: KeyboardEvent) => {
                            if (e.key === 'Enter') this.handleAddPlayer(e);
                          }}
                        />
                        <button
                          type="button"
                          class="btn btn-primary btn-sm"
                          ?disabled=${!this.newPlayerName.trim()}
                          @click=${this.handleAddPlayer}
                        >
                          ${newIdMatchesExisting ? 'Update' : '+ Add'}
                        </button>
                      </div>
                    `;
                  })()}
                  ${newIdMatchesExisting
                    ? html`
                        <span class="pill pill-yellow" style="margin-top: 0.35rem; display: inline-block;">
                          Overrides "${this.newPlayerId.trim()}"
                        </span>
                      `
                    : nothing}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section class="section">
        <div class="card">
          <div class="form-field" style="margin-bottom: 0;">
            <label>
              Fold Elo toward 1500 by
              <span class="mono">${this.eloCollapsePct}%</span>
            </label>
            <div class="inline-control fold-elo-control">
              <input
                type="range"
                min="0"
                max="100"
                step="5"
                class="fold-elo-range"
                .value=${String(this.eloCollapsePct)}
                @input=${(e: Event) =>
                  (this.eloCollapsePct = Number((e.target as HTMLInputElement).value))}
              />
              <input
                type="number"
                min="0"
                max="100"
                step="5"
                class="fold-elo-input"
                .value=${String(this.eloCollapsePct)}
                @input=${(e: Event) =>
                  (this.eloCollapsePct = Math.max(
                    0,
                    Math.min(100, Number((e.target as HTMLInputElement).value) || 0)
                  ))}
              />
              <button
                type="button"
                class="btn ${this.confirmingActionKey === 'fold-elo'
                  ? 'btn-danger'
                  : 'btn-secondary'} fold-elo-btn"
                ?disabled=${this.appState.players.length === 0 || this.eloCollapsePct === 0}
                @click=${this.handleFoldEloClick}
              >
                ${this.confirmingActionKey === 'fold-elo' ? 'Confirm?' : 'Fold'}
              </button>
            </div>
          </div>
        </div>
      </section>

      <section class="section">
        <div
          class="card collapsible-card ${this.isCsvImportOpen ? '' : 'is-collapsed'}"
          @click=${!this.isCsvImportOpen ? () => (this.showCsvImport = true) : nothing}
        >
          <div class="section-header" style=${this.isCsvImportOpen ? '' : 'margin-bottom: 0;'}>
            <button
              type="button"
              class="collapse-heading"
              aria-expanded=${String(this.isCsvImportOpen)}
              @click=${(e: Event) => {
                e.stopPropagation();
                this.showCsvImport = !this.isCsvImportOpen;
              }}
            >
              <h3>Import Players from CSV</h3>
              <span class="muted small">${this.isCsvImportOpen ? '▾' : '▸'}</span>
            </button>
            ${this.isCsvImportOpen
              ? html`
                  <label
                    class="btn btn-secondary btn-sm file-btn"
                    @click=${(e: Event) => e.stopPropagation()}
                  >
                    Upload CSV
                    <input
                      type="file"
                      accept=".csv,text/csv,text/plain"
                      hidden
                      @change=${this.handleCsvImportFile}
                    />
                  </label>
                `
              : nothing}
          </div>
          ${this.isCsvImportOpen
            ? html`
                <textarea
                  class="csv-textarea"
                  rows="3"
                  placeholder="Name, ID, Elo&#10;Alex Chen, alex-chen-1, 1580&#10;Maya Patel, maya-patel-1, 1565"
                  .value=${this.csvImportText}
                  @input=${(e: Event) =>
                    this.handleCsvImportInput((e.target as HTMLTextAreaElement).value)}
                ></textarea>
                ${this.csvImportEntries.length > 0
                  ? html`
                      <div class="pill-row" style="margin-top: 0.45rem;">
                        ${this.csvImportEntries.slice(0, 8).map((entry) => {
                          const willOverride = Boolean(entry.id && currentIds.has(entry.id));
                          return html`
                            <span
                              class="pill ${willOverride ? 'pill-yellow' : 'pill-mint'}"
                              title=${willOverride
                                ? `ID "${entry.id}" already exists — will override current player`
                                : entry.id
                                  ? `ID: ${entry.id}`
                                  : 'New player'}
                            >
                              ${entry.name} (${entry.rating})${willOverride ? ' • overrides' : ''}
                            </span>
                          `;
                        })}
                        ${this.csvImportEntries.length > 8
                          ? html`<span class="pill">+${this.csvImportEntries.length - 8} more</span>`
                          : nothing}
                        ${csvPlayersToDelete.slice(0, 8).map(
                          (p) => html`
                            <span
                              class="pill pill-danger"
                              title="Not in CSV — will be deleted"
                            >
                              ${p.name} (${p.rating}) • delete
                            </span>
                          `
                        )}
                        ${csvPlayersToDelete.length > 8
                          ? html`<span class="pill pill-danger">
                              +${csvPlayersToDelete.length - 8} more to delete
                            </span>`
                          : nothing}
                      </div>
                    `
                  : nothing}
                <div class="row-actions" style="margin-top: 0.55rem; justify-content: space-between;">
                  <label class="checkbox-row small">
                    <input
                      type="checkbox"
                      .checked=${this.csvDeleteMissing}
                      @change=${(e: Event) =>
                        (this.csvDeleteMissing = (e.target as HTMLInputElement).checked)}
                    />
                    <span>Delete players not in CSV</span>
                  </label>
                  <button
                    type="button"
                    class="btn ${csvPlayersToDelete.length > 0 ? 'btn-danger' : 'btn-primary'} btn-sm"
                    ?disabled=${this.csvImportEntries.length === 0}
                    @click=${this.addCsvPlayersToCurrentEvent}
                  >
                    Import ${this.csvImportEntries.length} CSV Players${csvPlayersToDelete.length > 0
                      ? ` (Delete ${csvPlayersToDelete.length})`
                      : ''}
                  </button>
                </div>
              `
            : nothing}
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
        <div class="table-wrap">
          <div class="section-header">
            <h3>Completed 11-Point Sets</h3>
            <div class="row-actions">
              ${lastCompleted
                ? html`
                    <button
                      class="btn btn-with-icon ${this.confirmingActionKey === `history-last:${lastCompleted.id}`
                        ? 'btn-danger'
                        : 'btn-secondary'} btn-sm"
                      title="Undo most recent completed set in this event"
                      @click=${() =>
                        this.handleUndoClick(lastCompleted.id, `history-last:${lastCompleted.id}`)}
                    >
                      ${this.renderUndoIcon(15)}
                      <span>
                        ${this.confirmingActionKey === `history-last:${lastCompleted.id}`
                          ? 'Confirm Undo?'
                          : 'Undo Last Match'}
                      </span>
                    </button>
                  `
                : nothing}
              <button
                class="btn btn-secondary btn-sm"
                title="Export all completed matches as CSV"
                ?disabled=${completed.length === 0}
                @click=${this.handleExportMatchesCsv}
              >
                Export CSV
              </button>
            </div>
          </div>
          ${completed.length === 0
            ? html`<p class="empty">No completed sets recorded yet.</p>`
            : html`
                <table class="responsive-table history-table">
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
                          <td class="mono muted" data-label="Time">
                            ${new Date(m.completedAt ?? m.startedAt).toLocaleTimeString([], {
                              hour: '2-digit',
                              minute: '2-digit',
                            })}
                          </td>
                          <td class="mono" data-label="Table">T${m.tableNumber}</td>
                          <td data-label="Matchup">
                            <span class="history-matchup">
                              ${this.renderPlayerAvatar(pA, 20)}
                              <span class=${aWon ? 'winner' : ''}>${pA?.name ?? m.playerAId}</span>
                              <span class="vs">vs</span>
                              ${this.renderPlayerAvatar(pB, 20)}
                              <span class=${!aWon ? 'winner' : ''}>${pB?.name ?? m.playerBId}</span>
                            </span>
                          </td>
                          <td class="mono" data-label="Score">
                            <strong>${m.scoreA} - ${m.scoreB}</strong>
                          </td>
                          <td class="mono muted" data-label="Mult">${m.scoreMultiplier.toFixed(2)}x</td>
                          <td class="mono" data-label="Elo">
                            <span class=${m.ratingDeltaA >= 0 ? 'delta-pos' : 'delta-neg'}>
                              ${m.ratingDeltaA >= 0 ? `+${m.ratingDeltaA}` : m.ratingDeltaA}
                            </span>
                            /
                            <span class=${m.ratingDeltaB >= 0 ? 'delta-pos' : 'delta-neg'}>
                              ${m.ratingDeltaB >= 0 ? `+${m.ratingDeltaB}` : m.ratingDeltaB}
                            </span>
                          </td>
                          <td data-label="Action">
                            ${canUndo
                              ? html`
                                  <button
                                    class="btn btn-with-icon ${this.confirmingActionKey === `history-row:${m.id}`
                                      ? 'btn-danger'
                                      : 'btn-ghost'} btn-sm"
                                    title="Undo this match and recalculate Elo"
                                    @click=${() => this.handleUndoClick(m.id, `history-row:${m.id}`)}
                                  >
                                    ${this.renderUndoIcon(14)}
                                    <span>
                                      ${this.confirmingActionKey === `history-row:${m.id}`
                                        ? 'Confirm?'
                                        : 'Undo'}
                                    </span>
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
    /* --- Mobile-First Base Styles (< 768px) --- */
    *,
    *::before,
    *::after {
      box-sizing: border-box;
    }

    :host {
      display: block;
      width: 100%;
      max-width: 100%;
      min-height: 100svh;
      overflow-x: hidden;
      color: var(--text);
      background: var(--bg);
    }

    .shell {
      width: 100%;
      max-width: 100%;
      padding: 0 0 calc(5.2rem + env(safe-area-inset-bottom));
    }

    .shell.splash-bg-locked {
      position: fixed;
      left: 0;
      right: 0;
      z-index: 1;
      pointer-events: none;
    }

    .content {
      padding: 0 0.5rem;
    }

    .topbar {
      position: relative;
      overflow: visible;
      width: 100%;
      margin: 0 0 1.4rem;
      background: var(--header-bg);
      color: var(--header-text);
      border-bottom: 1px solid var(--border);
    }

    .topbar-inner {
      position: relative;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.5rem;
      width: 100%;
      padding: 0.6rem 0.5rem;
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 0.45rem;
      min-width: 0;
      max-width: calc(50% - 42px);
    }

    .brand > div {
      display: flex;
      flex-direction: column;
      justify-content: center;
      min-width: 0;
    }

    .topbar-actions {
      flex-shrink: 0;
    }

    .logo-wrap {
      position: relative;
      display: inline-flex;
      align-items: center;
      flex-shrink: 0;
      cursor: pointer;
    }

    .logo {
      width: 44px;
      height: 44px;
      object-fit: contain;
      flex-shrink: 0;
      transition: transform 0.16s ease;
    }

    .logo-wrap:hover .logo,
    .logo-wrap.speaking .logo {
      transform: translateX(2px) rotate(-4deg) scale(1.06);
    }

    .robin-speech {
      position: absolute;
      top: calc(100% + 7px);
      left: 2px;
      z-index: 45;
      padding: 0.28rem 0.65rem;
      border-radius: 999px;
      background: #ffffff;
      color: var(--header-text);
      border: 1.5px solid var(--accent);
      font-size: 0.78rem;
      font-weight: 700;
      white-space: nowrap;
      box-shadow: 0 4px 12px rgba(43, 52, 64, 0.14);
      pointer-events: none;
      opacity: 0;
      transform: translateY(-4px) scale(0.92);
      transform-origin: 18px top;
      transition: opacity 0.16s ease, transform 0.18s ease;
    }

    .robin-speech::before {
      content: '';
      position: absolute;
      top: -6px;
      left: 16px;
      width: 9px;
      height: 9px;
      background: #ffffff;
      border-top: 1.5px solid var(--accent);
      border-left: 1.5px solid var(--accent);
      transform: rotate(45deg);
    }

    .logo-wrap:hover .robin-speech,
    .logo-wrap.speaking .robin-speech {
      opacity: 1;
      transform: translateY(0) scale(1);
    }

    h1 {
      margin: 0;
      font-size: 1.05rem;
      font-weight: 700;
      letter-spacing: 0.01em;
      line-height: 1.12;
      white-space: normal;
      color: var(--header-text);
    }

    h2 {
      margin: 0;
      font-size: 1.02rem;
      font-weight: 700;
      color: var(--navy);
    }

    h3 {
      margin: 0 0 0.65rem;
      font-size: 0.95rem;
      font-weight: 700;
      color: var(--navy);
    }

    .collapse-heading {
      display: inline-flex;
      align-items: center;
      gap: 0.4rem;
      flex: 1;
      padding: 0;
      border: none;
      background: transparent;
      cursor: pointer;
      color: var(--navy);
      text-align: left;
    }

    .collapse-heading h3 {
      margin: 0;
    }

    .collapsible-card.is-collapsed {
      cursor: pointer;
      transition: background 0.15s ease, border-color 0.15s ease;
    }

    .collapsible-card.is-collapsed:hover {
      background: var(--bg-elevated);
      border-color: var(--border-strong);
    }

    .subtitle {
      display: none;
      font-size: 0.88rem;
      line-height: 1.25;
      color: var(--text-muted);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .topbar-actions,
    .row-actions {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.4rem;
    }

    .topbar .btn-secondary {
      background: rgba(255, 255, 255, 0.85);
      color: var(--header-text);
      border-color: rgba(255, 255, 255, 0.95);
    }

    .topbar .btn-secondary:hover:not(:disabled) {
      background: #ffffff;
    }

    .topbar .btn-new-event {
      gap: 0.45rem;
      padding: 0.4rem 0.9rem 0.4rem 0.65rem;
      border-radius: 999px;
      background: #f4e0be;
      color: #5f3b16;
      border: 1.5px solid #b9844b;
      border-bottom: 3px solid #9d6b35;
      font-weight: 700;
      transition: background 0.15s ease, transform 0.1s ease;
    }

    .topbar .btn-new-event .new-event-icon {
      flex-shrink: 0;
      display: block;
      transition: transform 0.18s ease;
    }

    .topbar .btn-new-event:hover:not(:disabled) {
      background: #ecd1a4;
      color: #4d2e0f;
      border-color: #a6723b;
      border-bottom-color: #8c5c29;
    }

    .topbar .btn-new-event:active:not(:disabled),
    .topbar .btn-new-event.active {
      background: #e5c38e;
      color: #472a0d;
      border-color: #9d6b35;
      border-bottom-width: 1.5px;
      transform: translateY(1px);
    }

    .topbar .btn-new-event:hover:not(:disabled) .new-event-icon,
    .topbar .btn-new-event.active .new-event-icon {
      transform: rotate(-10deg) scale(1.05);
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

    .gold-shield-btn {
      position: absolute;
      left: 50%;
      top: 0;
      transform: translateX(-50%);
      z-index: 30;
      display: inline-flex;
      flex-direction: column;
      align-items: center;
      justify-content: flex-start;
      margin: 0;
      padding: 0;
      border: none;
      background: transparent;
      cursor: pointer;
      transition: transform 0.15s ease;
    }

    .gold-shield-btn:hover,
    .gold-shield-btn.active {
      transform: translateX(-50%) translateY(2px);
    }

    .gold-shield-svg {
      position: relative;
      z-index: 1;
      display: block;
      filter: drop-shadow(0 3px 6px rgba(138, 98, 0, 0.24));
    }

    .gold-shield-name {
      position: relative;
      z-index: 2;
      margin-top: -18px;
      padding: 0.14rem 0.62rem;
      max-width: 120px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-size: 0.78rem;
      font-weight: 700;
      line-height: 1.25;
      color: #6e4a00;
      background: rgba(255, 249, 227, 0.72);
      backdrop-filter: blur(4px);
      -webkit-backdrop-filter: blur(4px);
      border: 1px solid rgba(217, 173, 43, 0.7);
      border-radius: 999px;
      box-shadow: 0 2px 5px rgba(138, 98, 0, 0.12);
    }

    .gold-cup-icon {
      flex-shrink: 0;
      display: block;
    }

    .leaderboard-panel {
      position: relative;
      margin: 0.5rem 0.5rem 0.85rem;
      border-color: #ebd07a;
      background: #fffdf5;
    }

    .leaderboard-panel .section-header {
      padding-right: 1.9rem;
    }

    .btn-x.panel-close-x {
      position: absolute;
      top: 0;
      right: 0;
      width: 32px;
      height: 32px;
      border-top: none;
      border-right: none;
      border-radius: 0 5px 0 6px;
    }

    .leaderboard-title {
      display: inline-flex;
      align-items: center;
      gap: 0.4rem;
    }

    .leaderboard-title h3 {
      margin: 0;
    }

    .leaderboard-list {
      display: flex;
      flex-direction: column;
      gap: 0.4rem;
    }

    .leaderboard-row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 0.4rem 0.6rem;
      padding: 0.45rem 0.65rem;
      border-radius: 5px;
      background: #ffffff;
      border: 1px solid var(--border);
      font-size: 0.88rem;
    }

    .leaderboard-row.is-first {
      background: #fff9e3;
      border-color: #ebd07a;
    }

    .leaderboard-player {
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      min-width: 0;
    }

    .leaderboard-rank {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 24px;
      height: 22px;
      padding: 0 0.25rem;
      border-radius: 4px;
      font-size: 0.78rem;
      font-weight: 700;
      color: var(--text-muted);
      background: var(--bg-elevated);
    }

    .leaderboard-rank.rank-gold {
      background: #ffefc0;
      border: 1px solid #e0b94b;
      color: #8a6200;
    }

    .leaderboard-metrics {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.3rem;
    }

    .banner-form {
      display: flex;
      flex-direction: column;
      align-items: stretch;
      gap: 0.5rem;
      margin: 0.5rem 0.5rem 0.85rem;
      padding: 0.75rem;
      background: #fff9e6;
      border: 1px solid #f7d996;
      border-radius: 6px;
      font-size: 0.88rem;
    }

    .banner-note {
      flex-basis: 100%;
      font-size: 0.8rem;
      color: var(--yellow);
    }

    /* Mobile Fixed Bottom Tab Bar */
    .tabs {
      position: fixed;
      left: 0;
      right: 0;
      bottom: 0;
      z-index: 40;
      display: grid;
      grid-auto-flow: column;
      grid-auto-columns: 1fr;
      gap: 0.2rem;
      padding: 0.25rem 0.3rem calc(0.28rem + env(safe-area-inset-bottom));
      background: #ffffff;
      border-top: 1px solid var(--border);
      box-shadow: 0 -2px 10px rgba(43, 52, 64, 0.06);
    }

    .tab {
      position: relative;
      overflow: visible;
      display: flex;
      flex-direction: row;
      align-items: center;
      justify-content: center;
      gap: 0.3rem;
      min-height: 44px;
      background: transparent;
      color: var(--text-muted);
      border: 1px solid transparent;
      border-radius: 6px;
      padding: 0.32rem 0.35rem;
      font-size: 0.94rem;
      font-weight: 600;
      cursor: pointer;
      transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease;
    }

    .tab-icon {
      flex-shrink: 0;
      display: block;
      width: 30px;
      height: 30px;
      margin: -10px -2px -4px -2px;
      filter: drop-shadow(0 2px 3px rgba(43, 52, 64, 0.16));
      transition: transform 0.16s ease;
    }

    .tab-icon-table {
      width: 36px;
      height: 36px;
      margin: -12px -2px -6px -4px;
    }

    .tab:hover .tab-icon,
    .tab.active .tab-icon {
      transform: translateY(-2px) scale(1.08);
    }

    .tab-count {
      position: absolute;
      top: -8px;
      right: 0;
      z-index: 2;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 0.78rem;
      font-weight: 700;
      line-height: 1.2;
      padding: 0.12rem 0.48rem;
      min-width: 22px;
      border-radius: 999px;
      background: #ffffff;
      border: 1px solid var(--border-strong);
      color: var(--navy);
      box-shadow: 0 1px 3px rgba(43, 52, 64, 0.12);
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

    .tab.active .tab-count {
      background: var(--pink);
      border-color: #ffffff;
      color: #ffffff;
    }

    .section {
      margin-bottom: 1rem;
    }

    .section-header {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 0.5rem;
      margin-bottom: 0.65rem;
    }

    .tables-grid {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      gap: 0.75rem;
    }

    .tables-grid > *,
    .two-col > * {
      min-width: 0;
    }

    .two-col {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      gap: 0.75rem;
    }

    .card {
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 0.85rem;
    }

    .table-card.open,
    .table-card.live {
      position: relative;
      display: flex;
      flex-direction: column;
      min-height: 236px;
    }

    .table-card.live {
      border-color: var(--live);
      background: #ffffff;
    }

    .table-card.open {
      border-color: var(--border-strong);
      background: #ffffff;
    }

    .badge.table-corner-badge {
      position: absolute;
      top: 0;
      left: 0;
      border-top: none;
      border-left: none;
      border-radius: 5px 0 6px 0;
      font-size: 0.92rem;
      padding: 0.22rem 0.7rem;
      line-height: 1.3;
    }

    .table-card-head {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      min-height: 24px;
      margin-bottom: 0.45rem;
    }

    .table-card-head-right {
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
    }

    .add-table-card {
      display: flex;
      flex-direction: row;
      align-items: center;
      justify-content: center;
      gap: 0.45rem;
      min-height: 54px;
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
      font-size: 1.9rem;
      line-height: 1;
      font-weight: 500;
    }

    .add-table-label {
      font-size: 1rem;
      font-weight: 600;
    }

    .table-card-foot {
      display: flex;
      align-items: stretch;
      justify-content: space-between;
      gap: 0.45rem;
      margin-top: auto;
      padding-top: 0.45rem;
    }

    .table-card-foot .btn {
      height: 42px;
      min-height: 42px;
      padding-top: 0;
      padding-bottom: 0;
    }

    .table-card-foot-live {
      display: grid;
      grid-template-columns: 1fr auto;
    }

    .table-card-foot-open {
      display: grid;
      grid-template-columns: 2fr 1fr 1fr;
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
      width: 34px;
      height: 34px;
      padding: 0;
      border: 1px solid var(--border);
      border-radius: 4px;
      background: var(--bg-elevated);
      color: var(--text-muted);
      font-size: 1rem;
      line-height: 1;
      cursor: pointer;
    }

    .btn-x-present {
      color: var(--mint);
      background: var(--mint-bg);
      border-color: var(--mint-border);
    }

    @media (hover: hover) and (pointer: fine) {
      .btn-x:hover {
        color: var(--danger);
        background: var(--pink-bg);
        border-color: var(--pink-border);
      }

      .btn-x-present:hover {
        color: #ffffff;
        background: var(--mint);
        border-color: var(--mint);
      }
    }

    .btn-x-danger,
    .btn-x-danger:hover {
      color: #ffffff;
      border-color: var(--danger);
      background: linear-gradient(120deg, var(--danger) 0%, #f39aa7 50%, var(--danger) 100%);
      background-size: 220% 220%;
      animation: dangerShimmer 1.6s ease-in-out infinite;
    }

    .score-entry {
      display: flex;
      flex-direction: column;
      gap: 0.4rem;
      margin-bottom: 0.5rem;
    }

    .player-score-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.5rem;
    }

    .player-info {
      display: flex;
      flex-direction: row;
      align-items: center;
      gap: 0.38rem;
      min-width: 0;
      overflow: hidden;
    }

    .player-avatar {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      border-radius: 999px;
      border: 1.5px solid transparent;
      flex-shrink: 0;
      box-sizing: border-box;
    }

    .avatar-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 0;
      border: none;
      background: transparent;
      cursor: pointer;
      border-radius: 999px;
      flex-shrink: 0;
      transition: transform 0.12s ease;
    }

    .avatar-btn:hover {
      transform: scale(1.1);
    }

    .player-cell-wrap {
      display: inline-flex;
      align-items: center;
      gap: 0.5rem;
      min-width: 0;
    }

    .player-cell-text {
      min-width: 0;
    }

    .history-matchup {
      display: inline-flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 0.28rem;
    }

    .avatar-picker-backdrop {
      position: fixed;
      inset: 0;
      z-index: 80;
      background: transparent;
    }

    .splash-backdrop {
      position: relative;
      z-index: 95;
      min-height: 100svh;
      width: 100%;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: flex-start;
      padding: 2.5rem 1rem calc(3rem + env(safe-area-inset-bottom));
    }

    .splash-scrim {
      position: fixed;
      inset: 0;
      z-index: 94;
      pointer-events: none;
      background: rgba(255, 255, 255, 0.56);
      backdrop-filter: blur(2.5px);
      -webkit-backdrop-filter: blur(2.5px);
    }

    .splash-close-btn {
      position: fixed;
      top: 0.9rem;
      right: 0.9rem;
      z-index: 98;
      width: 40px;
      height: 40px;
      font-size: 1.3rem;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.9);
      box-shadow: 0 2px 8px rgba(43, 52, 64, 0.14);
    }

    .event-splash {
      position: relative;
      z-index: 96;
      width: 100%;
      max-width: 560px;
      margin: auto;
      display: flex;
      flex-direction: column;
      align-items: center;
      text-align: center;
      text-shadow: 0 1px 10px rgba(255, 255, 255, 0.95), 0 0 18px rgba(255, 255, 255, 0.95);
    }

    .splash-confetti {
      position: fixed;
      inset: 0;
      overflow: hidden;
      pointer-events: none;
      z-index: 95;
    }

    @keyframes confettiFall {
      0% {
        transform: translateY(-20px) rotate(var(--rot, 0deg));
        opacity: 0;
      }
      10% {
        opacity: 0.95;
      }
      88% {
        opacity: 0.9;
      }
      100% {
        transform: translateY(108vh) rotate(calc(var(--rot, 0deg) + 380deg));
        opacity: 0;
      }
    }

    .confetti-piece {
      position: absolute;
      top: -16px;
      border-radius: 2px;
      opacity: 0;
      animation: confettiFall 3.8s ease-in infinite;
    }

    .splash-head {
      text-align: center;
      margin-bottom: 1.4rem;
    }

    .splash-kicker {
      display: inline-block;
      font-size: 0.85rem;
      font-weight: 800;
      text-transform: uppercase;
      letter-spacing: 0.12em;
      color: #8a6200;
    }

    .splash-head h2 {
      margin: 0.25rem 0 0.2rem;
      font-size: clamp(1.7rem, 4.5vw, 2.4rem);
      color: var(--header-text);
    }

    .splash-sub {
      margin: 0;
      font-size: 0.96rem;
      font-weight: 600;
      color: var(--text-muted);
    }

    .podium-list {
      width: min(100%, 360px);
      display: flex;
      flex-direction: column;
      gap: 1rem;
      margin-bottom: 1.6rem;
    }

    .podium-entry {
      display: grid;
      grid-template-columns: 86px minmax(0, 1fr);
      align-items: center;
      gap: 0.75rem;
      width: 100%;
    }

    .podium-entry-info {
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      text-align: left;
      gap: 0.15rem;
      min-width: 0;
    }

    .podium-entry-name {
      display: grid;
      grid-template-columns: 38px minmax(0, 1fr);
      align-items: center;
      gap: 0.45rem;
      width: 100%;
    }

    .podium-entry-name .player-avatar {
      justify-self: center;
    }

    .podium-entry-name strong {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .podium-entry-gold .podium-entry-name strong {
      font-size: clamp(1.35rem, 4vw, 1.75rem);
      color: var(--header-text);
    }

    .podium-entry-silver .podium-entry-name strong,
    .podium-entry-bronze .podium-entry-name strong {
      font-size: clamp(1.1rem, 3.2vw, 1.35rem);
      color: var(--header-text);
    }

    @keyframes cupFloat {
      0%,
      100% {
        transform: translateY(0) scale(1);
      }
      50% {
        transform: translateY(-5px) scale(1.05);
      }
    }

    .podium-cup {
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      animation: cupFloat 2.8s ease-in-out infinite;
    }

    .cup-shine-gold {
      filter: drop-shadow(0 0 18px rgba(244, 196, 48, 0.85));
    }

    .cup-shine-silver {
      filter: drop-shadow(0 0 14px rgba(148, 163, 184, 0.65));
      animation-delay: 0.35s;
    }

    .cup-shine-bronze {
      filter: drop-shadow(0 0 14px rgba(224, 154, 96, 0.65));
      animation-delay: 0.7s;
    }

    .podium-place {
      font-size: 0.8rem;
      font-weight: 800;
      color: var(--text-muted);
      text-transform: uppercase;
      letter-spacing: 0.08em;
    }

    .podium-entry-gold .podium-place {
      color: #8a6200;
      font-size: 0.9rem;
    }

    .podium-stats {
      display: flex;
      align-items: center;
      gap: 0.55rem;
      font-size: 0.9rem;
      font-weight: 700;
    }

    .awards-list {
      width: 100%;
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: 0.9rem 1.2rem;
      margin-bottom: 1.75rem;
    }

    .award-line {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 0.18rem;
    }

    .award-label {
      display: inline-block;
      padding: 0.2rem 1.05rem;
      font-size: 0.76rem;
      font-weight: 800;
      color: #ffffff;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      text-shadow: none;
      clip-path: polygon(0 0, 100% 0, calc(100% - 7px) 50%, 100% 100%, 0 100%, 7px 50%);
      margin-bottom: 0.15rem;
    }

    .award-winners {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: center;
      gap: 0.45rem;
    }

    .award-winner-chip {
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      font-size: 1.05rem;
    }

    .award-stat {
      font-size: 1rem;
      font-weight: 700;
    }

    .award-stat-wins {
      color: var(--accent-hover);
    }

    .splash-actions {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: center;
      gap: 0.65rem;
    }

    .avatar-picker {
      position: fixed;
      z-index: 81;
      width: 228px;
      padding: 0.65rem 0.7rem;
      border-color: var(--border-strong);
      background: #ffffff;
      box-shadow: 0 8px 24px rgba(43, 52, 64, 0.18);
    }

    .avatar-picker-title {
      margin-bottom: 0.45rem;
      padding-right: 1.6rem;
      color: var(--navy);
    }

    .avatar-color-row {
      display: flex;
      flex-wrap: wrap;
      gap: 0.35rem;
      margin-bottom: 0.5rem;
    }

    .avatar-color-swatch {
      width: 24px;
      height: 24px;
      border-radius: 999px;
      border: 2px solid transparent;
      padding: 0;
      cursor: pointer;
      transition: transform 0.1s ease;
    }

    .avatar-color-swatch:hover,
    .avatar-color-swatch.selected {
      transform: scale(1.16);
    }

    .avatar-icon-grid {
      display: grid;
      grid-template-columns: repeat(5, 1fr);
      gap: 0.3rem;
    }

    .avatar-icon-opt {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      aspect-ratio: 1 / 1;
      width: 100%;
      padding: 0;
      border-radius: 6px;
      border: 1px solid var(--border);
      background: var(--bg-elevated);
      color: var(--text-muted);
      cursor: pointer;
      transition: background 0.12s ease, border-color 0.12s ease;
    }

    .avatar-icon-opt:hover {
      background: var(--bg-hover);
      color: var(--navy);
    }

    .player-info strong {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .player-info .elo-val {
      flex-shrink: 0;
      font-size: 0.88rem;
    }

    input[type='number'].score-input {
      width: 68px;
      height: 36px;
      min-height: 36px;
      padding: 0 0.4rem;
      text-align: center;
      font-size: 1.05rem;
      font-weight: 700;
      font-family: var(--font-mono);
      flex-shrink: 0;
    }

    .recommended-match {
      display: flex;
      flex-direction: column;
      gap: 0.45rem;
      margin-bottom: 0.5rem;
    }

    .open-match-players {
      display: flex;
      flex-direction: column;
      gap: 0.4rem;
    }

    .open-player-row {
      min-height: 36px;
    }

    .table-badges-row {
      min-height: 26px;
      align-items: center;
      margin-top: 0.35rem;
    }

    .matchup-names {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.2rem 0.35rem;
      font-size: 0.94rem;
    }

    .vs {
      color: var(--pink);
      font-weight: 700;
      margin: 0 0.15rem;
      font-size: 0.82rem;
    }

    .pill-row {
      display: flex;
      flex-wrap: wrap;
      gap: 0.35rem;
      margin-top: 0.2rem;
    }

    .pill {
      font-size: 0.75rem;
      padding: 0.16rem 0.55rem;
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
      grid-template-columns: 1fr;
      gap: 0.75rem;
    }

    .constraints-grid > * {
      min-width: 0;
    }

    .inline-control {
      display: flex;
      align-items: center;
      gap: 0.45rem;
      min-width: 0;
      width: 100%;
    }

    .inline-control input[type='number'] {
      flex: 1;
      width: 0;
      min-width: 0;
    }

    .fold-elo-range {
      flex: 1;
      min-width: 0;
      accent-color: var(--accent);
    }

    .fold-elo-control .fold-elo-input {
      flex: 0 0 72px;
      width: 72px;
      height: 40px;
      min-height: 40px;
      padding: 0 0.5rem;
      text-align: center;
    }

    .fold-elo-control .fold-elo-btn {
      height: 40px;
      min-height: 40px;
      padding: 0 0.95rem;
      flex-shrink: 0;
    }

    .cooldown-control {
      display: grid;
      grid-template-columns: 36px minmax(0, 1fr) 36px;
      align-items: center;
      gap: 0.4rem;
      width: 100%;
      max-width: 100%;
    }

    .cooldown-range {
      width: 100%;
      min-width: 0;
      margin: 0;
      accent-color: var(--accent);
    }

    .btn-step {
      width: 36px;
      height: 36px;
      padding: 0;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 1rem;
      line-height: 1;
    }

    .select-input {
      background: #ffffff;
      color: var(--text);
      border: 1px solid var(--border-strong);
      border-radius: 5px;
      padding: 0.5rem 0.6rem;
      font-size: 1rem;
      min-height: 44px;
    }

    .divider {
      border: none;
      border-top: 1px dashed var(--border);
      margin: 0.8rem 0;
    }

    .queue-list {
      display: flex;
      flex-direction: column;
      gap: 0.55rem;
    }

    .queue-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.6rem;
      padding: 0.65rem 0.75rem;
      border-radius: 5px;
      background: var(--bg-elevated);
      border: 1px solid var(--border);
    }

    .waiting-list {
      display: flex;
      flex-direction: column;
      gap: 0.35rem;
    }

    .waiting-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.5rem;
      padding: 0.4rem 0.65rem;
      border-radius: 5px;
      background: var(--bg-elevated);
      border: 1px solid var(--border);
      font-size: 0.88rem;
    }

    .waiting-row.is-absent .waiting-player,
    .waiting-row.is-absent .badge-muted {
      opacity: 0.58;
    }

    .waiting-player {
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      min-width: 0;
    }

    .waiting-actions {
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      flex-shrink: 0;
    }

    .waiting-actions .btn-xs {
      padding: 0.25rem 0.65rem;
      min-height: 34px;
      font-size: 0.78rem;
    }

    .slider-group {
      margin-top: 0.75rem;
    }

    .slider-group label {
      display: flex;
      justify-content: space-between;
      font-size: 0.85rem;
      margin-bottom: 0.25rem;
    }

    .slider-group input[type='range'] {
      width: 100%;
      height: 28px;
      accent-color: var(--accent);
    }

    .add-player-form {
      display: grid;
      grid-template-columns: 1fr;
      gap: 0.5rem;
    }

    input[type='text'],
    input[type='number'] {
      background: #ffffff;
      color: var(--text);
      border: 1px solid var(--border-strong);
      border-radius: 5px;
      padding: 0.5rem 0.7rem;
      font-size: 1rem; /* 16px prevents iOS Safari auto-zoom */
      min-height: 44px;
    }

    input[type='checkbox'] {
      width: 20px;
      height: 20px;
      accent-color: var(--accent);
      cursor: pointer;
    }

    .checkbox-hit {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 36px;
      min-height: 36px;
      margin: -6px;
      cursor: pointer;
    }

    input[type='range'] {
      -webkit-appearance: none;
      appearance: none;
      background: transparent;
      height: 34px;
      cursor: pointer;
      touch-action: pan-y;
    }

    input[type='range']::-webkit-slider-runnable-track {
      height: 6px;
      border-radius: 999px;
      background: var(--border-strong);
    }

    input[type='range']::-webkit-slider-thumb {
      -webkit-appearance: none;
      appearance: none;
      width: 24px;
      height: 24px;
      margin-top: -9px;
      border-radius: 999px;
      background: var(--accent);
      border: 2px solid #ffffff;
      box-shadow: 0 1px 4px rgba(43, 52, 64, 0.28);
    }

    input[type='range']::-moz-range-track {
      height: 6px;
      border-radius: 999px;
      background: var(--border-strong);
    }

    input[type='range']::-moz-range-thumb {
      width: 24px;
      height: 24px;
      border-radius: 999px;
      background: var(--accent);
      border: 2px solid #ffffff;
      box-shadow: 0 1px 4px rgba(43, 52, 64, 0.28);
    }

    input:focus {
      outline: none;
      border-color: var(--accent);
      box-shadow: 0 0 0 3px rgba(85, 146, 207, 0.18);
    }

    .form-field {
      display: flex;
      flex-direction: column;
      gap: 0.3rem;
      margin-bottom: 0.75rem;
    }

    .form-field label {
      font-size: 0.84rem;
      font-weight: 600;
      color: var(--text-muted);
    }

    .checkbox-row {
      display: flex;
      align-items: center;
      gap: 0.5rem;
      min-height: 36px;
      font-size: 0.88rem;
      cursor: pointer;
    }

    .btn {
      border: 1px solid transparent;
      border-radius: 5px;
      padding: 0.55rem 0.95rem;
      min-height: 44px;
      font-size: 0.88rem;
      font-weight: 600;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      transition: background 0.15s ease, border-color 0.15s ease, transform 0.1s ease;
    }

    .btn:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }

    .file-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }

    .csv-textarea {
      width: 100%;
      background: #ffffff;
      color: var(--text);
      border: 1px solid var(--border-strong);
      border-radius: 5px;
      padding: 0.55rem 0.65rem;
      font-family: var(--font-mono);
      font-size: 0.92rem;
      resize: vertical;
    }

    .btn-sm {
      padding: 0.4rem 0.75rem;
      min-height: 38px;
      font-size: 0.82rem;
    }

    .btn-with-icon {
      gap: 0.35rem;
    }

    .btn-stacked {
      flex-direction: column;
      text-align: center;
      line-height: 1.1;
      font-size: 0.72rem;
    }

    .btn-primary {
      background: var(--accent);
      color: #ffffff;
      border-color: var(--accent);
    }

    .btn-primary:hover:not(:disabled) {
      background: var(--accent-hover);
    }

    .btn-start {
      gap: 0.4rem;
      background: #339c73;
      color: #ffffff;
      border-color: #287f5d;
      box-shadow: 0 2px 6px rgba(47, 138, 103, 0.22);
    }

    .btn-start:hover:not(:disabled) {
      background: #298460;
      border-color: #216b4e;
    }

    .start-play-icon {
      font-size: 0.72rem;
      line-height: 1;
      opacity: 0.95;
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

    @keyframes dangerShimmer {
      0% {
        background-position: 0% 50%;
      }
      50% {
        background-position: 100% 50%;
      }
      100% {
        background-position: 0% 50%;
      }
    }

    .btn-danger {
      color: #ffffff;
      border-color: var(--danger);
      background: linear-gradient(120deg, var(--danger) 0%, #f39aa7 50%, var(--danger) 100%);
      background-size: 220% 220%;
      animation: dangerShimmer 1.6s ease-in-out infinite;
    }

    .btn-danger:hover:not(:disabled) {
      filter: brightness(0.92);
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
      font-size: 0.75rem;
      font-weight: 700;
      padding: 0.2rem 0.58rem;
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

    .badge-live-with-dot {
      display: inline-flex;
      align-items: center;
      gap: 0.32rem;
    }

    @keyframes livePulse {
      0%,
      100% {
        opacity: 1;
        transform: scale(1);
      }
      50% {
        opacity: 0.45;
        transform: scale(0.8);
      }
    }

    .live-dot {
      width: 7px;
      height: 7px;
      border-radius: 999px;
      background: #ffffff;
      display: inline-block;
      animation: livePulse 1.6s ease-in-out infinite;
    }

    .badge-muted {
      background: #f1f4f7;
      border-color: var(--border);
      color: var(--text-muted);
    }

    /* Mobile-first responsive tables -> clean stacked cards on < 768px */
    .table-wrap {
      overflow-x: visible;
    }

    .responsive-table {
      width: 100%;
      border-collapse: separate;
      border-spacing: 0;
      font-size: 0.88rem;
    }

    .responsive-table thead {
      display: none;
    }

    .responsive-table tbody {
      display: flex;
      flex-direction: column;
      gap: 0.65rem;
    }

    .responsive-table tr {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 0.35rem 0.6rem;
      padding: 0.7rem 0.75rem;
      border: 1px solid var(--border);
      border-radius: 6px;
      background: var(--bg-elevated);
    }

    .responsive-table td {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.4rem;
      padding: 0.12rem 0;
      border: none;
      text-align: right;
    }

    .responsive-table td::before {
      content: attr(data-label);
      font-size: 0.74rem;
      font-weight: 600;
      color: var(--text-muted);
      text-align: left;
    }

    .responsive-table td[data-label='Player'],
    .responsive-table td[data-label='Matchup'] {
      grid-column: 1 / -1;
      text-align: left;
      justify-content: flex-start;
      flex-wrap: wrap;
      padding-bottom: 0.25rem;
      border-bottom: 1px dashed var(--border);
    }

    .responsive-table td[data-label='Player']::before,
    .responsive-table td[data-label='Matchup']::before {
      display: none;
    }

    .responsive-table td[data-label='Player'] > div {
      width: 100%;
    }

    .responsive-table td[data-label='Action'] {
      grid-column: 1 / -1;
      justify-content: flex-end;
      padding-top: 0.2rem;
    }

    .responsive-table td[data-label='Action']::before {
      display: none;
    }

    .players-table tbody tr:not(.add-player-row) {
      grid-template-columns: auto minmax(0, 1fr) auto;
      grid-template-areas:
        'rank player active'
        'rating rating status'
        'wl pts pts'
        'action action action';
      gap: 0.45rem 0.5rem;
      align-items: center;
      padding: 0.65rem 0.7rem;
    }

    .players-table td[data-label='Rank'] {
      grid-area: rank;
      justify-content: flex-start;
      padding: 0;
    }

    .players-table td[data-label='Rank']::before,
    .players-table td[data-label='Active']::before,
    .players-table td[data-label='Status']::before {
      display: none;
    }

    .players-table td[data-label='Player'] {
      grid-area: player;
      border-bottom: none;
      padding: 0;
      min-width: 0;
    }

    .players-table td[data-label='Active'] {
      grid-area: active;
      justify-content: flex-end;
      padding: 0;
    }

    .players-table td[data-label='Rating'] {
      grid-area: rating;
      justify-content: flex-start;
      gap: 0.45rem;
      padding-top: 0.35rem;
      border-top: 1px dashed var(--border);
    }

    .players-table td[data-label='Status'] {
      grid-area: status;
      justify-content: flex-end;
      padding-top: 0.35rem;
      border-top: 1px dashed var(--border);
    }

    .players-table td[data-label='W - L'] {
      grid-area: wl;
      justify-content: flex-start;
      gap: 0.4rem;
    }

    .players-table td[data-label='Pts'] {
      grid-area: pts;
      justify-content: flex-end;
      gap: 0.4rem;
    }

    .players-table td[data-label='Action'] {
      grid-area: action;
      padding-top: 0.35rem;
      border-top: 1px dashed var(--border);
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
      white-space: nowrap;
    }

    input[type='text'].inline-edit-input {
      width: 100%;
      min-width: 120px;
      height: 34px;
      min-height: 34px;
      padding: 0 0.5rem;
      font-size: 0.9rem;
    }

    input[type='number'].inline-edit-rating {
      width: 84px;
      height: 34px;
      min-height: 34px;
      padding: 0 0.45rem;
      font-size: 0.9rem;
      font-family: var(--font-mono);
    }

    input[type='text'].inline-edit-id {
      flex: 1;
      width: 100%;
      min-width: 100px;
      height: 34px;
      min-height: 34px;
      padding: 0 0.45rem;
      font-size: 0.82rem;
      color: var(--text-muted);
      margin-top: 0;
    }

    .add-player-row {
      background: #fafdff !important;
      border-style: dashed !important;
    }

    .responsive-table td.add-player-cell {
      grid-column: 1 / -1;
      display: block;
      text-align: left;
      padding: 0.5rem 0.6rem;
    }

    .responsive-table td.add-player-cell::before {
      display: none;
    }

    .add-player-bar {
      display: grid;
      grid-template-columns: auto minmax(0, 1fr) 76px auto;
      gap: 0.4rem;
      align-items: center;
      width: 100%;
    }

    .add-player-bar .inline-edit-input {
      grid-column: 2 / -1;
    }

    .add-player-bar .inline-edit-id {
      grid-column: 1 / 3;
    }

    .add-player-bar .inline-edit-rating {
      width: 100%;
    }

    .add-player-plus {
      display: none;
    }

    .add-player-bar .btn-sm {
      height: 34px;
      min-height: 34px;
      padding: 0 0.85rem;
      white-space: nowrap;
    }

    .drag-handle {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 0.35rem 0.45rem;
      margin: -0.35rem 0.1rem -0.35rem -0.35rem;
      color: var(--border-strong);
      cursor: grab;
      touch-action: none;
      user-select: none;
      -webkit-user-select: none;
      letter-spacing: -1px;
    }

    .drag-handle:active {
      cursor: grabbing;
      color: var(--accent);
    }

    .players-table tbody tr:hover .drag-handle {
      color: var(--text-muted);
    }

    .players-table tbody tr.is-dragging {
      opacity: 0.45;
    }

    .players-table tbody tr.drag-over {
      outline: 2px solid var(--accent);
      outline-offset: -2px;
      background: var(--header-bg) !important;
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
      font-size: 0.8rem;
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
      font-size: 0.88rem;
      margin: 0.4rem 0;
    }

    .error-text {
      color: var(--danger);
      font-size: 0.84rem;
      margin: 0.5rem 0 0;
    }

    .status-ok {
      color: var(--success);
      font-size: 0.84rem;
      margin: 0.5rem 0 0;
    }

    .guide-list {
      margin: 0;
      padding-left: 1.2rem;
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
      font-size: 0.86rem;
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
      right: 0.75rem;
      bottom: calc(4.5rem + env(safe-area-inset-bottom));
      z-index: 50;
    }

    .testing-panel {
      position: relative;
      width: 210px;
      padding: 0.7rem 0.8rem;
      border-color: var(--border-strong);
      box-shadow: 0 4px 14px rgba(43, 52, 64, 0.14);
    }

    .testing-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding-right: 1.6rem;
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

    .btn.testing-toggle {
      width: 42px;
      height: 42px;
      min-height: 42px;
      padding: 0;
      border-radius: 999px;
      box-shadow: 0 2px 8px rgba(43, 52, 64, 0.14);
    }

    /* --- Progressive Enhancement: Small Tablet (>= 520px) --- */
    @media (min-width: 520px) {
      .constraints-grid {
        grid-template-columns: repeat(2, minmax(0, 1fr));
      }

      .tables-grid {
        grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
      }

      .add-table-card {
        flex-direction: column;
        min-height: 236px;
      }

      .add-table-plus {
        font-size: 2.3rem;
      }

      .add-player-form {
        grid-template-columns: 2fr 1.5fr 1fr auto;
      }

      .add-player-bar {
        grid-template-columns: auto 2fr 1.4fr 88px auto;
      }

      .add-player-bar .inline-edit-input,
      .add-player-bar .inline-edit-id {
        grid-column: auto;
      }

      .add-player-plus {
        display: inline-block;
        padding: 0 0.25rem;
        font-weight: 700;
      }

      .banner-form {
        flex-direction: row;
        align-items: center;
        flex-wrap: wrap;
      }
    }

    /* --- Progressive Enhancement: Desktop / Tablet (>= 768px) --- */
    @media (min-width: 768px) {
      .shell {
        padding: 0 0 3rem;
      }

      .content {
        max-width: 960px;
        margin: 0 auto;
        padding: 0 1rem;
      }

      .banner-form,
      .leaderboard-panel {
        max-width: 928px;
        margin: 0.5rem auto 0.9rem;
      }

      .topbar {
        margin: 0 0 1.5rem;
      }

      .topbar-inner {
        max-width: 960px;
        margin: 0 auto;
        padding: 0.7rem 1rem;
      }

      .gold-shield-name {
        margin-top: -11px;
      }

      .brand {
        gap: 0.6rem;
        max-width: calc(50% - 56px);
      }

      .logo {
        width: 50px;
        height: 50px;
      }

      h1 {
        font-size: 1.35rem;
        line-height: 1.15;
      }

      .subtitle {
        display: block;
        margin-top: 0.1rem;
        font-size: 0.88rem;
        max-width: none;
      }

      /* Switch bottom nav bar into horizontal top tabs */
      .tabs {
        position: static;
        display: flex;
        flex-wrap: wrap;
        gap: 0.75rem;
        max-width: 960px;
        margin: 0.75rem auto 1rem;
        padding: 0 1rem;
        background: transparent;
        border-top: none;
        box-shadow: none;
      }

      .tab {
        flex-direction: row;
        gap: 0.45rem;
        min-height: 42px;
        background: #ffffff;
        border: 1px solid var(--border);
        border-radius: 6px;
        padding: 0.45rem 1rem 0.45rem 0.65rem;
      }

      .tab-count {
        top: -9px;
        right: -7px;
      }

      .tab-icon {
        width: 34px;
        height: 34px;
        margin: -10px 0 -8px -4px;
      }

      .tab-icon-table {
        width: 40px;
        height: 40px;
        margin: -13px 0 -10px -6px;
      }

      /* Restore multi-column data tables on desktop */
      .mobile-only {
        display: none;
      }

      .table-wrap {
        overflow-x: auto;
      }

      .responsive-table thead {
        display: table-header-group;
      }

      .responsive-table tbody {
        display: table-row-group;
      }

      .responsive-table tr,
      .players-table tbody tr:not(.add-player-row) {
        display: table-row;
        padding: 0;
        border: none;
        border-radius: 0;
        background: transparent;
      }

      .responsive-table tbody tr:nth-child(even) {
        background: #fafcfd;
      }

      .responsive-table th,
      .responsive-table td,
      .players-table td[data-label='Rank'],
      .players-table td[data-label='Player'],
      .players-table td[data-label='Active'],
      .players-table td[data-label='Rating'],
      .players-table td[data-label='Status'],
      .players-table td[data-label='W - L'],
      .players-table td[data-label='Pts'],
      .players-table td[data-label='Action'] {
        display: table-cell;
        text-align: left;
        padding: 0.55rem 0.6rem;
        border-top: none;
        border-bottom: 1px solid var(--border);
      }

      .responsive-table td::before {
        display: none;
      }

      .responsive-table td[data-label='Player'],
      .responsive-table td[data-label='Matchup'],
      .responsive-table td[data-label='Action'] {
        border-bottom: 1px solid var(--border);
        padding: 0.55rem 0.6rem;
      }

      .responsive-table th {
        background: var(--bg-elevated);
        color: var(--navy);
        font-weight: 700;
        font-size: 0.8rem;
      }

      .responsive-table th:first-child {
        border-top-left-radius: 5px;
      }

      .responsive-table th:last-child {
        border-top-right-radius: 5px;
      }

      .rating-col {
        min-width: 136px;
      }

      .responsive-table td.add-player-cell {
        display: table-cell;
      }

      .testing-dock {
        right: 1rem;
        bottom: 1rem;
      }

      .btn-x {
        width: 28px;
        height: 28px;
      }

      .btn-x.panel-close-x {
        width: 28px;
        height: 28px;
      }

      .waiting-actions .btn-xs {
        min-height: 28px;
        padding: 0.2rem 0.55rem;
      }
    }

    .app-footer {
      margin: 2rem 0.5rem 0.5rem;
      padding: 0.9rem 0.5rem 0.25rem;
      border-top: 1px solid var(--border);
      color: var(--text-muted);
      font-size: 0.78rem;
      line-height: 1.5;
      text-align: center;
    }

    .app-footer p {
      margin: 0 auto;
      max-width: 680px;
    }

    .app-footer strong {
      color: var(--navy);
      font-weight: 600;
    }
  `;
}

declare global {
  interface HTMLElementTagNameMap {
    'robin-app': RobinApp;
  }
}

if (!import.meta.env.DEV && typeof window !== 'undefined' && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}
