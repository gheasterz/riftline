# Riftline · Multiplayer

A 5v5 tactical shooter in a single HTML file. One player hosts a room and gets a 5-letter code; friends join with the code or an invite link. The host places people on Team A or Team B, everyone picks an agent, and bots fill the empty slots.

Built from Riftline version 1796199580 (v38 + balance v46/v47 + map fixes + v52 RankIQ bots and timed recharges + v53 tree hitboxes, backstabs, Vertical utility, team cohesion, plant rules, spike chat commands: Vertical and Classic map pools, the team gun-request board, gun skins that follow the gun, one-site attack hits, map cover tweaks, bots that keep their spacing, Kiln gate-yard cover). Adds text chat, lobby names and an Open lobbies browser with join requests.

---

## 1. What's in this folder

| File | Purpose |
|---|---|
| `index.html` | The whole game, including the multiplayer lobby and netcode. This is all GitHub Pages needs. |
| `server.js` | A small Node server for Replit or any Node host. It serves `index.html` and relays game messages between players. |
| `package.json` | Tells Node to install `ws` (the WebSocket library) and how to start the server. |
| `.replit` | Replit's run and deploy settings. |
| `.gitignore` | Keeps `node_modules/` out of git. |


## Spike commands in chat
In a match, team chat also takes the game's Spike commands: `/drop` (the bot carrying the Spike gets it to you), `/drop now`, `/pass [name]`, `/spike` and `/help`, or plain sentences like "spike pls". Guests' commands run on the host, and the bots' replies reach the whole team. `/help` and unknown commands are only answered to you. There's a single **Team chat** key (Settings → Keybinds), and `/` opens the chat with the slash typed. Bots now treat guests like the host: they escort a guest carrying the Spike, hand it to them, and answer their pings.

## Auto update
Every build has its own id (`window.RL_BUILD`, a hash of the page), and the server serves the newest one at `/version`.
- **When it checks:** the moment the game opens, whenever the server connection comes back (every Render deploy restarts the server), every 3 minutes, and when you come back to the tab.
- **Who reloads:** only a game that's on an **older** build. Players already on the newest build are never touched.
- **In the menus or a lobby:** a banner says "Riftline has been updated · reloading in 10 s", and **Update now** skips the wait. Opening the game on an old copy reloads within about 2 seconds.
- **In a match:** nothing happens until the match ends.
- **Before reloading:** the cloud save is uploaded first.
- **No loops:** if a reload still lands on the old build because a deploy is still finishing, it waits 2 minutes before trying again.
- **Lobbies:** a game on an older build can't host or join, so a lobby never mixes versions.

## Lobby

- **Names:** change yours any time in the lobby, under **You → Name**, then press Save or Enter.
  - Names are unique per room, whatever the capitalisation. A taken name is refused with a message.
  - If you join with a name that's already in use, a number is added (e.g. "Mira 2") and you're told.
  - Names are locked during a match.
- **Agents:** hover any agent tile to see their role, bio and all four abilities, with key, cost and description. When you're not hovering, the card shows your own pick.
- **One of each agent per team:** agents a teammate already has are greyed out.
- **Map pools:** the host ticks **Vertical** and/or **Classic**, and the map dropdown only lists maps from the ticked pools. "Random" picks from them too. You can't untick both: unticking the last pool switches to the other one. Ranked lobbies can use either pool or both. **Map pools share one rank:** every ranked match counts toward your one Quick Ranked or Standard Ranked rank, whatever the map. If an imported save from the original game has a separate Vertical rank, the higher of the two becomes your rank (once). Everyone loads the host's map, whatever their own pool settings are.

## Buy phase: gun requests and skins

