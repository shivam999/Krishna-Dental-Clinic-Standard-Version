import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

const TEST_PASSCODE = 'clinic-test-passcode-2026';
const TEST_DESK_SECRET = 'd'.repeat(48);
const TEST_PDF_SECRET = 'p'.repeat(48);

function getTsxCliPath(): string {
  return path.resolve(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
}

function requestRaw(options: {
  port: number;
  method: string;
  reqPath: string;
  headers?: Record<string, string>;
  body?: unknown;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const payload = options.body !== undefined ? JSON.stringify(options.body) : undefined;
    const reqHeaders: Record<string, string> = { ...(options.headers || {}) };
    if (payload !== undefined) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = String(Buffer.byteLength(payload));
    }

    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.reqPath,
        headers: reqHeaders,
        timeout: 2000,
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: raw,
          });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`HTTP probe timeout on ${options.method} ${options.reqPath}`));
    });
    req.on('error', reject);
    if (payload !== undefined) {
      req.write(payload);
    }
    req.end();
  });
}

function getSetCookies(headers: http.IncomingHttpHeaders): string[] {
  const raw = headers['set-cookie'];
  if (!raw) return [];
  return Array.isArray(raw) ? raw : [raw];
}

function extractCookiePair(setCookieHeader: string): string {
  return setCookieHeader.split(';')[0].trim();
}

