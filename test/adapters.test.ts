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
