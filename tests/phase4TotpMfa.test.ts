import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  computeTotpCode,
  decryptTotpSecret,
  deriveMfaKeyMaterial,
  encryptTotpSecret,
  generateRecoveryCodes,
  generateTotpSecretBase32,
  getTotpTimeStep,
  hashRecoveryCode,
  verifyAndConsumeRecoveryCode,
  verifyTotpCode,
} from '../server/totpMfa.ts';

function getTsxCliPath(): string {
  return path.resolve(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
}

function getSetCookies(headers: http.IncomingHttpHeaders): string[] {
  const raw = headers['set-cookie'];
  if (!raw) return [];
  return Array.isArray(raw) ? raw : [raw];
}

function extractCookiePair(setCookieHeader: string): string {
  return setCookieHeader.split(';')[0].trim();
}

async function requestRaw(options: {
  port: number;
  method: string;
  reqPath: string;
  headers?: Record<string, string>;
  body?: unknown;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  const payload = options.body !== undefined ? JSON.stringify(options.body) : undefined;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: options.port,
        path: options.reqPath,
        method: options.method,
        headers: {
          ...(payload
            ? {
                'Content-Type': 'application/json',
                'Content-Length': String(Buffer.byteLength(payload)),
              }
            : {}),
          ...(options.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function startMfaTestServer(port: number, dbPath: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, [getTsxCliPath(), 'server.ts'], {
    env: {
      ...process.env,
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      PORT: String(port),
      PUBLIC_APP_URL: 'https://krishnadental.example',
      BOOKINGS_DB_PATH: dbPath,
      DESK_SESSION_SECRET: 'phase4-desk-secret-at-least-32-characters-long',
      PORTAL_SESSION_SECRET: 'phase4-portal-secret-at-least-32-characters',
      MFA_ENCRYPTION_KEY: 'phase4-mfa-enc-key-at-least-32-characters-long',
      ADMIN_MFA_REQUIRED: 'false',
      PDF_SIGNING_SECRET: 'phase4-pdf-secret-at-least-32-characters-long',
      CLINIC_DESK_PASSCODE: 'DeskPhase4Pass!99',
      RATE_LIMIT_ALLOW_MEMORY: 'true',
      DEPLOYMENT_TOPOLOGY: 'single-instance',
      ADMIN_PORTAL_USERNAME: 'admin.mfa',
      ADMIN_PORTAL_PASSWORD: 'AdminMfaPass!2027',
      ADMIN_PORTAL_DISPLAY_NAME: 'Clinic Admin',
      STAFF_PORTAL_USERNAME: 'staff.mfa',
      STAFF_PORTAL_PASSWORD: 'StaffMfaPass!2027',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderr = '';
  child.stderr?.on('data', (chunk) => {
    stderr += chunk.toString();
  });

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for Phase 4 test server. stderr=${stderr}`));
    }, 15000);
    child.stdout?.on('data', (chunk) => {
      if (chunk.toString().includes('listening on')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Phase 4 test server exited early (${code}). stderr=${stderr}`));
    });
  });

  return child;
}

async function stopServer(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve();
    }, 5000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

test('Phase 4 unit: TOTP clock drift (±1 step), replay prevention, AES-256-GCM encryption, and single-use recovery codes', () => {
  const secret = generateTotpSecretBase32();
  const { encKey, recoveryMacKey } = deriveMfaKeyMaterial('unit-test-mfa-seed-at-least-32-chars');

  // Encryption roundtrip & tamper detection
  const encrypted = encryptTotpSecret(secret, encKey);
  assert.notEqual(encrypted.includes(secret), true);
  assert.equal(decryptTotpSecret(encrypted, encKey), secret);
  assert.throws(() => decryptTotpSecret(`${encrypted}tamper`, encKey));

  // Clock drift: -1, 0, +1 accepted; -2, +2 rejected
  const nowMs = 1_798_700_000_000;
  const nowStep = getTotpTimeStep(nowMs);
  const codePrev1 = computeTotpCode(secret, nowStep - 1);
  const codeNow = computeTotpCode(secret, nowStep);
  const codeNext1 = computeTotpCode(secret, nowStep + 1);
  const codePlus2 = computeTotpCode(secret, nowStep + 2);

  const prevRes = verifyTotpCode({ secretBase32: secret, code: codePrev1, nowMs, lastAcceptedStep: -1 });
  assert.equal(prevRes.valid, true);

  const nowRes = verifyTotpCode({ secretBase32: secret, code: codeNow, nowMs, lastAcceptedStep: -1 });
  assert.equal(nowRes.valid, true);
  if (nowRes.valid) {
    // Replay on same step fails
    const replayRes = verifyTotpCode({
      secretBase32: secret,
      code: codeNow,
      nowMs,
      lastAcceptedStep: nowRes.acceptedStep,
    });
    assert.equal(replayRes.valid, false);
    assert.equal(replayRes.replayed, true);
  }

  const nextRes = verifyTotpCode({ secretBase32: secret, code: codeNext1, nowMs, lastAcceptedStep: nowStep });
  assert.equal(nextRes.valid, true);

  const farRes = verifyTotpCode({ secretBase32: secret, code: codePlus2, nowMs, lastAcceptedStep: -1 });
  assert.equal(farRes.valid, false);

  // Single-use recovery codes
  const codes = generateRecoveryCodes(8);
  assert.equal(codes.length, 8);
  const hashes = codes.map((c) => hashRecoveryCode(c, recoveryMacKey));
  const used = verifyAndConsumeRecoveryCode(codes[0].toLowerCase().replace('-', ''), hashes, recoveryMacKey);
  assert.equal(used.matched, true);
  if (used.matched) {
    assert.equal(used.remainingHashes.length, 7);
    const reuse = verifyAndConsumeRecoveryCode(codes[0], used.remainingHashes, recoveryMacKey);
    assert.equal(reuse.matched, false);
  }
});

test('Phase 4 integration: TOTP enrollment, challenge cookie isolation, replay/brute-force defense, recovery codes, disable re-auth, and admin reset', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-phase4-'));
  const dbPath = path.join(tempDir, 'phase4.sqlite');
  const port = 3444;
  const origin = `http://127.0.0.1:${port}`;
  const server = await startMfaTestServer(port, dbPath);

  try {
    // 1. Admin logs in (MFA not yet enabled), starts & confirms TOTP setup
    const adminLogin1 = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/admin/login',
      body: { identifier: 'admin.mfa', password: 'AdminMfaPass!2027' },
    });
    assert.equal(adminLogin1.status, 200);
    const adminCookie1 = extractCookiePair(getSetCookies(adminLogin1.headers)[0]);

    const setupRes = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/mfa/setup',
      headers: { Cookie: adminCookie1, Origin: origin },
    });
    assert.equal(setupRes.status, 200);
    const { secretBase32, otpauthUri } = JSON.parse(setupRes.body);
    assert.ok(secretBase32.length >= 24);
    assert.match(otpauthUri, /^otpauth:\/\/totp\//);

    // Wrong confirmation code rejected
    const badConfirm = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/mfa/confirm',
      headers: { Cookie: adminCookie1, Origin: origin },
      body: { code: '000000' },
    });
    assert.equal(badConfirm.status, 400);

    const stepConfirm = getTotpTimeStep();
    const confirmCode = computeTotpCode(secretBase32, stepConfirm);
    const goodConfirm = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/mfa/confirm',
      headers: { Cookie: adminCookie1, Origin: origin },
      body: { code: confirmCode },
    });
    assert.equal(goodConfirm.status, 200);
    const confirmJson = JSON.parse(goodConfirm.body);
    assert.equal(confirmJson.mfaEnabled, true);
    assert.equal(confirmJson.recoveryCodes.length, 8);
    const adminRecoveryCode = confirmJson.recoveryCodes[0] as string;

    // Verify DB stores encrypted secret & hashed recovery codes (zero plaintext secrets)
    const inspectDb = new DatabaseSync(dbPath);
    const adminRow = inspectDb
      .prepare('SELECT totp_enabled, totp_secret_enc, mfa_recovery_hashes_json FROM portal_accounts WHERE role = ?')
      .get('admin') as {
      totp_enabled: number;
      totp_secret_enc: string;
      mfa_recovery_hashes_json: string;
    };
    assert.equal(adminRow.totp_enabled, 1);
    assert.ok(adminRow.totp_secret_enc.startsWith('v1:'));
    assert.equal(adminRow.totp_secret_enc.includes(secretBase32), false);
    assert.equal(adminRow.mfa_recovery_hashes_json.includes(adminRecoveryCode), false);
    inspectDb.close();

    // Logout admin session
    await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/logout',
      headers: { Cookie: adminCookie1, Origin: origin },
    });

    // 2. Next Admin login returns mfaRequired=true with challenge cookie only (no full session)
    const adminLogin2 = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/admin/login',
      body: { identifier: 'admin.mfa', password: 'AdminMfaPass!2027' },
    });
    assert.equal(adminLogin2.status, 200);
    const login2Json = JSON.parse(adminLogin2.body);
    assert.equal(login2Json.mfaRequired, true);
    assert.equal('account' in login2Json, false);
    const challengeCookie = extractCookiePair(getSetCookies(adminLogin2.headers)[0]);
    assert.match(challengeCookie, /^kdc_portal_mfa_challenge=/);

    // Challenge cookie alone CANNOT access protected admin API
    const bypassAttempt = await requestRaw({
      port,
      method: 'GET',
      reqPath: '/api/portal/admin/accounts',
      headers: { Cookie: challengeCookie },
    });
    assert.equal(bypassAttempt.status, 401);

    // 3. Replaying the confirmation-step TOTP code fails with MFA_CODE_REPLAYED
    const replayVerify = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/mfa/verify',
      headers: { Cookie: challengeCookie, Origin: origin },
      body: { code: confirmCode },
    });
    assert.equal(replayVerify.status, 401);
    assert.equal(JSON.parse(replayVerify.body).code, 'MFA_CODE_REPLAYED');

    // 4. Verify using TOTP code from next step (+1) succeeds & issues real portal session cookie
    const nextCode = computeTotpCode(secretBase32, stepConfirm + 1);
    const mfaSuccess = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/mfa/verify',
      headers: { Cookie: challengeCookie, Origin: origin },
      body: { code: nextCode },
    });
    assert.equal(mfaSuccess.status, 200);
    const mfaSetCookies = getSetCookies(mfaSuccess.headers);
    const adminCookie2 = extractCookiePair(
      mfaSetCookies.find((c) => c.startsWith('kdc_portal_session='))!,
    );
    const accountsCheck = await requestRaw({
      port,
      method: 'GET',
      reqPath: '/api/portal/admin/accounts',
      headers: { Cookie: adminCookie2 },
    });
    assert.equal(accountsCheck.status, 200);

    // 5. Recovery code works once on a fresh login, then fails if reused
    const adminLogin3 = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/admin/login',
      body: { identifier: 'admin.mfa', password: 'AdminMfaPass!2027' },
    });
    const challenge3 = extractCookiePair(getSetCookies(adminLogin3.headers)[0]);
    const recSuccess = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/mfa/verify',
      headers: { Cookie: challenge3, Origin: origin },
      body: { code: adminRecoveryCode },
    });
    assert.equal(recSuccess.status, 200);
    const adminCookie3 = extractCookiePair(
      getSetCookies(recSuccess.headers).find((c) => c.startsWith('kdc_portal_session='))!,
    );

    // Reuse same recovery code -> 401
    const adminLogin4 = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/admin/login',
      body: { identifier: 'admin.mfa', password: 'AdminMfaPass!2027' },
    });
    const challenge4 = extractCookiePair(getSetCookies(adminLogin4.headers)[0]);
    const recReuse = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/mfa/verify',
      headers: { Cookie: challenge4, Origin: origin },
      body: { code: adminRecoveryCode },
    });
    assert.equal(recReuse.status, 401);

    // 6. Staff enrolls MFA, Admin resets Staff MFA -> Staff sessions revoked & MFA disabled
    const staffLogin = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/staff/login',
      body: { identifier: 'staff.mfa', password: 'StaffMfaPass!2027' },
    });
    const staffCookie = extractCookiePair(getSetCookies(staffLogin.headers)[0]);
    const staffSetup = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/mfa/setup',
      headers: { Cookie: staffCookie, Origin: origin },
    });
    const staffSecret = JSON.parse(staffSetup.body).secretBase32 as string;
    const staffConfirm = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/mfa/confirm',
      headers: { Cookie: staffCookie, Origin: origin },
      body: { code: computeTotpCode(staffSecret, getTotpTimeStep()) },
    });
    assert.equal(staffConfirm.status, 200);

    const adminResetStaff = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/admin/accounts/acct-env-staff/mfa/reset',
      headers: { Cookie: adminCookie3, Origin: origin },
    });
    assert.equal(adminResetStaff.status, 200);
    assert.equal(JSON.parse(adminResetStaff.body).account.mfaEnabled, false);

    // Old staff session cookie was revoked by admin MFA reset
    const staffAfterReset = await requestRaw({
      port,
      method: 'GET',
      reqPath: '/api/portal/appointments',
      headers: { Cookie: staffCookie },
    });
    assert.equal(staffAfterReset.status, 401);

    // 7. Re-authentication required to disable Admin MFA (wrong password rejected, right password + code succeeds)
    const disableWrongPass = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/mfa/disable',
      headers: { Cookie: adminCookie3, Origin: origin },
      body: { currentPassword: 'WrongPassword!', code: confirmJson.recoveryCodes[1] },
    });
    assert.equal(disableWrongPass.status, 401);

    const disableRight = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/mfa/disable',
      headers: { Cookie: adminCookie3, Origin: origin },
      body: { currentPassword: 'AdminMfaPass!2027', code: confirmJson.recoveryCodes[1] },
    });
    assert.equal(disableRight.status, 200);
    assert.equal(JSON.parse(disableRight.body).mfaEnabled, false);

    // 8. Brute-force rate limit test on /api/portal/mfa/verify (>5 attempts -> 429)
    const staffLogin2 = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/staff/login',
      body: { identifier: 'staff.mfa', password: 'StaffMfaPass!2027' },
    });
    const staffCookie2 = extractCookiePair(getSetCookies(staffLogin2.headers)[0]);
    const staffSetup2 = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/mfa/setup',
      headers: { Cookie: staffCookie2, Origin: origin },
    });
    const staffSecret2 = JSON.parse(staffSetup2.body).secretBase32 as string;
    await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/mfa/confirm',
      headers: { Cookie: staffCookie2, Origin: origin },
      body: { code: computeTotpCode(staffSecret2, getTotpTimeStep()) },
    });
    const staffMfaChallengeRes = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/staff/login',
      body: { identifier: 'staff.mfa', password: 'StaffMfaPass!2027' },
    });
    const staffChallenge = extractCookiePair(getSetCookies(staffMfaChallengeRes.headers)[0]);

    for (let i = 0; i < 5; i += 1) {
      const failAttempt = await requestRaw({
        port,
        method: 'POST',
        reqPath: '/api/portal/mfa/verify',
        headers: { Cookie: staffChallenge, Origin: origin },
        body: { code: '999999' },
      });
      assert.equal(failAttempt.status, 401);
    }
    const throttledAttempt = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/mfa/verify',
      headers: { Cookie: staffChallenge, Origin: origin },
      body: { code: '999999' },
    });
    assert.equal(throttledAttempt.status, 429);
  } finally {
    await stopServer(server);
    try {
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
    } catch {
      // Ignore transient Windows file lock
    }
  }
});
