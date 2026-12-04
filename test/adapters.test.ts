import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { OpenCodeAdapter } from '../src/adapters/opencode.js';
import { AntigravityAdapter } from '../src/adapters/antigravity.js';
import { ClaudeDesktopAdapter } from '../src/adapters/claude_desktop.js';
import { ClaudeCodeAdapter } from '../src/adapters/claude_code.js';
import { CursorAdapter } from '../src/adapters/cursor.js';
import { WindsurfAdapter } from '../src/adapters/windsurf.js';
import { CanonicalMcpServer } from '../src/core/types.js';
import { memoryWriteCommand } from '../src/commands/memory.js';

test('Adapters - Translation and merging', async (t) => {
  const tmpDir = path.join(os.tmpdir(), `skillmcpsync-test-${Date.now()}`);
  fs.mkdirSync(tmpDir, { recursive: true });

  await t.test('OpenCodeAdapter reads and writes MCP servers safely preserving other keys', () => {
    const fakeConfigPath = path.join(tmpDir, 'opencode.json');
    fs.writeFileSync(
      fakeConfigPath,
      JSON.stringify(
        {
          $schema: 'https://opencode.ai/config.json',
          model: 'anthropic/claude-3-5-sonnet',
          theme: 'dark',
          mcp: {
            existing: {
              type: 'local',
              command: ['npx', 'existing-pkg'],
              enabled: true,
            },
          },
        },
        null,
        2
      )
    );

    const adapter = new OpenCodeAdapter();
    // Override getConfigPath for test isolation
    (adapter as any).getConfigPath = () => fakeConfigPath;

    const read = adapter.readMcpServers();
    assert.ok(read.existing);
    assert.equal(read.existing.command, 'npx');
    assert.deepEqual(read.existing.args, ['existing-pkg']);

    const newServers: Record<string, CanonicalMcpServer> = {
      context7: {
        name: 'context7',
        type: 'stdio',
        command: 'npx',
        args: ['-y', '@upstash/context7-mcp@latest'],
        enabled: true,
      },
    };

    adapter.writeMcpServers(newServers, { backup: false, merge: true });

    const updatedRaw = JSON.parse(fs.readFileSync(fakeConfigPath, 'utf8'));
    // Ensure custom non-MCP fields are preserved!
    assert.equal(updatedRaw.model, 'anthropic/claude-3-5-sonnet');
    assert.equal(updatedRaw.theme, 'dark');
    // Ensure both existing and new MCP servers are present
    assert.ok(updatedRaw.mcp.existing);
    assert.ok(updatedRaw.mcp.context7);
    assert.deepEqual(updatedRaw.mcp.context7.command, [
      'npx',
      '-y',
      '@upstash/context7-mcp@latest',
    ]);
  });

  await t.test('ClaudeDesktopAdapter writes mcpServers', () => {
    const fakeDesktopConfig = path.join(tmpDir, 'claude_desktop_config.json');
    const adapter = new ClaudeDesktopAdapter();
    (adapter as any).getConfigPath = () => fakeDesktopConfig;

    const servers: Record<string, CanonicalMcpServer> = {
      github: {
        name: 'github',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-github'],
        env: { GITHUB_TOKEN: 'token123' },
        enabled: true,
      },
    };

    adapter.writeMcpServers(servers, { backup: false });
    const content = JSON.parse(fs.readFileSync(fakeDesktopConfig, 'utf8'));
    assert.ok(content.mcpServers.github);
    assert.equal(content.mcpServers.github.command, 'npx');
    assert.deepEqual(content.mcpServers.github.args, [
      '-y',
      '@modelcontextprotocol/server-github',
    ]);
  });

  await t.test('AntigravityAdapter reads and writes mcpServers and skills', () => {
    const fakeMcpConfig = path.join(tmpDir, 'gemini_config', 'mcp_config.json');
    const fakeSkillsDir = path.join(tmpDir, 'gemini_skills');
    fs.mkdirSync(path.dirname(fakeMcpConfig), { recursive: true });
    fs.mkdirSync(fakeSkillsDir, { recursive: true });

    const adapter = new AntigravityAdapter();
    (adapter as any).getGeminiDir = () => path.join(tmpDir, 'gemini_root');
    (adapter as any).getConfigPath = () => fakeMcpConfig;
    (adapter as any).getSkillsPath = () => fakeSkillsDir;
    (adapter as any).getSharedSkillsPath = () => path.join(tmpDir, 'shared_skills');

    const servers: Record<string, CanonicalMcpServer> = {
      rea: {
        name: 'rea',
        command: 'npx',
        args: ['-y', 'rea-agents@4.0.1', 'mcp'],
        enabled: true,
      },
    };

    adapter.writeMcpServers(servers, { backup: false });
    const readServers = adapter.readMcpServers();
    assert.ok(readServers.rea);
    assert.equal(readServers.rea.command, 'npx');
    assert.deepEqual(readServers.rea.args, ['-y', 'rea-agents@4.0.1', 'mcp']);

    adapter.writeSkills(
      [
        {
          name: 'test-skill',
          content: '# Test Skill',
          files: { 'scripts/helper.sh': '#!/bin/sh\necho ok\n' },
        },
      ],
      { backup: false }
    );
    // Simulate OS junk file inside skill folder
    fs.writeFileSync(path.join(fakeSkillsDir, 'test-skill', '.DS_Store'), '\x00\x01\x02');

    const readSkills = adapter.readSkills();
    assert.equal(readSkills.length, 1);
    assert.equal(readSkills[0].name, 'test-skill');
    assert.equal(readSkills[0].files?.['scripts/helper.sh'], '#!/bin/sh\necho ok\n');
    assert.equal(readSkills[0].files?.['.DS_Store'], undefined);
  });

  await t.test('Cursor, Windsurf, and ClaudeCode adapters preserve remote MCP URLs', () => {
    const remoteServers: Record<string, CanonicalMcpServer> = {
      remoteDocs: {
        name: 'remoteDocs',
        type: 'remote',
        url: 'https://mcp.example.com/sse',
        headers: { Authorization: 'Bearer tok' },
        enabled: true,
      },
    };

    const cursor = new CursorAdapter();
    const cursorCfg = path.join(tmpDir, 'cursor_mcp.json');
    (cursor as any).getConfigPath = () => cursorCfg;
    cursor.writeMcpServers(remoteServers, { backup: false, merge: false });
    const cursorRead = cursor.readMcpServers();
    assert.equal(cursorRead.remoteDocs.type, 'remote');
    assert.equal(cursorRead.remoteDocs.url, 'https://mcp.example.com/sse');
    assert.equal(cursorRead.remoteDocs.command, undefined);

    const windsurf = new WindsurfAdapter();
    const windsurfCfg = path.join(tmpDir, 'windsurf_mcp.json');
    (windsurf as any).getConfigPath = () => windsurfCfg;
    windsurf.writeMcpServers(remoteServers, { backup: false, merge: false });
    const windsurfRead = windsurf.readMcpServers();
    assert.equal(windsurfRead.remoteDocs.type, 'remote');
    assert.equal(windsurfRead.remoteDocs.url, 'https://mcp.example.com/sse');
    assert.equal(windsurfRead.remoteDocs.command, undefined);

    const claudeCode = new ClaudeCodeAdapter();
    const claudeCodeCfg = path.join(tmpDir, 'claude_code_mcp.json');
    const claudeCodeSkills = path.join(tmpDir, 'claude_code_skills');
    (claudeCode as any).getConfigPath = () => claudeCodeCfg;
    (claudeCode as any).getSkillsPath = () => claudeCodeSkills;
    claudeCode.writeMcpServers(remoteServers, { backup: false, merge: false });
    const claudeRead = claudeCode.readMcpServers();
    assert.equal(claudeRead.remoteDocs.type, 'remote');
    assert.equal(claudeRead.remoteDocs.url, 'https://mcp.example.com/sse');

    claudeCode.writeSkills(
      [{ name: 'cc-skill', content: '# CC', files: { 'ref.md': 'Reference' } }],
      { backup: false }
    );
    const ccSkills = claudeCode.readSkills();
    assert.equal(ccSkills[0].files?.['ref.md'], 'Reference');
  });

  await t.test('WindsurfAdapter rule read/write round-trip is idempotent', () => {
    const windsurf = new WindsurfAdapter();
    const rulesFile = path.join(tmpDir, 'global_rules.md');
    (windsurf as any).getRulesPath = () => rulesFile;

    const initialRules = [
      { name: 'typescript-style', content: 'Prefer strict types.\n\n---\n\nKeep functions pure.' },
      { name: 'testing-policy', content: 'Always run npm test.' },
    ];

    windsurf.writeRules(initialRules, { backup: false });
    const firstPass = fs.readFileSync(rulesFile, 'utf8');

    const exported = windsurf.readRules();
    assert.deepEqual(exported, initialRules);

    // Second round-trip must produce identical content without wrapping or duplicating
    windsurf.writeRules(exported, { backup: false });
    const secondPass = fs.readFileSync(rulesFile, 'utf8');
    assert.equal(secondPass, firstPass);
  });

  // Clean up
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Adapters - malformed configs are never overwritten', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skillmcpsync-malformed-'));

  try {
    const malformed = '{\n  "mcpServers": {\n    "broken": \n';
    const server: Record<string, CanonicalMcpServer> = {
      srv: { name: 'srv', command: 'npx', args: ['-y', 'pkg'], enabled: true },
    };

    const cases: Array<{ name: string; adapter: any; configPath: string }> = [];

    const opencode = new OpenCodeAdapter();
    const opencodePath = path.join(tmpDir, 'opencode.json');
    (opencode as any).getConfigPath = () => opencodePath;
    cases.push({ name: 'opencode', adapter: opencode, configPath: opencodePath });

    const claudeDesktop = new ClaudeDesktopAdapter();
    const claudeDesktopPath = path.join(tmpDir, 'claude_desktop_config.json');
    (claudeDesktop as any).getConfigPath = () => claudeDesktopPath;
    cases.push({ name: 'claude_desktop', adapter: claudeDesktop, configPath: claudeDesktopPath });

    const claudeCode = new ClaudeCodeAdapter();
    const claudeCodePath = path.join(tmpDir, 'claude_code_mcp.json');
    (claudeCode as any).getConfigPath = () => claudeCodePath;
    cases.push({ name: 'claude_code', adapter: claudeCode, configPath: claudeCodePath });

    const cursor = new CursorAdapter();
    const cursorPath = path.join(tmpDir, 'cursor_mcp.json');
    (cursor as any).getConfigPath = () => cursorPath;
    cases.push({ name: 'cursor', adapter: cursor, configPath: cursorPath });

    const windsurf = new WindsurfAdapter();
    const windsurfPath = path.join(tmpDir, 'windsurf_mcp.json');
    (windsurf as any).getConfigPath = () => windsurfPath;
    cases.push({ name: 'windsurf', adapter: windsurf, configPath: windsurfPath });

    const antigravity = new AntigravityAdapter();
    const antigravityPath = path.join(tmpDir, 'gemini_mcp_config.json');
    (antigravity as any).getConfigPath = () => antigravityPath;
    cases.push({ name: 'antigravity', adapter: antigravity, configPath: antigravityPath });

    for (const c of cases) {
      fs.writeFileSync(c.configPath, malformed, 'utf8');
      assert.throws(
        () => c.adapter.writeMcpServers(server, { backup: false, merge: true }),
        /Refusing to overwrite malformed config/,
        `${c.name} should refuse to overwrite a malformed config`
      );
      assert.equal(
        fs.readFileSync(c.configPath, 'utf8'),
        malformed,
        `${c.name} must leave the malformed config untouched`
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Adapters - skill names cannot escape the skills directory', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skillmcpsync-traversal-'));

  try {
    const opencode = new OpenCodeAdapter();
    const opencodeSkills = path.join(tmpDir, 'opencode-skills');
    (opencode as any).getSkillsPath = () => opencodeSkills;
    assert.throws(
      () => opencode.writeSkills([{ name: '../escape', content: '# evil' }], { backup: false }),
      /Invalid skill name/
    );
    assert.equal(fs.existsSync(path.join(tmpDir, 'escape')), false);

    const claudeCode = new ClaudeCodeAdapter();
    const claudeSkills = path.join(tmpDir, 'claude-skills');
    (claudeCode as any).getSkillsPath = () => claudeSkills;
    assert.throws(
      () => claudeCode.writeSkills([{ name: '..\\escape', content: '# evil' }], { backup: false }),
      /Invalid skill name/
    );

    const antigravity = new AntigravityAdapter();
    const antigravitySkills = path.join(tmpDir, 'antigravity-skills');
    const antigravityShared = path.join(tmpDir, 'antigravity-shared');
    (antigravity as any).getSkillsPath = () => antigravitySkills;
    (antigravity as any).getSharedSkillsPath = () => antigravityShared;
    assert.throws(
      () => antigravity.writeSkills([{ name: '/tmp/absolute-escape', content: '# evil' }], { backup: false }),
      /Invalid skill name/
    );
    assert.equal(fs.existsSync('/tmp/absolute-escape'), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('OpenCodeAdapter preserves opencode.jsonc comments by writing to opencode.json', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skillmcpsync-jsonc-'));

  try {
    const configDir = path.join(tmpDir, 'opencode');
    fs.mkdirSync(configDir, { recursive: true });
    const jsoncPath = path.join(configDir, 'opencode.jsonc');
    const jsoncContent = '{\n  // user comment that must survive\n  "model": "test-model"\n}\n';
    fs.writeFileSync(jsoncPath, jsoncContent, 'utf8');

    const adapter = new OpenCodeAdapter();
    (adapter as any).getConfigDir = () => configDir;

    adapter.writeMcpServers(
      {
        srv: { name: 'srv', command: 'npx', args: ['-y', 'pkg'], enabled: true },
      },
      { backup: false, merge: true }
    );

    // The commented source file is untouched...
    assert.equal(fs.readFileSync(jsoncPath, 'utf8'), jsoncContent);
    // ...and the MCP config lands in the sibling plain-JSON file.
    const jsonPath = path.join(configDir, 'opencode.json');
    assert.equal(fs.existsSync(jsonPath), true);
    const written = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    assert.ok(written.mcp.srv);
    assert.equal(adapter.readMcpServers().srv.command, 'npx');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ClaudeDesktopAdapter round-trips remote MCP servers', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skillmcpsync-desktop-remote-'));

  try {
    const configPath = path.join(tmpDir, 'claude_desktop_config.json');
    const adapter = new ClaudeDesktopAdapter();
    (adapter as any).getConfigPath = () => configPath;

    adapter.writeMcpServers(
      {
        remoteDocs: {
          name: 'remoteDocs',
          type: 'remote',
          url: 'https://mcp.example.com/sse',
          headers: { Authorization: 'Bearer tok' },
          enabled: true,
        },
      },
      { backup: false, merge: false }
    );

    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(raw.mcpServers.remoteDocs.url, 'https://mcp.example.com/sse');
    assert.equal(raw.mcpServers.remoteDocs.command, undefined);

    const read = adapter.readMcpServers();
    assert.equal(read.remoteDocs.type, 'remote');
    assert.equal(read.remoteDocs.url, 'https://mcp.example.com/sse');
    assert.deepEqual(read.remoteDocs.headers, { Authorization: 'Bearer tok' });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AntigravityAdapter preserves unknown skills.json entries', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skillmcpsync-manifest-'));

  try {
    const geminiDir = path.join(tmpDir, '.gemini');
    const manifestPath = path.join(geminiDir, 'config', 'skills.json');
    fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
    fs.writeFileSync(
      manifestPath,
      JSON.stringify(
        {
          entries: [
            { path: '/opt/other-skills' },
            { weird: true },
            'not-an-object',
            { path: 123 },
          ],
        },
        null,
        2
      ),
      'utf8'
    );

    const adapter = new AntigravityAdapter();
    (adapter as any).getGeminiDir = () => geminiDir;
    (adapter as any).getLegacySkillPaths = () => [];

    const hubDir = path.join(tmpDir, 'hub-skills');
    adapter.syncSkillHub(hubDir, [], {
      allPluginSkills: new Set<string>(),
      antigravityPluginSkills: new Set<string>(),
    });

    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest.entries[0].path, hubDir);
    assert.ok(manifest.entries.some((e: any) => e && e.weird === true));
    assert.ok(manifest.entries.includes('not-an-object'));
    assert.ok(manifest.entries.some((e: any) => e && e.path === 123));
    assert.ok(manifest.entries.some((e: any) => e && e.path === '/opt/other-skills'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('WindsurfAdapter strips a lone skill-block start marker', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skillmcpsync-windsurf-marker-'));

  try {
    const rulesFile = path.join(tmpDir, 'global_rules.md');
    fs.writeFileSync(
      rulesFile,
      '# Team Rule\n\n<!-- AGENTHUB_SKILLS_START -->\nstale catalog\n',
      'utf8'
    );

    const adapter = new WindsurfAdapter();
    (adapter as any).getRulesPath = () => rulesFile;

    const rules = adapter.readRules();
    assert.equal(rules.length, 1);
    assert.ok(!rules[0].content.includes('AGENTHUB_SKILLS_START'));

    adapter.writeRules(rules, { backup: false });
    const after = fs.readFileSync(rulesFile, 'utf8');
    assert.ok(!after.includes('AGENTHUB_SKILLS_START'));
    assert.ok(!after.includes('stale catalog'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('memory write rejects a non-integer --version', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skillmcpsync-memory-version-'));
  const previousXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = path.join(tmpDir, 'xdg');

  try {
    const vaultPath = path.join(tmpDir, 'vault');
    const memoryPath = path.join(vaultPath, 'memory', 'shared-memory.json');

    memoryWriteCommand('shared', 'key', 'value', { vault: vaultPath, version: 'abc' });
    const afterInvalid = JSON.parse(fs.readFileSync(memoryPath, 'utf8'));
    assert.deepEqual(
      afterInvalid.entries,
      {},
      'invalid version must not write to shared memory'
    );

    memoryWriteCommand('shared', 'key', 'value', { vault: vaultPath, version: '1' });
    const afterValid = JSON.parse(fs.readFileSync(memoryPath, 'utf8'));
    assert.ok(
      afterValid.entries['shared/key'],
      'valid integer version must still write'
    );
  } finally {
    if (previousXdg === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = previousXdg;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
