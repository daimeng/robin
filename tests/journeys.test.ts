import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { calculateSetElo, validateSetScore } from '../src/engine/elo.ts';
import { computeEventAwards, computeEventLeaderboard } from '../src/engine/leaderboard.ts';
import { buildViableMatchQueue, evaluateMatchups } from '../src/engine/matchmaker.ts';
import * as store from '../src/engine/store.ts';
import {
  createInitialState,
  exportPlayersToCsv,
  exportStateToJson,
  parseImportedState,
  parsePlayersCsv,
} from '../src/services/storage.ts';

describe('Critical User Journeys', () => {
  it('Journey 1: Onboarding players (manual + CSV import/export), slug IDs, matchmaking, and 11-point set completion', () => {
    let state = createInitialState();

    // Event clock does not advance before the first match starts
    state = store.tickEventClock(state, 60_000);
    assert.equal(state.scaledClockMs, 0);

    // Add players manually and via CSV (with duplicate name, punctuation, and default rating)
    state = store.addPlayer(state, 'Alex Chen', 1500);
    state = store.addPlayersFromCsv(
      state,
      "Name,Elo\nAlex Chen,1500\nMary-Jane O'Brien!,1520\nSam Rivera\n"
    );

    // Export players to CSV and verify clean round-trip parsing + ID-based override (no duplicates!)
    const exportedCsv = exportPlayersToCsv(state);
    const reParsed = parsePlayersCsv(exportedCsv);
    assert.equal(reParsed.length, 4);
    assert.equal(reParsed[0].name, "Mary-Jane O'Brien!");
    assert.equal(reParsed[0].id, 'mary-jane-obrien-1');
    assert.equal(reParsed[0].rating, 1520);

    // Re-importing the exported CSV with an updated rating overrides in place instead of duplicating
    const updatedCsv = exportedCsv.replace('mary-jane-obrien-1,1520', 'mary-jane-obrien-1,1600');
    state = store.addPlayersFromCsv(state, updatedCsv);
    assert.equal(state.players.length, 4);
    assert.equal(state.players.find((p) => p.id === 'mary-jane-obrien-1')!.rating, 1600);
    // Restore back to 1520 via explicit ID in addPlayer
    state = store.addPlayer(state, "Mary-Jane O'Brien!", 1520, Date.now(), 'mary-jane-obrien-1');
    assert.equal(state.players.length, 4);
    assert.equal(state.players.find((p) => p.id === 'mary-jane-obrien-1')!.rating, 1520);

    // Inline player edit updates name & rating (and startingRating before first game)
    state = store.updatePlayer(state, 'sam-rivera-1', 'Sam R.', 1510);
    assert.equal(state.players.find((p) => p.id === 'sam-rivera-1')!.name, 'Sam R.');
    assert.equal(state.players.find((p) => p.id === 'sam-rivera-1')!.rating, 1510);
    assert.equal(state.players.find((p) => p.id === 'sam-rivera-1')!.startingRating, 1510);
    state = store.updatePlayer(state, 'sam-rivera-1', 'Sam Rivera', 1500);

    // Drag-and-drop reorder moves a player cleanly and preserves the rest
    const reordered = store.reorderPlayers(state, 'sam-rivera-1', 'alex-chen-1');
    assert.deepEqual(
      reordered.players.map((p) => p.id),
      ['sam-rivera-1', 'alex-chen-1', 'alex-chen-2', 'mary-jane-obrien-1']
    );

    // Each added player receives a distinct default avatar icon and color, and can customize it
    const icons = new Set(state.players.map((p) => p.avatarIcon));
    const colors = new Set(state.players.map((p) => p.avatarColor));
    assert.equal(icons.size, 4);
    assert.equal(colors.size, 4);
    const customized = store.updatePlayerAvatar(state, 'alex-chen-1', 'rocket', 'gold');
    assert.equal(customized.players.find((p) => p.id === 'alex-chen-1')!.avatarIcon, 'rocket');
    assert.equal(customized.players.find((p) => p.id === 'alex-chen-1')!.avatarColor, 'gold');

    // CSV import with deleteMissing=true removes players not present in the CSV
    const pruned = store.addPlayersFromCsv(
      state,
      "Name,ID,Elo\nMary-Jane O'Brien!,mary-jane-obrien-1,1520\nSam Rivera,sam-rivera-1,1500\n",
      Date.now(),
      true
    );
    assert.deepEqual(
      pruned.players.map((p) => p.id),
      ['mary-jane-obrien-1', 'sam-rivera-1']
    );

    assert.equal(state.players.length, 4);
    assert.deepEqual(
      state.players.map((p) => p.id),
      ['alex-chen-1', 'alex-chen-2', 'mary-jane-obrien-1', 'sam-rivera-1']
    );
    assert.equal(state.players[3].rating, 1500);

    // Matchmaker suggests legal pairs
    const diag = evaluateMatchups(
      state.players,
      state.matches,
      state.currentEvent.id,
      state.weights,
      state.constraints,
      store.getEventTables(state).length,
      state.scaledClockMs
    );
    assert.ok(diag.suggestions.length > 0);

    // Start a match on Table 1
    const top = diag.suggestions[0];
    state = store.startMatch(state, top.playerAId, top.playerBId, 1);
    assert.equal(store.getActiveMatches(state).length, 1);

    // Now event clock ticks at 1x speed
    state = store.tickEventClock(state, 180_000);
    assert.equal(state.scaledClockMs, 180_000);

    // Invalid set score (11-10) is rejected
    const matchId = store.getActiveMatches(state)[0].id;
    const bad = store.completeMatch(state, matchId, 11, 10);
    assert.ok(bad.error);
    assert.equal(store.getActiveMatches(bad.state).length, 1);

    // Valid set score (11-6) updates Elo, W-L, points, and match history
    const pABefore = state.players.find((p) => p.id === top.playerAId)!.rating;
    const pBBefore = state.players.find((p) => p.id === top.playerBId)!.rating;
    const good = store.completeMatch(state, matchId, 11, 6);
    assert.equal(good.error, undefined);
    state = good.state;

    const pAAfter = state.players.find((p) => p.id === top.playerAId)!;
    const pBAfter = state.players.find((p) => p.id === top.playerBId)!;
    assert.ok(pAAfter.rating > pABefore);
    assert.equal(pAAfter.rating - pABefore, -(pBAfter.rating - pBBefore)); // zero-sum
    assert.equal(pAAfter.wins, 1);
    assert.equal(pBAfter.losses, 1);
    assert.equal(pAAfter.pointsFor, 11);
    assert.equal(pAAfter.pointsAgainst, 6);
    assert.equal(store.getActiveMatches(state).length, 0);
  });

  it('Journey 2: Cancelling a live match does not change Elo or stats', () => {
    let state = createInitialState();
    state = store.addPlayer(state, 'Alex Chen', 1600);
    state = store.addPlayer(state, 'Maya Patel', 1550);
    state = store.startMatch(state, 'alex-chen-1', 'maya-patel-1', 1);

    const matchId = store.getActiveMatches(state)[0].id;
    state = store.cancelMatch(state, matchId);

    assert.equal(store.getActiveMatches(state).length, 0);
    assert.equal(state.matches.length, 0);
    assert.equal(state.players[0].rating, 1600);
    assert.equal(state.players[1].rating, 1550);
    assert.equal(state.players[0].gamesPlayed, 0);
    assert.equal(state.players[1].gamesPlayed, 0);
  });

  it('Journey 3: Live-match guards (cannot mark absent, toggle, remove player, or remove live table)', () => {
    let state = createInitialState();
    state = store.addTable(state); // tables: [1, 2, 3]
    state = store.addPlayer(state, 'Alex Chen', 1500);
    state = store.addPlayer(state, 'Maya Patel', 1500);
    state = store.addPlayer(state, 'Jordan Lee', 1500);

    state = store.startMatch(state, 'alex-chen-1', 'maya-patel-1', 2);

    // Cannot remove live Table 2
    state = store.removeTable(state, 2);
    assert.deepEqual(store.getEventTables(state), [1, 2, 3]);

    // Can remove open Table 1 (middle/front removal preserves [2, 3])
    state = store.removeTable(state, 1);
    assert.deepEqual(store.getEventTables(state), [2, 3]);

    // Cannot mark live player absent or remove them
    state = store.markPlayerAbsent(state, 'alex-chen-1');
    assert.equal(state.players.find((p) => p.id === 'alex-chen-1')!.active, true);
    state = store.removePlayer(state, 'alex-chen-1');
    assert.equal(state.players.length, 3);

    // Toggle all players absent leaves live players active, marks idle player absent
    state = store.toggleAllPlayersActive(state, false);
    assert.equal(state.players.find((p) => p.id === 'alex-chen-1')!.active, true);
    assert.equal(state.players.find((p) => p.id === 'maya-patel-1')!.active, true);
    assert.equal(state.players.find((p) => p.id === 'jordan-lee-1')!.active, false);
  });

  it('Journey 4: Strict constraints (2-min cooldown, rematch toggle) and soft stacking decays', () => {
    // Exponential score impact: 11-9 much smaller than 11-6
    const tight = calculateSetElo(1500, 1500, 11, 9, true);
    const solid = calculateSetElo(1500, 1500, 11, 6, true);
    const off = calculateSetElo(1500, 1500, 11, 2, false);
    assert.ok(tight.deltaA * 2 <= solid.deltaA);
    assert.equal(off.deltaA, 16);
    assert.equal(validateSetScore(12, 10).valid, true);
    assert.equal(validateSetScore(13, 10).valid, false);

    let state = createInitialState();
    assert.equal(state.constraints.cooldownSeconds, 120);
    state = store.addPlayer(state, 'A One', 1500);
    state = store.addPlayer(state, 'B Two', 1500);
    state = store.addPlayer(state, 'C Three', 1500);
    state = store.addPlayer(state, 'D Four', 2400); // Outlier Elo: still legally matchable (no hard maxEloGap)

    // Complete A vs B at t = 0
    state = store.startMatch(state, 'a-one-1', 'b-two-1', 1);
    const mId = store.getActiveMatches(state)[0].id;
    state = store.completeMatch(state, mId, 11, 7).state;

    // Immediately after (t = 60s), A and B are on 2-minute (120s) cooldown; C and D can still match
    state = store.tickEventClock(state, 60_000);
    let diag = evaluateMatchups(
      state.players,
      state.matches,
      state.currentEvent.id,
      state.weights,
      state.constraints,
      2,
      state.scaledClockMs
    );
    assert.equal(diag.cooldownPlayerIds.length, 2);
    assert.equal(diag.suggestions.length, 1); // C vs D is legal

    // Skipping cooldown for A makes A immediately eligible without inflating wait time
    const skippedA = store.skipPlayerCooldown(state, 'a-one-1');
    const skipDiag = evaluateMatchups(
      skippedA.players,
      skippedA.matches,
      skippedA.currentEvent.id,
      skippedA.weights,
      skippedA.constraints,
      2,
      skippedA.scaledClockMs
    );
    assert.deepEqual(skipDiag.cooldownPlayerIds, ['b-two-1']);
    assert.equal(skipDiag.waitSecondsByPlayerId['a-one-1'], 60);

    // Deferring C and D puts both on cooldown immediately
    const deferred = store.deferPlayers(state, 'c-three-1', 'd-four-1');
    const deferDiag = evaluateMatchups(
      deferred.players,
      deferred.matches,
      deferred.currentEvent.id,
      deferred.weights,
      deferred.constraints,
      2,
      deferred.scaledClockMs
    );
    assert.ok(deferDiag.cooldownPlayerIds.includes('c-three-1'));
    assert.ok(deferDiag.cooldownPlayerIds.includes('d-four-1'));

    // After 2-min cooldown expires (t = 120s):
    // With allowImmediateRematch = false (default), A-B is blocked as an immediate rematch
    state = store.tickEventClock(state, 60_000);
    diag = evaluateMatchups(
      state.players,
      state.matches,
      state.currentEvent.id,
      state.weights,
      state.constraints,
      2,
      state.scaledClockMs
    );
    assert.equal(diag.cooldownPlayerIds.length, 0);
    assert.equal(diag.blockedByImmediateRematch, 1);
    assert.equal(diag.suggestions.length, 5); // 6 total pairs minus A-B rematch

    // Auto Max Wait always stays safely above cooldownSeconds
    assert.ok(diag.effectiveMaxWaitSeconds >= state.constraints.cooldownSeconds + 180);

    // Enable allowImmediateRematch -> A-B is legal again, AND a 2nd A-B match decays softly
    // instead of hard-stalling veterans when a newcomer joins!
    state = store.updateConstraints(state, { allowImmediateRematch: true });
    state = store.startMatch(state, 'a-one-1', 'b-two-1', 1);
    const mId2 = store.getActiveMatches(state)[0].id;
    state = store.completeMatch(state, mId2, 11, 8).state;
    state = store.tickEventClock(state, 180_000);

    // Add a latecomer E with 0 games played while A & B have 2 games played
    state = store.addPlayer(state, 'E Newcomer', 1500);
    diag = evaluateMatchups(
      state.players,
      state.matches,
      state.currentEvent.id,
      state.weights,
      state.constraints,
      2,
      state.scaledClockMs
    );
    // All non-D pairs remain legal (no hard stall!) AND newcomer/0-game pairs outrank 2-prior A-B
    const abPair = diag.suggestions.find(
      (s) => [s.playerAId, s.playerBId].sort().join('::') === 'a-one-1::b-two-1'
    );
    assert.ok(abPair, 'A-B should remain softly penalized rather than hard-stalled');
    assert.ok(
      diag.suggestions[0].totalScore > abPair.totalScore,
      'Fresh / fewer-games matchup must outrank repeated veteran matchup'
    );
  });

  it('Journey 5: New event carries over players, clears matches/tables, supports Elo folding toward 1500, and backup round-trip', () => {
    let state = createInitialState();
    state = store.addPlayer(state, 'High Player', 1503);
    state = store.addPlayer(state, 'Low Player', 1497);
    state = store.startMatch(state, 'high-player-1', 'low-player-1', 1, 1000);
    const mId = store.getActiveMatches(state)[0].id;
    state = store.completeMatch(state, mId, 11, 7, 2000).state;
    assert.equal(state.matches.length, 1);

    const highRatingBefore = state.players.find((p) => p.name === 'High Player')!.rating;
    const lowRatingBefore = state.players.find((p) => p.name === 'Low Player')!.rating;

    // Start new event: carries over players with ratings, resets per-event stats, clears matches & clock
    state = store.startNewEvent(state, 'Week 2');
    assert.equal(state.currentEvent.name, 'Week 2');
    assert.equal(state.players.length, 2);
    assert.equal(state.matches.length, 0);
    assert.equal(store.getActiveMatches(state).length, 0);
    assert.equal(state.scaledClockMs, 0);
    assert.equal(state.players.find((p) => p.name === 'High Player')!.rating, highRatingBefore);
    assert.equal(state.players.find((p) => p.name === 'High Player')!.gamesPlayed, 0);
    assert.equal(state.players.find((p) => p.name === 'Low Player')!.rating, lowRatingBefore);

    // Fold Elo toward 1500 by 50% (always rounding toward 1500)
    // Test exact rounding edge case: 1503 -> 1501, 1497 -> 1499
    assert.equal(store.applyEloCollapse(1503, 50), 1501);
    assert.equal(store.applyEloCollapse(1497, 50), 1499);
    state = store.collapseCurrentPoolElo(state, 50);
    assert.equal(
      state.players.find((p) => p.name === 'High Player')!.rating,
      store.applyEloCollapse(highRatingBefore, 50)
    );

    // JSON backup export & restore round-trip
    const json = exportStateToJson(state);
    const restored = parseImportedState(json);
    assert.equal(restored.currentEvent.name, 'Week 2');
    assert.equal(restored.players.length, 2);
    assert.equal(restored.players[0].rating, state.players[0].rating);
  });

  it('Journey 6: Unlimited repeats are allowed when allowImmediateRematch is enabled', () => {
    let state = createInitialState();
    state = store.updateConstraints(state, {
      cooldownSeconds: 0,
      allowImmediateRematch: true,
    });
    state = store.addPlayer(state, 'Alex Chen', 1500);
    state = store.addPlayer(state, 'Maya Patel', 1500);

    // Play 3 sets between the same two players
    for (let i = 0; i < 3; i++) {
      const diag = evaluateMatchups(
        state.players,
        state.matches,
        state.currentEvent.id,
        state.weights,
        state.constraints,
        2,
        state.scaledClockMs
      );
      assert.equal(diag.suggestions.length, 1);
      assert.equal(diag.suggestions[0].priorMeetings, i);

      state = store.startMatch(state, 'alex-chen-1', 'maya-patel-1', 1);
      const mId = store.getActiveMatches(state)[0].id;
      state = store.completeMatch(state, mId, 11, 8).state;
    }

    // 4th meeting is still legal
    const diag4 = evaluateMatchups(
      state.players,
      state.matches,
      state.currentEvent.id,
      state.weights,
      state.constraints,
      2,
      state.scaledClockMs
    );
    assert.equal(diag4.suggestions.length, 1);
    assert.equal(diag4.suggestions[0].priorMeetings, 3);
  });

  it('Journey 7: Undo completed match (both latest and earlier) accurately reverts Elo and stats', () => {
    let state = createInitialState();
    state = store.addPlayer(state, 'Alex Chen', 1500);
    state = store.addPlayer(state, 'Maya Patel', 1500);
    state = store.addPlayer(state, 'Jordan Lee', 1500);

    // Match 1: Alex beats Maya 11-5
    state = store.startMatch(state, 'alex-chen-1', 'maya-patel-1', 1, 1000);
    const m1Id = store.getActiveMatches(state)[0].id;
    state = store.completeMatch(state, m1Id, 11, 5, 2000).state;

    const alexAfterM1 = state.players.find((p) => p.id === 'alex-chen-1')!.rating;
    const mayaAfterM1 = state.players.find((p) => p.id === 'maya-patel-1')!.rating;
    assert.ok(alexAfterM1 > 1500 && mayaAfterM1 < 1500);

    // Match 2: Alex beats Jordan 11-7
    state = store.startMatch(state, 'alex-chen-1', 'jordan-lee-1', 1, 3000);
    const m2Id = store.getActiveMatches(state)[0].id;
    state = store.completeMatch(state, m2Id, 11, 7, 4000).state;

    // Undo latest match (Match 2): should restore exact post-M1 state
    state = store.undoMatch(state, m2Id);
    assert.equal(state.matches.length, 1);
    assert.equal(state.players.find((p) => p.id === 'alex-chen-1')!.rating, alexAfterM1);
    assert.equal(state.players.find((p) => p.id === 'jordan-lee-1')!.rating, 1500);
    assert.equal(state.players.find((p) => p.id === 'jordan-lee-1')!.gamesPlayed, 0);
    assert.equal(state.players.find((p) => p.id === 'jordan-lee-1')!.lastPlayedAt, null);

    // Re-add Match 2, then undo EARLIER Match 1 -> Match 2 should be replayed from 1500 vs 1500
    state = store.startMatch(state, 'alex-chen-1', 'jordan-lee-1', 1, 5000);
    const m2bId = store.getActiveMatches(state)[0].id;
    state = store.completeMatch(state, m2bId, 11, 7, 6000).state;

    state = store.undoMatch(state, m1Id);
    assert.equal(state.matches.length, 1);
    assert.equal(state.players.find((p) => p.id === 'maya-patel-1')!.rating, 1500);
    assert.equal(state.players.find((p) => p.id === 'maya-patel-1')!.gamesPlayed, 0);
    const expectedM2 = calculateSetElo(1500, 1500, 11, 7, true);
    assert.equal(
      state.players.find((p) => p.id === 'alex-chen-1')!.rating,
      1500 + expectedM2.deltaA
    );
    assert.equal(
      state.players.find((p) => p.id === 'jordan-lee-1')!.rating,
      1500 + expectedM2.deltaB
    );
  });

  it('Journey 8: Viable-only match queue stays stable when starting matches and never projects future waves', () => {
    let state = createInitialState();
    state = store.addPlayer(state, 'Alex Chen', 1620);
    state = store.addPlayer(state, 'Maya Patel', 1600);
    state = store.addPlayer(state, 'Jordan Lee', 1550);
    state = store.addPlayer(state, 'Sam Rivera', 1540);
    state = store.addPlayer(state, 'Priya Nair', 1480);
    state = store.addPlayer(state, 'Chris Kim', 1460);
    state = store.addPlayer(state, 'Taylor Wu', 1420);
    state = store.addPlayer(state, 'Morgan Fox', 1400);

    // 8 free players -> exactly 4 viable non-overlapping matches (no projected future waves)
    const before = buildViableMatchQueue(
      state.players,
      state.matches,
      state.currentEvent.id,
      state.weights,
      state.constraints,
      2,
      state.scaledClockMs
    ).viableMatches;
    assert.equal(before.length, 4);

    // Start the first match (Table 1)
    state = store.startMatch(state, before[0].playerAId, before[0].playerBId, 1, 1000);

    // Remaining viable matches (Table 2 + queue) match before.slice(1) exactly
    const afterTable1 = buildViableMatchQueue(
      state.players,
      state.matches,
      state.currentEvent.id,
      state.weights,
      state.constraints,
      2,
      state.scaledClockMs
    ).viableMatches;
    assert.deepEqual(
      afterTable1.map((s) => [s.playerAId, s.playerBId]),
      before.slice(1).map((s) => [s.playerAId, s.playerBId])
    );

    // Start the second match (Table 2)
    state = store.startMatch(state, afterTable1[0].playerAId, afterTable1[0].playerBId, 2, 2000);

    // Remaining 2 viable queued matches match before.slice(2) exactly
    const afterTable2 = buildViableMatchQueue(
      state.players,
      state.matches,
      state.currentEvent.id,
      state.weights,
      state.constraints,
      2,
      state.scaledClockMs
    ).viableMatches;
    assert.deepEqual(
      afterTable2.map((s) => [s.playerAId, s.playerBId]),
      before.slice(2).map((s) => [s.playerAId, s.playerBId])
    );

    // Surplus tables check: 4 players and 3 open tables -> only 2 viable matches (no double-booking!)
    let surplus = createInitialState();
    surplus = store.addTable(surplus); // 3 open tables
    surplus = store.addPlayer(surplus, 'P One', 1500);
    surplus = store.addPlayer(surplus, 'P Two', 1500);
    surplus = store.addPlayer(surplus, 'P Three', 1500);
    surplus = store.addPlayer(surplus, 'P Four', 1500);
    const viable = buildViableMatchQueue(
      surplus.players,
      surplus.matches,
      surplus.currentEvent.id,
      surplus.weights,
      surplus.constraints,
      3,
      surplus.scaledClockMs
    ).viableMatches;
    assert.equal(viable.length, 2);
  });

  it('Journey 9: Global max-average-fit matching beats greedy by avoiding stranding extreme Elo players', () => {
    // Classic greedy trap:
    // A=1820, B=1750, C=1710, D=1400
    // Greedy picks (B=1750, C=1710) [diff 40] first, stranding (A=1820, D=1400) [diff 420]!
    // Global optimal picks (A=1820, B=1750) [diff 70] + (C=1710, D=1400) [diff 310] -> higher average fit!
    let state = createInitialState();
    state = store.updateWeights(state, { waitWeight: 0, eloWeight: 1, varietyWeight: 0 });
    state = store.addPlayer(state, 'A High', 1820, 1000);
    state = store.addPlayer(state, 'B Upper', 1750, 1000);
    state = store.addPlayer(state, 'C Mid', 1710, 1000);
    state = store.addPlayer(state, 'D Low', 1400, 1000);

    const result = buildViableMatchQueue(
      state.players,
      state.matches,
      state.currentEvent.id,
      state.weights,
      state.constraints,
      2,
      state.scaledClockMs
    );

    assert.equal(result.viableMatches.length, 2);
    const pairKeys = result.viableMatches
      .map((m) => [m.playerAId, m.playerBId].sort().join('::'))
      .sort();

    // Must pair A with B and C with D (NOT B with C + A with D)
    assert.deepEqual(pairKeys, ['a-high-1::b-upper-1', 'c-mid-1::d-low-1']);

    // Verify average fit is strictly higher than the greedy (B,C)+(A,D) pairing
    const optAvg =
      (result.viableMatches[0].totalScore + result.viableMatches[1].totalScore) / 2;
    const bc = result.firstDiag.suggestions.find(
      (s) =>
        [s.playerAId, s.playerBId].sort().join('::') === 'b-upper-1::c-mid-1'
    )!;
    const ad = result.firstDiag.suggestions.find(
      (s) =>
        [s.playerAId, s.playerBId].sort().join('::') === 'a-high-1::d-low-1'
    )!;
    const greedyAvg = (bc.totalScore + ad.totalScore) / 2;
    assert.ok(optAvg > greedyAvg, `expected optimal avg ${optAvg} > greedy avg ${greedyAvg}`);
  });

  it('Journey 10: Adding a table pulls a pair out of the queue batch; removing an open table returns them', () => {
    let state = createInitialState(); // 2 open tables: [1, 2]
    state = store.addPlayer(state, 'A One', 1600);
    state = store.addPlayer(state, 'B Two', 1590);
    state = store.addPlayer(state, 'C Three', 1550);
    state = store.addPlayer(state, 'D Four', 1540);
    state = store.addPlayer(state, 'E Five', 1500);
    state = store.addPlayer(state, 'F Six', 1490);

    const partition = (s: typeof state) => {
      const open = store.getOpenTableNumbers(s);
      const { viableMatches } = buildViableMatchQueue(
        s.players,
        s.matches,
        s.currentEvent.id,
        s.weights,
        s.constraints,
        store.getEventTables(s).length,
        s.scaledClockMs
      );
      return {
        onTables: viableMatches.slice(0, open.length),
        inQueue: viableMatches.slice(open.length),
      };
    };

    // With 2 open tables and 6 players: 2 pairs staged on tables, 1 pair in queue
    let view = partition(state);
    assert.equal(view.onTables.length, 2);
    assert.equal(view.inQueue.length, 1);

    // Add a 3rd table -> 3rd pair moves from queue onto Table 3 (queue becomes empty)
    state = store.addTable(state);
    view = partition(state);
    assert.equal(view.onTables.length, 3);
    assert.equal(view.inQueue.length, 0);

    // Remove Table 3 -> pair returns to the queue batch
    state = store.removeTable(state, 3);
    view = partition(state);
    assert.equal(view.onTables.length, 2);
    assert.equal(view.inQueue.length, 1);

    // Remove Table 1 -> now only 1 open table, 2 pairs in queue batch
    state = store.removeTable(state, 1);
    view = partition(state);
    assert.equal(view.onTables.length, 1);
    assert.equal(view.inQueue.length, 2);
  });

  it('Journey 11: Constraints and weights set to 0 are not factored in at all', () => {
    let state = createInitialState();
    state = store.updateConstraints(state, {
      cooldownSeconds: 0,
      autoMaxWait: false,
      maxWaitSeconds: 0,
      allowImmediateRematch: true,
    });

    // Extreme Elo gap (1000 vs 3000 = 2000 gap) + immediate post-match + long wait
    state = store.addPlayer(state, 'Low Player', 1000, 0);
    state = store.addPlayer(state, 'High Player', 3000, 0);

    // Play 5 consecutive matches with 0 cooldown and 0 max repeats
    for (let i = 0; i < 5; i++) {
      state = store.startMatch(state, 'low-player-1', 'high-player-1', 1);
      const mId = store.getActiveMatches(state)[0].id;
      state = store.completeMatch(state, mId, 11, 5).state;
    }

    // Advance event clock by 2 hours (7200s): with maxWaitSeconds = 0, nobody is overdue
    state = store.tickEventClock(state, 7_200_000);

    const diag = evaluateMatchups(
      state.players,
      state.matches,
      state.currentEvent.id,
      state.weights,
      state.constraints,
      2,
      state.scaledClockMs
    );

    assert.equal(diag.cooldownPlayerIds.length, 0, 'cooldownSeconds=0 must not put anyone on cooldown');
    assert.equal(diag.overduePlayerIds.length, 0, 'maxWaitSeconds=0 must not mark anyone overdue');
    assert.equal(diag.suggestions.length, 1);
    assert.equal(diag.suggestions[0].hasOverduePlayer, false);

    // Setting a heuristic weight to 0 excludes that factor completely from totalScore
    let wState = createInitialState();
    wState = store.updateConstraints(wState, {
      cooldownSeconds: 0,
      autoMaxWait: false,
      maxWaitSeconds: 0,
      allowImmediateRematch: true,
    });
    wState = store.addPlayer(wState, 'P A', 1500, 0);
    wState = store.addPlayer(wState, 'P B', 1900, 0); // 400 Elo diff
    wState = store.addPlayer(wState, 'P C', 1500, 0); // 0 Elo diff with A

    // With eloWeight = 0 (and equal wait/variety), A-B (diff 400) and A-C (diff 0) must have identical totalScore
    const noEloDiag = evaluateMatchups(
      wState.players,
      wState.matches,
      wState.currentEvent.id,
      { waitWeight: 0.5, eloWeight: 0, varietyWeight: 0.5 },
      wState.constraints,
      2,
      wState.scaledClockMs
    );
    const ab = noEloDiag.suggestions.find(
      (s) => [s.playerAId, s.playerBId].sort().join('::') === 'p-a-1::p-b-1'
    )!;
    const ac = noEloDiag.suggestions.find(
      (s) => [s.playerAId, s.playerBId].sort().join('::') === 'p-a-1::p-c-1'
    )!;
    assert.equal(ab.totalScore, ac.totalScore, 'eloWeight=0 must ignore Elo differences');
  });

  it('Journey 12: Event leaderboard weights 2/3 W-L rank (3-0 > 1-0) and 1/3 Elo-gained rank', () => {
    const makePlayer = (
      id: string,
      name: string,
      wins: number,
      losses: number,
      startingRating: number,
      rating: number
    ) => ({
      id,
      name,
      rating,
      startingRating,
      active: true,
      gamesPlayed: wins + losses,
      wins,
      losses,
      pointsFor: wins * 11,
      pointsAgainst: losses * 11,
      lastPlayedAt: null,
      joinedAt: 0,
    });

    const players = [
      makePlayer('p-three-zero', 'Three Zero', 3, 0, 1500, 1530), // W-L #1, Elo +30 (#2) -> 2/3*1 + 1/3*2 = 1.333
      makePlayer('p-one-zero', 'One Zero', 1, 0, 1500, 1515),     // W-L #2, Elo +15 (#3) -> 2/3*2 + 1/3*3 = 2.333
      makePlayer('p-upset', 'Upset King', 2, 2, 1300, 1365),      // W-L #3, Elo +65 (#1) -> 2/3*3 + 1/3*1 = 2.333
      makePlayer('p-unplayed', 'Bench', 0, 0, 1800, 1800),        // 0 games -> excluded
    ];

    const weighted = computeEventLeaderboard(players, 'weighted');
    assert.equal(weighted.length, 3);
    // 3-0 beats 1-0 on W-L rank AND takes #1 overall
    assert.equal(weighted[0].player.id, 'p-three-zero');
    assert.equal(weighted[0].winRank, 1);
    assert.equal(weighted[0].eloGainRank, 2);
    assert.ok(Math.abs(weighted[0].weightedRank - (2 / 3 * 1 + 1 / 3 * 2)) < 1e-9);
    // 1-0 outranks 2-2 on W-L tiebreak (both have weightedRank = 2.333, 1-0 has better winRank #2 vs #3)
    assert.equal(weighted[1].player.id, 'p-one-zero');
    assert.equal(weighted[2].player.id, 'p-upset');

    // Pure Elo-gained mode puts +65 Upset King at #1
    const byElo = computeEventLeaderboard(players, 'elo_gain');
    assert.equal(byElo[0].player.id, 'p-upset');
    assert.equal(byElo[0].eloGain, 65);

    // End-of-event awards: Top 3 podium + Most Elo Gained (+65) + Most Wins (3) + match achievements
    const sampleMatches = [
      {
        id: 'm1',
        eventId: 'evt1',
        tableNumber: 1,
        playerAId: 'p-three-zero',
        playerBId: 'p-upset',
        scoreA: 15,
        scoreB: 13,
        ratingBeforeA: 1500,
        ratingBeforeB: 1300,
        ratingDeltaA: 8,
        ratingDeltaB: -8,
        scoreMultiplier: 0.5,
        startedAt: 1000,
        completedAt: 2000,
        status: 'completed' as const,
      },
      {
        id: 'm2',
        eventId: 'evt1',
        tableNumber: 1,
        playerAId: 'p-upset',
        playerBId: 'p-three-zero',
        scoreA: 11,
        scoreB: 3,
        ratingBeforeA: 1300,
        ratingBeforeB: 1508,
        ratingDeltaA: 35,
        ratingDeltaB: -35,
        scoreMultiplier: 2.0,
        startedAt: 3000,
        completedAt: 4000,
        status: 'completed' as const,
      },
      {
        id: 'm3',
        eventId: 'evt1',
        tableNumber: 1,
        playerAId: 'p-upset',
        playerBId: 'p-one-zero',
        scoreA: 12,
        scoreB: 10,
        ratingBeforeA: 1335,
        ratingBeforeB: 1500,
        ratingDeltaA: 18,
        ratingDeltaB: -18,
        scoreMultiplier: 0.5,
        startedAt: 5000,
        completedAt: 6000,
        status: 'completed' as const,
      },
    ];
    const awards = computeEventAwards(players, sampleMatches);
    assert.equal(awards.podium.length, 3);
    assert.equal(awards.podium[0].player.id, 'p-three-zero');
    assert.equal(awards.mostEloGained?.eloGain, 65);
    assert.equal(awards.mostEloGained?.players[0].id, 'p-upset');
    assert.equal(awards.mostWins?.wins, 3);
    assert.equal(awards.mostWins?.players[0].id, 'p-three-zero');
    assert.equal(awards.marathonSet?.totalPoints, 28);
    assert.equal(awards.archNemesis?.players[0].id, 'p-upset');
    assert.equal(awards.giantSlayer?.winner.id, 'p-upset');
    assert.equal(awards.giantSlayer?.eloGap, 208);
    assert.equal(awards.biggestBlowout?.margin, 8);
    assert.equal(awards.hotStreak?.streak, 2);
    assert.equal(awards.hotStreak?.players[0].id, 'p-upset');
    assert.equal(awards.ironPaddle?.games, 4);
    assert.equal(awards.clutchFinisher?.clutchWins, 1);

    // Without sets past 11 or loser <= 3, Marathon Set and Biggest Blowout are omitted
    const mildAwards = computeEventAwards(players, [
      { ...sampleMatches[0], scoreA: 11, scoreB: 6 },
    ]);
    assert.equal(mildAwards.marathonSet, null);
    assert.equal(mildAwards.biggestBlowout, null);
  });
});
