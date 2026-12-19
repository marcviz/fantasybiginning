import {
  buildMlbTvUrl,
  formatLocalDate,
  getGameTeams,
  getLiveFeed,
  getPlayerById,
  getSchedule,
  roleFromMlbPosition,
  searchPlayers
} from "./lib/mlb.js";
import {
  buildFantasyEvents,
  filterRelevantGames,
  getLiveContext,
  isLiveFeedFresh,
  selectBestSwitchEvent,
  shouldSwitch
} from "./lib/engine.js";

const DEFAULT_SETTINGS = {
  autoSwitch: false,
  switchOnDeck: true,
  rolePreference: "hitters",
  rosterCollapsed: false,
  showAllGames: false,
  minimumDwellSeconds: 10,
  lingerSeconds: 30,
  autoMlbRoutes: true,
  pollSeconds: 4
};

// Saved game pages are kept long enough to cover a late game that runs past
// midnight, then dropped because live-game addresses are temporary.
const ROUTE_MAX_AGE_MS = 36 * 60 * 60 * 1000;

const extensionAvailable = Boolean(globalThis.chrome?.runtime?.id);
if (
  !extensionAvailable &&
  new URLSearchParams(globalThis.location?.search || "").has("narrow")
) {
  document.documentElement.classList.add("narrow-preview");
}
const state = {
  roster: [],
  settings: { ...DEFAULT_SETTINGS },
  routes: {},
  playerTab: null,
  scheduleDate: null,
  allGames: [],
  games: [],
  liveByGame: new Map(),
  eventsByGame: new Map(),
  videoTabs: [],
  searchResults: [],
  activity: [],
  activeEventKeys: new Set(),
  monitoring: false,
  polling: false,
  pollPromise: null,
  focusInProgress: false,
  pollTimer: null,
  scheduleTimer: null,
  lastUpdatedAt: null,
  lastSwitchedAt: 0,
  lastCurrentEventAt: 0,
  currentGamePk: null,
  currentSwitchEvent: null,
  toastTimer: null
};

const elements = {};

function cacheElements() {
  for (const id of [
    "monitorButton",
    "monitorDot",
    "monitorStatus",
    "lastUpdated",
    "toast",
    "playerSearchForm",
    "playerSearch",
    "searchResults",
    "rosterPanel",
    "rosterCount",
    "rosterCollapseButton",
    "rosterContent",
    "rosterList",
    "refreshButton",
    "emptyGames",
    "gameList",
    "refreshTabsButton",
    "playerTabStatus",
    "playerTabSelect",
    "setPlayerTabButton",
    "tabSummary",
    "clearLogButton",
    "activityLog",
    "autoSwitch",
    "switchOnDeck",
    "rolePreference",
    "showAllGames",
    "minimumDwell",
    "lingerSeconds",
    "autoMlbRoutes"
  ]) {
    elements[id] = document.getElementById(id);
  }
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

// Replaces an element's markup only when it changed, and never while the user
// has a dropdown inside it focused (an open dropdown would otherwise snap back
// on every live refresh).
function setHtml(element, html) {
  if (element.__renderedHtml === html) return;
  const active = document.activeElement;
  if (active && active.tagName === "SELECT" && element.contains(active)) return;
  element.innerHTML = html;
  element.__renderedHtml = html;
}

const TRACKABLE_ROLES = new Set(["hitter", "pitcher", "both"]);

function normalizeRosterPlayer(player) {
  const detectedRole = roleFromMlbPosition(player);
  if (detectedRole) {
    return { ...player, role: detectedRole, roleSource: "mlb" };
  }
  if (player?.roleSource === "manual" && TRACKABLE_ROLES.has(player.role)) {
    return { ...player, roleSource: "manual" };
  }
  return { ...player, role: "unassigned", roleSource: "ambiguous" };
}

function roleLabel(role) {
  if (role === "pitcher") return "Pitcher";
  if (role === "both") return "Two-way";
  if (role === "hitter") return "Hitter";
  return "Choose role";
}

async function applyRosterMetadataRefresh(playersToRefresh) {
  if (!playersToRefresh.length) return false;

  const results = await Promise.allSettled(
    playersToRefresh.map((player) => getPlayerById(player.id))
  );
  let changed = false;

  results.forEach((result, index) => {
    if (result.status !== "fulfilled" || !result.value) return;
    const target = playersToRefresh[index];
    const refreshed = result.value;
    const detectedRole = roleFromMlbPosition(refreshed);
    const refreshedTeamId = refreshed.teamId ? Number(refreshed.teamId) : target.teamId;

    if (
      refreshedTeamId !== target.teamId ||
      (refreshed.position && refreshed.position !== target.position) ||
      (refreshed.fullName && refreshed.fullName !== target.fullName)
    ) {
      changed = true;
    }

    target.fullName = refreshed.fullName || target.fullName;
    target.position = refreshed.position || target.position;
    target.positionType = refreshed.positionType || target.positionType;
    target.teamId = refreshedTeamId;
    target.teamName = refreshed.teamName || target.teamName;
    if (detectedRole) {
      target.role = detectedRole;
      target.roleSource = "mlb";
    }
  });

  return changed;
}

async function refreshMissingRosterMetadata() {
  return applyRosterMetadataRefresh(
    state.roster.filter((player) => player.id && !roleFromMlbPosition(player))
  );
}

async function refreshAllRosterMetadata() {
  // Unlike refreshMissingRosterMetadata (which only re-fetches players whose
  // role can't currently be resolved), this refreshes every roster player's
  // position AND team from MLB. Without it, a player's cached teamId never
  // updates after a trade, so filterRelevantGames silently stops finding
  // their new team's games — the extension looks like it "just stopped
  // working" for that player. Called at most once per day (see
  // loadStoredState) since it's one MLB request per roster player.
  return applyRosterMetadataRefresh(state.roster.filter((player) => player.id));
}

function isSupportedPlaybackUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return (
      url.protocol === "https:" &&
      (/(^|\.)espn\.com$/i.test(url.hostname) || /(^|\.)mlb\.com$/i.test(url.hostname))
    );
  } catch {
    return false;
  }
}

function clockTime(date = new Date()) {
  return new Intl.DateTimeFormat(undefined, {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit"
  }).format(date);
}

function showToast(message, isError = false) {
  clearTimeout(state.toastTimer);
  elements.toast.textContent = message;
  elements.toast.classList.toggle("is-error", isError);
  elements.toast.hidden = false;
  state.toastTimer = setTimeout(() => {
    elements.toast.hidden = true;
  }, 5000);
}

