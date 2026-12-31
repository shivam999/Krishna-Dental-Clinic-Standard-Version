# Krishna Dental Clinic — Stage 7 Connectivity: `TRUST_PROXY` & Client IP Validation

**Audit Scope:** `server.ts` (`parseTrustProxyConfig`, `getClientIp`, `shouldUseSecureCookie`, `isSameOriginPost`, `resolvePublicBaseUrl`)  
**Affected Controls:**
1. Distributed rate-limiter buckets (`rl:book:<ip>`, `rl:desk-auth:<ip>`, `rl:portal-auth:<role>:<ip>`).
2. Daily IP appointment quota (`ip_daily_bookings`, `MAX_DAILY_BOOKINGS_PER_IP = 3` per IST date, keyed by HMAC-SHA256 `ip_hash`).
3. Direct-loopback local verification exception in `isSameOriginPost` (`TRUST_PROXY_SETTING === false`).
4. Non-production `req.secure` / `req.protocol` resolution (production hard-requires `PUBLIC_APP_URL` and always sets cookie `; Secure`).

---

## 1. Verified `TRUST_PROXY` Parser & Express Semantics (`server.ts`)

- **Parser Rules (`parseTrustProxyConfig`, `server.ts:114-161`):**
  - Unset, whitespace, or `'false'` (case-insensitive) $\rightarrow$ `false` (Express disables proxy header parsing; `req.ip` equals `req.socket.remoteAddress`).
  - Comma-separated entries may contain **only**:
    - Express subnet keywords: `loopback` (`127.0.0.1/8, ::1/128`), `linklocal` (`169.254.0.0/16, fe80::/10`), `uniquelocal` (`10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, fc00::/7`).
    - Explicit IPv4 / IPv6 addresses (`net.isIP(entry) !== 0`).
    - Valid CIDR blocks (`<ip>/<prefix>` where prefix is `0..32` for IPv4 or `0..128` for IPv6).
  - **Explicitly Rejected (Throws `[SECURITY] Invalid TRUST_PROXY entry` at startup):**
    - `TRUST_PROXY=true` (wildcard trust enables trivial `X-Forwarded-For` spoofing).
    - Integer hop counts (`1`, `2`, etc.) — rejected because an extra unexpected proxy hop or direct client bypass silently breaks hop counting.
- **Client IP Extraction (`getClientIp`, `server.ts:489-499`):**
  - Reads `(req.ip || req.socket?.remoteAddress || '').trim()`.
  - Normalizes IPv4-mapped IPv6 addresses (`::ffff:203.0.113.10` $\rightarrow$ `203.0.113.10`).
- **How Express Evaluates an Array of Trusted Proxies (`app.set('trust proxy', TRUST_PROXY_SETTING)`):**
  - Express inspects the peer TCP IP (`req.socket.remoteAddress`) first.
  - **If the peer IP is NOT in `TRUST_PROXY_SETTING`**, Express completely **ignores `X-Forwarded-For`** and returns the TCP socket peer IP (`req.ip === remoteAddress`).
  - **If the peer IP IS in `TRUST_PROXY_SETTING`**, Express walks `X-Forwarded-For` from **right to left** and stops at the **first (rightmost) IP that is NOT in `TRUST_PROXY_SETTING`**. That IP becomes `req.ip`.

---

## 2. Validated `TRUST_PROXY` Topologies (4 Reference Patterns)

### Topology A — Direct Application Access (No Reverse Proxy)
*App terminates HTTP/TLS directly or runs in isolated direct verification.*
- **Configuration:**
  ```ini
  TRUST_PROXY=false
  ```
- **Why Secure:** Any client-supplied `X-Forwarded-For` or `X-Forwarded-Proto` header is ignored. `req.ip` is strictly the kernel TCP socket peer IP.
- **Direct Loopback Local Check (`server.ts:546-559`):** Only when `TRUST_PROXY_SETTING === false`, `HOST` is loopback, and socket peer is loopback does `isSameOriginPost()` allow local HTTP smoke calls against `http://localhost:<PORT>`.

