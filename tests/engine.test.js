import test from "node:test";
import assert from "node:assert/strict";

import {
  buildFantasyEvents,
  filterRelevantGames,
  isLiveFeedFresh,
  selectBestSwitchEvent,
  shouldSwitch
} from "../lib/engine.js";

function makeFeed({
  gamePk = 123,
  batterId = 10,
  pitcherId = 20,
  onDeckId = 30,
  inHoleId = 40,
  inning = 7,
  awayRuns = 2,
  homeRuns = 2
} = {}) {
  return {
    gamePk,
    liveData: {
      plays: {
        currentPlay: {
          about: {
            atBatIndex: 51,
            inning,
            halfInning: "top",
            isComplete: false
          },
          matchup: {
            batter: { id: batterId, fullName: "Fantasy Hitter" },
            pitcher: { id: pitcherId, fullName: "Fantasy Pitcher" }
          }
        }
      },
      linescore: {
        currentInning: inning,
        currentInningOrdinal: `${inning}th`,
        inningHalf: "Top",
        balls: 2,
        strikes: 1,
        outs: 1,
        teams: {
          away: { runs: awayRuns },
          home: { runs: homeRuns }
        },
        offense: {
          batter: { id: batterId, fullName: "Fantasy Hitter" },
          onDeck: { id: onDeckId, fullName: "On-Deck Hitter" },
          inHole: { id: inHoleId, fullName: "In-Hole Hitter" }
        },
        defense: {
          pitcher: { id: pitcherId, fullName: "Fantasy Pitcher" }
        }
      }
    }
  };
}

const game = {
  gamePk: 123,
  teams: {
    away: { team: { id: 1, name: "Away Club" } },
    home: { team: { id: 2, name: "Home Club" } }
  }
};

test("a fantasy hitter at bat outranks a fantasy pitcher on the mound", () => {
  const roster = [
    { id: 10, fullName: "Fantasy Hitter", role: "hitter", enabled: true },
    { id: 20, fullName: "Fantasy Pitcher", role: "pitcher", enabled: true }
  ];

  const events = buildFantasyEvents({
    feed: makeFeed(),
    roster,
    game,
    settings: { switchOnDeck: false }
  });

  assert.equal(events[0].kind, "atBat");
  assert.equal(events[1].kind, "pitching");
  assert.ok(events[0].priority >= events[1].priority + 20);
  assert.equal(selectBestSwitchEvent(events).kind, "atBat");
});

test("pitcher-first mode makes a fantasy pitcher outrank active hitters", () => {
  const roster = [
    { id: 10, fullName: "Fantasy Hitter", role: "hitter", enabled: true },
    { id: 20, fullName: "Fantasy Pitcher", role: "pitcher", enabled: true },
    { id: 30, fullName: "On-Deck Hitter", role: "hitter", enabled: true }
  ];

  const events = buildFantasyEvents({
    feed: makeFeed(),
    roster,
    game,
    settings: { rolePreference: "pitchers", switchOnDeck: true }
  });
  const pitcher = events.find((event) => event.kind === "pitching");
  const batter = events.find((event) => event.kind === "atBat");

  assert.equal(selectBestSwitchEvent(events).kind, "pitching");
  assert.ok(pitcher.priority >= batter.priority + 20);
});

test("roster order breaks same-status ties before game leverage", () => {
  const roster = [
    { id: 11, fullName: "Top-Ranked Hitter", role: "hitter", enabled: true },
    { id: 10, fullName: "Second-Ranked Hitter", role: "hitter", enabled: true }
  ];
  const quietGameEvents = buildFantasyEvents({
    feed: makeFeed({
      gamePk: 124,
      batterId: 11,
      pitcherId: 99,
      onDeckId: null,
      inHoleId: null,
      inning: 2,
      awayRuns: 0,
      homeRuns: 7
    }),
    roster,
    game: { ...game, gamePk: 124 },
    settings: { rolePreference: "hitters" }
  });
  const lateCloseGameEvents = buildFantasyEvents({
    feed: makeFeed({
      gamePk: 125,
      batterId: 10,
      pitcherId: 98,
      onDeckId: null,
      inHoleId: null,
      inning: 9,
      awayRuns: 4,
      homeRuns: 4
    }),
    roster,
    game: { ...game, gamePk: 125 },
    settings: { rolePreference: "hitters" }
  });

  const best = selectBestSwitchEvent([
    ...quietGameEvents,
    ...lateCloseGameEvents
  ]);

  assert.equal(best.playerId, 11);
  assert.equal(best.rosterRank, 1);
});