async function sendMessage(message) {
  if (!extensionAvailable) {
    if (message.type === "LIST_VIDEO_TABS") {
      return { ok: true, tabs: state.videoTabs };
    }
    if (message.type === "GET_VIDEO_TAB") {
      const tab = state.videoTabs.find((candidate) => candidate.id === message.tabId);
      return tab ? { ok: true, tab } : { ok: false, error: "Player tab not found." };
    }
    return { ok: true, tabId: state.playerTab?.tabId };
  }
  return chrome.runtime.sendMessage(message);
}

async function saveLocal() {
  if (!extensionAvailable) return;
  await chrome.storage.local.set({
    roster: state.roster,
    settings: state.settings,
    activity: state.activity.slice(0, 30)
  });
}

async function savePlaybackState() {
  if (!extensionAvailable) return;
  await chrome.storage.local.set({
    gameRoutes: state.routes,
    playerTab: state.playerTab,
    playbackDate: formatLocalDate()
  });
}

function normalizeStoredRoutes(value, legacySavedAt = 0, now = Date.now()) {
  const routes = {};
  for (const [gamePk, route] of Object.entries(value || {})) {
    if (!isSupportedPlaybackUrl(route?.url)) continue;
    const savedAt = Number(route.savedAt) || legacySavedAt;
    if (!savedAt || now - savedAt > ROUTE_MAX_AGE_MS) continue;
    routes[gamePk] = {
      url: route.url,
      title: route.title || "Saved ESPN/MLB game page",
      provider: route.provider || (route.url.includes("espn.com") ? "espn" : "mlb"),
      savedAt
    };
  }
  return routes;
}

function isMlbPlayerTab() {
  try {
    return /(^|\.)mlb\.com$/i.test(new URL(state.playerTab?.url || "").hostname);
  } catch {
    return false;
  }
}

// A saved page always wins. Without one, an MLB.TV player tab can go straight
// to the game's MLB.TV page, built from the game ID.
function routeFor(gamePk) {
  const saved = state.routes[String(gamePk)];
  if (saved) return saved;
  if (!state.settings.autoMlbRoutes || !isMlbPlayerTab()) return null;
  const url = buildMlbTvUrl(gamePk);
  return url
    ? { url, title: `MLB.TV game ${gamePk}`, provider: "mlb", auto: true }
    : null;
}

async function loadStoredState() {
  if (!extensionAvailable) return;

  const [local, session] = await Promise.all([
    chrome.storage.local.get([
      "roster",
      "settings",
      "activity",
      "settingsSchemaVersion",
      "gameRoutes",
      "playerTab",
      "playbackDate",
      "rosterMetadataRefreshedDate"
    ]),
    chrome.storage.session.get(["gameRoutes", "playerTab"])
  ]);

  state.roster = Array.isArray(local.roster)
    ? local.roster.map(normalizeRosterPlayer)
    : [];
  state.settings = { ...DEFAULT_SETTINGS, ...(local.settings || {}) };
  const settingsSchemaVersion = Number(local.settingsSchemaVersion || 0);
  const hasValidRolePreference = ["hitters", "pitchers"].includes(
    state.settings.rolePreference
  );
  if (settingsSchemaVersion < 2) {
    state.settings.switchOnDeck = true;
  }
  if (settingsSchemaVersion < 3 || !hasValidRolePreference) {
    state.settings.rolePreference = "hitters";
  }
  if (settingsSchemaVersion < 4) {
    state.settings.rosterCollapsed = false;
  } else {
    state.settings.rosterCollapsed = Boolean(state.settings.rosterCollapsed);
  }
  // Catching a mid-season trade only requires checking once a day — refetch
  // every roster player's full metadata (position + team) the first time the
  // panel opens on a given date, and fall back to the narrower "unresolved
  // role only" refresh on later opens the same day so we're not re-hitting
  // the MLB people endpoint for the whole roster every time the panel opens.
  const today = formatLocalDate();
  const rosterMetadataStale = local.rosterMetadataRefreshedDate !== today;
  const rosterMetadataRefreshed = rosterMetadataStale
    ? await refreshAllRosterMetadata()
    : await refreshMissingRosterMetadata();
  if (
    settingsSchemaVersion < 4 ||
    !hasValidRolePreference ||
    rosterMetadataRefreshed ||
    rosterMetadataStale
  ) {
    await chrome.storage.local.set({
      roster: state.roster,
      settings: state.settings,
      settingsSchemaVersion: 4,
      rosterMetadataRefreshedDate: today
    });
  }
  state.activity = Array.isArray(local.activity) ? local.activity.slice(0, 30) : [];
  // Routes saved before version 0.4 have no timestamp; treat them as saved at
  // the start of their stored date.
  const legacySavedAt = local.playbackDate
    ? new Date(`${local.playbackDate}T00:00:00`).getTime() || 0
    : 0;
  const storedPlayerTab = local.playerTab || session.playerTab;
  state.routes = normalizeStoredRoutes(
    { ...(session.gameRoutes || {}), ...(local.gameRoutes || {}) },
    legacySavedAt
  );
  state.playerTab = Number.isInteger(storedPlayerTab?.tabId)
    ? {
        tabId: storedPlayerTab.tabId,
        title: storedPlayerTab.title || `Tab ${storedPlayerTab.tabId}`,
        url: storedPlayerTab.url || ""
      }
    : null;
}