### Topology B — Private Reverse Proxy (Nginx / Caddy / VPC Internal Proxy)
1. **Same-Host Reverse Proxy (Nginx/Caddy on `127.0.0.1` / `::1` forwarding to `127.0.0.1:3000`):**
   ```ini
   TRUST_PROXY=loopback
   ```
   - Proxy **must** set/append `X-Forwarded-For` (`proxy_set_header X-Forwarded-For $remote_addr;` when acting as the sole edge, or `$proxy_add_x_forwarded_for` behind an upstream edge) and Express only trusts `127.0.0.1/8` / `::1/128`.
2. **Private VPC Subnet Reverse Proxy (e.g., internal Ingress / Nginx in subnet `10.20.4.0/24`):**
   - **Preferred (Tightest CIDR):**
     ```ini
     TRUST_PROXY=10.20.4.0/24
     ```
   - **Broader RFC1918 Fallback (ONLY when dynamic proxy IPs span multiple RFC1918 VPC CIDRs and containers are unreachable from untrusted RFC1918 peers):**
     ```ini
     TRUST_PROXY=uniquelocal
     ```

### Topology C — Public Cloud Load Balancer (AWS ALB, GCP Cloud LB, Render, Fly Edge)
*Cloud LB terminates TLS and forwards traffic to the Express container over a private VPC/link-local/overlay network or documented edge egress range.*
- **Render / PaaS Internal Mesh (Verify exact peer subnet in platform logs/VPC first):**
  - On PaaS platforms where the platform edge router connects to your container over private RFC1918 or carrier-grade/link-local hops (`10.0.0.0/8`, `100.64.0.0/10`, `172.16.0.0/12`, `169.254.0.0/16`):
    ```ini
    # Example only — replace with verified platform proxy CIDR(s):
    TRUST_PROXY=10.0.0.0/8,100.64.0.0/10
    ```
- **AWS ALB in VPC (`10.42.0.0/16`, ALB subnets `10.42.10.0/24`, `10.42.11.0/24`):**
  ```ini
  TRUST_PROXY=10.42.10.0/24,10.42.11.0/24
  ```
- **Security Requirement:** Express container port (`3000`) **must not** be directly reachable from the public internet or untrusted VPC subnets; only the ALB security group may connect. Otherwise an attacker bypassing the ALB could send traffic directly from an unblocked path (though Express will reject untrusted peers, another trusted proxy peer must never forward unverified headers).

### Topology D — CDN in Front of Cloud ALB (e.g., Cloudflare / Fastly / CloudFront $\rightarrow$ AWS ALB $\rightarrow$ Express)
*Multi-hop chain: `Client` $\rightarrow$ `CDN Edge` $\rightarrow$ `ALB` $\rightarrow$ `Express`.*
- **Configuration Rule (Both Hops MUST Appear in `TRUST_PROXY`, AND Direct Non-CDN Access to ALB MUST Be Blocked):**
  ```ini
  # Example: AWS ALB subnets + CDN published edge egress IPv4/IPv6 CIDRs
  TRUST_PROXY=10.42.10.0/24,10.42.11.0/24,<CDN_CIDR_1>,<CDN_CIDR_2>,...
  ```
- **Why Both Are Required:**
  1. `server.ts` reads Express `req.ip` (which parses `X-Forwarded-For`), **not** vendor-specific headers such as `CF-Connecting-IP` or `True-Client-IP`.
  2. When CDN forwards to ALB, `X-Forwarded-For` arrives at Express as `<forged_client_or_empty>, <real_client_ip>, <cdn_edge_ip>` (and socket peer = `<alb_ip>`).
  3. Express walks right-to-left: trusts `<alb_ip>` (in `10.42.10.0/24`), then trusts `<cdn_edge_ip>` (in `<CDN_CIDR_*>`), and stops at `<real_client_ip>`.
  4. **Critical Anti-Spoofing Condition:** If your ALB is publicly reachable and accepts direct HTTP(S) connections that skip the CDN, an attacker can send `X-Forwarded-For: 1.2.3.4, <cdn_edge_ip_fake>` to the ALB! Because `<alb_ip>` and `<cdn_edge_ip_fake>` are both in `TRUST_PROXY`, Express would trust `1.2.3.4`! Therefore, for Topology D, you **MUST** enforce Origin Lockdown at the ALB (security group / WAF / Authenticated Origin Pulls / CloudFront prefix list) so **only** authentic CDN edge nodes can reach the ALB.
  5. *(Provider Alternative — Unverified Pending Topology Choice):* If you configure the ALB/edge to overwrite `X-Forwarded-For` cleanly with only the authenticated `CDN -> Client` IP, test spoofing explicitly per Section 4.

