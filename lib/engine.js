function roleMatches(player, role) {
  return Boolean(
    player?.enabled !== false &&
      (player?.role === role || player?.role === "both")
  );
}

function playerById(roster, id) {
  if (!id) return null;
  return roster.find((player) => Number(player.id) === Number(id)) || null;
}

function rosterRank(roster, id) {
  const index = roster.findIndex((player) => Number(player.id) === Number(id));
  return index >= 0 ? index + 1 : Number.MAX_SAFE_INTEGER;
}

function basePriorityFor(kind, rolePreference = "hitters") {
  const pitchersFirst = rolePreference === "pitchers";
  if (kind === "pitching") return pitchersFirst ? 110 : 80;
  if (kind === "atBat") return pitchersFirst ? 80 : 110;
  if (kind === "onDeck") return pitchersFirst ? 70 : 100;
  return 35;
}

function compareEvents(a, b) {
  const aBasePriority = Number(a.basePriority ?? a.priority ?? 0);
  const bBasePriority = Number(b.basePriority ?? b.priority ?? 0);
  const aRosterRank = Number(a.rosterRank ?? Number.MAX_SAFE_INTEGER);
  const bRosterRank = Number(b.rosterRank ?? Number.MAX_SAFE_INTEGER);

  return (
    bBasePriority - aBasePriority ||
    aRosterRank - bRosterRank ||
    Number(b.priority ?? 0) - Number(a.priority ?? 0) ||
    Number(a.gamePk) - Number(b.gamePk) ||
    String(a.playerName || "").localeCompare(String(b.playerName || ""))
  );
}

function parseMlbTimestamp(value) {
  const match = String(value || "").match(
    /^(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})$/
  );
  if (!match) return null;

  const [, year, month, day, hour, minute, second] = match;
  return Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second)
  );
}

export function isLiveFeedFresh(
  feed,
  now = Date.now(),
  maxAgeMs = 5 * 60 * 1000
) {
  const timestamp = parseMlbTimestamp(feed?.metaData?.timeStamp);
  if (timestamp === null) return true;

  const age = now - timestamp;
  return age >= -60 * 1000 && age <= maxAgeMs;
}

function ordinalContext(feed) {
  const linescore = feed?.liveData?.linescore || {};
  const play = feed?.liveData?.plays?.currentPlay || {};
  const inning = linescore.currentInning || play.about?.inning || 0;
  const half =
    linescore.inningHalf ||
    linescore.inningState ||
    play.about?.halfInning ||
    "";

  return {
    inning,
    inningLabel:
      linescore.currentInningOrdinal && half
        ? `${half} ${linescore.currentInningOrdinal}`
        : inning
          ? `${half} ${inning}`.trim()
          : "Live",
    balls: linescore.balls ?? 0,
    strikes: linescore.strikes ?? 0,
    outs: linescore.outs ?? 0
  };
}

function leverageBonus(feed) {
  const linescore = feed?.liveData?.linescore || {};
  const inning = Number(linescore.currentInning || 0);
  const awayRuns = Number(linescore.teams?.away?.runs);
  const homeRuns = Number(linescore.teams?.home?.runs);

  let bonus = inning >= 7 ? 4 : 0;
  if (Number.isFinite(awayRuns) && Number.isFinite(homeRuns)) {
    const margin = Math.abs(awayRuns - homeRuns);
    if (margin <= 1) bonus += 3;
    else if (margin <= 3) bonus += 1;
  }
  return bonus;
}

