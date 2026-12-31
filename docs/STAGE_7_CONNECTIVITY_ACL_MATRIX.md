# Krishna Dental Clinic — Stage 7 Connectivity: Redis ACL & Key Isolation Matrix

**Audit Scope:** `server/rateLimiter.ts`, `server/retentionScheduler.ts`, `server.ts`  
**Protocol Engine:** Custom pooled RESP2 client (`RespRedisClient` over `node:net` / `node:tls`; zero npm Redis clients)

---

## 1. Exact Redis Command Lifecycle Audit

Every wire command and Lua `redis.call(...)` emitted by `RespRedisClient`, `RedisRateLimiter`, `verifyRedisRateLimiterCapabilities`, and `RedisRetentionLeaseCoordinator` is documented below:

| Lifecycle Stage | Source Location | Wire Command | Lua `redis.call` Inside `EVAL` | Key Pattern(s) Touched | Conditional Trigger |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **1. Initial Socket Connect** | `rateLimiter.ts:555-593` | *(TCP / TLS 1.2+ handshake only)* | — | None | Always on dial (with SNI + `rejectUnauthorized: true` for `rediss://`) |
| **2. Authentication** | `rateLimiter.ts:596-610` | `AUTH <username> <password>` or `AUTH <password>` | — | None | Once per fresh unauthenticated TCP/TLS socket when URL contains username/password |
| **3. DB Selection** | `rateLimiter.ts:611-617` | `SELECT <db>` | — | None | **ONLY when `REDIS_URL` path has `db > 0`** (**NEVER sent for `/0` or omitted path**) |
| **4a. Startup Probe (Connectivity)** | `rateLimiter.ts:936-945` | `PING` | — | None | Once per startup in `verifyRedisRateLimiterCapabilities()` |
| **4b. Startup Probe (Lua ACL Check)** | `rateLimiter.ts:66-90, 947-964` | `EVAL` (`SLIDING_WINDOW_LUA_SCRIPT`) | `TIME`, `ZREMRANGEBYSCORE`, `ZCARD`, `ZADD`, `PEXPIRE` | `${keyPrefix}__startup_probe:<uuid>` | Once per startup (`maxRequests=10`, so `count=0 < 10` always exercises `ZADD` + `PEXPIRE`) |
| **4c. Startup Probe (Cleanup)** | `rateLimiter.ts:966-975` | `DEL` | — | `${keyPrefix}__startup_probe:<uuid>` | Once per startup immediately after Lua probe |
| **5. Rate Limiting (Runtime)** | `rateLimiter.ts:66-90, 844-877` | `EVAL` (`SLIDING_WINDOW_LUA_SCRIPT`) | `TIME`, `ZREMRANGEBYSCORE`, `ZCARD`, `ZADD`, `PEXPIRE` | `${keyPrefix}rl:<bucketKey>` | Every request to `/api/appointments`, `/api/desk/setup`, `/api/desk/login`, `/api/portal/dev-setup`, `/api/portal/:role/login` |
| **6a. Retention Lease Acquire** | `retentionScheduler.ts:28-37, 73-80` | `EVAL` (`ACQUIRE_RETENTION_LEASE_LUA`) | `EXISTS`, `SET` (`PX ... NX`) | `${keyPrefix}retention:lock`, `${keyPrefix}retention:cooldown` | At startup sweep and every 6h tick (`RETENTION_ENABLED !== 'false'`) |
| **6b. Retention Lease Complete** | `retentionScheduler.ts:39-52, 99-106` | `EVAL` (`COMPLETE_RETENTION_LEASE_LUA`) | `GET`, `SET` (`PX ... [NX]`), `DEL` | `${keyPrefix}retention:lock`, `${keyPrefix}retention:cooldown` | After successful `purgeExpiredRecords()` |
| **6c. Retention Lease Abort** | `retentionScheduler.ts:54-59, 108-112` | `EVAL` (`ABORT_RETENTION_LEASE_LUA`) | `GET`, `DEL` | `${keyPrefix}retention:lock` | On `purgeExpiredRecords()` error |
| **7. Connection Shutdown** | `rateLimiter.ts:779-807` | `QUIT` *(best-effort on idle sockets only; fire-and-forget before `sock.destroy()`)* | — | None | On `SIGTERM`/`SIGINT` teardown (`close()`); never sent to active/in-flight sockets and **response is never read** |

