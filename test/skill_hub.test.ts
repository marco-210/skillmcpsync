import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  SkillHub,
  ensureSkillFrontmatter,
  extractSkillDescription,
  resolveSkillDirEntry,
} from '../src/core/skill_hub.js';
import { ClaudeCodeAdapter } from '../src/adapters/claude_code.js';
import { OpenCodeAdapter } from '../src/adapters/opencode.js';
import { AntigravityAdapter } from '../src/adapters/antigravity.js';
import { CursorAdapter } from '../src/adapters/cursor.js';
import { WindsurfAdapter } from '../src/adapters/windsurf.js';
import { VaultManager } from '../src/core/vault.js';

test('ensureSkillFrontmatter: normalizes missing/mismatched frontmatter idempotently', () => {
  // 1. Plain markdown without frontmatter
  const rawPlain = '# My Helper\n\nAutomates database migrations safely.\n';
  const normalized = ensureSkillFrontmatter('db-migrate', rawPlain);
  assert.match(normalized, /^---\nname: db-migrate\ndescription: /);
  assert.equal(extractSkillDescription(normalized), 'Automates database migrations safely.');
  // Idempotent on second pass
  assert.equal(ensureSkillFrontmatter('db-migrate', normalized), normalized);

  // 2. Preserves multi-line YAML frontmatter & custom fields (e.g. pstack / oh-my-opencode)
  const complexYaml = [
    '---',
    'name: wrong-folder-name',
    'description: >-',
    '  Multi-line folded description',
    '  spanning two lines.',
    'disable-model-invocation: true',
    'metadata:',
    '  version: 2.0.0',
    '---',
    '',
    '# Body',
    '',
  ].join('\n');

  const fixedComplex = ensureSkillFrontmatter('architect', complexYaml);
  assert.ok(fixedComplex.includes('name: architect\n'));
  assert.ok(!fixedComplex.includes('wrong-folder-name'));
  assert.ok(fixedComplex.includes('disable-model-invocation: true'));
  assert.ok(fixedComplex.includes('  version: 2.0.0'));
  assert.equal(
    extractSkillDescription(fixedComplex),
    'Multi-line folded description spanning two lines.'
  );
  assert.equal(ensureSkillFrontmatter('architect', fixedComplex), fixedComplex);
});

