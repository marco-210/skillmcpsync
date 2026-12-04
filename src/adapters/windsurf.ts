import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { AgentAdapter, SkillHubSyncContext, WriteOptions, readExistingJsonConfig } from './base.js';
import { CanonicalMcpServer, CanonicalRule, CanonicalSkill, AgentStatus } from '../core/types.js';
import { parseJsonSafe, stringifyJson } from '../utils/json.js';
import { createBackup } from '../utils/backup.js';
import { extractSkillDescription } from '../core/skill_hub.js';

const WINDSURF_SKILLS_START = '<!-- AGENTHUB_SKILLS_START -->';
const WINDSURF_SKILLS_END = '<!-- AGENTHUB_SKILLS_END -->';

export class WindsurfAdapter extends AgentAdapter {
  readonly id = 'windsurf';
  readonly name = 'Windsurf';

  private getWindsurfDir(): string {
    return path.join(os.homedir(), '.codeium', 'windsurf');
  }

  getConfigPath(): string {
    return path.join(this.getWindsurfDir(), 'mcp_config.json');
  }

  getRulesPath(): string {
    return path.join(this.getWindsurfDir(), 'memories', 'global_rules.md');
  }

  private extractSkillBlock(raw: string): { rulesOnly: string; skillBlock: string } {
    const startIdx = raw.indexOf(WINDSURF_SKILLS_START);
    const endIdx = raw.indexOf(WINDSURF_SKILLS_END);
    if (startIdx === -1) {
      return { rulesOnly: raw, skillBlock: '' };
    }
    if (endIdx === -1 || endIdx < startIdx) {
      // Malformed block: a lone start marker (or an end marker before the
      // start) must not be preserved, otherwise it leaks into user rules.
      const before = raw.slice(0, startIdx).replace(/(?:\r?\n)*$/, '');
      return { rulesOnly: before, skillBlock: '' };
    }
    const afterEnd = endIdx + WINDSURF_SKILLS_END.length;
    const skillBlock = raw.slice(startIdx, afterEnd);
    const before = raw.slice(0, startIdx).replace(/(?:\r?\n)*$/, '');
    const after = raw.slice(afterEnd).replace(/^(?:\r?\n)*/, '');
    const rulesOnly = [before, after].filter(Boolean).join('\n\n');
    return { rulesOnly, skillBlock };
  }

  private readBridgedSkillCount(): number {
    const rulesPath = this.getRulesPath();
    if (!fs.existsSync(rulesPath)) return 0;
    try {
      const raw = fs.readFileSync(rulesPath, 'utf8');
      const { skillBlock } = this.extractSkillBlock(raw);
      if (!skillBlock) return 0;
      return skillBlock.split(/\r?\n/).filter((l) => l.startsWith('- **')).length;
    } catch {
      return 0;
    }
  }

  isInstalled(): boolean {
    const dir = this.getWindsurfDir();
    const configPath = this.getConfigPath();
    const appExists =
      process.platform === 'darwin' &&
      (fs.existsSync('/Applications/Windsurf.app') ||
        fs.existsSync(path.join(os.homedir(), 'Applications/Windsurf.app')));
    return fs.existsSync(dir) || fs.existsSync(configPath) || appExists;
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
        ruleCount = this.readRules().length;
      } catch {
        ruleCount = 1;
      }
      skillCount = this.readBridgedSkillCount();
    }

    return {
      id: this.id,
      name: this.name,
      installed,
      configPath,
      skillsPath: rulesPath,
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
      const url = srv.serverUrl || srv.url;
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
          serverUrl: s.url,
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

    const rawContent = fs.readFileSync(rulesPath, 'utf8');
    const { rulesOnly: content } = this.extractSkillBlock(rawContent);
    if (!content.trim()) return [];

    const sections = content.split(/\r?\n\r?\n---\r?\n\r?\n(?=# [^\r\n]+\r?\n\r?\n)/);
    const parsed: CanonicalRule[] = [];
    let allStructured = true;

    for (const section of sections) {
      const match = section.match(/^# ([^\r\n]+)\r?\n\r?\n([\s\S]*)$/);
      if (match) {
        parsed.push({
          name: match[1].trim(),
          content: match[2],
        });
      } else {
        allStructured = false;
        break;
      }
    }

    if (allStructured && parsed.length > 0) {
      return parsed;
    }

    return [
      {
        name: 'windsurf-global-rules',
        content,
      },
    ];
  }

  writeRules(rules: CanonicalRule[], options: WriteOptions = {}): void {
    const rulesPath = this.getRulesPath();
    const parentDir = path.dirname(rulesPath);
    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }

    let preservedSkillBlock = '';
    if (fs.existsSync(rulesPath)) {
      preservedSkillBlock = this.extractSkillBlock(fs.readFileSync(rulesPath, 'utf8')).skillBlock;
      if (options.backup) {
        createBackup(rulesPath);
      }
    }

    const combinedRules = rules.map((r) => `# ${r.name}\n\n${r.content}`).join('\n\n---\n\n');
    const finalContent = preservedSkillBlock
      ? [combinedRules, preservedSkillBlock].filter(Boolean).join('\n\n')
      : combinedRules;
    fs.writeFileSync(rulesPath, finalContent, 'utf8');
  }

  syncSkillHub(
    hubSkillsDir: string,
    skills: CanonicalSkill[],
    context: SkillHubSyncContext
  ): void {
    const rulesPath = this.getRulesPath();
    const parentDir = path.dirname(rulesPath);
    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }

    const prevRaw = fs.existsSync(rulesPath) ? fs.readFileSync(rulesPath, 'utf8') : '';
    const { rulesOnly } = this.extractSkillBlock(prevRaw);

    let skillBlock = '';
    if (skills.length > 0) {
      const lines = [
        WINDSURF_SKILLS_START,
        '## AgentHub Synced Skills Catalog',
        'When a task matches any skill below, read its `SKILL.md` directly from the canonical AgentHub skills folder:',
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
      lines.push(WINDSURF_SKILLS_END);
      skillBlock = lines.join('\n');
    }

    const nextRaw = [rulesOnly, skillBlock].filter(Boolean).join('\n\n');
    if (nextRaw !== prevRaw) {
      if (context.writeOptions?.backup && fs.existsSync(rulesPath)) {
        createBackup(rulesPath);
      }
      fs.writeFileSync(rulesPath, nextRaw, 'utf8');
    }
  }
}