> [!NOTE]
> **Dead / Test-Only Client Methods Not Used at Runtime:** `RespRedisClient.setNxPx()` (`rateLimiter.ts:774-777`) and `RespRedisClient.time()` (`L760-764`) exist for the `RedisClientLike` interface and unit tests only. Production runtime executes `SET` and `TIME` exclusively inside Lua (`EVAL`). No `EVALSHA`, `SCRIPT LOAD`, `INFO`, `KEYS`, `SCAN`, or `FLUSH*` commands exist anywhere in the codebase.

---

## 2. Exact ACL Matrix & Verification of `AUTH`, `QUIT`, and `SELECT`

| Command | Purpose | Execution Context | Required Key Pattern | Necessity Classification | Include in Minimal Staging ACL User? |
| :--- | :--- | :--- | :--- | :--- | :---: |
| **`AUTH`** | Authenticate freshly dialed socket | Direct (pre-auth handshake) | None | **Redis protocol pre-auth (`noauth` flag)** — runs *before* ACL user binding in Redis 6/7/8 | **NO** *(unnecessary permission on bound user; prevents post-auth `AUTH` escalation)* |
| **`SELECT`** | Switch logical database (`db > 0`) | Direct (handshake) | None | **Conditional** — **NEVER sent when URL targets `/0`** (`config.db === 0`) | **NO** *(keep DB `/0` mandatory in `REDIS_URL`; grant only if a non-zero DB is explicitly used)* |
| **`QUIT`** | Best-effort notify before `sock.destroy()` | Direct (idle sockets on `close()`) | None | **Not required** — `close()` wraps `sock.write(QUIT)` in `try/catch`, ignores reply, and immediately destroys TCP socket | **NO** *(unnecessary grant; client ignores any reply before `sock.destroy()`)* |
| **`PING`** | Startup health verification | Direct (`verifyRedisRateLimiterCapabilities`) | None | **Application startup probe** | **YES (`+ping`)** |
| **`EVAL`** | Execute atomic rate-limit & lease scripts | Direct (`RedisRateLimiter`, `verify...`, `RedisRetentionLeaseCoordinator`) | `~<REDIS_KEY_PREFIX>*` | **Application logic & startup probe** | **YES (`+eval`)** |
| **`TIME`** | Server-side microsecond clock in sliding window | Inside Lua (`EVAL`) | Keyless (`@fast`, `@read`) | **Application logic & startup probe (`AUD71-06`)** | **YES (`+time`)** |
| **`ZREMRANGEBYSCORE`** | Prune expired timestamps from sliding window | Inside Lua (`EVAL`) | `~<REDIS_KEY_PREFIX>*` | **Application logic & startup probe** | **YES (`+zremrangebyscore`)** |
| **`ZCARD`** | Count active requests in window | Inside Lua (`EVAL`) | `~<REDIS_KEY_PREFIX>*` | **Application logic & startup probe** | **YES (`+zcard`)** |
| **`ZADD`** | Record allowed request UUID in sorted set | Inside Lua (`EVAL`) | `~<REDIS_KEY_PREFIX>*` | **Application logic & startup probe** | **YES (`+zadd`)** |
| **`PEXPIRE`** | Bound sorted-set key lifetime to `windowMs` | Inside Lua (`EVAL`) | `~<REDIS_KEY_PREFIX>*` | **Application logic & startup probe** | **YES (`+pexpire`)** |
| **`DEL`** | Remove startup probe key & retention lock | Direct (probe cleanup) + Inside Lua (`EVAL`) | `~<REDIS_KEY_PREFIX>*` | **Application logic & startup probe cleanup** | **YES (`+del`)** |
| **`EXISTS`** | Check active retention cooldown before locking | Inside Lua (`EVAL`) | `~<REDIS_KEY_PREFIX>*` | **Application retention coordination** | **YES (`+exists`)** |
| **`GET`** | Verify lease ownership token before release/abort | Inside Lua (`EVAL`) | `~<REDIS_KEY_PREFIX>*` | **Application retention coordination** | **YES (`+get`)** |
| **`SET`** | Acquire `NX PX` retention lock & set `5.1h` cooldown | Inside Lua (`EVAL`) | `~<REDIS_KEY_PREFIX>*` | **Application retention coordination** | **YES (`+set`)** |

---

## 3. Minimal Production/Staging Redis ACL Specification

For a Redis 7+ (or Redis 6.2+) ACL user on logical DB **`/0`** with `REDIS_KEY_PREFIX=kdc:staging:`:

```text
ACL SETUSER kdc_staging on ><STRONG_URL_ENCODED_PASSWORD> \
  ~kdc:staging:* \
  -@all \
  +ping +eval +time +zremrangebyscore +zcard +zadd +pexpire +exists +get +set +del
```