function setupEventListeners() {
  elements.monitorButton.addEventListener("click", () => {
    if (state.monitoring) stopMonitoring();
    else startMonitoring();
  });

  elements.rosterCollapseButton.addEventListener("click", async () => {
    state.settings.rosterCollapsed = !state.settings.rosterCollapsed;
    await saveLocal();
    renderRosterPanel();
  });

  elements.refreshButton.addEventListener("click", () => syncOnce(true));
  elements.refreshTabsButton.addEventListener("click", () => refreshVideoTabs(true));
  elements.setPlayerTabButton.addEventListener("click", async () => {
    const tabId = Number(elements.playerTabSelect.value);
    if (!Number.isInteger(tabId) || !tabId) {
      showToast("Choose an ESPN or MLB.TV tab first.", true);
      return;
    }
    await setPlayerTab(tabId);
  });

  elements.playerSearchForm.addEventListener("submit", handlePlayerSearch);

  elements.searchResults.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-add-search-result]");
    if (!button) return;
    const player = state.searchResults[Number(button.dataset.addSearchResult)];
    if (player) await addPlayer(player);
  });

  elements.rosterList.addEventListener("click", async (event) => {
    const moveButton = event.target.closest("[data-move-player]");
    if (moveButton) {
      const playerId = Number(moveButton.dataset.movePlayer);
      const currentIndex = state.roster.findIndex(
        (player) => Number(player.id) === playerId
      );
      const direction = moveButton.dataset.direction === "up" ? -1 : 1;
      const targetIndex = currentIndex + direction;
      if (
        currentIndex < 0 ||
        targetIndex < 0 ||
        targetIndex >= state.roster.length
      ) {
        return;
      }

      [state.roster[currentIndex], state.roster[targetIndex]] = [
        state.roster[targetIndex],
        state.roster[currentIndex]
      ];
      await saveLocal();
      evaluateEvents();
      renderAll();
      showToast(
        `${state.roster[targetIndex].fullName} is now roster priority ${targetIndex + 1}.`
      );
      return;
    }

    const toggleButton = event.target.closest("[data-toggle-player]");
    if (toggleButton) {
      const player = state.roster.find(
        (candidate) => Number(candidate.id) === Number(toggleButton.dataset.togglePlayer)
      );
      if (!player) return;
      player.enabled = player.enabled === false;
      await saveLocal();
      applyRelevantGames();
      evaluateEvents();
      renderAll();
      showToast(
        player.enabled
          ? `${player.fullName} is active and will be tracked.`
          : `${player.fullName} is on the bench and won't trigger switches.`
      );
      if (state.monitoring) await syncOnce(false);
      return;
    }

    const removeButton = event.target.closest("[data-remove-player]");
    if (!removeButton) return;
    const playerId = Number(removeButton.dataset.removePlayer);
    state.roster = state.roster.filter((player) => Number(player.id) !== playerId);
    await saveLocal();
    applyRelevantGames();
    renderAll();
    if (state.monitoring) await syncOnce(true);
  });

  elements.rosterList.addEventListener("change", async (event) => {
    const roleSelect = event.target.closest("[data-player-role]");
    if (!roleSelect) return;
    const player = state.roster.find(
      (candidate) => Number(candidate.id) === Number(roleSelect.dataset.playerRole)
    );
    if (!player) return;
    if (!TRACKABLE_ROLES.has(roleSelect.value)) return;
    player.role = roleSelect.value;
    player.roleSource = "manual";
    await saveLocal();
    if (state.monitoring) await syncOnce(false);
    else renderAll();
  });

  elements.gameList.addEventListener("click", async (event) => {
    const focusButton = event.target.closest("[data-focus-game]");
    if (focusButton) {
      const gamePk = Number(focusButton.dataset.focusGame);
      await focusGame(gamePk, null, true);
      return;
    }

    const captureButton = event.target.closest("[data-capture-route]");
    if (captureButton) {
      await captureCurrentRoute(Number(captureButton.dataset.captureRoute));
      return;
    }

    const clearRouteButton = event.target.closest("[data-clear-route]");
    if (clearRouteButton) {
      delete state.routes[String(clearRouteButton.dataset.clearRoute)];
      await savePlaybackState();
      renderAll();
      showToast("Saved game route removed.");
      return;
    }

    const trackButton = event.target.closest("[data-track-live-player]");
    if (trackButton) {
      await trackLivePlayer(
        Number(trackButton.dataset.gamePk),
        trackButton.dataset.trackLivePlayer
      );
    }
  });

  document.querySelectorAll("[data-provider]").forEach((button) => {
    button.addEventListener("click", async () => {
      const response = await sendMessage({
        type: "OPEN_WATCH_PAGE",
        provider: button.dataset.provider,
        tabId: state.playerTab?.tabId
      });
      if (!response?.ok) {
        showToast(response?.error || "Could not open the watch page.", true);
        return;
      }
      await setPlayerTab(response.tabId, false);
      showToast(
        `Opened ${button.dataset.provider === "mlb" ? "MLB.TV" : "ESPN"} in the player tab.`
      );
    });
  });

  elements.clearLogButton.addEventListener("click", async () => {
    state.activity = [];
    await saveLocal();
    renderActivity();
  });

  elements.autoSwitch.addEventListener("change", async () => {
    state.settings.autoSwitch = elements.autoSwitch.checked;
    await saveLocal();
    if (state.settings.autoSwitch && !state.monitoring) {
      const started = await startMonitoring();
      if (!started) {
        state.settings.autoSwitch = false;
        await saveLocal();
        renderSettings();
        return;
      }
      showToast("Automatic switching enabled and monitoring started.");
    } else {
      showToast(
        state.settings.autoSwitch
          ? "Automatic switching enabled."
          : "Automatic switching paused; live monitoring is still running."
      );
      evaluateEvents();
    }
  });

  elements.switchOnDeck.addEventListener("change", async () => {
    state.settings.switchOnDeck = elements.switchOnDeck.checked;
    await saveLocal();
    evaluateEvents();
    renderGames();
  });

  elements.rolePreference.addEventListener("change", async () => {
    state.settings.rolePreference =
      elements.rolePreference.value === "pitchers" ? "pitchers" : "hitters";
    await saveLocal();
    evaluateEvents();
    renderGames();
    showToast(
      state.settings.rolePreference === "pitchers"
        ? "Pitchers now take priority over hitters."
        : "Hitters now take priority over pitchers."
    );
  });

  elements.showAllGames.addEventListener("change", async () => {
    state.settings.showAllGames = elements.showAllGames.checked;
    await saveLocal();
    applyRelevantGames();
    renderAll();
    await syncOnce(true);
  });

  elements.minimumDwell.addEventListener("change", async () => {
    state.settings.minimumDwellSeconds = Number(elements.minimumDwell.value);
    await saveLocal();
  });

  elements.lingerSeconds.addEventListener("change", async () => {
    state.settings.lingerSeconds = Number(elements.lingerSeconds.value);
    await saveLocal();
  });

  elements.autoMlbRoutes.addEventListener("change", async () => {
    state.settings.autoMlbRoutes = elements.autoMlbRoutes.checked;
    await saveLocal();
    evaluateEvents();
    renderAll();
  });
}

async function handlePlayerSearch(event) {
  event.preventDefault();
  const query = elements.playerSearch.value.trim();
  if (!query) return;

  const submit = elements.playerSearchForm.querySelector("button");
  submit.disabled = true;
  submit.textContent = "Finding…";
  elements.searchResults.innerHTML =
    '<p class="helper-text">Searching the active MLB player directory…</p>';

  try {
    state.searchResults = await searchPlayers(query);
    renderSearchResults();
  } catch (error) {
    elements.searchResults.innerHTML = `<p class="helper-text">${escapeHtml(
      error instanceof Error ? error.message : String(error)
    )}</p>`;
  } finally {
    submit.disabled = false;
    submit.textContent = "Find";
  }
}

function renderSearchResults(emptyMessage = "No active MLB players matched that search.") {
  if (!state.searchResults.length) {
    elements.searchResults.innerHTML = `<p class="helper-text">${escapeHtml(
      emptyMessage
    )}</p>`;
    return;
  }

  elements.searchResults.innerHTML = state.searchResults
    .slice(0, 8)
    .map(
      (player, index) => `
        <div class="search-result">
          <div class="search-result-info">
            <strong>${escapeHtml(player.fullName)}</strong>
            <small>${escapeHtml(player.teamName)} · ${escapeHtml(player.position)}</small>
          </div>
          <button class="mini-button" type="button" data-add-search-result="${index}">
            Add
          </button>
        </div>
      `
    )
    .join("");
}

