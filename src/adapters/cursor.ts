import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { AgentAdapter, SkillHubSyncContext, WriteOptions, readExistingJsonConfig } from './base.js';
import { CanonicalMcpServer, CanonicalRule, CanonicalSkill, AgentStatus } from '../core/types.js';
import { parseJsonSafe, stringifyJson } from '../utils/json.js';
import { createBackup } from '../utils/backup.js';
import { extractSkillDescription } from '../core/skill_hub.js';

const CURSOR_SKILL_INDEX_FILE = 'agenthub-skills.mdc';

export class CursorAdapter extends AgentAdapter {
  readonly id = 'cursor';
  readonly name = 'Cursor';

  private getCursorDir(): string {
    return path.join(os.homedir(), '.cursor');
  }

  getConfigPath(): string {
    return path.join(this.getCursorDir(), 'mcp.json');
  }

  getRulesPath(): string {
    return path.join(this.getCursorDir(), 'rules');
  }

  private getSkillIndexPath(): string {
    return path.join(this.getRulesPath(), CURSOR_SKILL_INDEX_FILE);
  }

  private readBridgedSkillCount(): number {
    const indexPath = this.getSkillIndexPath();
    if (!fs.existsSync(indexPath)) return 0;
    try {
      const raw = fs.readFileSync(indexPath, 'utf8');
      return raw.split(/\r?\n/).filter((l) => l.startsWith('- **')).length;
    } catch {
      return 0;
    }
  }

  isInstalled(): boolean {
    const cursorDir = this.getCursorDir();
    const configPath = this.getConfigPath();
    // Also check Applications on macOS
    const appExists =
      process.platform === 'darwin' &&
      (fs.existsSync('/Applications/Cursor.app') ||
        fs.existsSync(path.join(os.homedir(), 'Applications/Cursor.app')));
    return fs.existsSync(cursorDir) || fs.existsSync(configPath) || appExists;
  }

  getStatus(): AgentStatus {
    const installed = this.isInstalled();
    const configPath = this.getConfigPath();
    const rulesPath = this.getRulesPath();
    let mcpCount = 0;
    let ruleCount = 0;
    let skillCount = 0;

    if (installed && fs.existsSync(configPath)) {
      try {
        const servers = this.readMcpServers();
        mcpCount = Object.keys(servers).length;
      } catch {
        // ignore
      }
    }

    if (installed && fs.existsSync(rulesPath)) {
      try {
        const entries = fs.readdirSync(rulesPath);
        ruleCount = entries.filter(
          (e: string) =>
            (e.endsWith('.mdc') || e.endsWith('.md')) &&
            e !== CURSOR_SKILL_INDEX_FILE &&
            e !== 'agenthub-skills.md'
        ).length;
        skillCount = this.readBridgedSkillCount();
      } catch {
        // ignore
      }
    }

    return {
      id: this.id,
      name: this.name,
      installed,
      configPath,
      skillsPath: this.getSkillIndexPath(),
      rulesPath,
      mcpCount,
      skillCount,
      ruleCount,
    };
  }

  readMcpServers(): Record<string, CanonicalMcpServer> {
    const configPath = this.getConfigPath();
    if (!fs.existsSync(configPath)) return {};

    const raw = fs.readFileSync(configPath, 'utf8');
    const config = parseJsonSafe<Record<string, any>>(raw, {});
    const mcpServers = config.mcpServers || {};

    const result: Record<string, CanonicalMcpServer> = {};

    for (const [name, s] of Object.entries(mcpServers)) {
      if (typeof s !== 'object' || s === null) continue;
      const srv = s as Record<string, any>;
      const url = srv.url || srv.serverUrl;
      const isRemote = srv.type === 'remote' || Boolean(url);

      result[name] = {
        name,
        type: isRemote ? 'remote' : 'stdio',
        command: srv.command,
        args: Array.isArray(srv.args) ? srv.args : isRemote ? undefined : [],
        url,
        env: srv.env,
        headers: srv.headers,
        enabled: srv.enabled !== false,
      };
    }

    return result;
  }

  writeMcpServers(
    servers: Record<string, CanonicalMcpServer>,
    options: WriteOptions = { backup: true, merge: true }
  ): void {
    const configPath = this.getConfigPath();
    const parentDir = path.dirname(configPath);
    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }

