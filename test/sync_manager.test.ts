import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { FileLock } from '../src/sync/file_lock.js';
import { SyncManager, sync_all_resources } from '../src/sync/sync_manager.js';
import { DiscoveryEngine } from '../src/sync/discovery.js';
import { SyncDaemon } from '../src/sync/daemon.js';
import { VaultManager } from '../src/core/vault.js';
import { GitManager } from '../src/core/git.js';
import { SecretManager } from '../src/core/secrets.js';
import { redirectSkillsDirToHub, readSkillDirectory } from '../src/core/skill_hub.js';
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

test('FileLock: only expires locks whose PID is dead and creates missing parent directories', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-stale-'));
  const nestedTarget = path.join(tmpDir, 'nested', 'dir', 'state.json');
  const lockFile = `${nestedTarget}.lock`;

  // 1. A lock held by a live PID is never stolen just because it is old.
  const lockA = new FileLock(nestedTarget, 'agent-A');
  assert.equal(lockA.tryAcquire(), true);
  const liveMeta = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
  liveMeta.acquiredAt = Date.now() - 10 * 60 * 1000;
  fs.writeFileSync(lockFile, JSON.stringify(liveMeta), 'utf8');

  const lockB = new FileLock(nestedTarget, 'agent-B');
  assert.equal(lockB.tryAcquire(50), false);
  lockA.release();

  // 2. A lock owned by a dead PID is cleaned up and can be acquired.
  const dead = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
  assert.ok(typeof dead.pid === 'number' && dead.pid > 0);
  fs.writeFileSync(
    lockFile,
    JSON.stringify({
      pid: dead.pid,
      owner: 'dead-agent',
      acquiredAt: Date.now() - 250,
      targetFile: nestedTarget,
    }),
    'utf8'
  );

  await lockB.acquire({ timeoutMs: 500, staleAfterMs: 50, retryIntervalMs: 20 });
  lockB.release();
  assert.equal(fs.existsSync(lockFile), false);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('FileLock: release does not delete a lock owned by another agent', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-owner-'));
  const target = path.join(tmpDir, 'state.json');
  const lockFile = `${target}.lock`;

  const lockA = new FileLock(target, 'agent-A');
  assert.equal(lockA.tryAcquire(), true);

  // Simulate another agent taking over the lock file metadata.
  const meta = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
  meta.owner = 'agent-B';
  fs.writeFileSync(lockFile, JSON.stringify(meta), 'utf8');

  lockA.release();
  assert.equal(fs.existsSync(lockFile), true);

  fs.unlinkSync(lockFile);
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
  const fakeXdg = path.join(tmpDir, 'xdg');
  const origXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = fakeXdg;

  const vault = new VaultManager(tmpDir);
  vault.ensureStructure();

  const daemon = new SyncDaemon({ port: 0, vaultPath: tmpDir });
  const boundPort = await daemon.start();
  const baseUrl = `http://127.0.0.1:${boundPort}`;

  try {
    // Per-run bearer token is persisted as a raw string with mode 0600
    const tokenPath = path.join(fakeXdg, 'skillmcpsync', 'daemon-token');
    assert.equal(fs.existsSync(tokenPath), true);
    const token = fs.readFileSync(tokenPath, 'utf8').trim();
    assert.ok(token.length >= 32);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(tokenPath).mode & 0o777, 0o600);
    }
    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    };

    // 1. /api/introspect returns 200 (GET stays open on 127.0.0.1)
    const introRes = await fetch(`${baseUrl}/api/introspect`);
    assert.equal(introRes.status, 200);
    const introJson = (await introRes.json()) as any;
    assert.ok(Array.isArray(introJson.tools));
    assert.ok(Array.isArray(introJson.skills));

    // 2. POST without bearer token is rejected
    const noAuthRes = await fetch(`${baseUrl}/api/memory`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent: 'coder', namespace: 'code', key: 'x', value: 'y' }),
    });
    assert.equal(noAuthRes.status, 401);

    // 3. Malformed JSON on POST /api/memory returns 400 instead of crashing daemon
    const badJsonRes = await fetch(`${baseUrl}/api/memory`, {
      method: 'POST',
      headers: authHeaders,
      body: '{invalid-json',
    });
    assert.equal(badJsonRes.status, 400);

    // 4. Unauthorized ACL write returns 403 instead of crashing daemon
    const forbiddenRes = await fetch(`${baseUrl}/api/memory`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        agent: 'researcher',
        namespace: 'code',
        key: 'unauthorized_attempt',
        value: 'should fail cleanly',
      }),
    });
    assert.equal(forbiddenRes.status, 403);

    // 5. Authorized write succeeds and persists to shared memory + blackboard
    const okRes = await fetch(`${baseUrl}/api/memory`, {
      method: 'POST',
      headers: authHeaders,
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
    if (origXdg === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = origXdg;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('VaultManager: rejects path traversal skill names and file paths', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-sec-'));
  const vault = new VaultManager(tmpDir);
  vault.ensureStructure();

  vault.writeSkills([
    { name: '../escape', content: 'x' },
    { name: 'a/b', content: 'x' },
    { name: '..', content: 'x' },
    { name: 'safe', content: '# safe\n', files: { '../evil.txt': 'bad', 'sub/ok.txt': 'ok' } },
  ]);

  assert.equal(fs.existsSync(path.join(tmpDir, 'escape')), false);
  assert.equal(fs.existsSync(path.join(tmpDir, 'skills', 'a')), false);
  assert.equal(fs.existsSync(path.join(tmpDir, 'skills', 'safe', 'SKILL.md')), true);
  assert.equal(fs.existsSync(path.join(tmpDir, 'skills', 'safe', 'sub', 'ok.txt')), true);
  assert.equal(fs.existsSync(path.join(tmpDir, 'skills', 'evil.txt')), false);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('GitManager: runGit reports non-zero status when git fails', () => {
  const res = GitManager.runGit(['--definitely-not-a-real-flag-xyz']);
  assert.notEqual(res.status, 0);
});

test('SecretManager: loadEnvFile unescapes backslashes and double quotes', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'env-unescape-'));
  const envPath = path.join(tmpDir, '.env');
  const original = 'a\\b"c';

  new SecretManager().saveSecretsToEnvFile({ WEIRD: original }, envPath);
  const loaded = new SecretManager(envPath);
  assert.equal(loaded.getEnv('WEIRD'), original);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('SkillHub: redirect harvests empty/script-only skills before deleting source', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-redirect-'));
  const hub = path.join(tmpDir, 'hub');
  const target = path.join(tmpDir, 'agent', 'skills');
  fs.mkdirSync(path.join(target, 'empty-skill'), { recursive: true });
  fs.mkdirSync(path.join(target, 'script-only'), { recursive: true });
  fs.writeFileSync(path.join(target, 'script-only', 'run.sh'), '#!/bin/sh\necho hi\n', 'utf8');
  fs.writeFileSync(path.join(target, 'script-only', 'SKILL.md'), '# script only\n', 'utf8');

  assert.equal(redirectSkillsDirToHub(target, hub), true);
  assert.equal(fs.lstatSync(target).isSymbolicLink(), true);
  assert.equal(fs.existsSync(path.join(hub, 'empty-skill')), true);
  assert.equal(fs.existsSync(path.join(hub, 'script-only', 'run.sh')), true);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('SkillHub: readSkillDirectory tolerates symlink cycles', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-cycle-'));
  const skillDir = path.join(tmpDir, 'cycle');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '# cycle\n', 'utf8');
  fs.symlinkSync(skillDir, path.join(skillDir, 'self'), 'dir');

  const skill = readSkillDirectory(skillDir, 'cycle');
  assert.ok(skill);
  assert.equal(skill?.name, 'cycle');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
