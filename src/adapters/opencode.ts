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

export class OpenCodeAdapter extends AgentAdapter {
  readonly id = 'opencode';
  readonly name = 'OpenCode';

  private getConfigDir(): string {
    const xdg = process.env.XDG_CONFIG_HOME;
    if (xdg) {
      return path.join(xdg, 'opencode');
    }
    return path.join(os.homedir(), '.config', 'opencode');
  }

  getConfigPath(): string {
    const dir = this.getConfigDir();
    const jsonc = path.join(dir, 'opencode.jsonc');
    if (fs.existsSync(jsonc)) return jsonc;
    return path.join(dir, 'opencode.json');
  }

  /**
   * OpenCode's `opencode.jsonc` may contain comments, which a plain JSON
   * round-trip would destroy. When the active config is `.jsonc`, write to the
   * sibling `opencode.json` instead and leave the commented file untouched.
   */
  private getWritableConfigPath(): string {
    const configPath = this.getConfigPath();
    if (configPath.endsWith('.jsonc')) {
      return path.join(path.dirname(configPath), 'opencode.json');
    }
    return configPath;
  }

  /** Prefer the file we write to, falling back to the detected config file. */
  private getReadConfigPath(): string {
    const writable = this.getWritableConfigPath();
    if (writable !== this.getConfigPath() && fs.existsSync(writable)) {
      return writable;
    }
    return this.getConfigPath();
  }

  getSkillsPath(): string {
    return path.join(this.getConfigDir(), 'skills');
  }

  isInstalled(): boolean {
    const configPath = this.getConfigPath();
    const dir = this.getConfigDir();
    return fs.existsSync(configPath) || fs.existsSync(dir);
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
    const configPath = this.getReadConfigPath();
    if (!fs.existsSync(configPath)) return {};

    const raw = fs.readFileSync(configPath, 'utf8');
    const config = parseJsonSafe<Record<string, any>>(raw, {});
    const mcpBlock = config.mcp || {};

    const result: Record<string, CanonicalMcpServer> = {};

    for (const [name, s] of Object.entries(mcpBlock)) {
      if (typeof s !== 'object' || s === null) continue;
      const srv = s as Record<string, any>;

      let command: string | undefined;
      let args: string[] | undefined;

      if (Array.isArray(srv.command) && srv.command.length > 0) {
        command = srv.command[0];
        args = srv.command.slice(1);
      } else if (typeof srv.command === 'string') {
        const parts = srv.command.split(/\s+/);
        command = parts[0];
        args = parts.slice(1);
      }

      const isRemote = srv.type === 'remote' || Boolean(srv.url);

      result[name] = {
        name,
        type: isRemote ? 'remote' : 'stdio',
        command,
        args,
        url: srv.url,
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
    const configPath = this.getWritableConfigPath();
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
      existingConfig = {
        $schema: 'https://opencode.ai/config.json',
      };
    }

    const mcpBlock: Record<string, any> = options.merge
      ? { ...(existingConfig.mcp || {}) }
      : {};

    for (const [name, s] of Object.entries(servers)) {
      if (s.type === 'remote' || (s.url && !s.command)) {
        mcpBlock[name] = {
          type: 'remote',
          url: s.url,
          ...(s.headers ? { headers: s.headers } : {}),
          enabled: s.enabled !== false,
        };
      } else {
        const cmdArray: string[] = [];
        if (s.command) cmdArray.push(s.command);
        if (s.args) cmdArray.push(...s.args);

        mcpBlock[name] = {
          type: 'local',
          command: cmdArray,
          ...(s.env && Object.keys(s.env).length > 0 ? { env: s.env } : {}),
          enabled: s.enabled !== false,
        };
      }
    }

    existingConfig.mcp = mcpBlock;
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
    context: SkillHubSyncContext
  ): SkillHubSyncAdapterResult {
    const skillsDir = this.getSkillsPath();
    const redirected = redirectSkillsDirToHub(skillsDir, hubSkillsDir);

    // Register `skills.paths` in opencode.json / opencode.jsonc idempotently.
    // When the active config is `.jsonc`, write to the sibling `.json` file so
    // user comments are never stripped.
    const configPath = this.getWritableConfigPath();
    const parentDir = path.dirname(configPath);
    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }

    let existingRaw = '';
    let existingConfig: Record<string, any> = {
      $schema: 'https://opencode.ai/config.json',
    };
    if (fs.existsSync(configPath)) {
      existingRaw = fs.readFileSync(configPath, 'utf8');
      try {
        existingConfig = readExistingJsonConfig(configPath) ?? existingConfig;
      } catch {
        // Malformed config: abort the write instead of destroying user settings.
        return { redirectedPaths: redirected ? [skillsDir] : [] };
      }
    }

    const currentSkillsBlock = existingConfig.skills;
    let existingPaths: string[] = [];
    if (Array.isArray(currentSkillsBlock)) {
      existingPaths = currentSkillsBlock.filter((p): p is string => typeof p === 'string');
    } else if (currentSkillsBlock && typeof currentSkillsBlock === 'object') {
      if (Array.isArray(currentSkillsBlock.paths)) {
        existingPaths = currentSkillsBlock.paths.filter((p: unknown): p is string => typeof p === 'string');
      }
    }

    if (!existingPaths.includes(hubSkillsDir)) {
      existingPaths = [hubSkillsDir, ...existingPaths];
    }

    const nextSkillsObj =
      currentSkillsBlock && typeof currentSkillsBlock === 'object' && !Array.isArray(currentSkillsBlock)
        ? { ...currentSkillsBlock, paths: existingPaths }
        : { paths: existingPaths };

    existingConfig.skills = nextSkillsObj;
    const nextRaw = stringifyJson(existingConfig);
    if (nextRaw !== existingRaw) {
      if (context.writeOptions?.backup && fs.existsSync(configPath)) {
        createBackup(configPath);
      }
      fs.writeFileSync(configPath, nextRaw, 'utf8');
    }

    return {
      redirectedPaths: redirected ? [skillsDir] : [],
    };
  }
}
