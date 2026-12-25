# Shield Redis contract v2

Use a shared namespace only for services that should enforce the same rules. Shield adds `keyPrefix:` when configured. A client-level prefix is applied outside that prefix. All durations and Unix timestamps are integer milliseconds. Use Redis 7 or later for the tested scripting behavior. Multi-key scripts require a single Redis slot. For Redis Cluster, use a common hash tag in the prefix.

## Addresses

Use canonical decimal IPv4, including IPv4-mapped IPv6. For native IPv6, zero the low 64 bits and use compressed lowercase notation without a slash suffix. For example, `2001:db8:1:2::abcd` becomes `2001:db8:1:2::`. Exact allow and block rules still receive the full address.

## Records

| Redis key | Representation |
| --- | --- |
| `shield:ban:<ip>` | String containing the expiry timestamp with PX set to the remaining lifetime |
| `shield:violations:<ip>` | Integer with TTL set on the first selected violation. Only the threshold crossing issues a ban. Delete on ban. |
| `shield:ban-count:<ip>` | Integer with TTL of 16 times the base ban duration from the first increment |
| `shield:burst:<ip>` | Active count with a 60 s lease, renewed every 20 s while active. Delete on final release. |
| `shield:sd:<ip>` | Fixed-window hit count using the rate window or 60 s |
| `shield:failure:<key>` | Fixed-window count from the first failure. Block when count reaches threshold. |
| `shield:rl:token-bucket:<tracker>` | Hash with numeric `tokens` and `last` timestamp |
| `shield:rl:leaky-bucket:<tracker>` | Hash with numeric `level` and `last` timestamp |
| `shield:rl:fixed-window:<tracker>` | Integer expiring one window after the first hit |
| `shield:rl:sliding-window:<tracker>:c:<start>` | Accepted count, aligned to Unix window boundaries. TTL of two windows. |
| `shield:rl:sliding-window-log:<tracker>` | Sorted set of unique hits scored by timestamp, expiring after one idle window |

The tracker is the IP by default. Function keys use the exact returned string with an empty string falling back to IP. Header mode charges `ceiling:<ip>` first and uses `header:<lowercase SHA-256 hex of UTF-8 value>` for a valid single header. Empty, repeated and overlong values use only the ceiling. Bucket scripts read Redis TIME and expire idle state after two refill periods. The default same-store IP token bucket and ban check run atomically when no intervening layer can reject. Other algorithms, custom keys, split stores and intermediate checks retain separate operations.

With `banStorage`, route bans, violation counts and ban history to that store. All other records stay in the main store. Reserve `shield:admin:*` for the dashboard. Never share admin state between unrelated applications.

## Migration and verification

Coordinate writers before switching versions. Preserve the longest active expiry per IPv6 network and migrate history and violation counters to the shared store if applicable. Drain v1 burst leases under `burst:shield:burst:<ip>` before switching. Header buckets restart under hashed names. Do not run mixed versions against shared state.

Set `SHIELD_TEST_REDIS_URL` to a disposable Redis instance and run `npm test`. For the cross-language ban exchange, use an unauthenticated loopback test instance such as `redis://127.0.0.1:16483` and set `SHIELD_TEST_RUST=1` with `rustc` installed. The test compiles the standalone reference peer in this directory and checks both read and write directions. It does not depend on a separate Rust Shield crate.