test("on-deck hitters are visible but only switch-eligible when enabled", () => {
  const roster = [
    { id: 30, fullName: "On-Deck Hitter", role: "hitter", enabled: true }
  ];

  const passive = buildFantasyEvents({
    feed: makeFeed(),
    roster,
    game,
    settings: { switchOnDeck: false }
  });
  const active = buildFantasyEvents({
    feed: makeFeed(),
    roster,
    game,
    settings: { switchOnDeck: true }
  });

  assert.equal(passive[0].kind, "onDeck");
  assert.equal(passive[0].switchEligible, false);
  assert.equal(selectBestSwitchEvent(passive), null);
  assert.equal(active[0].switchEligible, true);
  assert.equal(selectBestSwitchEvent(active).kind, "onDeck");
});

test("an enabled on-deck event can immediately preempt a fantasy pitcher", () => {
  const roster = [
    { id: 20, fullName: "Fantasy Pitcher", role: "pitcher", enabled: true },
    { id: 30, fullName: "On-Deck Hitter", role: "hitter", enabled: true }
  ];
  const events = buildFantasyEvents({
    feed: makeFeed(),
    roster,
    game,
    settings: { switchOnDeck: true }
  });
  const onDeck = events.find((event) => event.kind === "onDeck");
  const pitching = events.find((event) => event.kind === "pitching");

  assert.ok(onDeck.priority >= pitching.priority + 20);
  assert.equal(
    shouldSwitch({
      currentEvent: pitching,
      nextEvent: { ...onDeck, gamePk: 124 },
      lastSwitchedAt: 99000,
      now: 100000,
      minimumDwellMs: 10000
    }),
    true
  );
});

test("player roles prevent hitter and pitcher false positives", () => {
  const roster = [
    { id: 10, fullName: "Fantasy Hitter", role: "pitcher", enabled: true },
    { id: 20, fullName: "Fantasy Pitcher", role: "hitter", enabled: true }
  ];

  const events = buildFantasyEvents({
    feed: makeFeed({ onDeckId: null, inHoleId: null }),
    roster,
    game
  });

  assert.deepEqual(events, []);
});

test("the linescore overrides a stale completed currentPlay batter", () => {
  const feed = makeFeed({ batterId: 10, onDeckId: 30 });
  feed.liveData.plays.currentPlay.about.isComplete = true;
  feed.liveData.linescore.offense.batter = {
    id: 99,
    fullName: "Current Hitter"
  };
  feed.liveData.linescore.offense.onDeck = {
    id: 10,
    fullName: "Fantasy Hitter"
  };

  const events = buildFantasyEvents({
    feed,
    roster: [
      { id: 10, fullName: "Fantasy Hitter", role: "hitter", enabled: true }
    ],
    game,
    settings: { switchOnDeck: true }
  });

  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "onDeck");
});

test("old MLB feed snapshots are rejected before event evaluation", () => {
  const now = Date.UTC(2026, 6, 18, 22, 10, 9);
  const freshFeed = { metaData: { timeStamp: "20260718_220930" } };
  const staleFeed = { metaData: { timeStamp: "20260718_214628" } };

  assert.equal(isLiveFeedFresh(freshFeed, now), true);
  assert.equal(isLiveFeedFresh(staleFeed, now), false);
});

test("a 20-point priority jump overrides the minimum dwell time", () => {
  const currentEvent = { gamePk: 1, priority: 80 };
  const nextEvent = { gamePk: 2, priority: 100 };

  assert.equal(
    shouldSwitch({
      currentEvent,
      nextEvent,
      lastSwitchedAt: 99000,
      now: 100000,
      minimumDwellMs: 10000
    }),
    true
  );
});