test('SkillHub: heals 0-byte SKILL.md, ignores broken symlinks, preserves binaries & chmod +x', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skillhub-heal-'));

  try {
    const vaultDir = path.join(tmpDir, 'AgentHub');
    const hubSkillsDir = path.join(vaultDir, 'skills');
    const brokenAgentDir = path.join(tmpDir, 'gemini_antigravity_skills');
    const intactSharedDir = path.join(tmpDir, 'shared_agents_skills');

    // 1. Corrupted 0-byte SKILL.md in hub (simulating previous broken-symlink bug)
    fs.mkdirSync(path.join(hubSkillsDir, 'animate-css'), { recursive: true });
    fs.writeFileSync(path.join(hubSkillsDir, 'animate-css', 'SKILL.md'), '', 'utf8');

    // 2. Broken symlink in legacy agent folder pointing to nonexistent Doubao folder
    fs.mkdirSync(brokenAgentDir, { recursive: true });
    fs.symlinkSync(
      path.join(tmpDir, 'nonexistent_doubao', 'animate-css'),
      path.join(brokenAgentDir, 'animate-css')
    );
    assert.equal(
      resolveSkillDirEntry(path.join(brokenAgentDir, 'animate-css')).isBrokenSymlink,
      true
    );

    // 3. Intact skill in shared folder with executable script + binary PNG bytes
    const intactSkillDir = path.join(intactSharedDir, 'animate-css');
    fs.mkdirSync(path.join(intactSkillDir, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(intactSkillDir, 'resources'), { recursive: true });
    const realSkillMd = [
      '---',
      'name: animate-css',
      'description: Add CSS animations using Animate.css.',
      '---',
      '',
      '# Animate.css Skill',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(intactSkillDir, 'SKILL.md'), realSkillMd, 'utf8');

    const scriptPath = path.join(intactSkillDir, 'scripts', 'verify.sh');
    fs.writeFileSync(scriptPath, '#!/bin/sh\necho ok\n', { mode: 0o755 });
    fs.chmodSync(scriptPath, 0o755);

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d, 0x0a, 0x1a, 0xff]);
    fs.writeFileSync(path.join(intactSkillDir, 'resources', 'preview.png'), pngBytes);

    const antigravity = new AntigravityAdapter();
    (antigravity as any).isInstalled = () => true;
    (antigravity as any).getGeminiDir = () => path.join(tmpDir, 'gemini_root');
    (antigravity as any).getConfigPath = () => path.join(tmpDir, 'gemini_root', 'config', 'mcp_config.json');
    (antigravity as any).getLegacySkillPaths = () => [brokenAgentDir, intactSharedDir];

    const hub = new SkillHub(vaultDir, [antigravity]);
    const res = hub.reconcile({ backup: false });

    // 0-byte SKILL.md in hub must be healed!
    const healedMd = fs.readFileSync(path.join(hubSkillsDir, 'animate-css', 'SKILL.md'), 'utf8');
    assert.ok(healedMd.includes('# Animate.css Skill'));
    assert.equal(res.skills.length, 1);

    // Executable mode & binary bytes must be preserved in hub!
    const hubScriptStat = fs.statSync(path.join(hubSkillsDir, 'animate-css', 'scripts', 'verify.sh'));
    assert.equal((hubScriptStat.mode & 0o111) !== 0, true);
    const hubPng = fs.readFileSync(path.join(hubSkillsDir, 'animate-css', 'resources', 'preview.png'));
    assert.equal(Buffer.compare(hubPng, pngBytes), 0);

    // Legacy directories should now be redirected symlinks pointing to hubSkillsDir
    assert.equal(fs.lstatSync(brokenAgentDir).isSymbolicLink(), true);
    assert.equal(fs.realpathSync(brokenAgentDir), fs.realpathSync(hubSkillsDir));
    assert.equal(fs.lstatSync(intactSharedDir).isSymbolicLink(), true);
    assert.equal(fs.realpathSync(intactSharedDir), fs.realpathSync(hubSkillsDir));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('SkillHub: cross-agent symlinks, plugin harvesting, Antigravity exclusions & Cursor/Windsurf bridges', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skillhub-e2e-'));

  try {
    const vaultDir = path.join(tmpDir, 'AgentHub');
    const hubSkillsDir = path.join(vaultDir, 'skills');

    // Setup isolated agent directories
    const claudeDir = path.join(tmpDir, '.claude');
    const opencodeDir = path.join(tmpDir, 'opencode');
    const geminiDir = path.join(tmpDir, '.gemini');
    const cursorDir = path.join(tmpDir, '.cursor');
    const windsurfDir = path.join(tmpDir, 'windsurf');

    fs.mkdirSync(path.join(claudeDir, 'skills', 'claude-native'), { recursive: true });
    // Claude skill intentionally missing YAML frontmatter
    fs.writeFileSync(
      path.join(claudeDir, 'skills', 'claude-native', 'SKILL.md'),
      '# Claude Native Workflow\n\nStep-by-step debugging runbook.\n',
      'utf8'
    );

    fs.mkdirSync(opencodeDir, { recursive: true });
    fs.writeFileSync(
      path.join(opencodeDir, 'opencode.json'),
      JSON.stringify({ $schema: 'https://opencode.ai/config.json', model: 'test-model' }, null, 2),
      'utf8'
    );

    // Antigravity plugin skill (e.g. pstack/architect)
    const pstackArchitectDir = path.join(geminiDir, 'config', 'plugins', 'pstack', 'skills', 'architect');
    fs.mkdirSync(pstackArchitectDir, { recursive: true });
    const originalPluginContent = [
      '---',
      'name: architect',
      'description: "Sketch types, signatures, and module structure before code."',
      'disable-model-invocation: true',
      '---',
      '',
      '# Architect',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(pstackArchitectDir, 'SKILL.md'), originalPluginContent, 'utf8');

    // Existing Cursor & Windsurf user rules
    fs.mkdirSync(path.join(cursorDir, 'rules'), { recursive: true });
    fs.writeFileSync(path.join(cursorDir, 'rules', 'team-style.mdc'), 'Always use strict TypeScript.', 'utf8');
    fs.mkdirSync(path.join(windsurfDir, 'memories'), { recursive: true });

    const claudeCode = new ClaudeCodeAdapter();
    (claudeCode as any).getClaudeDir = () => claudeDir;
    (claudeCode as any).isInstalled = () => true;

    const opencode = new OpenCodeAdapter();
    (opencode as any).getConfigDir = () => opencodeDir;
    (opencode as any).isInstalled = () => true;

    const antigravity = new AntigravityAdapter();
    (antigravity as any).getGeminiDir = () => geminiDir;
    (antigravity as any).getLegacySkillPaths = () => [path.join(tmpDir, '.agents', 'skills')];
    (antigravity as any).isInstalled = () => true;

    const cursor = new CursorAdapter();
    (cursor as any).getCursorDir = () => cursorDir;
    (cursor as any).isInstalled = () => true;

    const windsurf = new WindsurfAdapter();
    (windsurf as any).getWindsurfDir = () => windsurfDir;
    (windsurf as any).isInstalled = () => true;

    windsurf.writeRules([{ name: 'security-rule', content: 'Never log secrets.' }], { backup: false });

    const adapters = [opencode, antigravity, claudeCode, cursor, windsurf];
    const hub = new SkillHub(vaultDir, adapters);

    // First sync pass
    const firstSync = hub.reconcile({ backup: false });
    assert.equal(firstSync.skills.length, 2);

    // 1. Standalone skill from Claude normalized with frontmatter in hub
    const normalizedClaudeMd = fs.readFileSync(
      path.join(hubSkillsDir, 'claude-native', 'SKILL.md'),
      'utf8'
    );
    assert.match(normalizedClaudeMd, /^---\nname: claude-native\ndescription: /);

    // 2. Plugin skill `architect` linked into hub as a symlink; original plugin file untouched!
    const hubArchitectPath = path.join(hubSkillsDir, 'architect');
    assert.equal(fs.lstatSync(hubArchitectPath).isSymbolicLink(), true);
    assert.equal(
      fs.readFileSync(path.join(pstackArchitectDir, 'SKILL.md'), 'utf8'),
      originalPluginContent
    );

    // 3. Claude Code & OpenCode both symlink directly to hub and read BOTH skills
    assert.equal(fs.lstatSync(claudeCode.getSkillsPath()).isSymbolicLink(), true);
    assert.equal(fs.lstatSync(opencode.getSkillsPath()).isSymbolicLink(), true);
    assert.equal(claudeCode.readSkills().length, 2);
    assert.equal(opencode.readSkills().length, 2);
    assert.equal(claudeCode.getStatus().skillCount, 2);
    assert.equal(opencode.getStatus().skillCount, 2);

    // OpenCode config retains custom keys + registers skills.paths
    const opencodeCfg = JSON.parse(fs.readFileSync(opencode.getConfigPath(), 'utf8'));
    assert.equal(opencodeCfg.model, 'test-model');
    assert.deepEqual(opencodeCfg.skills, { paths: [hubSkillsDir] });

    // 4. Antigravity skills.json registers hubSkillsDir and excludes active plugin skill `architect`
    const skillsJsonPath = path.join(geminiDir, 'config', 'skills.json');
    assert.equal(fs.existsSync(skillsJsonPath), true);
    const skillsJson = JSON.parse(fs.readFileSync(skillsJsonPath, 'utf8'));
    assert.equal(skillsJson.entries[0].path, hubSkillsDir);
    assert.deepEqual(skillsJson.entries[0].exclude, ['architect']);
    assert.equal(antigravity.getStatus().skillCount, 2);

    // 5. Real-time 0ms sync verification: adding a new skill inside ~/.claude/skills immediately appears in OpenCode & Vault!
    const liveSkillDir = path.join(claudeCode.getSkillsPath(), 'live-zero-lag');
    fs.mkdirSync(liveSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(liveSkillDir, 'SKILL.md'),
      '---\nname: live-zero-lag\ndescription: Created in Claude, visible everywhere instantly.\n---\n# Live\n',
      'utf8'
    );
    assert.equal(opencode.readSkills().some((s) => s.name === 'live-zero-lag'), true);
    assert.equal(new VaultManager(vaultDir).readSkills().some((s) => s.name === 'live-zero-lag'), true);

    // 6. Cursor & Windsurf bridges generated without polluting user rules
    assert.equal(cursor.getStatus().skillCount, 2); // prior to second reconcile
    assert.deepEqual(
      cursor.readRules().map((r) => r.name),
      ['team-style']
    );
    assert.deepEqual(
      windsurf.readRules().map((r) => r.name),
      ['security-rule']
    );

    // 7. Second sync pass: idempotent + picks up `live-zero-lag` in Cursor/Windsurf bridges
    const secondSync = hub.reconcile({ backup: false });
    assert.equal(secondSync.skills.length, 3);
    assert.equal(cursor.getStatus().skillCount, 3);
    assert.equal(windsurf.getStatus().skillCount, 3);

    // Re-writing Windsurf rules must NOT wipe the skill catalog block
    windsurf.writeRules(windsurf.readRules(), { backup: false });
    assert.equal(windsurf.getStatus().skillCount, 3);
    assert.deepEqual(
      windsurf.readRules().map((r) => r.name),
      ['security-rule']
    );

    // 8. Plugin uninstall self-healing: removing pstack plugin prunes broken symlink & exclusion
    fs.rmSync(path.join(geminiDir, 'config', 'plugins', 'pstack'), { recursive: true, force: true });
    const thirdSync = hub.reconcile({ backup: false });
    assert.equal(thirdSync.skills.length, 2);
    assert.equal(fs.existsSync(hubArchitectPath), false);
    const updatedSkillsJson = JSON.parse(fs.readFileSync(skillsJsonPath, 'utf8'));
    assert.equal(updatedSkillsJson.entries[0].exclude, undefined);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('VaultManager.updateEnvTemplate: ignores JS/Shell ${...} template literals inside skill scripts', async () => {
  const { SecretManager } = await import('../src/core/secrets.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skillhub-env-'));
  try {
    const vault = new VaultManager(tmpDir);
    vault.ensureStructure();
    vault.writeMcpServers({
      github: {
        name: 'github',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-github'],
        env: { GITHUB_TOKEN: '${GITHUB_TOKEN}' },
      },
    });
    vault.writeSkills([
      {
        name: 'js-template-skill',
        content: '---\nname: js-template-skill\ndescription: Uses JS template strings.\n---\n```js\nconsole.log(`${x} + ${color}`);\n```\n',
        files: { 'scripts/demo.js': 'const msg = `${width}px`;\n' },
      },
    ]);

    const placeholders = vault.updateEnvTemplate(new SecretManager());
    assert.deepEqual(placeholders, ['GITHUB_TOKEN']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

