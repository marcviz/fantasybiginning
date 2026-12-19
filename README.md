# Fantasy Big Inning — Single-Stream Personal Prototype

Fantasy Big Inning is a local Chrome/Edge extension that watches MLB live game
data for players on a manually entered fantasy roster. Version 0.4.0 navigates one
designated ESPN or MLB.TV player tab to the appropriate game instead of keeping
multiple streams playing concurrently.

## What's new in 0.4.0

- **MLB.TV games need no setup.** When the player tab is on MLB.TV, games
  without a saved page open straight from MLB's game ID
  (`https://www.mlb.com/tv/g<gameId>`). Turn this off with **Automatic MLB.TV
  game pages** in settings. A saved page always wins.
- **See the end of the play.** The video runs 10 to 45 seconds behind MLB's
  data. **Stay after a play ends** (default 30 seconds) keeps the tab on a
  game after its fantasy event ends in the data, so the outcome is on screen
  before switching away.
- **Late games survive midnight.** The live board now also includes
  yesterday's games that are still in progress, and saved game pages are
  kept for 36 hours instead of being dropped when the date changes.
- **Dropdowns no longer snap back.** The panel only redraws what changed on
  each 4-second refresh, and never while a dropdown is open.
- **Active / Bench per player.** Bench a player to stop them triggering
  switches without removing them from the roster.
- **Steadier tab handling.** A one-off navigation error no longer forgets the
  player tab, games in "Delayed Start" are not polled as live, and a failed
  background schedule refresh is retried quietly.

## What's new in 0.3.4

- **Faster switching.** The player tab now navigates straight to the next
  saved game page instead of parking on a blank page first. That interim
  hop used to add a second full navigation to every switch.
- **Fewer erratic switches.** The minimum dwell time is now respected even
  during the brief gap between two of your hitters' at-bats, which
  previously could bypass it and bounce the tab between games.
- **Trades no longer go stale.** Roster players' team assignment now
  refreshes from MLB once a day, not just when their role is unresolved, so
  a mid-season trade doesn't silently stop the extension from finding that
  player's games.

This prototype does **not** capture, embed, decrypt, or rebroadcast video. You
remain signed into the official ESPN/MLB player, and all playback stays within
one user-selected browser tab.

## Install or update in Chrome

1. Extract the release ZIP to a permanent folder.
2. Open `chrome://extensions`.
3. Turn on **Developer mode**.
4. Remove the earlier unpacked prototype if it is still installed.
5. Choose **Load unpacked**.
6. Select the extracted folder containing `manifest.json`.
7. Pin **Fantasy Big Inning** and click its icon to open the side panel.

For Edge, use `edge://extensions` and follow the same steps.

## Configure the single player tab

1. Search for and add the players in your active fantasy lineup.
   Search results are limited to players currently assigned to one of the 30
   MLB clubs, so similarly named minor-league players are omitted.
   Results remain open after each addition so multiple matching players can be
   added without repeating the search.
2. Use the up/down arrows to rank the roster. Priority 1 wins when multiple
   players have the same live status. New players are added at the bottom.
   Hitter, pitcher, and two-way labels are assigned from MLB position data.
   When MLB does not provide a clear position, the **Choose role** selector
   opens directly to the available roles. Older roster entries with missing
   position fields are refreshed from MLB automatically by player ID.
3. Use **Active** / **Bench** on each roster row to match today's fantasy
   lineup. Benched players stay on the roster but don't trigger switches.
4. Use **Hide** in the Fantasy roster heading after setup to move the live board
   higher in the side panel. **Show** reopens the roster, and this preference is
   retained when the panel is reopened.
5. Select **ESPN in player tab** or **MLB.TV in player tab**.
6. Sign in and begin one game normally so the site has received the required
   user interaction for media playback.
7. In the side panel, click **Scan tabs**.
8. Choose the ESPN/MLB tab and select **Use tab**.
9. Close any other tabs that are actively playing MLB.TV streams.

## Save each game route

Routes tell the extension which address the single player tab should load for
each game. With an MLB.TV player tab, games show **MLB.TV page (automatic)**
and need no saving; use **Save current page** only if the automatic page is
wrong for a game. ESPN games still need a saved page.

1. In the player tab, navigate to one relevant game.
2. In that game’s side-panel card, choose **Save current page**.
3. Navigate the same player tab to the next relevant game and save that card.
4. Repeat until the games involving your roster show **Route saved**.
5. Use **Test** on each card. The same player tab should navigate between the
   saved games.
6. Enable **Automatic switching** after the tests work. This now starts live
   monitoring automatically; **Start** remains available for event-only testing.

Game routes are kept for 36 hours so an extension reload, or a late game that
runs past midnight, does not erase the setup. Older routes are dropped because
live-game URLs are temporary by nature. The player tab is revalidated whenever the panel opens.

If your players are not currently playing, enable **Show every MLB game**.
Live cards then offer **Track batter** and **Track pitcher** buttons.

## Switching rules

- **Hitters first** is the default: at bat, then on deck, then pitching.
- **Pitchers first** changes the order to: pitching, then at bat, then on deck.
- At-bat status always beats on-deck status within the hitter tier.
- Roster order breaks ties between players with the same live status before
  late/close-game leverage is considered.
- Late, close games receive a small priority bonus after roster rank.
- On-deck switching is enabled by default so navigation begins before the
  hitter’s plate appearance.
- The configured minimum dwell time prevents equal-priority events from
  thrashing the player tab.
- After the event on the current game ends, the tab stays for the **Stay
  after a play ends** time before moving on, to cover the stream delay.

The panel polls compact MLB live-feed responses every four seconds while
monitoring is active. Stale feed snapshots are ignored rather than triggering
old plate appearances. If automatic switching is still enabled when the side
panel is reopened, monitoring restarts automatically.

## Current limitations

- ESPN game addresses must be captured manually once per game. The automatic
  MLB.TV address format has not yet been confirmed on a live game.
- The official player may require another click if the browser or streaming site
  blocks autoplay after navigation.
- Navigation introduces buffering; on-deck switching is intended to absorb most
  of that delay.
- Rosters are still entered manually. Yahoo OAuth and an ESPN browser-local
  roster adapter remain future work.
- Blackouts, national exclusivities, authentication failures, and streaming
  limits still apply.
- MLB live-data fields are not treated as a guaranteed commercial API contract,
  so future schema changes may require an adapter update.

## Development validation

The source has no runtime package dependencies. With Node.js available:

```text
npm test
npm run validate
```

The tests cover event ranking, role filtering, early on-deck switching,
dwell-time protection, priority overrides, and schedule filtering.
