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