- **Request a gun:** right-click it in the buy menu. Your teammates (players and bots) see the request in their buy menu, and players also get a short note on screen.
- **Buy it for them:** a teammate clicks **Buy for them** on your card. The cost comes out of *their* credits, and the gun goes straight into your hands. If they sell it back in the same buy phase, they get the money back.
- **Whose skin?** It follows Valorant's rule. A gun bought *for* you wears **your** equipped skin. A gun a teammate buys *and drops* for you wears **theirs**.
- **Skins stick to the gun:** dropped and picked-up guns keep their owner's skin for everyone in the match. The HUD shows whose gun you're holding. On Vertical maps, dropped guns land on the floor or deck they fell on, and only someone on that level can pick them up.

## Drones

Every drone-type ability can be piloted by guests, just as the host does:
- the flying scout drone
- the runner hound
- the floor-skimming drone
- the wall camera: re-press its key to look through it, and again to step out

Your drone responds instantly on your own screen, and clicks are sent to the host. If the host's copy is shot down or expires, yours ends too.

## Modes

The host picks a mode at the top of the room.

- **Custom:** up to 10 players on Team A and Team B.
  - Set exactly how many bots each team gets with − / +.
  - **Fill with bots** tops every open slot up automatically, even as players move or leave.
  - **No bots** gives pure player scrims (1v1, 2v2…).
  - **Balance teams** splits players evenly.
  - Bot skill is a single setting.
- **Unrated · Swiftplay · Deathmatch · Quick Ranked · Standard Ranked:** party modes for 1–5 players of any rank, including Unranked, with no rank-gap limits.
  - The party plays together against an AI team. In Deathmatch, everyone plays everyone.
  - Empty party slots get AI fill.
- **Ranked matchmaking:** opponents are drawn from a skill band around your party's average, not copied slot by slot.
  - The band is ±1 division, widening to at most ±2 for a party with a wide spread of ranks.
  - The two teams' average ranks always end up within half a division of each other.
  - Every AI, on either team, gets a real rank. Only human players can be Unranked.
  - Each bot plays at its own rank's skill.
  - Each player's RR is settled by their own save and shared with the lobby on the end screen.
- **Hidden opponents:** before a match, opponents show as masked cards with no name, agent or rank. This applies to Custom too: you see your own team, and the other team only as Opponent 1–5.
  - The host sends each player a copy of the lobby with opponents removed, so the details can't be read from the browser either.
  - Everything is revealed on the map loading screen, the tab scoreboard and the post-match panel.

## Joining

The host checks every join before letting anyone in:
- **LOBBY_FULL:** a Custom lobby is capped at 10 players, 5 per team. A new player takes a bot's slot.
- **PARTY_FULL:** a party mode is capped at 5 players.
- **MATCH_IN_PROGRESS:** the lobby locks the moment the host presses Start.

Joins are handled one at a time, so even simultaneous joins can't overfill a lobby. A refused player goes straight back to the Multiplayer screen with the reason. A host that never answers times out after about 9 seconds (JOIN_TIMEOUT), so nobody is stuck waiting.

## Accounts and cloud saves

The account card on the Multiplayer screen has **Sign in** / **Create account** (they need the game server and, to be permanent, a database: see Neon setup below).

- **First sign-in** (the account has no cloud save yet): this browser's progress (level, ranks, stats, skins, settings) goes into the account. Nothing is reset.
- **Any other device**: signing in loads the account's save from the last time you were signed in, automatically. Whatever that device had before is kept as a backup (Account → Restore backup).
- While signed in, progress syncs on its own (every ~20 s, after matches and when the Multiplayer screen opens). A device that's been played on since it last synced uploads; otherwise the account's newest save wins.
- **Import save / Export save** still work. An imported save becomes your cloud save. Saves still move between the original Riftline and this version the same way.
- Passwords are stored hashed (scrypt). A **recovery code** is shown once at sign-up: with it you can reset a forgotten password (Sign in → Forgot password?). A reset signs out other devices; their progress stays on them.
- Signing out leaves your progress on the device.

## Friends

A **Friends** button sits in the Multiplayer header (next to Back to menu) and opens a slide-out panel, in the menu and inside lobbies. It needs an account.

