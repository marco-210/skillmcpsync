import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { AgentAdapter, SkillHubSyncAdapterResult, SkillHubSyncContext, WriteOptions, readExistingJsonConfig, resolveSkillDirSafe } from './base.js';
import { CanonicalMcpServer, CanonicalSkill, AgentStatus } from '../core/types.js';
import { parseJsonSafe, stringifyJson } from '../utils/json.js';
import { createBackup } from '../utils/backup.js';
import {
  ensureSkillFrontmatter,
  readSkillsFromParentDir,
  redirectSkillsDirToHub,
  resolveSkillDirEntry,
} from '../core/skill_hub.js';

export class ClaudeCodeAdapter extends AgentAdapter {
  readonly id = 'claude_code';
  readonly name = 'Claude Code CLI';

  private getClaudeDir(): string {
    return path.join(os.homedir(), '.claude');
  }

  getConfigPath(): string {
    const claudeDir = this.getClaudeDir();
    const mcpJson = path.join(claudeDir, 'mcp.json');
    if (fs.existsSync(mcpJson)) return mcpJson;

    const rootClaudeJson = path.join(os.homedir(), '.claude.json');
    if (fs.existsSync(rootClaudeJson)) return rootClaudeJson;

    return mcpJson;
  }

  getSkillsPath(): string {
    return path.join(this.getClaudeDir(), 'skills');
  }

  getPluginSkillsDirs(): string[] {
    const pluginsRoot = path.join(this.getClaudeDir(), 'plugins');
    const rootInfo = resolveSkillDirEntry(pluginsRoot);
    if (!rootInfo.isDir || !rootInfo.realPath) return [];

    const result: string[] = [];
    try {
      for (const entry of fs.readdirSync(rootInfo.realPath)) {
        if (entry.startsWith('.')) continue;
        const candidate = path.join(rootInfo.realPath, entry, 'skills');
        if (resolveSkillDirEntry(candidate).isDir) {
          result.push(candidate);
        }
      }
    } catch {
      // ignore
    }
    return result;
  }

  isInstalled(): boolean {
    const claudeDir = this.getClaudeDir();
    const rootJson = path.join(os.homedir(), '.claude.json');
    return fs.existsSync(claudeDir) || fs.existsSync(rootJson);
  }

  getStatus(): AgentStatus {
    const installed = this.isInstalled();
    const configPath = this.getConfigPath();
    const skillsPath = this.getSkillsPath();
    let mcpCount = 0;
    let skillCount = 0;

    if (installed && fs.existsSync(configPath)) {
      try {
        const servers = this.readMcpServers();
        mcpCount = Object.keys(servers).length;
      } catch {
        // ignore
      }
    }

    if (installed) {
      try {
        skillCount = this.readSkills().length;
      } catch {
        // ignore
      }
    }

    return {
      id: this.id,
      name: this.name,
      installed,
      configPath,
      skillsPath,
      mcpCount,
      skillCount,
      ruleCount: 0,
    };
  }

  readMcpServers(): Record<string, CanonicalMcpServer> {
    const configPath = this.getConfigPath();
    if (!fs.existsSync(configPath)) return {};

    const raw = fs.readFileSync(configPath, 'utf8');
    const config = parseJsonSafe<Record<string, any>>(raw, {});
    const mcpServers = config.mcpServers || config.mcp_servers || {};

    const result: Record<string, CanonicalMcpServer> = {};

    for (const [name, s] of Object.entries(mcpServers)) {
      if (typeof s !== 'object' || s === null) continue;
      const srv = s as Record<string, any>;
      const url = srv.url || srv.serverUrl;
      const isRemote = srv.type === 'remote' || srv.type === 'http' || srv.type === 'sse' || Boolean(url);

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

    const key = existingConfig.mcp_servers ? 'mcp_servers' : 'mcpServers';
    const mcpServers: Record<string, any> = options.merge
      ? { ...(existingConfig[key] || {}) }
      : {};

    for (const [name, s] of Object.entries(servers)) {
      if (s.enabled === false) continue;
      if (s.type === 'remote' || (s.url && !s.command)) {
        mcpServers[name] = {
          type: 'http',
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

    existingConfig[key] = mcpServers;
    fs.writeFileSync(configPath, stringifyJson(existingConfig), 'utf8');
  }

  readSkills(): CanonicalSkill[] {
    return readSkillsFromParentDir(this.getSkillsPath());
  }

  writeSkills(skills: CanonicalSkill[], options: WriteOptions = {}): void {
    const skillsPath = this.getSkillsPath();
    const parentInfo = resolveSkillDirEntry(skillsPath);
    if (parentInfo.isBrokenSymlink) {
      fs.unlinkSync(skillsPath);
    }
    if (!fs.existsSync(skillsPath)) {
      fs.mkdirSync(skillsPath, { recursive: true });
    }

    for (const skill of skills) {
      const skillDir = resolveSkillDirSafe(skillsPath, skill.name);
      const entryInfo = resolveSkillDirEntry(skillDir);
      if (entryInfo.isDir && entryInfo.isSymlink) {
        continue;
      }
      if (entryInfo.isBrokenSymlink) {
        fs.unlinkSync(skillDir);
      }
      if (!fs.existsSync(skillDir)) {
        fs.mkdirSync(skillDir, { recursive: true });
      }

      const skillMd = path.join(skillDir, 'SKILL.md');
      if (options.backup && fs.existsSync(skillMd)) {
        createBackup(skillMd);
      }
      fs.writeFileSync(
        skillMd,
        ensureSkillFrontmatter(skill.name, skill.content || '', skill.description),
        'utf8'
      );

      if (skill.files) {
        const resolvedBase = path.resolve(skillDir) + path.sep;
        for (const [relPath, content] of Object.entries(skill.files)) {
          const fullPath = path.resolve(skillDir, relPath);
          if (!fullPath.startsWith(resolvedBase)) continue;
          const parent = path.dirname(fullPath);
          if (!fs.existsSync(parent)) {
            fs.mkdirSync(parent, { recursive: true });
          }
          fs.writeFileSync(fullPath, content, 'utf8');
        }
      }
    }
  }

  syncSkillHub(
    hubSkillsDir: string,
    _skills: CanonicalSkill[],
    _context: SkillHubSyncContext
  ): SkillHubSyncAdapterResult {
    const target = this.getSkillsPath();
    const redirected = redirectSkillsDirToHub(target, hubSkillsDir);
    return {
      redirectedPaths: redirected ? [target] : [],
    };
  }
}