### Verification Rules (Why Nothing Extra Is Granted)
1. **Exactly 11 commands (`+ping +eval +time +zremrangebyscore +zcard +zadd +pexpire +exists +get +set +del`).**
2. **Never grant `+@all` or `+@scripting`** (broad scripting grants allow `EVALSHA`, `FUNCTION LOAD`, `SCRIPT FLUSH`, `SCRIPT KILL`, etc., none of which are used).
3. **Never grant `+auth`, `+quit`, or `+select` when targeting `/0`:**
   - Redis executes initial `AUTH` under its built-in `noauth` command flag prior to attaching the ACL user to the connection.
   - `SELECT` is never transmitted when `REDIS_URL` is `rediss://.../0` or omits `/<db>`.
   - `close()` destroys sockets immediately after writing `QUIT` without waiting for or inspecting any Redis response.
   - *(Provider Exception Check — Unverified Pending Staging): If a third-party managed Redis proxy blocks pre-auth `AUTH` or intercepts `QUIT`/`SELECT` outside standard Redis 6/7/8 ACL behavior, verify that provider-specific requirement during `STG-RED-01` rather than blindly widening standard Redis ACLs.*
4. **Redis 7+ Key Permission Syntax:** `~kdc:staging:*` expands to full read/write (`%RW~kdc:staging:*`), matching all reads (`ZCARD`, `EXISTS`, `GET`), writes (`ZADD`, `SET`, `PEXPIRE`), and deletes (`ZREMRANGEBYSCORE`, `DEL`) strictly under `kdc:staging:*`. Zero channel patterns (`&*`) are needed (no Pub/Sub).

---

## 4. Exhaustive Production Key Pattern Trace (`REDIS_KEY_PREFIX=kdc:staging:`)

| # | Generated Key Formula | Source Location | Concrete Key Example (`REDIS_KEY_PREFIX=kdc:staging:`) | Matches `kdc:staging:*`? | Startup Probe / Cleanup Verified? |
| :-: | :--- | :--- | :--- | :---: | :--- |
| 1 | `${keyPrefix}__startup_probe:<uuid>` | `rateLimiter.ts:947` | `kdc:staging:__startup_probe:550e8400-e29b-41d4-a716-446655440000` | **Yes** | Created via `EVAL`, cleaned up via `DEL` (`rateLimiter.ts:968`); bounded `PEXPIRE 5000ms` if `DEL` throws |
| 2 | `${keyPrefix}rl:book:<clientIp>` | `server.ts:1697`, `rateLimiter.ts:850` | `kdc:staging:rl:book:203.0.113.42` | **Yes** | Yes (`rateLimiter` runs startup `SLIDING_WINDOW_LUA_SCRIPT` under identical prefix) |
| 3 | `${keyPrefix}rl:desk-auth:<clientIp>` | `server.ts:1914, 1954`, `rateLimiter.ts:850` | `kdc:staging:rl:desk-auth:203.0.113.42` | **Yes** | Yes |
| 4 | `${keyPrefix}rl:portal-auth:<clientIp>` | `server.ts:2138`, `rateLimiter.ts:850` | `kdc:staging:rl:portal-auth:203.0.113.42` | **Yes** | Yes (`dev-setup` disabled in prod, `404` before rate limit) |
| 5 | `${keyPrefix}rl:portal-auth:<role>:<clientIp>` | `server.ts:2215`, `rateLimiter.ts:850` | `kdc:staging:rl:portal-auth:doctor:203.0.113.42` | **Yes** | Yes |
| 6 | `${keyPrefix}retention:lock` | `retentionScheduler.ts:69` | `kdc:staging:retention:lock` | **Yes** | Note: startup `verifyRedisRateLimiterCapabilities` tests `PING`+sliding-window Lua+`DEL`; `EXISTS`/`GET`/`SET` are exercised during `retentionScheduler.runOnce()` before listen |
| 7 | `${keyPrefix}retention:cooldown` | `retentionScheduler.ts:70` | `kdc:staging:retention:cooldown` | **Yes** | Same as #6 — exercised on initial startup `retentionScheduler.runOnce()` (`server.ts:1540`) |

> [!IMPORTANT]
> **Trailing Colon Discipline:** `parseRedisConfigFromEnv()` defaults `REDIS_KEY_PREFIX` to `'kdc:'` and validates `^[a-zA-Z0-9:._-]{1,64}$` (`rateLimiter.ts:247-250`) **without enforcing a trailing colon**. Staging configuration **must** set `REDIS_KEY_PREFIX=kdc:staging:` (with trailing `:`) so keys match `kdc:staging:*` cleanly and maintain unambiguous namespace delimiters.
