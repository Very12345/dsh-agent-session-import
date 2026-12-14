import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { ImportService } from '../lib/host/service.js';

function createService() {
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-import-service-'));
  const logger = { info() {}, warn() {} };
  const ctx = { logger, get: () => undefined };
  const service = new ImportService(ctx);
  return { service, restore: () => { if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous; } };
}

test('unknown endpoints answer a structured failure', async () => {
  const { service, restore } = createService();
  try {
    const result = await service.handle('nope', {});
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'unknown-endpoint');
  } finally {
    restore();
  }
});

test('status and cancel propagate not-found failures at the top level', async () => {
  const { service, restore } = createService();
  try {
    const status = await service.handle('status', { jobId: 'missing' });
    assert.equal(status.ok, false);
    assert.equal(status.error.code, 'not-found');

    const cancel = await service.handle('cancel', { jobId: 'missing' });
    assert.equal(cancel.ok, false);
    assert.equal(cancel.error.code, 'not-found');
  } finally {
    restore();
  }
});

test('import rejects an empty selection before touching persistence', async () => {
  const { service, restore } = createService();
  try {
    const result = await service.handle('import', { items: [], options: { mode: 'compatible' } });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'bad-request');
  } finally {
    restore();
  }
});

test('list treats imports whose DSH session was deleted as unimported', async () => {
  const previous = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'dsh-import-service-'));
  process.env.DSH_HOME = home;
  try {
    mkdirSync(join(home, 'session-import'), { recursive: true });
    writeFileSync(join(home, 'session-import', 'imported.json'), JSON.stringify({
      'codex:stale': { sessionId: 'session-stale' },
      'codex:live': { sessionId: 'session-live' },
      'codex:error': { sessionId: 'session-error' },
    }));
    const logger = { info() {}, warn() {} };
    const persistence = {
      async stat(id) {
        if (id === 'session-error') throw new Error('temporary backend failure');
        return id === 'session-live' ? { header: {} } : undefined;
      },
    };
    const service = new ImportService({
      logger,
      get(name) { return name === 'sessionPersistence' ? persistence : undefined; },
    });
    const conversations = ['stale', 'live', 'error'].map((id) => ({ source: 'codex', id, title: id }));
    service.scanner.scan = {
      sources: [{ id: 'codex', label: 'Codex', description: '', available: true, location: '', error: null, conversations }],
      error: null,
    };
    service.scanner.scanAt = Date.now();

    const result = await service.handle('list', {});
    assert.equal(result.ok, true);
    const rows = new Map(result.value.sources[0].conversations.map((row) => [row.id, row]));
    assert.equal(rows.get('stale').importedSessionId, null);
    assert.equal(rows.get('live').importedSessionId, 'session-live');
    assert.equal(rows.get('error').importedSessionId, 'session-error');
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
});
