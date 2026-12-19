import test from "node:test";
import assert from "node:assert/strict";

import {
  buildMlbTvUrl,
  getPlayerById,
  getSchedule,
  roleFromMlbPosition,
  searchPlayers,
  selectScheduleGames
} from "../lib/mlb.js";

test("MLB position data assigns clear roles and leaves unknown positions open", () => {
  assert.equal(
    roleFromMlbPosition({ position: "P", positionType: "Pitcher" }),
    "pitcher"
  );
  assert.equal(
    roleFromMlbPosition({ position: "LF", positionType: "Outfielder" }),
    "hitter"
  );
  assert.equal(
    roleFromMlbPosition({ position: "TWP", positionType: "Two-Way Player" }),
    "both"
  );
  assert.equal(
    roleFromMlbPosition({ position: "—", positionType: "Unknown" }),
    null
  );
});

test("player lookup restores missing position metadata by MLB player ID", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(input);
    assert.equal(url.pathname, "/api/v1/people/680776");
    return {
      ok: true,
      json: async () => ({
        people: [
          {
            id: 680776,
            fullName: "Jarren Duran",
            active: true,
            currentTeam: { id: 111, name: "Boston Red Sox" },
            primaryPosition: { abbreviation: "LF", type: "Outfielder" }
          }
        ]
      })
    };
  };

  try {
    const player = await getPlayerById(680776);
    assert.equal(player.position, "LF");
    assert.equal(player.positionType, "Outfielder");
    assert.equal(roleFromMlbPosition(player), "hitter");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("player search excludes players assigned to minor-league teams", async () => {
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (input) => {
    const url = new URL(input);
    const body =
      url.pathname === "/api/v1/teams"
        ? {
            teams: [
              { id: 158, name: "Milwaukee Brewers" },
              { id: 111, name: "Boston Red Sox" }
            ]
          }
        : {
            people: [
              {
                id: 694192,
                fullName: "Jackson Chourio",
                active: true,
                currentTeam: { id: 158, name: "Milwaukee Brewers" },
                primaryPosition: {
                  abbreviation: "LF",
                  type: "Outfielder"
                }
              },
              {
                id: 702693,
                fullName: "Jaison Chourio",
                active: true,
                currentTeam: { id: 402, name: "Akron RubberDucks" },
                primaryPosition: {
                  abbreviation: "OF",
                  type: "Outfielder"
                }
              }
            ]
          };

    return {
      ok: true,
      json: async () => body
    };
  };

  try {
    const players = await searchPlayers("Chourio");
    assert.deepEqual(
      players.map((player) => player.fullName),
      ["Jackson Chourio"]
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a late game from yesterday stays on the board after midnight", () => {
  const games = selectScheduleGames(
    [
      {
        date: "2026-07-03",
        games: [
          { gamePk: 1, status: { abstractGameState: "Final" } },
          { gamePk: 2, status: { abstractGameState: "Live" } },
          { gamePk: 3, status: { abstractGameState: "Preview" } }
        ]
      },
      {
        date: "2026-07-04",
        games: [
          { gamePk: 4, status: { abstractGameState: "Preview" } },
          { gamePk: 5, status: { abstractGameState: "Final" } }
        ]
      }
    ],
    "2026-07-04"
  );
  assert.deepEqual(
    games.map((game) => game.gamePk),
    [2, 4, 5]
  );
});

test("the schedule request covers yesterday and today", async () => {
  const originalFetch = globalThis.fetch;
  let requested;
  globalThis.fetch = async (input) => {
    requested = new URL(input);
    return { ok: true, json: async () => ({ dates: [] }) };
  };

  try {
    await getSchedule(new Date(2026, 6, 4, 0, 30));
    assert.equal(requested.searchParams.get("startDate"), "2026-07-03");
    assert.equal(requested.searchParams.get("endDate"), "2026-07-04");
    assert.equal(requested.searchParams.has("date"), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("MLB.TV game pages are built from the game ID", () => {
  assert.equal(buildMlbTvUrl(746123), "https://www.mlb.com/tv/g746123");
  assert.equal(buildMlbTvUrl("746123"), "https://www.mlb.com/tv/g746123");
  assert.equal(buildMlbTvUrl("abc"), null);
});