async function addPlayer(player, forcedRole = null) {
  const existing = state.roster.find(
    (candidate) => Number(candidate.id) === Number(player.id)
  );
  const detectedRole = roleFromMlbPosition(player);
  const role = forcedRole || detectedRole || "unassigned";
  const roleSource = forcedRole
    ? "manual"
    : detectedRole
      ? "mlb"
      : "ambiguous";

  if (existing) {
    if (forcedRole && existing.role !== role && existing.role !== "both") {
      existing.role = "both";
      existing.roleSource = "manual";
      await saveLocal();
      renderRoster();
      showToast(`${existing.fullName} is now tracked as a hitter and pitcher.`);
    } else {
      showToast(`${existing.fullName} is already on your roster.`);
    }
    return;
  }

  state.roster.push({
    id: Number(player.id),
    fullName: player.fullName,
    position: player.position || "—",
    positionType: player.positionType || "",
    teamId: player.teamId ? Number(player.teamId) : null,
    teamName: player.teamName || "No current MLB team",
    role,
    roleSource,
    enabled: true
  });

  state.searchResults = state.searchResults.filter(
    (result) => Number(result.id) !== Number(player.id)
  );
  await saveLocal();
  applyRelevantGames();
  renderAll();
  renderSearchResults("All matching players have been added.");
  showToast(
    role === "unassigned"
      ? `${player.fullName} added. Choose a role to begin tracking.`
      : `${player.fullName} added as ${roleLabel(role).toLowerCase()}.`
  );

  if (state.monitoring) await syncOnce(true);
}

function renderRoleControl(player) {
  if (player.roleSource === "mlb" && TRACKABLE_ROLES.has(player.role)) {
    return `
      <span
        class="role-badge"
        title="Assigned automatically from MLB position data"
        aria-label="${escapeHtml(roleLabel(player.role))}, assigned from MLB data"
      >${escapeHtml(roleLabel(player.role))}</span>
    `;
  }

  const selectedRole = TRACKABLE_ROLES.has(player.role) ? player.role : "";
  return `
    <label class="sr-only" for="role-${player.id}">Role for ${escapeHtml(
      player.fullName
    )}</label>
    <select
      id="role-${player.id}"
      class="manual-role-select"
      data-player-role="${player.id}"
    >
      <option value="" ${selectedRole ? "" : "selected"} disabled hidden>Choose role</option>
      <option value="hitter" ${selectedRole === "hitter" ? "selected" : ""}>Hitter</option>
      <option value="pitcher" ${selectedRole === "pitcher" ? "selected" : ""}>Pitcher</option>
      <option value="both" ${selectedRole === "both" ? "selected" : ""}>Both</option>
    </select>
  `;
}

function renderRoster() {
  const activeCount = state.roster.filter((player) => player.enabled !== false).length;
  elements.rosterCount.textContent =
    activeCount === state.roster.length
      ? String(state.roster.length)
      : `${activeCount}/${state.roster.length}`;
  elements.rosterCount.title = `${activeCount} active, ${
    state.roster.length - activeCount
  } on the bench`;

  if (!state.roster.length) {
    setHtml(
      elements.rosterList,
      '<p class="helper-text">No players added yet. Start with the players in today’s active fantasy lineup.</p>'
    );
    return;
  }

  setHtml(elements.rosterList, state.roster
    .map(
      (player, index) => `
        <div class="roster-player ${player.enabled === false ? "is-benched" : ""}">
          <div class="roster-player-main">
            <span class="roster-rank" aria-label="Roster priority ${index + 1}">${
              index + 1
            }</span>
            <div class="roster-player-info">
              <strong>${escapeHtml(player.fullName)}</strong>
              <small>${escapeHtml(player.teamName)} · ${escapeHtml(player.position)}</small>
            </div>
          </div>
          <div class="roster-controls">
            <div class="rank-controls" aria-label="Change priority for ${escapeHtml(
              player.fullName
            )}">
              <button
                class="rank-button"
                type="button"
                title="Move ${escapeHtml(player.fullName)} up"
                aria-label="Move ${escapeHtml(player.fullName)} up"
                data-move-player="${player.id}"
                data-direction="up"
                ${index === 0 ? "disabled" : ""}
              >&#8593;</button>
              <button
                class="rank-button"
                type="button"
                title="Move ${escapeHtml(player.fullName)} down"
                aria-label="Move ${escapeHtml(player.fullName)} down"
                data-move-player="${player.id}"
                data-direction="down"
                ${index === state.roster.length - 1 ? "disabled" : ""}
              >&#8595;</button>
            </div>
            ${renderRoleControl(player)}
            <button
              class="bench-button ${player.enabled === false ? "is-benched" : ""}"
              type="button"
              title="${
                player.enabled === false
                  ? `Move ${escapeHtml(player.fullName)} back to active`
                  : `Move ${escapeHtml(player.fullName)} to the bench`
              }"
              aria-pressed="${player.enabled === false ? "false" : "true"}"
              data-toggle-player="${player.id}"
            >${player.enabled === false ? "Bench" : "Active"}</button>
            <button
              class="remove-button"
              type="button"
              title="Remove ${escapeHtml(player.fullName)}"
              aria-label="Remove ${escapeHtml(player.fullName)}"
              data-remove-player="${player.id}"
            >×</button>
          </div>
        </div>
      `
    )
    .join(""));
}

function applyRelevantGames() {
  state.games = filterRelevantGames(
    state.allGames,
    state.roster,
    state.settings.showAllGames
  );

  const relevantGameIds = new Set(state.games.map((game) => Number(game.gamePk)));
  for (const gamePk of state.liveByGame.keys()) {
    if (!relevantGameIds.has(Number(gamePk))) {
      state.liveByGame.delete(gamePk);
      state.eventsByGame.delete(gamePk);
    }
  }
}

async function refreshSchedule() {
  const now = new Date();
  state.allGames = await getSchedule(now);
  state.scheduleDate = formatLocalDate(now);
  applyRelevantGames();
}

async function refreshScheduleInBackground() {
  try {
    await refreshSchedule();
    renderAll();
  } catch (error) {
    console.warn("Scheduled MLB schedule refresh failed.", error);
  }
}

function isLiveGame(game) {
  const abstractState = game?.status?.abstractGameState;
  const detailedState = game?.status?.detailedState || "";
  return (
    abstractState === "Live" ||
    /in progress|warmup|manager challenge|review/i.test(detailedState)
  );
}

async function pollLiveGames() {
  if (state.pollPromise) return state.pollPromise;

  state.pollPromise = performLivePoll();
  try {
    return await state.pollPromise;
  } finally {
    state.pollPromise = null;
  }
}

