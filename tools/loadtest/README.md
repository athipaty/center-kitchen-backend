# Sigilheart load test

Fake players against a local copy of the game server (the `/embervale` socket namespace only, no database).
The server runs on one CPU core (`taskset -c 0`), like Render's Standard plan; the bots run on cores 1-3.

    tools/loadtest/run.sh                 # steps of 100, 250, 500, 750, 1000, 1250, 1500 players, 45 s each
    node tools/loadtest/summarize.js      # one row per step

Settings: `STEPS="100 300 600"`, `STEP_S=60`, `OUT=/some/dir`, `PORT=4100`.
Profile the server: `node --cpu-prof tools/loadtest/server.js` (stop it with Ctrl+C to write the profile).

What the bots do: about a third stand in town, some in the capital, the rest are spread over the fields. Every 10-30 s
each switches between standing (2 updates/s), walking (8/s) and fighting (12.5/s, with hits on the server's monsters).
Updates are the same shape and size as the game's (about 0.5 KB).

Columns: `cpu` share of one core; `lagP99` server event loop delay (ms); `outMsgS`/`outKBs` sent by the server;
`nearP95` how late another player's update arrives in the same area (ms); `pingP95` round trip (ms); `connected`
players who got in.

## First run, 7 December 2026 (game server as of v2.3.125)

| players | CPU | loop delay p99 | msgs out/s | data out | update delay p95 | ping p95 |
|---|---|---|---|---|---|---|
| 100 | 25% | 18 ms | 6,500 | 3.3 MB/s | 5 ms | 5 ms |
| 250 | 53% | 34 ms | 17,900 | 9.5 MB/s | 25 ms | 20 ms |
| 500 | 84% | 173 ms | 33,700 | 18 MB/s | 192 ms | 182 ms |
| 750 | full | 533 ms | 45,700 | 24 MB/s | 511 ms | 549 ms |
| 1000+ | full | ~500-700 ms | ~47,000 | 26 MB/s | ~600 ms | ~650 ms |

From about 775 players new players could not connect at all. Where the CPU went at 450 players: sending each message
as its own network write (25%) plus garbage collection and socket.io encoding (~25%); the monsters ~13%.

## Second run: batched player updates (game v2.3.126)

Each area's player updates now go out together, one "peers" message about 20 times a second, instead of one message
per update. Check the batching itself with `node tools/loadtest/batchcheck.js` against a running load-test server.

| players | CPU | loop delay p99 | msgs out/s | data out | update delay p95 | ping p95 |
|---|---|---|---|---|---|---|
| 100 | 18% | 17 ms | 4,300 | 3.6 MB/s | 50 ms | 5 ms |
| 250 | 40% | 31 ms | 11,000 | 9.6 MB/s | 50 ms | 14 ms |
| 500 | 76% | 90 ms | 20,400 | 19.6 MB/s | 91 ms | 49 ms |
| 750 | 89% | 182 ms | 23,800 | 27.5 MB/s | 187 ms | 142 ms |
| 1000 | 91% | 327 ms | 24,800 | 31.7 MB/s | 276 ms | 266 ms |

Everyone got in up to about 1,100 players (was 775). The update delay at low load is now up to 50 ms (the batch wait).
Where the CPU goes at 750 players now: the monsters and their messages ~40%, player batches ~14%, garbage collection
~14%. Next: send only what changed in each update (smaller batches, less garbage) and lighter monster messages.

## Third run: only what changed (game v2.3.127)

Games that join with pb:2 send only the fields that changed (a whole update every 5 s and on entering an area), and
get only the changes of the other players in their area. `batchcheck.js` covers it.

| players | CPU | loop delay p99 | msgs out/s | data out | update delay p95 | ping p95 |
|---|---|---|---|---|---|---|
| 100 | 16% | 16 ms | 4,300 | 2.3 MB/s | 49 ms | 3 ms |
| 250 | 31% | 22 ms | 11,000 | 6.2 MB/s | 49 ms | 8 ms |
| 500 | 58% | 55 ms | 22,400 | 12.9 MB/s | 53 ms | 25 ms |
| 750 | 86% | 122 ms | 29,800 | 18.4 MB/s | 118 ms | 68 ms |
| 1000 | 95% | 206 ms | 32,400 | 24.4 MB/s | 203 ms | 158 ms |
| 1500 | full | 402 ms | 30,200 | 30.2 MB/s | 301 ms | 275 ms |

Everyone got in up to about 1,600 players (was ~1,100). Most of the data now is the monsters' messages.

## Fourth run: lighter monster work and one far batch (game v2.3.128)

- Monsters resting more than a screen away from every player are only looked at every 10th tick.
- Monster events (attacks, deaths, loot) go out once each (en:1) instead of the last 32 again in every message.
- Counting messages showed the real cost: at ~500 players, 18,000 player-update messages a second against 3,700
  monster ones, because the slim copies of players in other areas went out as one message per area. pb:3 games get
  them all in one message per channel 4 times a second.

| players | CPU | loop delay p99 | msgs out/s | data out | update delay p95 | ping p95 |
|---|---|---|---|---|---|---|
| 100 | 16% | 14 ms | 2,500 | 2.3 MB/s | 49 ms | 3 ms |
| 250 | 32% | 25 ms | 6,600 | 6.4 MB/s | 49 ms | 8 ms |
| 500 | 58% | 49 ms | 13,100 | 13.3 MB/s | 52 ms | 27 ms |
| 750 | 83% | 85 ms | 16,200 | 19.4 MB/s | 100 ms | 48 ms |
| 1000 | 97% | 146 ms | 16,500 | 25.4 MB/s | 200 ms | 126 ms |
| 1500 | full | 262 ms | 14,700 | 29.6 MB/s | 176 ms | 182 ms |

Messages are about half of the third run; about 1,600 players still get in. What is left is mostly the data itself
(~25 MB/s at 1,000 players) and garbage collection.

## Fifth run, 24 December 2026 (game server at 846f083)

First 100 bots started before the server was up, so each step has 100 fewer players than asked.

| players | CPU | loop delay p99 | data out | update delay p95 | ping p95 |
|---|---|---|---|---|---|
| 150 | 22% | 17 ms | 3.7 MB/s | 47 ms | 2 ms |
| 400 | 54% | 40 ms | 10.7 MB/s | 50 ms | 16 ms |
| 650 | 83% | 78 ms | 17.3 MB/s | 78 ms | 38 ms |
| 900 | full | 153 ms | 24.9 MB/s | 168 ms | 113 ms |

Everyone in one area, fighting (`CROWD=meadow`): 100 players 12% CPU, 200 25%, 300 36% (update delay p95 50 ms, 30 MB/s out).

## Quicker news of others (game v2.3.810)

With up to 200 players on the server, an area's first update goes out at once and the next ones at least 30 ms apart
(before: everything waited for a 50 ms beat). Above 200 players the 50 ms beat does it alone, as before.

| players | CPU | update delay p50 | update delay p95 | msgs out/s |
|---|---|---|---|---|
| 40, before | 8% | 24 ms | 47 ms | 1,000 |
| 40, now | 9% | 15 ms | 30 ms | 1,300 |
| 160, before | 23% | 26 ms | 49 ms | 4,200 |
| 160, now | 26% | 16 ms | 30 ms | 5,300 |
