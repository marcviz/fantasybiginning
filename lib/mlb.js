const API_ROOT = "https://statsapi.mlb.com/api";
let activeMlbTeamIdsPromise = null;

const SCHEDULE_FIELDS = [
  "dates",
  "date",
  "games",
  "gamePk",
  "gameDate",
  "gameNumber",
  "doubleHeader",
  "description",
  "status",
  "abstractGameState",
  "detailedState",
  "teams",
  "away",
  "home",
  "team",
  "id",
  "name",
  "score"
].join(",");

const LIVE_FIELDS = [
  "gamePk",
  "metaData",
  "timeStamp",
  "gameData",
  "status",
  "abstractGameState",
  "detailedState",
  "teams",
  "away",
  "home",
  "id",
  "name",
  "fullName",
  "liveData",
  "plays",
  "currentPlay",
  "matchup",
  "batter",
  "pitcher",
  "about",
  "atBatIndex",
  "isComplete",
  "inning",
  "halfInning",
  "result",
  "event",
  "description",
  "linescore",
  "currentInning",
  "currentInningOrdinal",
  "inningState",
  "inningHalf",
  "balls",
  "strikes",
  "outs",
  "offense",
  "onDeck",
  "inHole",
  "defense",
  "team",
  "runs"
].join(",");

async function requestJson(path, params = {}) {
  const url = new URL(`${API_ROOT}${path}`);

  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") {
      url.searchParams.set(key, String(value));
    }
  }

  const response = await fetch(url, {
    cache: "no-store",
    headers: { Accept: "application/json" }
  });

  if (!response.ok) {
    throw new Error(`MLB request failed (${response.status}).`);
  }

  return response.json();
}

async function getActiveMlbTeamIds() {
  if (!activeMlbTeamIdsPromise) {
    activeMlbTeamIdsPromise = requestJson("/v1/teams", {
      sportId: 1,
      activeStatus: "Y",
      fields: "teams,id"
    })
      .then(
        (data) =>
          new Set((data.teams || []).map((team) => Number(team.id)))
      )
      .catch((error) => {
        activeMlbTeamIdsPromise = null;
        throw error;
      });
  }

  return activeMlbTeamIdsPromise;
}

export function formatLocalDate(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function mapPlayer(person) {
  return {
    id: person.id,
    fullName: person.fullName,
    position: person.primaryPosition?.abbreviation || "—",
    positionType: person.primaryPosition?.type || "",
    teamId: person.currentTeam?.id || null,
    teamName: person.currentTeam?.name || "No current MLB team",
    active: person.active !== false
  };
}

export async function searchPlayers(query) {
  const [data, activeMlbTeamIds] = await Promise.all([
    requestJson("/v1/people/search", {
      names: query.trim(),
      sportIds: 1,
      active: true,
      hydrate: "currentTeam"
    }),
    getActiveMlbTeamIds()
  ]);

  return (data.people || [])
    .filter(
      (person) =>
        person.isPlayer !== false &&
        activeMlbTeamIds.has(Number(person.currentTeam?.id))
    )
    .map(mapPlayer);
}

export async function getPlayerById(playerId) {
  const data = await requestJson(`/v1/people/${Number(playerId)}`, {
    hydrate: "currentTeam"
  });
  const person = data.people?.[0];
  return person ? mapPlayer(person) : null;
}

export function previousLocalDate(date = new Date()) {
  const previous = new Date(date);
  previous.setDate(previous.getDate() - 1);
  return formatLocalDate(previous);
}

// Keeps every game listed for today plus any game from yesterday that is still
// being played, so a late game is not dropped when the local date rolls over
// at midnight.
export function selectScheduleGames(dates, today) {
  return (dates || []).flatMap((day) => {
    const games = day?.games || [];
    if (day?.date === today) return games;
    return games.filter((game) => game?.status?.abstractGameState === "Live");
  });
}

export async function getSchedule(now = new Date()) {
  const today = formatLocalDate(now);
  const data = await requestJson("/v1/schedule", {
    sportId: 1,
    startDate: previousLocalDate(now),
    endDate: today,
    fields: SCHEDULE_FIELDS
  });

  return selectScheduleGames(data.dates, today);
}

// MLB.TV game pages are addressed by MLB's game ID, so a route can be built
// without visiting the page first.
export function buildMlbTvUrl(gamePk) {
  const id = Number(gamePk);
  if (!Number.isInteger(id) || id <= 0) return null;
  return `https://www.mlb.com/tv/g${id}`;
}

export async function getLiveFeed(gamePk) {
  return requestJson(`/v1.1/game/${gamePk}/feed/live`, {
    fields: LIVE_FIELDS
  });
}

export function getGameTeams(game) {
  return {
    away: game?.teams?.away?.team || game?.gameData?.teams?.away || null,
    home: game?.teams?.home?.team || game?.gameData?.teams?.home || null
  };
}

const HITTER_POSITION_TYPES = new Set([
  "Catcher",
  "Infielder",
  "Outfielder",
  "Hitter"
]);

const HITTER_POSITIONS = new Set([
  "C",
  "1B",
  "2B",
  "3B",
  "SS",
  "IF",
  "LF",
  "CF",
  "RF",
  "OF",
  "DH",
  "PH",
  "PR"
]);

export function roleFromMlbPosition(player) {
  const position = String(player?.position || "").trim().toUpperCase();
  const positionType = String(player?.positionType || "").trim();

  if (position === "TWP" || positionType === "Two-Way Player") return "both";
  if (["P", "SP", "RP"].includes(position) || positionType === "Pitcher") {
    return "pitcher";
  }
  if (HITTER_POSITIONS.has(position) || HITTER_POSITION_TYPES.has(positionType)) {
    return "hitter";
  }
  return null;
}