async function performLivePoll() {
  state.polling = true;

  try {
    if (!state.scheduleDate || state.scheduleDate !== formatLocalDate()) {
      await refreshSchedule();
    }

    const liveGames = state.games.filter(isLiveGame);
    const results = await Promise.allSettled(
      liveGames.map(async (game) => ({
        gamePk: Number(game.gamePk),
        feed: await getLiveFeed(game.gamePk)
      }))
    );

    let successfulFeeds = 0;
    let staleFeeds = 0;
    const liveGameIds = new Set(liveGames.map((game) => Number(game.gamePk)));

    for (const gamePk of state.liveByGame.keys()) {
      if (!liveGameIds.has(Number(gamePk))) {
        state.liveByGame.delete(gamePk);
        state.eventsByGame.delete(gamePk);
      }
    }

    for (let index = 0; index < results.length; index += 1) {
      const result = results[index];
      const gamePk = Number(liveGames[index].gamePk);
      if (
        result.status === "fulfilled" &&
        isLiveFeedFresh(result.value.feed)
      ) {
        state.liveByGame.set(gamePk, result.value.feed);
        successfulFeeds += 1;
      } else {
        state.liveByGame.delete(gamePk);
        state.eventsByGame.delete(gamePk);
        if (result.status === "fulfilled") staleFeeds += 1;
      }
    }

    state.lastUpdatedAt = new Date();
    evaluateEvents();
    renderAll();

    if (liveGames.length && successfulFeeds === 0) {
      showToast(
        staleFeeds
          ? "MLB live data is stale, so switching is paused until a fresh update arrives."
          : "MLB live data could not be refreshed. Retrying automatically.",
        true
      );
    }
  } catch (error) {
    showToast(
      error instanceof Error ? error.message : "Could not refresh MLB data.",
      true
    );
  } finally {
    state.polling = false;
    renderStatus();
  }
}

async function syncOnce(showConfirmation = false) {
  try {
    await refreshSchedule();
    await refreshVideoTabs(false);
    if (state.pollPromise) await state.pollPromise;
    await pollLiveGames();
    if (showConfirmation) showToast("Schedule, live data, and stream tabs refreshed.");
  } catch (error) {
    showToast(
      error instanceof Error ? error.message : "Could not refresh the prototype.",
      true
    );
  }
}

async function startMonitoring() {
  if (state.monitoring) return true;

  if (!state.roster.length && !state.settings.showAllGames) {
    showToast("Add at least one player, or enable “Show every MLB game” for testing.", true);
    return false;
  }

  clearInterval(state.pollTimer);
  clearInterval(state.scheduleTimer);
  state.monitoring = true;
  state.activeEventKeys = new Set();
  renderStatus();
  logActivity("Monitoring started.");
  await syncOnce(false);

  state.pollTimer = setInterval(
    pollLiveGames,
    Math.max(3, Number(state.settings.pollSeconds)) * 1000
  );
  state.scheduleTimer = setInterval(refreshScheduleInBackground, 60000);
  return true;
}

function stopMonitoring() {
  clearInterval(state.pollTimer);
  clearInterval(state.scheduleTimer);
  state.pollTimer = null;
  state.scheduleTimer = null;
  state.monitoring = false;
  sendMessage({ type: "SET_BADGE", text: "" });
  logActivity("Monitoring stopped.");
  renderAll();
}

function evaluateEvents() {
  const allEvents = [];

  for (const game of state.games) {
    const gamePk = Number(game.gamePk);
    const feed = state.liveByGame.get(gamePk);
    if (!feed) {
      state.eventsByGame.set(gamePk, []);
      continue;
    }

    const events = buildFantasyEvents({
      feed,
      roster: state.roster,
      game,
      settings: state.settings
    });
    state.eventsByGame.set(gamePk, events);
    allEvents.push(...events);
  }

  const nextKeys = new Set(allEvents.map((event) => event.key));
  if (!state.monitoring) {
    state.activeEventKeys = nextKeys;
    updateBadge(null);
    return;
  }

  for (const event of allEvents) {
    if (!state.activeEventKeys.has(event.key) && event.kind !== "inHole") {
      logActivity(`${event.playerName} — ${event.label.toLowerCase()} (${event.detail}).`);
    }
  }
  state.activeEventKeys = nextKeys;

  const bestEvent = selectBestSwitchEvent(allEvents);
  updateBadge(bestEvent);

  if (!state.settings.autoSwitch || !state.monitoring || !bestEvent) return;

  const route = routeFor(bestEvent.gamePk);
  if (!state.playerTab) {
    if (!state.currentSwitchEvent || state.currentSwitchEvent.key !== bestEvent.key) {
      showToast(
        `${bestEvent.playerName} is ${bestEvent.label.toLowerCase()}, but no player tab is selected.`
      );
    }
    state.currentSwitchEvent = bestEvent;
    return;
  }

  if (!route) {
    if (!state.currentSwitchEvent || state.currentSwitchEvent.key !== bestEvent.key) {
      showToast(
        `${bestEvent.playerName} is ${bestEvent.label.toLowerCase()}, but that game has no saved route.`
      );
    }
    state.currentSwitchEvent = bestEvent;
    return;
  }

  const currentGameEvents = allEvents.filter(
    (event) =>
      event.switchEligible && Number(event.gamePk) === Number(state.currentGamePk)
  );
  const currentEvent = selectBestSwitchEvent(currentGameEvents);
  if (currentEvent) state.lastCurrentEventAt = Date.now();

  if (
    shouldSwitch({
      currentEvent,
      nextEvent: bestEvent,
      lastSwitchedAt: state.lastSwitchedAt,
      minimumDwellMs: state.settings.minimumDwellSeconds * 1000,
      currentGamePk: state.currentGamePk,
      lastCurrentEventAt: state.lastCurrentEventAt,
      lingerMs: Number(state.settings.lingerSeconds || 0) * 1000
    })
  ) {
    focusGame(bestEvent.gamePk, bestEvent, false);
  } else if (Number(state.currentGamePk) === Number(bestEvent.gamePk)) {
    state.currentSwitchEvent = bestEvent;
  }
}

async function updateBadge(event) {
  const text =
    event?.kind === "atBat"
      ? "AB"
      : event?.kind === "pitching"
        ? "P"
        : event?.kind === "onDeck"
          ? "OD"
          : "";
  const color = event?.kind === "atBat" ? "#e11d48" : "#0f9f78";
  await sendMessage({ type: "SET_BADGE", text, color });
}

