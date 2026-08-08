const ESPN_MLB_URL =
  "https://www.espn.com/watch/catalog/b38f959b-7865-31ac-8841-b88355519e10/mlb";
const MLB_TV_URL = "https://www.mlb.com/live-stream-games";

async function configureSidePanel() {
  if (!chrome.sidePanel?.setPanelBehavior) return;

  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  } catch (error) {
    console.warn("Could not configure side panel behavior.", error);
  }
}

configureSidePanel();
chrome.runtime.onInstalled.addListener(configureSidePanel);
chrome.runtime.onStartup.addListener(configureSidePanel);

function isSupportedVideoPage(tab) {
  if (!tab.url) return false;

  try {
    const url = new URL(tab.url);
    const isEspn = /(^|\.)espn\.com$/i.test(url.hostname);
    const isMlb = /(^|\.)mlb\.com$/i.test(url.hostname);
    return isEspn || isMlb;
  } catch {
    return false;
  }
}

async function listVideoTabs() {
  const tabs = await chrome.tabs.query({});

  return tabs
    .filter(isSupportedVideoPage)
    .map((tab) => ({
      id: tab.id,
      windowId: tab.windowId,
      title: tab.title || "Untitled ESPN/MLB tab",
      url: tab.url,
      active: Boolean(tab.active),
      muted: Boolean(tab.mutedInfo?.muted)
    }))
    .sort((a, b) => Number(b.active) - Number(a.active) || a.title.localeCompare(b.title));
}

function isSupportedDestination(rawUrl) {
  if (!rawUrl) return false;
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

async function getVideoTab(tabId) {
  const tab = await chrome.tabs.get(tabId);
  if (!isSupportedVideoPage(tab)) {
    throw new Error("The selected player tab is no longer on ESPN or MLB.TV.");
  }
  return {
    id: tab.id,
    title: tab.title || "ESPN/MLB player tab",
    url: tab.url,
    windowId: tab.windowId,
    active: Boolean(tab.active),
    muted: Boolean(tab.mutedInfo?.muted)
  };
}

async function waitForTabLoad(tabId, timeoutMs = 1800) {
  return new Promise((resolve) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve();
    };
    const onUpdated = (updatedTabId, changeInfo) => {
      if (updatedTabId === tabId && changeInfo.status === "complete") finish();
    };
    const timeout = setTimeout(finish, timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
  });
}

function unmuteWhenReady(tabId) {
  // Fire-and-forget: don't make callers wait on the full page load just to
  // turn the audio back on. chrome.tabs.onUpdated tells us as soon as the
  // new page reaches "complete"; waitForTabLoad's own timeout covers pages
  // that never fire that event.
  waitForTabLoad(tabId).then(() => chrome.tabs.update(tabId, { muted: false }).catch(() => {}));
}

async function navigatePlayerTab(tabId, targetUrl) {
  if (!isSupportedDestination(targetUrl)) {
    throw new Error("Only saved ESPN or MLB.TV pages can be used as game routes.");
  }

  const tab = await chrome.tabs.get(tabId);
  await chrome.windows.update(tab.windowId, { focused: true });
  let updatedTab;
  if (tab.url === targetUrl) {
    updatedTab = await chrome.tabs.update(tabId, { active: true, muted: false });
  } else {
    // Navigate straight to the new game page. chrome.tabs.update({ url })
    // already tears down the previous page (and its audio) the moment the
    // new navigation starts, so there is no need to park on about:blank
    // first — that used to cost a second full navigation, and its own wait,
    // on every single switch. Muting on this same call still prevents any
    // overlap with the outgoing stream; unmuteWhenReady() turns audio back
    // on once the new page is ready, without delaying the switch itself.
    updatedTab = await chrome.tabs.update(tabId, {
      url: targetUrl,
      active: true,
      muted: true
    });
    unmuteWhenReady(tabId);
  }

  return {
    id: updatedTab.id,
    title: updatedTab.title || "ESPN/MLB player tab",
    url: targetUrl,
    windowId: updatedTab.windowId
  };
}

async function handleMessage(message) {
  switch (message?.type) {
    case "LIST_VIDEO_TABS":
      return { ok: true, tabs: await listVideoTabs() };

    case "GET_VIDEO_TAB":
      return { ok: true, tab: await getVideoTab(message.tabId) };

    case "NAVIGATE_PLAYER_TAB":
      return {
        ok: true,
        tab: await navigatePlayerTab(message.tabId, message.targetUrl)
      };

    case "OPEN_WATCH_PAGE": {
      const url = message.provider === "mlb" ? MLB_TV_URL : ESPN_MLB_URL;
      let tab;
      if (Number.isInteger(message.tabId)) {
        try {
          tab = await chrome.tabs.update(message.tabId, {
            url,
            active: true,
            muted: false
          });
          await chrome.windows.update(tab.windowId, { focused: true });
        } catch {
          tab = await chrome.tabs.create({ url, active: true });
        }
      } else {
        tab = await chrome.tabs.create({ url, active: true });
      }
      return { ok: true, tabId: tab.id };
    }

    case "SET_BADGE":
      await chrome.action.setBadgeBackgroundColor({ color: message.color || "#ef4444" });
      await chrome.action.setBadgeText({ text: String(message.text || "").slice(0, 4) });
      return { ok: true };

    default:
      return { ok: false, error: "Unknown message type." };
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  handleMessage(message)
    .then(sendResponse)
    .catch((error) => {
      sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      });
    });

  return true;
});