async function startTestServer(options: {
  port: number;
  dbPath: string;
  nodeEnv: 'development' | 'production';
  publicAppUrl?: string;
}): Promise<ChildProcess> {
  const child = spawn(process.execPath, [getTsxCliPath(), 'server.ts'], {
    env: {
      ...process.env,
      NODE_ENV: options.nodeEnv,
      HOST: '127.0.0.1',
      PORT: String(options.port),
      BOOKINGS_DB_PATH: options.dbPath,
      CLINIC_DESK_PASSCODE: TEST_PASSCODE,
      DESK_SESSION_SECRET: TEST_DESK_SECRET,
      PDF_SIGNING_SECRET: TEST_PDF_SECRET,
      MFA_ENCRYPTION_KEY: 'desk-auth-test-mfa-key-123456789012345',
      RATE_LIMIT_ALLOW_MEMORY: 'true',
      DEPLOYMENT_TOPOLOGY: 'single-instance',
      ...(options.publicAppUrl ? { PUBLIC_APP_URL: options.publicAppUrl } : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  let notifyStateChange: (() => void) | null = null;
  const triggerNotify = () => {
    const fn = notifyStateChange;
    notifyStateChange = null;
    fn?.();
  };

  child.stdout?.on('data', (chunk) => {
    stdout += chunk.toString();
    if (stdout.includes('Krishna Dental Clinic server listening on')) {
      triggerNotify();
    }
  });
  child.stderr?.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  child.once('exit', (code, signal) => {
    exitInfo = { code, signal };
    triggerNotify();
  });

  // Vite dev middleware cold-initializes inside server.ts only when NODE_ENV=development (~10–25s on Windows).
  const timeoutMs = options.nodeEnv === 'development' ? 45_000 : 20_000;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const exited = exitInfo as { code: number | null; signal: NodeJS.Signals | null } | null;
    if (exited || child.exitCode !== null) {
      throw new Error(
        `Test server exited early (code=${exited?.code ?? child.exitCode}, signal=${exited?.signal ?? 'none'}):\nSTDOUT: ${stdout}\nSTDERR: ${stderr}`,
      );
    }

    const listenerAnnounced = stdout.includes('Krishna Dental Clinic server listening on');
    if (listenerAnnounced || Date.now() > deadline - timeoutMs + 1500) {
      try {
        const [healthRes, authRes] = await Promise.all([
          requestRaw({
            port: options.port,
            method: 'GET',
            reqPath: '/healthz',
          }),
          requestRaw({
            port: options.port,
            method: 'GET',
            reqPath: '/api/desk/auth-status',
          }),
        ]);
        const healthParsed = JSON.parse(healthRes.body) as { ok?: boolean };
        if (healthRes.status === 200 && healthParsed.ok === true && authRes.status === 200) {
          return child;
        }
      } catch {
        // Server listener or health check not ready yet
      }
    }

    await new Promise<void>((resolve) => {
      const waitMs = listenerAnnounced ? 150 : 250;
      const timer = setTimeout(() => {
        notifyStateChange = null;
        resolve();
      }, Math.min(waitMs, Math.max(20, deadline - Date.now())));
      notifyStateChange = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  child.kill();
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for server readiness on port ${options.port} (mode=${options.nodeEnv}).\nSTDOUT: ${stdout}\nSTDERR: ${stderr}`,
  );
}

async function stopServer(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null) return;
  child.kill();
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      if (child.exitCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore if already exited
        }
      }
      resolve();
    }, 2500);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function createSignedCookieForSid(sid: string, exp: number, secret = TEST_DESK_SECRET): string {
  const payload = Buffer.from(JSON.stringify({ role: 'desk', sid, exp }), 'utf8').toString(
    'base64url',
  );
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `kdc_desk_session=${encodeURIComponent(`${payload}.${sig}`)}`;
}

test('Clinic Desk cookie auth: login, refresh/restart persistence, invalid/expired sessions, logout & protected APIs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-desk-auth-'));
  const dbPath = path.join(tmpDir, 'desk-auth-test.sqlite');
  const devPort = 3211;
  let srv: ChildProcess | null = null;

  try {
    srv = await startTestServer({
      port: devPort,
      dbPath,
      nodeEnv: 'development',
    });

    // 1. Unauthenticated requests are rejected from protected APIs
    const unauthStatus = await requestRaw({
      port: devPort,
      method: 'GET',
      reqPath: '/api/desk/auth-status',
    });
    assert.equal(unauthStatus.status, 200);
    assert.equal(JSON.parse(unauthStatus.body).authenticated, false);

    const unauthList = await requestRaw({
      port: devPort,
      method: 'GET',
      reqPath: '/api/desk/appointments',
    });
    assert.equal(unauthList.status, 401);

    const unauthPatch = await requestRaw({
      port: devPort,
      method: 'PATCH',
      reqPath: '/api/desk/appointments/kdc-nonexistent',
      body: { status: 'completed' },
    });
    assert.equal(unauthPatch.status, 401);

    const unauthDelete = await requestRaw({
      port: devPort,
      method: 'DELETE',
      reqPath: '/api/desk/appointments/kdc-nonexistent',
    });
    assert.equal(unauthDelete.status, 401);

    // 2. Incorrect passcode fails cleanly with 401 and no session cookie
    const badLogin = await requestRaw({
      port: devPort,
      method: 'POST',
      reqPath: '/api/desk/login',
      body: { passcode: 'wrong-passcode' },
    });
    assert.equal(badLogin.status, 401);
    assert.equal(getSetCookies(badLogin.headers).length, 0);

    // 3. Valid passcode sets HttpOnly, SameSite=Lax, Path=/api/desk cookie (without Secure on HTTP localhost)
    const goodLogin = await requestRaw({
      port: devPort,
      method: 'POST',
      reqPath: '/api/desk/login',
      body: { passcode: TEST_PASSCODE },
    });
    assert.equal(goodLogin.status, 200);
    const loginBody = JSON.parse(goodLogin.body) as Record<string, unknown>;
    assert.equal('token' in loginBody, false, 'session bearer tokens must stay out of JSON');
    assert.ok(typeof loginBody.expiresAt === 'number' && loginBody.expiresAt > Date.now());

    const cookies = getSetCookies(goodLogin.headers);
    assert.equal(cookies.length, 1);
    const setCookieStr = cookies[0];
    assert.match(setCookieStr, /^kdc_desk_session=/);
    assert.match(setCookieStr, /;\s*HttpOnly/i);
    assert.match(setCookieStr, /;\s*SameSite=Lax/i);
    assert.match(setCookieStr, /;\s*Path=\/api\/desk/i);
    assert.ok(!/;\s*Secure/i.test(setCookieStr), 'Dev localhost HTTP cookie omits Secure attribute');
    const cookieHeader = extractCookiePair(setCookieStr);
    const bearerToken = decodeURIComponent(
      setCookieStr.split(';', 1)[0].slice('kdc_desk_session='.length),
    );

    // 4. Refresh persistence: auth-status + protected endpoints succeed via cookie alone
    const refreshedStatus = await requestRaw({
      port: devPort,
      method: 'GET',
      reqPath: '/api/desk/auth-status',
      headers: { Cookie: cookieHeader },
    });
    assert.equal(refreshedStatus.status, 200);
    assert.equal(JSON.parse(refreshedStatus.body).authenticated, true);

    const refreshedList = await requestRaw({
      port: devPort,
      method: 'GET',
      reqPath: '/api/desk/appointments?scope=day&date=2026-12-16',
      headers: { Cookie: cookieHeader },
    });
    assert.equal(refreshedList.status, 200);
    assert.ok(Array.isArray(JSON.parse(refreshedList.body).appointments));

    // Restart server against same SQLite DB: SQLite desk_sessions keeps session valid
    await stopServer(srv);
    srv = await startTestServer({
      port: devPort,
      dbPath,
      nodeEnv: 'development',
    });

    const postRestartStatus = await requestRaw({
      port: devPort,
      method: 'GET',
      reqPath: '/api/desk/auth-status',
      headers: { Cookie: cookieHeader },
    });
    assert.equal(postRestartStatus.status, 200);
    assert.equal(JSON.parse(postRestartStatus.body).authenticated, true);

    // 5. Invalid/tampered cookie or wrong secret fails and clears cookie
    const tamperedRes = await requestRaw({
      port: devPort,
      method: 'GET',
      reqPath: '/api/desk/appointments',
      headers: { Cookie: 'kdc_desk_session=tampered.invalid' },
    });
    assert.equal(tamperedRes.status, 401);
    assert.match(getSetCookies(tamperedRes.headers)[0] || '', /Max-Age=0/i);

    const wrongSecretCookie = createSignedCookieForSid(
      'wrong-secret-sid-1234',
      Date.now() + 60_000,
      'x'.repeat(48),
    );
    const wrongSecretRes = await requestRaw({
      port: devPort,
      method: 'GET',
      reqPath: '/api/desk/auth-status',
      headers: { Cookie: wrongSecretCookie },
    });
    assert.equal(wrongSecretRes.status, 200);
    assert.equal(JSON.parse(wrongSecretRes.body).authenticated, false);
    assert.match(getSetCookies(wrongSecretRes.headers)[0] || '', /Max-Age=0/i);

    // 6. Expired session is rejected and purged from SQLite
    const expiredSid = 'expired-sid-9999';
    const expiredSidHash = crypto
      .createHash('sha256')
      .update(`kdc-desk-sid:${expiredSid}`)
      .digest('hex');
    const expiredAt = Date.now() - 10_000;
    const db = new DatabaseSync(dbPath);
    db.prepare(
      'INSERT INTO desk_sessions (session_id_hash, expires_at, created_at) VALUES (?, ?, ?)',
    ).run(expiredSidHash, expiredAt, new Date(expiredAt).toISOString());
    db.close();

    const expiredCookie = createSignedCookieForSid(expiredSid, expiredAt);
    const expiredRes = await requestRaw({
      port: devPort,
      method: 'GET',
      reqPath: '/api/desk/appointments',
      headers: { Cookie: expiredCookie },
    });
    assert.equal(expiredRes.status, 401);
    assert.match(getSetCookies(expiredRes.headers)[0] || '', /Max-Age=0/i);

    // 7. Logout invalidates SQLite session and rejects both old Cookie and old Bearer token
    const logoutRes = await requestRaw({
      port: devPort,
      method: 'POST',
      reqPath: '/api/desk/logout',
      headers: {
        Cookie: cookieHeader,
        Origin: `http://127.0.0.1:${devPort}`,
      },
    });
    assert.equal(logoutRes.status, 200);
    assert.match(getSetCookies(logoutRes.headers)[0] || '', /Max-Age=0/i);

    const afterLogoutCookieStatus = await requestRaw({
      port: devPort,
      method: 'GET',
      reqPath: '/api/desk/auth-status',
      headers: { Cookie: cookieHeader },
    });
    assert.equal(afterLogoutCookieStatus.status, 200);
    assert.equal(JSON.parse(afterLogoutCookieStatus.body).authenticated, false);

    const afterLogoutCookieList = await requestRaw({
      port: devPort,
      method: 'GET',
      reqPath: '/api/desk/appointments',
      headers: { Cookie: cookieHeader },
    });
    assert.equal(afterLogoutCookieList.status, 401);

    const afterLogoutBearerList = await requestRaw({
      port: devPort,
      method: 'GET',
      reqPath: '/api/desk/appointments',
      headers: { Authorization: `Bearer ${bearerToken}` },
    });
    assert.equal(afterLogoutBearerList.status, 401);

    // 8. Cross-origin cookie mutation is blocked (403)
    const reLogin = await requestRaw({
      port: devPort,
      method: 'POST',
      reqPath: '/api/desk/login',
      body: { passcode: TEST_PASSCODE },
    });
    const freshCookie = extractCookiePair(getSetCookies(reLogin.headers)[0]);
    const crossOriginPatch = await requestRaw({
      port: devPort,
      method: 'PATCH',
      reqPath: '/api/desk/appointments/kdc-nonexistent',
      headers: {
        Cookie: freshCookie,
        Origin: 'https://evil.attacker',
      },
      body: { status: 'completed' },
    });
    assert.equal(crossOriginPatch.status, 403);
  } finally {
    await stopServer(srv);
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
    } catch {
      // Ignore transient Windows file lock
    }
  }
});

