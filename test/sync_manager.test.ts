import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { FileLock } from '../src/sync/file_lock.js';
import { SyncManager, sync_all_resources } from '../src/sync/sync_manager.js';
import { DiscoveryEngine } from '../src/sync/discovery.js';
import { SyncDaemon } from '../src/sync/daemon.js';
import { VaultManager } from '../src/core/vault.js';
import { AdapterRegistry } from '../src/adapters/registry.js';
import { CursorAdapter } from '../src/adapters/cursor.js';
import * as configModule from '../src/core/config.js';

test('FileLock: non-blocking acquisition and concurrency guard', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-test-'));
  const targetFile = path.join(tmpDir, 'shared-config.json');
  fs.writeFileSync(targetFile, '{}', 'utf8');

  const lockA = new FileLock(targetFile, 'agent-A');
  const lockB = new FileLock(targetFile, 'agent-B');

  // Agent A acquires
  assert.equal(lockA.tryAcquire(), true);

  // Agent B tries non-blocking acquire (must fail)
  assert.equal(lockB.tryAcquire(), false);

  // Agent A releases
  lockA.release();

  // Agent B can now acquire
  assert.equal(lockB.tryAcquire(), true);
  lockB.release();

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('SyncManager: dedup and namespacing collisions by server origin', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-test-'));
  const vault = new VaultManager(tmpDir);
  vault.ensureStructure();

  const manager = new SyncManager(tmpDir);

  const mockTools = [
    {
      name: 'fetch_data',
      originServer: 'serverA',
      namespacedName: 'serverA:fetch_data',
      transport: 'http' as const,
      enabled: true,
      updatedAt: 1000,
    },
    {
      name: 'fetch_data',
      originServer: 'serverB',
      namespacedName: 'serverB:fetch_data',
      transport: 'sse' as const,
      enabled: true,
      updatedAt: 2000,
    },
  ];

  const mockSkills = [
    {
      name: 'code_review',
      originServer: 'serverA',
      namespacedName: 'serverA:code_review',
      content: 'Review checklist v1',
      version: 1,
      updatedAt: 1000,
    },
    {
      name: 'code_review',
      originServer: 'serverB',
      namespacedName: 'serverB:code_review',
      content: 'Review checklist v2',
      version: 2,
      updatedAt: 2000,
    },
  ];

  const result = manager.reconcileAndDedup(mockTools, mockSkills, true);

  // Tools should be namespaced by server origin
  assert.equal(result.reconciledTools.length, 2);
  assert.equal(result.reconciledTools[0].namespacedName, 'serverA:fetch_data');
  assert.equal(result.reconciledTools[1].namespacedName, 'serverB:fetch_data');

  // Skills should be namespaced by server origin
  assert.equal(result.reconciledSkills.length, 2);
  assert.equal(result.conflictCount, 2);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('sync_all_resources: isolated end-to-end reconciliation & secret safety', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-sync-'));
  const vaultDir = path.join(tmpDir, 'vault');
  const fakeCursorMcp = path.join(tmpDir, 'cursor', 'mcp.json');
  const fakeXdg = path.join(tmpDir, 'xdg');
  fs.mkdirSync(path.dirname(fakeCursorMcp), { recursive: true });
  fs.writeFileSync(
    fakeCursorMcp,
    JSON.stringify({
      mcpServers: {
        github: {
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-github'],
          env: { GITHUB_TOKEN: 'ghp_abcdefghijklmnopqrstuvwxyz1234' },
        },
      },
    }),
    'utf8'
  );

  const fakeCursor = new CursorAdapter();
  (fakeCursor as any).isInstalled = () => true;
  (fakeCursor as any).getConfigPath = () => fakeCursorMcp;
  (fakeCursor as any).getRulesPath = () => path.join(tmpDir, 'cursor', 'rules');

  const origGetAll = AdapterRegistry.getAll;
  const origXdg = process.env.XDG_CONFIG_HOME;
  AdapterRegistry.getAll = () => [fakeCursor];
  process.env.XDG_CONFIG_HOME = fakeXdg;

  try {
    const vault = new VaultManager(vaultDir);
    vault.ensureStructure();

    const res = await sync_all_resources({
      vaultPath: vaultDir,
      dryRun: false,
      namespaceDuplicates: true,
    });

    assert.equal(res.success, true);
    assert.equal(res.mcpServersDiscovered, 1);

    // Vault must hold tokenized placeholder, NOT raw secret!
    const vaultServers = vault.readMcpServers();
    assert.equal(vaultServers.github.env?.GITHUB_TOKEN, '${GITHUB_TOKEN}');

    // Local agent config must retain resolved working secret!
    const agentRaw = JSON.parse(fs.readFileSync(fakeCursorMcp, 'utf8'));
    assert.equal(agentRaw.mcpServers.github.env.GITHUB_TOKEN, 'ghp_abcdefghijklmnopqrstuvwxyz1234');
    assert.equal(fs.existsSync(configModule.getDefaultEnvPath()), true);
  } finally {
    AdapterRegistry.getAll = origGetAll;
    if (origXdg === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = origXdg;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FileLock: respects custom staleAfterMs and creates missing parent directories', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-stale-'));
  const nestedTarget = path.join(tmpDir, 'nested', 'dir', 'state.json');

  const lockA = new FileLock(nestedTarget, 'agent-A');
  assert.equal(lockA.tryAcquire(), true);

  // Backdate lock timestamp by 200ms so staleAfterMs: 50 expires it
  const lockFile = `${nestedTarget}.lock`;
  const meta = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
  meta.acquiredAt = Date.now() - 250;
  fs.writeFileSync(lockFile, JSON.stringify(meta), 'utf8');

  const lockB = new FileLock(nestedTarget, 'agent-B');
  await lockB.acquire({ timeoutMs: 500, staleAfterMs: 50, retryIntervalMs: 20 });
  lockB.release();
  lockA.release();

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('DiscoveryEngine: checkServerHealth prevents shell command injection', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'disc-sec-'));
  const pwnedFile = path.join(tmpDir, 'injected.txt');
  const vault = new VaultManager(tmpDir);
  vault.ensureStructure();
  const discovery = new DiscoveryEngine(vault);

  const health = await discovery.checkServerHealth('malicious', {
    name: 'malicious',
    command: `node; touch "${pwnedFile}"`,
    args: [],
  });

  assert.equal(health.healthy, false);
  assert.equal(fs.existsSync(pwnedFile), false);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('SyncDaemon: handles /api/introspect and malformed/unauthorized /api/memory safely', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'daemon-test-'));
  const vault = new VaultManager(tmpDir);
  vault.ensureStructure();

  const daemon = new SyncDaemon({ port: 0, vaultPath: tmpDir });
  const boundPort = await daemon.start();
  const baseUrl = `http://127.0.0.1:${boundPort}`;

  try {
    // 1. /api/introspect returns 200
    const introRes = await fetch(`${baseUrl}/api/introspect`);
    assert.equal(introRes.status, 200);
    const introJson = (await introRes.json()) as any;
    assert.ok(Array.isArray(introJson.tools));
    assert.ok(Array.isArray(introJson.skills));

    // 2. Malformed JSON on POST /api/memory returns 400 instead of crashing daemon
    const badJsonRes = await fetch(`${baseUrl}/api/memory`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid-json',
    });
    assert.equal(badJsonRes.status, 400);

    // 3. Unauthorized ACL write returns 403 instead of crashing daemon
    const forbiddenRes = await fetch(`${baseUrl}/api/memory`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agent: 'researcher',
        namespace: 'code',
        key: 'unauthorized_attempt',
        value: 'should fail cleanly',
      }),
    });
    assert.equal(forbiddenRes.status, 403);

    // 4. Authorized write succeeds and persists to shared memory + blackboard
    const okRes = await fetch(`${baseUrl}/api/memory`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agent: 'coder',
        namespace: 'code',
        key: 'daemon_fix',
        value: 'Handled errors cleanly',
      }),
    });
    assert.equal(okRes.status, 200);
    const mem = vault.readSharedMemory();
    assert.equal(mem.entries['code/daemon_fix'].value, 'Handled errors cleanly');
  } finally {
    await daemon.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