- **Add friend by username**, then accept, decline or cancel requests. A red badge on the button counts incoming requests. If you add someone who already asked you, you're friends straight away.
- **Live status**: Online, In a lobby (mode, players, lobby name), In a match, or Offline (last seen). Status only shows while someone has the game open.
- **Invite** (while you're in a lobby): your friend gets a pop-up anywhere outside a match. If the **host** invited them, Join takes them straight in with no code. If another player in the lobby invited them, the host accepts them like a join request.
- **Ask to join** (while you're not in a lobby): sends a join request to your friend's lobby host. It works for lobbies hidden from Open lobbies too; non-friends are refused.
- Each friend's **⋯** menu has Remove friend and Block. Blocked players can't add you or invite you; unblock from the Blocked section.
- **Whispers** (private messages to an online friend): type `/w name message` (or `/whisper`) in any chat box, or click the speech-bubble button on a friend to open the conversation in the panel. `/r message` replies to whoever whispered you last. Whispers are magenta. Unread whispers show as a magenta count on the Friends button and on that friend's row. In a lobby or match a whisper is a chat line, never a pop-up; in the menus it's a short note. Each conversation keeps its last 60 lines in your browser, and whispers are never stored on the server. Limit: 10 whispers every 10 seconds.
- Friend lists are stored in the database (`rl_friends`, `rl_blocks`). Statuses and invites go through the game server's live connection and don't use the database.

## Global leaderboard

The Multiplayer screen has two tabs in its header: **Play** and **Leaderboard**. Leaderboard has a **Quick Ranked** and a **Standard Ranked** board (one rank for every map pool): the top 100 by rank then RR, with your own position pinned on top.

- Signed-in players appear under their **account username**: one entry per account, however many devices they use. Your current ranks (imported saves included) count.
- A mode you're still placing in isn't listed. Signed-out players aren't listed.

### Neon + Render setup
1. neon.com → sign up → create a project (name `riftline`, a region near your Render region).
2. Project dashboard → **Connect** → copy the connection string (`postgresql://…?sslmode=require`).
3. Render → your web service → **Environment** → **Add Environment Variable**: key `DATABASE_URL`, value = the string → **Save Changes**.
4. Render redeploys. The Logs tab shows `leaderboard: database ready` and `accounts: database ready`. The tables (`rl_users`, `rl_sessions`, `rl_saves`, `rl_lb`) are created automatically.


### Rank verification
The leaderboard never trusts numbers sent by a browser. Ranks are read from the account's **cloud save** and checked against the game's own hard limits, so no real career can fail:
- **Career stats must add up:** wins ≤ matches, ranked games ≤ matches, ranked wins ≤ ranked games.
- **Career floor:** placements can't put you above Vanguard 3, and each ranked game after that moves you a limited amount.
- **Progress check:** a rank rise since your last verified entry needs that many ranked games played in between.
- **Match history:** the RR change in each recent result has to be possible.

**A save that fails gets reset:** the failed rank goes to **Iron 1, 0 RR**, and the account's **credits, Flux and skins are wiped**. This happens in the cloud save itself, so the player's devices load the corrected save, and the player sees a message saying why. Every save on the server is also checked once each time the server starts.

### Fail-safes for real players
- **Nothing is lost:** the original save is backed up before any reset.
- **Admin page:** set an `ADMIN_KEY` environment variable on Render (Environment tab: a long random password), redeploy, and open `https://<your-app>.onrender.com/admin`. It lists every reset with the reason. **Restore** puts the original save back (rank, credits, Flux and skins) and marks the player **trusted**, so they're never checked again. You can also Check, Trust or Untrust anyone by username. Without `ADMIN_KEY`, the page is off.
- **Safety stop:** if the start-up check would reset more than 3 accounts *and* more than 15% of all saves, it resets nobody and pauses resets. That many failures points to a bug, not cheaters. The admin page shows a warning, and you choose whether to apply the resets.
- **Older devices are fine:** switching to an older device's save (fewer ranked games) is never treated as cheating.
- Render's log shows `leaderboard: RESET <name> - <reason>` for every reset.

### Accounts only
Import / Export save are removed from Settings, Career and Multiplayer. Progress moves between devices by signing in.

## Ranked RR (multiplayer only)

Multiplayer ranked RR follows the single-player rules (round differential, performance, hidden MMR vs rank, shields, Eternal/Zenith ladder), with two additions that only apply in multiplayer ranked matches:

- **Lobby strength.** Your expected chance to win comes from your rank against the average rank of the other 9 players: E = 1 ÷ (1 + 10^((lobby avg − your rank) ÷ 10)). A win pays usual × 2(1 − E), between ×0.2 and ×1.75; a loss costs usual × 2E, between ×0.4 and ×1.75. An even lobby is ×1. Examples: a Gold 2 in a Diamond 2 lobby wins about +22 and loses about −6; an Eternal 1 in a Silver 2 lobby wins about +3 and loses about −28.
- **Combat performance.** Your scoreboard spot, ACS and K/D add up to +6 on a win (or 5 less lost on a loss) for the best game, and up to −4 for the worst. An average game adds nothing. Half weight at Eternal and above.

The end screen's RR breakdown shows both lines. The tuning values are at the top of `RRLobby` in the source.

## Practice customs (no enemies)

In Custom, set a team to 0 players and 0 bots (or press **No bots** and keep everyone on one team). The side panel shows **Practice**. With nobody on the other side, nobody can be eliminated, so rounds end on the timer (or when your side plants and the Charge goes off). Use it to explore maps and try lineups solo or with friends.

## Open lobbies and join requests

Needs the game server (server.js, e.g. on Render). On GitHub Pages / peer-to-peer you still join with a code.

- The Multiplayer home lists every open lobby: **lobby name, host, mode, map, players, and whether it's in a match**. It refreshes every few seconds.
- **Request to join** sends your name, level and rank to the host. You see "Waiting for the host…" and can Cancel.
- The host gets a request card under the lobby header with **Accept** / **Decline**. That strip always keeps its space while the lobby is listed, so a request never moves the buttons around.
- Accepted players join **without ever seeing the code**: the server never sends it, so their header shows only the lobby name. The normal join checks (full, in a match) still apply.
- Requests expire after 45 seconds. Requests are declined automatically when the match starts, the lobby fills up or the host unlists it. Each room can have up to 6 open requests.
- Untick **Show in Open lobbies** in the side panel to keep a lobby private, so only people with the code can join.
- Joining directly with the code (or the invite link) works as before.

## Lobby names

The host sets **Lobby name** in the side panel, up to 28 characters. If it's empty, the lobby is called "<host>'s lobby". The name shows at the top of the room for everyone and in the Open lobbies list.

## Text chat

- **In the lobby:** a chat panel sits under the teams, with **All** and **Team** buttons. Press Enter to send. Typing is never interrupted by lobby updates.
- **In a match:** **Enter** opens team chat and **U** opens all chat. Shift + the team key also opens all chat. While typing, Tab switches between All and Team. Enter sends, and Enter on an empty box closes it.
- **Escape is never used by chat.** It still opens the pause menu as always; any open chat box just closes and keeps your draft.
- **Rebinding:** go to Settings → Controls → Multiplayer chat. Conflicts swap like any other key. If an old save already used Enter or U for something else, chat moves to a free key on its own, so two actions never share a key.
- While you type, the game gets no key presses: you stop moving, nothing fires, and no ability triggers. Chat can't be opened while the armory, callout wheel or a placement view is open, because those use Enter.
- **Team** messages go only to your team. Before a Custom match starts, players on the other team show as "Opponent", the same as their hidden lobby cards. In the match, real names show.
- Messages are limited to 120 characters and 5 every 5 seconds per player. Join and leave notices appear as grey lines.
- The in-game box is in the free strip on the left: below the minimap and bot callouts, above the HUD bar. It measures that space live and shrinks when callouts appear, so it never covers them. It takes no clicks, the scoreboard, armory, full map and pause menu draw over it, and lines fade after 10 seconds.

## Fair play safeguards

- **Pausing doesn't protect you.** Esc opens the menu, but your agent stays in the match and can be shot. The same goes for the host.
- **Background tabs keep running.** If a player switches tabs or minimises, a background clock keeps their game going instead of freezing the match. Keeping the host's tab in front is still smoothest.
- **No hiding outside the map.** The host checks every guest's position. Anyone who glitches under the map, outside it, or into a wall is put back on the nearest open floor within about a second.

## Your account

Your multiplayer account is this browser's Riftline save:
- your **Settings → Player name**
- level, Quick Ranked and Standard Ranked rank (or Unranked) with RR
- skins and match history

The Multiplayer screen shows it on an account card. To bring progress from another copy of Riftline:
1. In that copy, open **Settings → Save data → Export save data**.
2. Here, click **Import save** on the account card.

Saves move freely both ways: export from the original Riftline and import here, or export here and import there. Both use the same file format, and edited files are refused on both sides. The shop works as in the original: skins are earned and bought, not unlocked for free.

Your name and rank badge follow you into every lobby, the loading card, the scoreboard and the end screen. Renaming in the lobby also renames you in Settings, and the other way round. Names are unique per room: if yours is taken, a number is added.

## 2. How it works (enough to troubleshoot)

- **The host's browser runs the match.** The rules, economy and all 10 agents' bot logic run in the host's tab. Everyone else is a *guest*.
- **Guests send** their position, aim, shots (as exact ray directions), ability casts, buys and key presses.
- **The host sends back:**
  - positions and health 20× per second
  - loadouts, credits and score 5× per second
  - an event for every shot, cast, kill, hit, plant and round change
- **Guests' own movement and aim respond instantly** on their screen. Other players appear about 0.1 s in the past, which keeps their movement smooth.
- **Lag compensation:** when a guest's shot reaches the host, the host rewinds everyone to where that guest saw them, then traces the shot. You hit what you aimed at.
- **The page picks its connection type itself:**
  - **Peer-to-peer (WebRTC through PeerJS):** used when `index.html` is on static hosting such as GitHub Pages. A free public "broker" (0.peerjs.com) introduces the browsers, then game traffic flows directly between each guest and the host. No server of your own is needed.
  - **WebSocket relay:** used when the page is served by `server.js`. The page detects this by fetching `/rl-relay.json`. All traffic goes guest → server → host. This works on networks that block peer-to-peer.
- **To see which one is active,** open the Multiplayer screen and read the "Connection:" line under the Host/Join cards.

## 3. Option A — GitHub Pages (free, no server)

### Set up
1. Sign in at github.com and click **New repository**. Pick any name (e.g. `riftline`) and make it **Public**. Pages on private repos needs a paid plan.
2. On the new repo page, click **uploading an existing file**. Drag in `index.html` (the other files are harmless, so you can upload all of them). Click **Commit changes**.
3. Go to the repo's **Settings → Pages**. Under **Build and deployment → Source**, choose **Deploy from a branch**. Pick branch `main` and folder `/ (root)`, then click **Save**.
4. Wait 1–2 minutes and refresh the Pages settings. It shows **"Your site is live at `https://<username>.github.io/<repo>/`"**.

### Update it later
Upload a new `index.html` to the same repo (it replaces the old one) and commit. Pages redeploys in about a minute. Players should hard-refresh (Ctrl+Shift+R / Cmd+Shift+R), and **everyone in a room must be on the same version**.

### Requirements
- Every player needs internet access to `unpkg.com` (it loads the PeerJS library) and `0.peerjs.com` (the broker).
- Direct connections work on many home networks. Some school, office, hotel, mobile-hotspot or "symmetric NAT" networks block them, and the join then shows "Timed out". **Set up a TURN relay (below) to fix this**, or use Option B.

### TURN relay (fixes "Timed out" on GitHub Pages)
A TURN server relays the connection when two browsers can't reach each other directly. Metered's Open Relay has a free tier (20 GB/month at the time of writing). Each guest connection uses roughly 100–150 MB per hour of play, and only connections that actually need the relay count against the quota. That works out to well over 100 player-hours a month.

1. Sign up at **metered.ca/tools/openrelay** (no card needed).
2. In the Metered dashboard, open **TURN Server**, create a credential, and copy its **API key**. Your credentials URL is
   `https://<your-app-name>.metered.live/api/v1/turn/credentials?apiKey=<that-key>`.
   The dashboard shows `<your-app-name>`, and often shows the full URL with a copy button.
   This key is safe to put in a web page: it can only fetch TURN credentials.
3. Use the URL in one of two ways:
   - **Built in for everyone (recommended):** open `index.html` in a text editor and search for `const NET_TURN_URL = '';`. Paste the URL between the quotes, save, and re-upload to GitHub. Every player gets the relay automatically.
   - **Per browser, no file editing:** in the game, go to **Multiplayer → Connection settings (TURN relay)**, paste the URL and click **Save & test**. It should say "Working: N TURN servers found". At least the host should do this, ideally everyone.
4. The "Connection:" line under Host/Join shows **TURN relay ready** when it's active.

## 4. Option B — Replit (relay server)

### Set up
1. Sign in at replit.com.
   - **If the files are on GitHub:** open **replit.com/import**, choose **GitHub**, connect your account and pick the repo.
   - **Otherwise:** create a new **Node.js** app and upload all six files from this folder, including `.replit`. Turn on "show hidden files" in the file panel to see it.
2. Click **Run**. The console should show `Riftline server on http://localhost:3000`. The **Webview** tab opens the game, and its URL (`…replit.dev`) is your temporary link.
   - That dev link only works while the editor is open and running, so it's fine for testing.
   - For a link that stays up, **publish** it.
3. **Publishing (permanent `….replit.app` link):** open **Publish / Deployments**.
   - **Reserved VM** is best: a single always-on server. Rooms live in that server's memory, so the host and guests always meet on the same machine.
   - **Autoscale** also supports WebSockets. If you use it, set **max instances to 1**. With more than one instance, a guest can land on a different copy of the server and get "No game found with code …".
   - Build command: `npm install`. Run command: `npm start`. These are already in `.replit`.
   - The free Starter plan currently includes one published app, which expires after 30 days but can be republished. Check replit.com/pricing for current terms.

### Update it later
Replace `index.html` (and `server.js` when a release changes it, as this one does for the lobby browser) in the app and click Run, or **Republish** if it's published.

### Other Node hosts (Render, Railway, Fly.io, a VPS, your own PC)
- Use build command `npm install` and start command `npm start`.
- The server listens on the `PORT` environment variable (default 3000).
- The host must allow WebSocket upgrades on `/ws`. All the hosts named above do.
- Render redeploys by itself when you push or upload a new `index.html` or `server.js` to the GitHub repo. The lobby browser needs the new `server.js`; with an old one, the home screen says the server is out of date, and joining by code still works.

## 5. Running it on your own computer

Install Node.js 18 or newer from nodejs.org, then:
```
cd riftline-multiplayer
npm install
npm start
```
- Open **http://localhost:3000**.
- To play with people on the same Wi-Fi:
  1. Find your local IP (Windows: `ipconfig`; Mac: System Settings → Wi-Fi → Details).
  2. Have them open `http://<that-ip>:3000`.
  3. Allow Node through your firewall if it asks.
- Opening `index.html` directly (double-click, `file://`) also works, using peer-to-peer mode.

## 6. Testing checklist

Do this once after each deploy. **You can test alone with two browser windows.**

**A. Does the page load?**
1. Open your URL.
2. The main menu appears with a teal **Multiplayer** tab in the top bar.
3. Click it. The "Connection:" line should say **peer-to-peer** on GitHub Pages and **game server relay** on Replit or `localhost`.
4. On Replit you can also open `https://<your-app>/health`. It replies `ok 0 rooms`.

**B. Can a guest join a room?** (one machine)
1. In window 1, type a name and click **Host**. A 5-letter code appears.
2. Open a **second window** (a private/incognito window, or a different browser) at the same URL.
3. Type another name, enter the code and click **Join**. Alternatively, click **Copy invite link** in window 1 and paste it into window 2.
4. Both windows should list both players within a second or two.
5. In window 2, click **Join** on the other team's column and pick a different agent. Window 1 updates.
   - Each team can only have one of each agent. A teammate's agent shows greyed out as "TEAMMATE" and can't be picked.
   - If you join or switch onto a team that already has your agent, you're moved to a free one, and a gold note says which.
6. In window 1, test ⇄ (move a player) and ✕ (remove a player), then rejoin.

**C. Does a match start and stay in sync?**
1. In window 1, set Mode to **Quick** and click **Start match**. Both windows load the same map.
2. In each window, click once to capture the mouse.
3. Check the top bar: the round timer and scores match in both windows, and empty slots are filled by bots.
4. Arrange the windows side by side. Move in one; the other shows that player moving smoothly.
5. Shoot each other or a bot. The hit marker shows in the shooter's window, and damage and kills show in both. The kill feed matches.
6. Try an ability:
   - quick-cast abilities fire on the key
   - pull-out abilities: press the key, then left-click to deploy or right-click for the alt throw
   - placement abilities open the map
   - The effect should appear in both windows.
7. Buy something in the buy phase. Your credits drop, and the gun stays after the round starts.
8. Plant (hold 4 with the Charge on site) and defuse (hold F). Plant, defuse and detonation show in both windows.
9. Play past halftime (4 rounds in Quick). Sides swap in both windows.

**D. Leaving, ending, rematches**
1. As the guest, press Esc and choose **Quit** mid-match. In the host's window a bot takes over that agent, with a toast "… left · a bot takes over".
2. Rejoin and start another match. As the host, press Esc and **Quit**. The guest returns to the lobby with "The host ended the match".
3. Play a match to the end. **Back to lobby** returns both players to the room, and **Start match** runs a rematch.

**E. The real thing**
1. Send the invite link to a friend on a *different* network (a phone on mobile data works for a quick check).
2. Each friend's slot should fill in the lobby. If anyone can't connect over peer-to-peer, switch to the Replit link.

**Optional — watch the traffic:**
- Press F12 → **Console** in any window. Errors show there.
- In the guest's console, `Net.role`, `Net.code` and `G.time` show the connection state.
- In the host's console, `Net.lobby.players` shows the room.

## 7. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| "No game found with code …" | Wrong code, the host closed the room, or (Replit Autoscale) more than one server instance. Set max instances to 1 or use Reserved VM. |
| "Timed out …" on join (GitHub Pages) | A firewall or NAT is blocking direct connections. Set up the TURN relay (section 3), or use the Replit link. |
| "TURN key not working" | The credentials URL is wrong (check the app name and apiKey), or the month's free quota is used up. Joining still works where direct connections are possible. |
| "Could not load PeerJS from unpkg.com" | That network blocks unpkg.com. Use the relay. |
| "Could not reach the game server" (Replit) | The Repl stopped (dev links stop when the editor closes). Press Run, or publish it. |
| Everything freezes for everyone | The host switched tabs or minimised the browser, and browsers pause background tabs. The host must keep the game tab in front. Esc menus are fine. |
| A guest "rubber-bands" | A packet spike or the host's PC struggling. The host should lower graphics (Settings) and close other heavy tabs. The host runs all bots, so give the most powerful PC to the host. |
| "A match is in progress" | Late joiners wait in the lobby until the match ends. |
| One player sees odd things | Make sure everyone hard-refreshed onto the same version of `index.html`. |

## 8. Known limits

- Callout-wheel squad orders only reach bots when the host gives them.
- The Range stays single-player.
- Party modes (Unrated, Swiftplay, Deathmatch, both Ranked queues) play against AI opponents. Two separate parties aren't matched against each other. For players-vs-players, use Custom.
- Ranks live in each player's own save, so they're as trustworthy as the people you play with.
- Up to 10 humans per room (5 per team).