async function focusGame(gamePk, event = null, manual = false) {
  if (state.focusInProgress) return;
  const route = routeFor(gamePk);

  if (!state.playerTab) {
    showToast("Choose one ESPN or MLB.TV player tab first.", true);
    return;
  }

  if (!route) {
    showToast("Save this game’s page from the player tab first.", true);
    return;
  }

  state.focusInProgress = true;
  try {
    const response = await sendMessage({
      type: "NAVIGATE_PLAYER_TAB",
      tabId: state.playerTab.tabId,
      targetUrl: route.url
    });

    if (!response?.ok) throw new Error(response?.error || "Could not navigate the player tab.");

    state.currentGamePk = Number(gamePk);
    state.currentSwitchEvent =
      event ||
      ({
        gamePk: Number(gamePk),
        priority: 0,
        key: `${gamePk}:manual`
      });
    state.lastSwitchedAt = Date.now();
    state.lastCurrentEventAt = state.lastSwitchedAt;
    if (response.tab?.url) state.playerTab.url = response.tab.url;
    logActivity(
      manual
        ? `Manual test navigated the player tab to “${route.title}”.`
        : `Navigated to ${event.playerName} — ${event.label.toLowerCase()}.`
    );
    renderAll();
  } catch (error) {
    // Only forget the player tab when it is really gone; a one-off navigation
    // error should not undo the setup.
    const check = await sendMessage({
      type: "GET_VIDEO_TAB",
      tabId: state.playerTab.tabId
    }).catch(() => null);
    const message =
      error instanceof Error ? error.message : "Could not navigate the player tab.";
    if (check?.ok) {
      showToast(`${message} Will try again on the next update.`, true);
    } else {
      state.playerTab = null;
      await savePlaybackState();
      showToast(`${message} Select the player tab again.`, true);
    }
    renderAll();
  } finally {
    state.focusInProgress = false;
  }
}

async function refreshVideoTabs(showConfirmation = false) {
  const response = await sendMessage({ type: "LIST_VIDEO_TABS" });
  if (!response?.ok) {
    showToast(response?.error || "Could not scan browser tabs.", true);
    return;
  }

  state.videoTabs = response.tabs || [];
  if (
    state.playerTab &&
    !state.videoTabs.some((tab) => tab.id === state.playerTab.tabId)
  ) {
    state.playerTab = null;
    await savePlaybackState();
  } else if (state.playerTab) {
    const current = state.videoTabs.find((tab) => tab.id === state.playerTab.tabId);
    state.playerTab = {
      tabId: current.id,
      title: current.title,
      url: current.url
    };
    await savePlaybackState();
  }
  renderAll();

  if (showConfirmation) {
    showToast(
      `${state.videoTabs.length} ESPN/MLB tab${
        state.videoTabs.length === 1 ? "" : "s"
      } found.`
    );
  }
}

async function setPlayerTab(tabId, showConfirmation = true) {
  const response = await sendMessage({ type: "GET_VIDEO_TAB", tabId });
  if (!response?.ok) {
    showToast(response?.error || "Could not select that player tab.", true);
    return false;
  }

  state.playerTab = {
    tabId: response.tab.id,
    title: response.tab.title,
    url: response.tab.url
  };
  await savePlaybackState();
  renderAll();
  if (showConfirmation) {
    showToast("Single player tab selected. Other stream tabs can now be closed.");
  }
  return true;
}

async function captureCurrentRoute(gamePk) {
  if (!state.playerTab) {
    showToast("Choose the single player tab before saving a game page.", true);
    return;
  }

  const response = await sendMessage({
    type: "GET_VIDEO_TAB",
    tabId: state.playerTab.tabId
  });
  if (!response?.ok) {
    state.playerTab = null;
    await savePlaybackState();
    renderAll();
    showToast(response?.error || "The player tab is no longer available.", true);
    return;
  }

  if (!isSupportedPlaybackUrl(response.tab.url)) {
    showToast("The player tab must be on an ESPN or MLB.TV game page.", true);
    return;
  }

  state.playerTab = {
    tabId: response.tab.id,
    title: response.tab.title,
    url: response.tab.url
  };
  state.routes[String(gamePk)] = {
    url: response.tab.url,
    title: response.tab.title,
    provider: response.tab.url.includes("espn.com") ? "espn" : "mlb",
    savedAt: Date.now()
  };
  await savePlaybackState();
  renderAll();
  showToast("Current player page saved for this game.");
}

async function trackLivePlayer(gamePk, role) {
  const game = state.games.find((candidate) => Number(candidate.gamePk) === Number(gamePk));
  const feed = state.liveByGame.get(Number(gamePk));
  if (!game || !feed) return;

  const context = getLiveContext(feed);
  const teams = getGameTeams(game);
  const linescore = feed.liveData?.linescore || {};
  const person = role === "pitcher" ? context.pitcher : context.batter;
  const team =
    role === "pitcher"
      ? linescore.defense?.team || teams.home
      : linescore.offense?.team || teams.away;

  if (!person) {
    showToast(`No current ${role} was found in the live feed.`, true);
    return;
  }

  await addPlayer(
    {
      id: person.id,
      fullName: person.fullName,
      position: role === "pitcher" ? "P" : "—",
      positionType: role === "pitcher" ? "Pitcher" : "Hitter",
      teamId: team?.id || null,
      teamName: team?.name || "Current game"
    },
    role
  );
}

function gameTimeLabel(game) {
  if (isLiveGame(game)) return game.status?.detailedState || "Live";
  if (game.status?.abstractGameState === "Final") return game.status?.detailedState || "Final";
  if (!game.gameDate) return game.status?.detailedState || "Scheduled";
  return new Intl.DateTimeFormat(undefined, {
    hour: "numeric",
    minute: "2-digit"
  }).format(new Date(game.gameDate));
}