test('Clinic Desk cookie attributes, CSRF protection & logout revocation in production', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-desk-prod-'));
  const dbPath = path.join(tmpDir, 'desk-auth-prod.sqlite');
  const prodPort = 3212;
  let srv: ChildProcess | null = null;

  try {
    srv = await startTestServer({
      port: prodPort,
      dbPath,
      nodeEnv: 'production',
      publicAppUrl: 'https://clinic.example',
    });

    const prodLogin = await requestRaw({
      port: prodPort,
      method: 'POST',
      reqPath: '/api/desk/login',
      body: { passcode: TEST_PASSCODE },
    });
    assert.equal(prodLogin.status, 200);
    const prodCookieStr = getSetCookies(prodLogin.headers)[0] || '';
    assert.match(prodCookieStr, /;\s*HttpOnly/i);
    assert.match(prodCookieStr, /;\s*SameSite=Lax/i);
    assert.match(prodCookieStr, /;\s*Path=\/api\/desk/i);
    assert.match(prodCookieStr, /;\s*Secure/i);
    const prodCookieHeader = extractCookiePair(prodCookieStr);

    // Cross-site logout in production must be rejected (403) without revoking session
    const crossSiteLogout = await requestRaw({
      port: prodPort,
      method: 'POST',
      reqPath: '/api/desk/logout',
      headers: {
        Cookie: prodCookieHeader,
        Origin: 'https://evil.attacker',
        'Sec-Fetch-Site': 'cross-site',
      },
    });
    assert.equal(crossSiteLogout.status, 403);

    // Cross-port localhost logout must also be rejected (403)
    const crossPortLogout = await requestRaw({
      port: prodPort,
      method: 'POST',
      reqPath: '/api/desk/logout',
      headers: {
        Cookie: prodCookieHeader,
        Origin: 'http://127.0.0.1:9999',
      },
    });
    assert.equal(crossPortLogout.status, 403);

    const missingOriginEvidenceLogout = await requestRaw({
      port: prodPort,
      method: 'POST',
      reqPath: '/api/desk/logout',
      headers: { Cookie: prodCookieHeader },
    });
    assert.equal(missingOriginEvidenceLogout.status, 403);

    const stillActive = await requestRaw({
      port: prodPort,
      method: 'GET',
      reqPath: '/api/desk/auth-status',
      headers: { Cookie: prodCookieHeader },
    });
    assert.equal(JSON.parse(stillActive.body).authenticated, true);

    // Direct loopback same-origin logout when host matches server loopback binding must succeed and revoke SQLite session
    const loopbackLogout = await requestRaw({
      port: prodPort,
      method: 'POST',
      reqPath: '/api/desk/logout',
      headers: {
        Cookie: prodCookieHeader,
        Host: `127.0.0.1:${prodPort}`,
        'Sec-Fetch-Site': 'same-origin',
      },
    });
    assert.equal(loopbackLogout.status, 200);
    assert.equal(JSON.parse(loopbackLogout.body).ok, true);
    assert.match(getSetCookies(loopbackLogout.headers)[0] || '', /Max-Age=0/i);

    const postRevokeStatus = await requestRaw({
      port: prodPort,
      method: 'GET',
      reqPath: '/api/desk/auth-status',
      headers: { Cookie: prodCookieHeader },
    });
    assert.equal(postRevokeStatus.status, 200);
    assert.equal(JSON.parse(postRevokeStatus.body).authenticated, false);

    const postRevokeAppts = await requestRaw({
      port: prodPort,
      method: 'GET',
      reqPath: '/api/desk/appointments',
      headers: { Cookie: prodCookieHeader },
    });
    assert.equal(postRevokeAppts.status, 401);
  } finally {
    await stopServer(srv);
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
    } catch {
      // Ignore transient Windows file lock
    }
  }
});