export function buildFantasyEvents({ feed, roster, game, settings = {} }) {
  const gamePk = Number(game?.gamePk || feed?.gamePk);
  const currentPlay = feed?.liveData?.plays?.currentPlay || {};
  const matchup = currentPlay.matchup || {};
  const linescore = feed?.liveData?.linescore || {};
  const context = ordinalContext(feed);
  const bonus = leverageBonus(feed);
  const events = [];
  const rolePreference =
    settings.rolePreference === "pitchers" ? "pitchers" : "hitters";

  // The linescore advances its offense fields as the next plate appearance
  // starts. currentPlay can briefly retain a completed matchup, so prefer the
  // linescore to avoid reporting the previous batter as still at bat.
  const currentBatter = linescore.offense?.batter || (
    currentPlay.about?.isComplete === false ? matchup.batter : null
  );
  const batter = playerById(roster, currentBatter?.id);
  if (roleMatches(batter, "hitter")) {
    const basePriority = basePriorityFor("atBat", rolePreference);
    events.push({
      gamePk,
      kind: "atBat",
      label: "AT BAT",
      playerId: batter.id,
      playerName: batter.fullName,
      basePriority,
      priority: basePriority + bonus,
      rosterRank: rosterRank(roster, batter.id),
      switchEligible: true,
      key: `${gamePk}:ab:${currentPlay.about?.atBatIndex ?? currentPlay.atBatIndex ?? "current"}:${batter.id}`,
      detail: `${context.inningLabel} · ${context.balls}-${context.strikes}, ${context.outs} out`
    });
  }

  const currentPitcher =
    linescore.defense?.pitcher ||
    (currentPlay.about?.isComplete === false ? matchup.pitcher : null);
  const pitcher = playerById(roster, currentPitcher?.id);
  if (roleMatches(pitcher, "pitcher")) {
    const basePriority = basePriorityFor("pitching", rolePreference);
    events.push({
      gamePk,
      kind: "pitching",
      label: "PITCHING",
      playerId: pitcher.id,
      playerName: pitcher.fullName,
      basePriority,
      priority: basePriority + bonus,
      rosterRank: rosterRank(roster, pitcher.id),
      switchEligible: true,
      key: `${gamePk}:pitcher:${pitcher.id}:${context.inning}:${String(
        linescore.inningHalf || currentPlay.about?.halfInning || ""
      ).toLowerCase()}`,
      detail: `${context.inningLabel} · ${context.outs} out`
    });
  }

  const onDeck = playerById(roster, linescore.offense?.onDeck?.id);
  if (roleMatches(onDeck, "hitter")) {
    const basePriority = basePriorityFor("onDeck", rolePreference);
    events.push({
      gamePk,
      kind: "onDeck",
      label: "ON DECK",
      playerId: onDeck.id,
      playerName: onDeck.fullName,
      basePriority,
      priority: basePriority + bonus,
      rosterRank: rosterRank(roster, onDeck.id),
      switchEligible: Boolean(settings.switchOnDeck),
      key: `${gamePk}:ondeck:${currentPlay.about?.atBatIndex ?? "current"}:${onDeck.id}`,
      detail: `${context.inningLabel} · preload opportunity`
    });
  }

  const inHole = playerById(roster, linescore.offense?.inHole?.id);
  if (roleMatches(inHole, "hitter")) {
    const basePriority = basePriorityFor("inHole", rolePreference);
    events.push({
      gamePk,
      kind: "inHole",
      label: "IN THE HOLE",
      playerId: inHole.id,
      playerName: inHole.fullName,
      basePriority,
      priority: basePriority,
      rosterRank: rosterRank(roster, inHole.id),
      switchEligible: false,
      key: `${gamePk}:inhole:${currentPlay.about?.atBatIndex ?? "current"}:${inHole.id}`,
      detail: `${context.inningLabel} · two batters away`
    });
  }

  return events.sort(compareEvents);
}

export function selectBestSwitchEvent(events) {
  return [...events]
    .filter((event) => event.switchEligible)
    .sort(compareEvents)[0] || null;
}

export function shouldSwitch({
  currentEvent,
  nextEvent,
  lastSwitchedAt = 0,
  now = Date.now(),
  minimumDwellMs = 10000,
  currentGamePk = null,
  lastCurrentEventAt = 0,
  lingerMs = 0
}) {
  if (!nextEvent) return false;

  const dwellComplete = now - lastSwitchedAt >= minimumDwellMs;

  if (!currentEvent) {
    // The game on screen has no active fantasy event right now, for example
    // the gap after your hitter's at-bat ends. That is not license to skip
    // the dwell timer, or the tab could bounce between games. Only the very
    // first switch of a monitoring session goes straight through.
    if (lastSwitchedAt === 0) return true;
    // Already showing the game with the best event: nothing to do.
    if (
      currentGamePk !== null &&
      currentGamePk !== undefined &&
      Number(currentGamePk) === Number(nextEvent.gamePk)
    ) {
      return false;
    }
    // The video stream runs 10-45 seconds behind MLB's data. When the event
    // on the current game ends in the data, it hasn't ended on screen yet,
    // so stay for the linger window before leaving. Every other game's
    // stream is delayed by the same amount, so arriving late in data time
    // still arrives on time in video time.
    const lingerComplete = now - lastCurrentEventAt >= lingerMs;
    return dwellComplete && lingerComplete;
  }

  if (Number(currentEvent.gamePk) === Number(nextEvent.gamePk)) return false;

  const priorityOverride = nextEvent.priority >= currentEvent.priority + 20;
  return dwellComplete || priorityOverride;
}

export function filterRelevantGames(games, roster, showAllGames = false) {
  if (showAllGames) return [...games];

  const teamIds = new Set(
    roster
      .filter((player) => player.enabled !== false && player.teamId)
      .map((player) => Number(player.teamId))
  );

  return games.filter((game) => {
    const awayId = Number(game?.teams?.away?.team?.id);
    const homeId = Number(game?.teams?.home?.team?.id);
    return teamIds.has(awayId) || teamIds.has(homeId);
  });
}

export function getLiveContext(feed) {
  const linescore = feed?.liveData?.linescore || {};
  const currentPlay = feed?.liveData?.plays?.currentPlay || {};
  const matchup = feed?.liveData?.plays?.currentPlay?.matchup || {};
  const context = ordinalContext(feed);

  return {
    ...context,
    batter:
      linescore.offense?.batter ||
      (currentPlay.about?.isComplete === false ? matchup.batter : null),
    pitcher:
      linescore.defense?.pitcher ||
      (currentPlay.about?.isComplete === false ? matchup.pitcher : null),
    onDeck: linescore.offense?.onDeck || null,
    inHole: linescore.offense?.inHole || null,
    awayRuns: linescore.teams?.away?.runs,
    homeRuns: linescore.teams?.home?.runs
  };
}
