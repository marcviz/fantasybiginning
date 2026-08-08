import test from "node:test";
import assert from "node:assert/strict";

import {
  getPlayerById,
  roleFromMlbPosition,
  searchPlayers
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