function renderGames() {
  const games = state.games;
  elements.emptyGames.hidden = games.length > 0;
  elements.gameList.hidden = games.length === 0;

  if (!games.length) {
    const hasRoster = state.roster.length > 0;
    elements.emptyGames.querySelector("strong").textContent = hasRoster
      ? "No games involving your roster were found today."
      : "Add your roster, then start monitoring.";
    elements.emptyGames.querySelector("span").textContent = state.settings.showAllGames
      ? "Refresh to load today’s full MLB schedule."
      : "Enable “Show every MLB game” in settings for a test view.";
    setHtml(elements.gameList, "");
    return;
  }

  setHtml(elements.gameList, games
    .map((game) => {
      const gamePk = Number(game.gamePk);
      const teams = getGameTeams(game);
      const feed = state.liveByGame.get(gamePk);
      const context = feed ? getLiveContext(feed) : null;
      const events = state.eventsByGame.get(gamePk) || [];
      const route = routeFor(gamePk);
      const awayScore = context?.awayRuns ?? game.teams?.away?.score;
      const homeScore = context?.homeRuns ?? game.teams?.home?.score;
      const isSelected = Number(state.currentGamePk) === gamePk;
      const live = isLiveGame(game);

      const eventMarkup = events.length
        ? `
          <div class="fantasy-events">
            ${events
              .map(
                (fantasyEvent) => `
                  <div class="fantasy-event" data-kind="${fantasyEvent.kind}">
                    <span class="fantasy-event-label">${escapeHtml(fantasyEvent.label)}</span>
                    <span class="fantasy-event-name">${escapeHtml(fantasyEvent.playerName)}</span>
                  </div>
                `
              )
              .join("")}
          </div>
        `
        : "";

      const testPlayerActions =
        state.settings.showAllGames && context?.batter && context?.pitcher
          ? `
            <div class="game-actions">
              <button
                class="mini-button"
                type="button"
                data-track-live-player="hitter"
                data-game-pk="${gamePk}"
              >+ Track batter</button>
              <button
                class="mini-button"
                type="button"
                data-track-live-player="pitcher"
                data-game-pk="${gamePk}"
              >+ Track pitcher</button>
            </div>
          `
          : "";

      return `
        <article class="game-card ${events.length ? "has-fantasy-event" : ""} ${
          isSelected ? "is-selected" : ""
        }">
          <div class="game-scoreline">
            <div class="team-stack">
              <div class="team-line">
                <span>${awayScore ?? "–"}</span>
                <strong>${escapeHtml(teams.away?.name || "Away")}</strong>
              </div>
              <div class="team-line">
                <span>${homeScore ?? "–"}</span>
                <strong>${escapeHtml(teams.home?.name || "Home")}</strong>
              </div>
            </div>
            <div class="game-state">
              ${live ? '<span class="live-word">LIVE</span>' : ""}
              ${escapeHtml(context?.inningLabel || gameTimeLabel(game))}
            </div>
          </div>

          ${
            context
              ? `
                <div class="matchup-row">
                  <div class="matchup-stat">
                    <span>AT BAT</span>
                    <strong>${escapeHtml(context.batter?.fullName || "—")}</strong>
                  </div>
                  <div class="matchup-stat">
                    <span>PITCHING</span>
                    <strong>${escapeHtml(context.pitcher?.fullName || "—")}</strong>
                  </div>
                </div>
              `
              : ""
          }

          ${eventMarkup}
          ${testPlayerActions}

          <div class="game-route-row">
            <div class="route-status ${route ? "is-saved" : ""}">
              <span>${
                route?.auto
                  ? "✓ MLB.TV page (automatic)"
                  : route
                    ? `✓ ${escapeHtml(route.provider.toUpperCase())} route saved`
                    : "No game page saved"
              }</span>
              ${
                route && !route.auto
                  ? `<button
                      class="clear-route-button"
                      type="button"
                      data-clear-route="${gamePk}"
                      title="Remove saved route"
                    >Remove</button>`
                  : ""
              }
            </div>
            <button
              class="route-button"
              type="button"
              data-capture-route="${gamePk}"
              ${!state.playerTab ? "disabled" : ""}
            >${route && !route.auto ? "Replace page" : "Save current page"}</button>
            <button
              class="focus-button"
              type="button"
              data-focus-game="${gamePk}"
              ${!route || !state.playerTab ? "disabled" : ""}
            >Test</button>
          </div>
        </article>
      `;
    })
    .join(""));
}

function logActivity(message) {
  state.activity.unshift({
    id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    time: new Date().toISOString(),
    message
  });
  state.activity = state.activity.slice(0, 30);
  saveLocal();
  renderActivity();
}

function renderActivity() {
  if (!state.activity.length) {
    setHtml(
      elements.activityLog,
      '<p class="helper-text">New fantasy events and tab switches will appear here.</p>'
    );
    return;
  }

  setHtml(elements.activityLog, state.activity
    .slice(0, 12)
    .map(
      (item) => `
        <div class="activity-item">
          <span class="activity-time">${escapeHtml(clockTime(new Date(item.time)))}</span>
          <span class="activity-copy">${escapeHtml(item.message)}</span>
        </div>
      `
    )
    .join(""));
}

function renderPlayerTab() {
  const options = [
    '<option value="">Choose an ESPN/MLB tab…</option>',
    ...state.videoTabs.map(
      (tab) => `
        <option value="${tab.id}" ${tab.id === state.playerTab?.tabId ? "selected" : ""}>
          ${escapeHtml(tab.title.slice(0, 72))}
        </option>
      `
    )
  ];
  setHtml(elements.playerTabSelect, options.join(""));
  elements.setPlayerTabButton.disabled = !state.videoTabs.length;
  elements.playerTabStatus.classList.toggle("is-ready", Boolean(state.playerTab));

  const strong = elements.playerTabStatus.querySelector("strong");
  const small = elements.playerTabStatus.querySelector("small");
  if (state.playerTab) {
    strong.textContent = "Player tab ready";
    small.textContent = state.playerTab.title;
  } else {
    strong.textContent = "No player tab selected";
    small.textContent = "Open ESPN or MLB.TV, then scan tabs.";
  }
}

function renderTabSummary() {
  const routeCount = Object.keys(state.routes).length;

  if (!state.videoTabs.length) {
    elements.tabSummary.textContent = "No ESPN or MLB tabs detected yet.";
  } else {
    elements.tabSummary.textContent = `${state.videoTabs.length} eligible tab${
      state.videoTabs.length === 1 ? "" : "s"
    } detected · ${routeCount} game route${routeCount === 1 ? "" : "s"} saved`;
  }
}

function setSelectValue(select, value) {
  // Leave a dropdown alone while the user has it open.
  if (document.activeElement === select) return;
  select.value = value;
}

function renderSettings() {
  elements.autoSwitch.checked = Boolean(state.settings.autoSwitch);
  elements.switchOnDeck.checked = Boolean(state.settings.switchOnDeck);
  setSelectValue(
    elements.rolePreference,
    state.settings.rolePreference === "pitchers" ? "pitchers" : "hitters"
  );
  elements.showAllGames.checked = Boolean(state.settings.showAllGames);
  elements.autoMlbRoutes.checked = Boolean(state.settings.autoMlbRoutes);
  setSelectValue(elements.minimumDwell, String(state.settings.minimumDwellSeconds));
  setSelectValue(elements.lingerSeconds, String(state.settings.lingerSeconds));
}

function renderRosterPanel() {
  const collapsed = Boolean(state.settings.rosterCollapsed);
  elements.rosterPanel.classList.toggle("is-collapsed", collapsed);
  elements.rosterContent.hidden = collapsed;
  elements.rosterCollapseButton.textContent = collapsed ? "Show" : "Hide";
  elements.rosterCollapseButton.setAttribute("aria-expanded", String(!collapsed));
}