    const existing = readExistingJsonConfig(configPath);
    let existingConfig: Record<string, any>;
    if (existing) {
      if (options.backup) {
        createBackup(configPath);
      }
      existingConfig = existing;
    } else {
      existingConfig = {};
    }

    const mcpServers: Record<string, any> = options.merge
      ? { ...(existingConfig.mcpServers || {}) }
      : {};

    for (const [name, s] of Object.entries(servers)) {
      if (s.enabled === false) continue;
      if (s.type === 'remote' || (s.url && !s.command)) {
        mcpServers[name] = {
          url: s.url,
          ...(s.headers ? { headers: s.headers } : {}),
        };
      } else {
        mcpServers[name] = {
          command: s.command || 'npx',
          args: s.args || [],
          ...(s.env && Object.keys(s.env).length > 0 ? { env: s.env } : {}),
        };
      }
    }

    existingConfig.mcpServers = mcpServers;
    fs.writeFileSync(configPath, stringifyJson(existingConfig), 'utf8');
  }

  readRules(): CanonicalRule[] {
    const rulesPath = this.getRulesPath();
    if (!fs.existsSync(rulesPath)) return [];

    const entries = fs.readdirSync(rulesPath);
    const rules: CanonicalRule[] = [];

    for (const entry of entries) {
      if (entry === CURSOR_SKILL_INDEX_FILE || entry === 'agenthub-skills.md') continue;
      if (entry.endsWith('.mdc') || entry.endsWith('.md')) {
        const fullPath = path.join(rulesPath, entry);
        const content = fs.readFileSync(fullPath, 'utf8');
        rules.push({
          name: entry.replace(/\.(mdc|md)$/, ''),
          content,
        });
      }
    }

    return rules;
  }

  writeRules(rules: CanonicalRule[], options: WriteOptions = {}): void {
    const rulesPath = this.getRulesPath();
    if (!fs.existsSync(rulesPath)) {
      fs.mkdirSync(rulesPath, { recursive: true });
    }

    for (const rule of rules) {
      if (rule.name === 'agenthub-skills') continue;
      const fullPath = path.join(rulesPath, `${rule.name}.mdc`);
      if (options.backup && fs.existsSync(fullPath)) {
        createBackup(fullPath);
      }
      fs.writeFileSync(fullPath, rule.content, 'utf8');
    }
  }

  syncSkillHub(
    hubSkillsDir: string,
    skills: CanonicalSkill[],
    context: SkillHubSyncContext
  ): void {
    const rulesPath = this.getRulesPath();
    const indexPath = this.getSkillIndexPath();

    if (skills.length === 0) {
      if (fs.existsSync(indexPath)) {
        fs.unlinkSync(indexPath);
      }
      return;
    }

    if (!fs.existsSync(rulesPath)) {
      fs.mkdirSync(rulesPath, { recursive: true });
    }

    const lines = [
      '---',
      'description: Unified AgentHub Skills Catalog — read the matching SKILL.md from the canonical AgentHub folder when relevant',
      'alwaysApply: false',
      '---',
      '',
      '# AgentHub Synced Skills Catalog',
      '',
      'When a task matches any skill listed below, read its `SKILL.md` file directly from the canonical AgentHub skills folder before proceeding:',
      '',
    ];

    for (const skill of [...skills].sort((a, b) => a.name.localeCompare(b.name))) {
      const desc =
        skill.description ||
        extractSkillDescription(skill.content) ||
        `Workflow instructions for ${skill.name}`;
      const skillMdPath = path.join(hubSkillsDir, skill.name, 'SKILL.md');
      lines.push(`- **${skill.name}** (\`${skillMdPath}\`): ${desc}`);
    }
    lines.push('');

    const nextContent = lines.join('\n');
    const prevContent = fs.existsSync(indexPath) ? fs.readFileSync(indexPath, 'utf8') : '';
    if (nextContent !== prevContent) {
      if (context.writeOptions?.backup && fs.existsSync(indexPath)) {
        createBackup(indexPath);
      }
      fs.writeFileSync(indexPath, nextContent, 'utf8');
    }
  }
}