---

## 3. How to Obtain Verified Proxy CIDRs (Never Guess)

1. **Same-Host Reverse Proxy:** Verify bind address (`127.0.0.1` / `::1`) in Nginx/Caddy upstream config $\rightarrow$ use `loopback`.
2. **Cloud Load Balancer (AWS / GCP / Azure):** Inspect the VPC subnet CIDRs assigned specifically to the load balancer ENIs (`aws elbv2 describe-load-balancers` $\rightarrow$ `AvailabilityZones[].SubnetId` $\rightarrow$ `describe-subnets`), or inspect platform private ingress documentation (GCP LB health/proxy ranges `35.191.0.0/16, 130.211.0.0/22` or Serverless VPC connector CIDR).
3. **PaaS (Render / Fly / Railway):** Consult the platform's documented outbound/internal router CIDRs or inspect the kernel TCP socket peer (`remoteAddress`) in staging access logs for a known synthetic request before calibrating `TRUST_PROXY`.
4. **CDN (Cloudflare / CloudFront):** Use the provider's official machine-readable IP range endpoint/managed prefix list (e.g., AWS `com.amazonaws.global.cloudfront.origin-facing` managed prefix list or Cloudflare official `/ips-v4` + `/ips-v6` lists) combined with origin firewall enforcement.

---

## 4. Spoofing Resistance & Calibration Verification Plan (For Live Staging `STG-SEC-02`)

Execute these checks only after staging infrastructure is approved and deployed:

1. **Boot Validation Gate:** Confirm `TRUST_PROXY` loads cleanly without `[SECURITY] Invalid TRUST_PROXY entry` and `TRUST_PROXY` is never `'true'` or an integer.
2. **Spoofed `X-Forwarded-For` Test on `/api/desk/login`:**
   - Send 13 rapid invalid `POST /api/desk/login` requests from **one** client IP (`IP_A`), rotating a **forged** header (`X-Forwarded-For: 198.51.100.1`, `.2`, ..., `.13`) on every request.
   - **Pass Criteria:**
     - If behind a stripping/appending trusted proxy: Express ignores the left-most forged hops, stops at the proxy-verified `IP_A`, and triggers **`HTTP 429`** on attempt **13** (`DESK_AUTH_MAX_ATTEMPTS = 12`).
     - Redis key inspected (`KEYS kdc:staging:rl:desk-auth:*` in non-prod debug) resolves solely to `kdc:staging:rl:desk-auth:<IP_A>`, **not** `198.51.100.*`.
3. **Distinct Real-Client Isolation Test:**
   - From two genuinely distinct external IPs (`IP_A` and `IP_B`), confirm `IP_A` hitting `429` (`MAX_DAILY_BOOKINGS_PER_IP = 3` or auth `429`) does **not** throttle `IP_B` (proving `TRUST_PROXY` is not misconfigured as `false` when behind a proxy, which would collapse all patients onto the proxy's IP).
4. **Direct Bypass Check (Topology C & D):**
   - Attempt to connect directly to the app container or ALB origin URL bypassing the CDN/LB (if publicly addressable): connection must be **refused/blocked** at network/WAF/mTLS layer.
5. **Runtime Origin / Cookie Parity Check:**
   - Confirm login responses (`POST /api/desk/login`, `POST /api/portal/staff/login`) set `HttpOnly; SameSite=Lax; Secure` cookies and `GET /` serves `Strict-Transport-Security`.