test("a mid-game gap with no active fantasy event still respects the dwell time", () => {
  // Regression test: shouldSwitch used to treat a null currentEvent (e.g.
  // the brief gap between two of your hitters' at-bats) as automatic
  // permission to switch, bypassing the dwell timer entirely and causing
  // the player tab to bounce between games.
  assert.equal(
    shouldSwitch({
      currentEvent: null,
      nextEvent: { gamePk: 2, priority: 100 },
      lastSwitchedAt: 95000,
      now: 100000,
      minimumDwellMs: 10000
    }),
    false
  );
  assert.equal(
    shouldSwitch({
      currentEvent: null,
      nextEvent: { gamePk: 2, priority: 100 },
      lastSwitchedAt: 89000,
      now: 100000,
      minimumDwellMs: 10000
    }),
    true
  );
});

test("the very first switch of a session is not held up by the dwell timer", () => {
  assert.equal(
    shouldSwitch({
      currentEvent: null,
      nextEvent: { gamePk: 2, priority: 100 },
      lastSwitchedAt: 0,
      now: 100000,
      minimumDwellMs: 10000
    }),
    true
  );
});

test("equal-priority events respect the minimum dwell time", () => {
  const currentEvent = { gamePk: 1, priority: 100 };
  const nextEvent = { gamePk: 2, priority: 100 };

  assert.equal(
    shouldSwitch({
      currentEvent,
      nextEvent,
      lastSwitchedAt: 95000,
      now: 100000,
      minimumDwellMs: 10000
    }),
    false
  );
  assert.equal(
    shouldSwitch({
      currentEvent,
      nextEvent,
      lastSwitchedAt: 89000,
      now: 100000,
      minimumDwellMs: 10000
    }),
    true
  );
});

test("relevant games are selected from player team IDs", () => {
  const games = [
    {
      gamePk: 1,
      teams: {
        away: { team: { id: 10 } },
        home: { team: { id: 11 } }
      }
    },
    {
      gamePk: 2,
      teams: {
        away: { team: { id: 20 } },
        home: { team: { id: 21 } }
      }
    }
  ];
  const roster = [{ id: 999, teamId: 21, role: "hitter", enabled: true }];

  assert.deepEqual(
    filterRelevantGames(games, roster).map((candidate) => candidate.gamePk),
    [2]
  );
  assert.equal(filterRelevantGames(games, roster, true).length, 2);
});

test("leaving a game waits for the linger window after its event ends", () => {
  const nextEvent = { gamePk: 2, priority: 110 };
  const base = {
    currentEvent: null,
    nextEvent,
    now: 100000,
    lastSwitchedAt: 50000,
    minimumDwellMs: 10000,
    currentGamePk: 1,
    lingerMs: 30000
  };

  assert.equal(shouldSwitch({ ...base, lastCurrentEventAt: 80000 }), false);
  assert.equal(shouldSwitch({ ...base, lastCurrentEventAt: 70000 }), true);
});

test("linger never shortens the minimum dwell time", () => {
  assert.equal(
    shouldSwitch({
      currentEvent: null,
      nextEvent: { gamePk: 2, priority: 110 },
      now: 100000,
      lastSwitchedAt: 95000,
      minimumDwellMs: 10000,
      currentGamePk: 1,
      lastCurrentEventAt: 0,
      lingerMs: 0
    }),
    false
  );
});

test("no switch is made when the best event is already on screen", () => {
  assert.equal(
    shouldSwitch({
      currentEvent: null,
      nextEvent: { gamePk: 1, priority: 110 },
      now: 100000,
      lastSwitchedAt: 10000,
      currentGamePk: 1
    }),
    false
  );
});

test("benched players do not create events or pull in their games", () => {
  const roster = [
    { id: 10, fullName: "Benched Hitter", role: "hitter", enabled: false, teamId: 1 }
  ];
  assert.deepEqual(buildFantasyEvents({ feed: makeFeed(), roster, game }), []);
  assert.deepEqual(filterRelevantGames([game], roster), []);
});
