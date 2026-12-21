import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { readRuntimeStatus, writeRuntimeStatus } from '../src/node/runtime-status.js';

test('runtime observation preserves gateway acknowledgement and rejects unusable timestamps', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dex-runtime-test-'));
  try {
    const updatedAt = new Date().toISOString();
    const base = {
      pid: process.pid, connected: true, gateway: 'https://placeholder.invalid',
      access: { mode: 'on' as const, effectiveMode: 'on' as const, until: null, revertTo: null, clients: {} }
    };
    await writeRuntimeStatus('fixture', { ...base, updatedAt, registeredAt: updatedAt }, dir);
    assert.equal((await readRuntimeStatus('fixture', dir))?.registeredAt, updatedAt);
    await writeRuntimeStatus('fixture', { ...base, updatedAt, connected: false, registeredAt: null }, dir);
    assert.equal((await readRuntimeStatus('fixture', dir))?.connected, false);
    for (const bad of ['invalid', new Date(Date.now()-30_000).toISOString(), new Date(Date.now()+10_000).toISOString()]) {
      await writeRuntimeStatus('fixture', { ...base, updatedAt: bad }, dir);
      assert.equal(await readRuntimeStatus('fixture', dir), null);
    }
  } finally {
    await fs.rm(dir, { force: true, recursive: true });
  }
});
