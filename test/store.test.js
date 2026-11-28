import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.js';

test('config, state and log files are written owner-only', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'weather-ntfy-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const store = new Store(dir);
  await store.init();
  await store.saveConfig();
  await store.saveState();
  await store.appendLog({ kind: 'info', title: 'mode check', message: 'owner-only' });

  for (const file of [store.configPath, store.statePath, store.logPath]) {
    const mode = (await stat(file)).mode & 0o777;
    assert.equal(mode, 0o600, `${path.basename(file)} should be owner read/write only`);
  }
});