function renderStatus() {
  elements.monitorButton.textContent = state.monitoring ? "Stop" : "Start";
  elements.monitorButton.classList.toggle("is-running", state.monitoring);
  elements.monitorDot.classList.toggle("is-live", state.monitoring);

  if (!extensionAvailable) {
    elements.monitorStatus.textContent = "Design preview";
  } else if (state.monitoring && state.polling) {
    elements.monitorStatus.textContent = "Refreshing live games…";
  } else if (state.monitoring) {
    const liveCount = state.games.filter(isLiveGame).length;
    elements.monitorStatus.textContent = `Monitoring ${liveCount} live game${
      liveCount === 1 ? "" : "s"
    }`;
  } else {
    elements.monitorStatus.textContent = "Monitoring is off";
  }

  elements.lastUpdated.textContent = state.lastUpdatedAt
    ? `Synced ${clockTime(state.lastUpdatedAt)}`
    : "Not synced";
}

function renderAll() {
  renderRoster();
  renderRosterPanel();
  renderPlayerTab();
  renderGames();
  renderTabSummary();
  renderActivity();
  renderSettings();
  renderStatus();
}

function seedDesignPreview() {
  state.settings.showAllGames = true;
  state.settings.switchOnDeck = true;
  state.settings.rolePreference = "hitters";
  state.roster = [
    {
      id: 660271,
      fullName: "Shohei Ohtani",
      position: "DH",
      positionType: "Hitter",
      teamId: 119,
      teamName: "Los Angeles Dodgers",
      role: "hitter",
      roleSource: "mlb",
      enabled: true
    },
    {
      id: 669373,
      fullName: "Tarik Skubal",
      position: "P",
      positionType: "Pitcher",
      teamId: 116,
      teamName: "Detroit Tigers",
      role: "pitcher",
      roleSource: "mlb",
      enabled: true
    },
    {
      id: 999999,
      fullName: "Sample Utility Player",
      position: "—",
      positionType: "Unknown",
      teamId: null,
      teamName: "Position needs review",
      role: "unassigned",
      roleSource: "ambiguous",
      enabled: true
    }
  ];
  state.games = state.allGames = [
    {
      gamePk: 900001,
      gameDate: new Date().toISOString(),
      status: { abstractGameState: "Live", detailedState: "In Progress" },
      teams: {
        away: { team: { id: 119, name: "Los Angeles Dodgers" }, score: 3 },
        home: { team: { id: 147, name: "New York Yankees" }, score: 2 }
      }
    },
    {
      gamePk: 900002,
      gameDate: new Date().toISOString(),
      status: { abstractGameState: "Live", detailedState: "In Progress" },
      teams: {
        away: { team: { id: 116, name: "Detroit Tigers" }, score: 1 },
        home: { team: { id: 108, name: "Los Angeles Angels" }, score: 0 }
      }
    }
  ];
  state.liveByGame.set(900001, {
    gamePk: 900001,
    liveData: {
      plays: {
        currentPlay: {
          about: { atBatIndex: 34, inning: 5, halfInning: "top", isComplete: false },
          matchup: {
            batter: { id: 660271, fullName: "Shohei Ohtani" },
            pitcher: { id: 999001, fullName: "Sample Pitcher" }
          }
        }
      },
      linescore: {
        currentInning: 5,
        currentInningOrdinal: "5th",
        inningHalf: "Top",
        balls: 2,
        strikes: 1,
        outs: 1,
        teams: { away: { runs: 3 }, home: { runs: 2 } },
        offense: {
          batter: { id: 660271, fullName: "Shohei Ohtani" },
          onDeck: { id: 111111, fullName: "Mookie Betts" },
          team: { id: 119, name: "Los Angeles Dodgers" }
        },
        defense: {
          pitcher: { id: 999001, fullName: "Sample Pitcher" },
          team: { id: 147, name: "New York Yankees" }
        }
      }
    }
  });
  state.liveByGame.set(900002, {
    gamePk: 900002,
    liveData: {
      plays: {
        currentPlay: {
          about: { atBatIndex: 49, inning: 7, halfInning: "bottom", isComplete: false },
          matchup: {
            batter: { id: 999002, fullName: "Sample Hitter" },
            pitcher: { id: 669373, fullName: "Tarik Skubal" }
          }
        }
      },
      linescore: {
        currentInning: 7,
        currentInningOrdinal: "7th",
        inningHalf: "Bottom",
        balls: 1,
        strikes: 2,
        outs: 2,
        teams: { away: { runs: 1 }, home: { runs: 0 } },
        offense: {
          batter: { id: 999002, fullName: "Sample Hitter" },
          team: { id: 108, name: "Los Angeles Angels" }
        },
        defense: {
          pitcher: { id: 669373, fullName: "Tarik Skubal" },
          team: { id: 116, name: "Detroit Tigers" }
        }
      }
    }
  });
  state.videoTabs = [
    {
      id: 101,
      title: "Fantasy Big Inning Player — ESPN",
      url: "https://www.espn.com/watch/"
    }
  ];
  state.playerTab = {
    tabId: 101,
    title: state.videoTabs[0].title,
    url: state.videoTabs[0].url
  };
  state.routes = {
    900001: {
      url: "https://www.espn.com/watch/player/dodgers-yankees",
      title: "Los Angeles Dodgers vs. New York Yankees — ESPN",
      provider: "espn"
    },
    900002: {
      url: "https://www.espn.com/watch/player/tigers-angels",
      title: "Detroit Tigers vs. Los Angeles Angels — ESPN",
      provider: "espn"
    }
  };
  state.currentGamePk = 900001;
  state.lastUpdatedAt = new Date();
  state.activity = [
    {
      id: "preview-2",
      time: new Date(Date.now() - 45000).toISOString(),
      message: "One player tab selected and two game routes saved."
    }
  ];

  if (new URLSearchParams(window.location.search).has("multiadd")) {
    state.roster = state.roster.filter((player) => player.id !== 660271);
    state.searchResults = [
      {
        id: 660271,
        fullName: "Shohei Ohtani",
        position: "TWP",
        positionType: "Two-Way Player",
        teamId: 119,
        teamName: "Los Angeles Dodgers"
      },
      {
        id: 684007,
        fullName: "Shota Imanaga",
        position: "P",
        positionType: "Pitcher",
        teamId: 112,
        teamName: "Chicago Cubs"
      }
    ];
    elements.playerSearch.value = "sho";
    renderSearchResults();
  }

  evaluateEvents();
}

async function init() {
  cacheElements();
  setupEventListeners();

  if (!extensionAvailable) {
    seedDesignPreview();
    renderAll();
    return;
  }

  await loadStoredState();
  renderAll();
  await refreshVideoTabs(false);

  if (
    state.settings.autoSwitch &&
    (state.roster.length || state.settings.showAllGames)
  ) {
    await startMonitoring();
  } else if (state.roster.length || state.settings.showAllGames) {
    await syncOnce(false);
  }
}

init().catch((error) => {
  console.error(error);
  if (elements.toast) {
    showToast(error instanceof Error ? error.message : "The panel could not start.", true);
  }
});
