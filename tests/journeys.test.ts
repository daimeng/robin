import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { calculateSetElo, validateSetScore } from '../src/engine/elo.ts';
import { buildViableMatchQueue, evaluateMatchups } from '../src/engine/matchmaker.ts';
import * as store from '../src/engine/store.ts';
import {
  createInitialState,
  exportStateToJson,
  parseImportedState,
} from '../src/services/storage.ts';

describe('Critical User Journeys', () => {
  it('Journey 1: Onboarding players (manual + CSV), slug IDs, matchmaking, and 11-point set completion', () => {
    let state = createInitialState();

    // Event clock does not advance before the first match starts
    state = store.tickEventClock(state, 60_000);
    assert.equal(state.scaledClockMs, 0);

    // Add players manually and via CSV (with duplicate name & punctuation)
    state = store.addPlayer(state, 'Alex Chen', 1500);
    state = store.addPlayersFromCsv(
      state,
      'Name,Elo\nAlex Chen,1500\nMary-Jane O\'Brien!,1520\nSam Rivera\n'
    );

    assert.equal(state.players.length, 4);
    assert.deepEqual(
      state.players.map((p) => p.id),
      ['chen-alex-1', 'chen-alex-2', 'obrien-maryjane-1', 'rivera-sam-1']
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
    state = store.startMatch(state, 'chen-alex-1', 'patel-maya-1', 1);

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

    state = store.startMatch(state, 'chen-alex-1', 'patel-maya-1', 2);

    // Cannot remove live Table 2
    state = store.removeTable(state, 2);
    assert.deepEqual(store.getEventTables(state), [1, 2, 3]);

    // Can remove open Table 1 (middle/front removal preserves [2, 3])
    state = store.removeTable(state, 1);
    assert.deepEqual(store.getEventTables(state), [2, 3]);

    // Cannot mark live player absent or remove them
    state = store.markPlayerAbsent(state, 'chen-alex-1');
    assert.equal(state.players.find((p) => p.id === 'chen-alex-1')!.active, true);
    state = store.removePlayer(state, 'chen-alex-1');
    assert.equal(state.players.length, 3);

    // Toggle all players absent leaves live players active, marks idle player absent
    state = store.toggleAllPlayersActive(state, false);
    assert.equal(state.players.find((p) => p.id === 'chen-alex-1')!.active, true);
    assert.equal(state.players.find((p) => p.id === 'patel-maya-1')!.active, true);
    assert.equal(state.players.find((p) => p.id === 'lee-jordan-1')!.active, false);
  });

  it('Journey 4: Strict constraints (3-min cooldown, max Elo gap, lockstep repeats max-diff-1, exponential Elo)', () => {
    // Exponential score impact: 11-9 much smaller than 11-6
    const tight = calculateSetElo(1500, 1500, 11, 9, true);
    const solid = calculateSetElo(1500, 1500, 11, 6, true);
    const off = calculateSetElo(1500, 1500, 11, 2, false);
    assert.ok(tight.deltaA * 2 <= solid.deltaA);
    assert.equal(off.deltaA, 16);
    assert.equal(validateSetScore(12, 10).valid, true);
    assert.equal(validateSetScore(13, 10).valid, false);

    let state = createInitialState();
    assert.equal(state.constraints.cooldownSeconds, 180);
    state = store.addPlayer(state, 'A One', 1500);
    state = store.addPlayer(state, 'B Two', 1500);
    state = store.addPlayer(state, 'C Three', 1500);
    state = store.addPlayer(state, 'D Four', 2400); // > 800 Elo gap from 1500

    // Complete A vs B at t = 0
    state = store.startMatch(state, 'one-a-1', 'two-b-1', 1);
    const mId = store.getActiveMatches(state)[0].id;
    state = store.completeMatch(state, mId, 11, 7).state;

    // Immediately after (t = 60s), A and B are on 3-minute (180s) cooldown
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
    assert.equal(diag.blockedByEloGap, 1); // C (1500) vs D (2400) blocked

    // After 3-min cooldown expires (t = 180s):
    // With allowImmediateRematch = false (default), A-B is blocked as an immediate rematch
    state = store.tickEventClock(state, 120_000);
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
    assert.equal(diag.blockedByEloGap, 3);
    assert.equal(diag.blockedByImmediateRematch, 1);
    assert.equal(diag.suggestions.length, 2); // A-C and B-C only

    // Enable allowImmediateRematch -> A-B (1 prior) is allowed within lockstep +1
    state = store.updateConstraints(state, { allowImmediateRematch: true });
    diag = evaluateMatchups(
      state.players,
      state.matches,
      state.currentEvent.id,
      state.weights,
      state.constraints,
      2,
      state.scaledClockMs
    );
    assert.equal(diag.blockedByImmediateRematch, 0);
    assert.equal(diag.lockstepFloor, 0);
    assert.equal(diag.blockedByLockstep, 0);

    // Complete a 2nd A vs B match; advance past cooldown -> A-B has 2 meetings while A-C & B-C have 0 -> blocked by lockstep
    state = store.startMatch(state, 'one-a-1', 'two-b-1', 1);
    const mId2 = store.getActiveMatches(state)[0].id;
    state = store.completeMatch(state, mId2, 11, 8).state;
    state = store.tickEventClock(state, 180_000);

    diag = evaluateMatchups(
      state.players,
      state.matches,
      state.currentEvent.id,
      state.weights,
      state.constraints,
      2,
      state.scaledClockMs
    );
    assert.equal(diag.lockstepFloor, 0);
    assert.equal(diag.blockedByLockstep, 1);
    assert.ok(diag.suggestions.every((s) => s.priorMeetings <= 1));
  });

  it('Journey 5: New event, saved pool carry-over with Elo collapse rounding toward 1500, and backup round-trip', () => {
    let state = createInitialState();
    state = store.addPlayer(state, 'High Player', 1503);
    state = store.addPlayer(state, 'Low Player', 1497);

    // Start new event: clears current pool, preserves knownPlayers, resets clock
    state = store.startNewEvent(state, 'Week 2');
    assert.equal(state.currentEvent.name, 'Week 2');
    assert.equal(state.players.length, 0);
    assert.equal(store.getAllKnownPlayers(state).length, 2);
    assert.equal(state.scaledClockMs, 0);

    // Add all saved players with 50% Elo collapse rounding toward 1500
    // 1503 -> 1500 + trunc(3 * 0.5) = 1501
    // 1497 -> 1500 + trunc(-3 * 0.5) = 1499
    state = store.addAllSavedPlayers(state, 50);
    assert.equal(state.players.find((p) => p.name === 'High Player')!.rating, 1501);
    assert.equal(state.players.find((p) => p.name === 'Low Player')!.rating, 1499);

    // JSON backup export & restore round-trip
    const json = exportStateToJson(state);
    const restored = parseImportedState(json);
    assert.equal(restored.currentEvent.name, 'Week 2');
    assert.equal(restored.players.length, 2);
    assert.equal(restored.players[0].rating, 1501);
  });

  it('Journey 6: maxMatchupRepeats = 0 allows unlimited repeats (both with and without lockstep)', () => {
    let state = createInitialState();
    state = store.updateConstraints(state, {
      cooldownSeconds: 0,
      maxMatchupRepeats: 0,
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
      assert.equal(diag.blockedByMaxRepeats, 0);
      assert.equal(diag.suggestions.length, 1);
      assert.equal(diag.suggestions[0].priorMeetings, i);

      state = store.startMatch(state, 'chen-alex-1', 'patel-maya-1', 1);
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
    assert.equal(diag4.blockedByMaxRepeats, 0);
    assert.equal(diag4.suggestions.length, 1);
    assert.equal(diag4.suggestions[0].priorMeetings, 3);
  });

  it('Journey 7: Undo completed match (both latest and earlier) accurately reverts Elo and stats', () => {
    let state = createInitialState();
    state = store.addPlayer(state, 'Alex Chen', 1500);
    state = store.addPlayer(state, 'Maya Patel', 1500);
    state = store.addPlayer(state, 'Jordan Lee', 1500);

    // Match 1: Alex beats Maya 11-5
    state = store.startMatch(state, 'chen-alex-1', 'patel-maya-1', 1, 1000);
    const m1Id = store.getActiveMatches(state)[0].id;
    state = store.completeMatch(state, m1Id, 11, 5, 2000).state;

    const alexAfterM1 = state.players.find((p) => p.id === 'chen-alex-1')!.rating;
    const mayaAfterM1 = state.players.find((p) => p.id === 'patel-maya-1')!.rating;
    assert.ok(alexAfterM1 > 1500 && mayaAfterM1 < 1500);

    // Match 2: Alex beats Jordan 11-7
    state = store.startMatch(state, 'chen-alex-1', 'lee-jordan-1', 1, 3000);
    const m2Id = store.getActiveMatches(state)[0].id;
    state = store.completeMatch(state, m2Id, 11, 7, 4000).state;

    // Undo latest match (Match 2): should restore exact post-M1 state
    state = store.undoMatch(state, m2Id);
    assert.equal(state.matches.length, 1);
    assert.equal(state.players.find((p) => p.id === 'chen-alex-1')!.rating, alexAfterM1);
    assert.equal(state.players.find((p) => p.id === 'lee-jordan-1')!.rating, 1500);
    assert.equal(state.players.find((p) => p.id === 'lee-jordan-1')!.gamesPlayed, 0);
    assert.equal(state.players.find((p) => p.id === 'lee-jordan-1')!.lastPlayedAt, null);

    // Re-add Match 2, then undo EARLIER Match 1 -> Match 2 should be replayed from 1500 vs 1500
    state = store.startMatch(state, 'chen-alex-1', 'lee-jordan-1', 1, 5000);
    const m2bId = store.getActiveMatches(state)[0].id;
    state = store.completeMatch(state, m2bId, 11, 7, 6000).state;

    state = store.undoMatch(state, m1Id);
    assert.equal(state.matches.length, 1);
    assert.equal(state.players.find((p) => p.id === 'patel-maya-1')!.rating, 1500);
    assert.equal(state.players.find((p) => p.id === 'patel-maya-1')!.gamesPlayed, 0);
    const expectedM2 = calculateSetElo(1500, 1500, 11, 7, true);
    assert.equal(
      state.players.find((p) => p.id === 'chen-alex-1')!.rating,
      1500 + expectedM2.deltaA
    );
    assert.equal(
      state.players.find((p) => p.id === 'lee-jordan-1')!.rating,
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
});
