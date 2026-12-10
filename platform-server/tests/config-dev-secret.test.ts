// Dev secrets are saved and stay the same across restarts (wave 5 leftovers,
// item 14).
//
// The platform server is an ES module ("type": "module"), which has no
// require(). ensureDevSecret saved a generated dev secret with
// require('node:fs'); that threw, a bare catch swallowed it, and the secret
// was never written. Every restart then made a new recovery key (recovery
// blobs sealed to the old public key could no longer be opened) and a new
// session secret (everyone signed out). Now it uses the imported fs.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';

const NAMES = ['AE_PLATFORM_RECOVERY_PRIVATE_KEY', 'AE_PLATFORM_SESSION_SECRET'];

describe('dev secrets', () => {
  it('are written once and read back the same on the next start', () => {
    const dir = mkdtempSync(join(tmpdir(), 'platform-dev-secret-'));
    const cwd = process.cwd();
    const saved = NAMES.map((n) => process.env[n]);
    const warn = console.warn;
    try {
      for (const n of NAMES) delete process.env[n];
      console.warn = () => {};
      process.chdir(dir);
      const first = loadConfig();
      for (const n of NAMES) {
        const file = join(dir, 'data', `dev-${n.toLowerCase()}.hex`);
        assert.ok(existsSync(file), `${n} was saved`);
      }
      assert.equal(readFileSync(join(dir, 'data', 'dev-ae_platform_session_secret.hex'), 'utf8').trim(), first.sessionSecret);
      const second = loadConfig();
      assert.equal(second.recoveryPrivateKey, first.recoveryPrivateKey, 'the same recovery key after a restart');
      assert.equal(second.recoveryPublicKey, first.recoveryPublicKey);
      assert.equal(second.sessionSecret, first.sessionSecret, 'the same session secret after a restart');
    } finally {
      process.chdir(cwd);
      console.warn = warn;
      NAMES.forEach((n, i) => {
        if (saved[i] === undefined) delete process.env[n];
        else process.env[n] = saved[i];
      });
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
