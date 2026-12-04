import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { AgentAdapter, SkillHubSyncAdapterResult, SkillHubSyncContext, WriteOptions, readExistingJsonConfig, resolveSkillDirSafe } from './base.js';
import { CanonicalMcpServer, CanonicalSkill, AgentStatus } from '../core/types.js';
import { parseJsonSafe, stringifyJson } from '../utils/json.js';
import { createBackup } from '../utils/backup.js';
import {
  ensureSkillFrontmatter,
  readSkillDirectory,
  redirectSkillsDirToHub,
  resolveSkillDirEntry,
} from '../core/skill_hub.js';

/**
 * Adapter for Antigravity (Google / Gemini coding agent).
 * Manages MCP servers via ~/.gemini/config/mcp_config.json
 * and skills via ~/.gemini/antigravity/skills/ and ~/.agents/skills/.
 */
export class AntigravityAdapter extends AgentAdapter {
  readonly id = 'antigravity';
  readonly name = 'Antigravity (Gemini)';

  private getGeminiDir(): string {
    return path.join(os.homedir(), '.gemini');
  }

  getConfigPath(): string {
    return path.join(this.getGeminiDir(), 'config', 'mcp_config.json');
  }

  getSkillsPath(): string {
    return path.join(this.getGeminiDir(), 'antigravity', 'skills');
  }

  getSharedSkillsPath(): string {
    return path.join(os.homedir(), '.agents', 'skills');
  }

  getSkillsManifestPath(): string {
    return path.join(this.getGeminiDir(), 'config', 'skills.json');
  }

  getLegacySkillPaths(): string[] {
    return [
      this.getSkillsPath(),
      this.getSharedSkillsPath(),
      path.join(this.getGeminiDir(), 'skills'),
    ];
  }

  getPluginSkillsDirs(): string[] {
    const pluginsRoot = path.join(this.getGeminiDir(), 'config', 'plugins');
    const rootInfo = resolveSkillDirEntry(pluginsRoot);
    if (!rootInfo.isDir || !rootInfo.realPath) return [];

    const dirs: string[] = [];
    try {
      for (const entry of fs.readdirSync(rootInfo.realPath)) {
        if (entry.startsWith('.')) continue;
        const candidate = path.join(rootInfo.realPath, entry, 'skills');
        if (resolveSkillDirEntry(candidate).isDir) {
          dirs.push(candidate);
        }
      }
    } catch {
      // ignore
    }
    return dirs;
  }

  isInstalled(): boolean {
    const geminiDir = this.getGeminiDir();
    const configPath = this.getConfigPath();
    const skillsPath = this.getSkillsPath();
    return fs.existsSync(geminiDir) || fs.existsSync(configPath) || fs.existsSync(skillsPath);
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
        const skills = this.readSkills();
        skillCount = skills.length;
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
    const result: Record<string, CanonicalMcpServer> = {};

    if (fs.existsSync(configPath)) {
      try {
        const raw = fs.readFileSync(configPath, 'utf8');
        const config = parseJsonSafe<Record<string, any>>(raw, {});
        const mcpServers = config.mcpServers || {};

        for (const [name, s] of Object.entries(mcpServers)) {
          if (typeof s !== 'object' || s === null) continue;
          const srv = s as Record<string, any>;

          result[name] = {
            name,
            type: srv.url ? 'remote' : 'stdio',
            command: srv.command,
            args: Array.isArray(srv.args) ? srv.args : [],
            url: srv.url,
            env: srv.env,
            headers: srv.headers,
            enabled: srv.enabled !== false,
          };
        }
      } catch {
        // ignore
      }
    }

    // Also check ~/.gemini/antigravity/mcp/ directories
    const mcpDir = path.join(this.getGeminiDir(), 'antigravity', 'mcp');
    if (fs.existsSync(mcpDir)) {
      try {
        const entries = fs.readdirSync(mcpDir, { withFileTypes: true });
        for (const e of entries) {
          if (e.isDirectory() && !result[e.name]) {
            result[e.name] = {
              name: e.name,
              type: 'stdio',
              command: 'npx',
              args: ['-y', `${e.name}-mcp`],
              enabled: true,
              description: `MCP Server discovered in ${path.join(mcpDir, e.name)}`,
            };
          }
        }
      } catch {
        // ignore
      }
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

  readSkills(): CanonicalSkill[] {
    const skills: CanonicalSkill[] = [];
    const seen = new Set<string>();

    const scanDir = (dir: string, excludedPatterns: string[] = []) => {
      const dirInfo = resolveSkillDirEntry(dir);
      if (!dirInfo.isDir) return;
      let entries: string[];
      try {
        entries = fs.readdirSync(dir);
      } catch {
        return;
      }
      for (const name of entries.sort()) {
        if (name.startsWith('.') || seen.has(name)) continue;
        if (excludedPatterns.some((pat) => pat === name || new RegExp(`^${pat}$`).test(name))) {
          continue;
        }
        const parsed = readSkillDirectory(path.join(dir, name), name);
        if (parsed) {
          seen.add(name);
          skills.push(parsed);
        }
      }
    };

    // 1. Official ~/.gemini/config/skills.json entries
    const manifestPath = this.getSkillsManifestPath();
    if (fs.existsSync(manifestPath)) {
      try {
        const raw = fs.readFileSync(manifestPath, 'utf8');
        const manifest = parseJsonSafe<{
          entries?: Array<{ path?: string; exclude?: string[] }>;
        }>(raw, {});
        for (const entry of manifest.entries || []) {
          if (!entry?.path) continue;
          const resolvedPath = entry.path.startsWith('~/')
            ? path.join(os.homedir(), entry.path.slice(2))
            : entry.path;
          scanDir(resolvedPath, Array.isArray(entry.exclude) ? entry.exclude : []);
        }
      } catch {
        // ignore
      }
    }

    // 2. Active Antigravity plugins (~/.gemini/config/plugins/*/skills)
    for (const pluginSkillsDir of this.getPluginSkillsDirs()) {
      scanDir(pluginSkillsDir);
    }

    // 3. Direct & legacy skill directories
    const checkDirs = [
      path.join(this.getGeminiDir(), 'config', 'skills'),
      ...this.getLegacySkillPaths(),
    ];
    for (const dir of checkDirs) {
      scanDir(dir);
    }

    return skills;
  }

  writeSkills(skills: CanonicalSkill[], options: WriteOptions = {}): void {
    const targets = [this.getSkillsPath(), this.getSharedSkillsPath()];

    for (const targetDir of targets) {
      const parentInfo = resolveSkillDirEntry(targetDir);
      if (parentInfo.isBrokenSymlink) {
        fs.unlinkSync(targetDir);
      }
      if (!fs.existsSync(targetDir)) {
        try {
          fs.mkdirSync(targetDir, { recursive: true });
        } catch {
          continue;
        }
      }

      for (const skill of skills) {
        const skillDir = resolveSkillDirSafe(targetDir, skill.name);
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
          ensureSkillFrontmatter(skill.name, skill.content || `# ${skill.name}\n`, skill.description),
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
  }

  syncSkillHub(
    hubSkillsDir: string,
    _skills: CanonicalSkill[],
    context: SkillHubSyncContext
  ): SkillHubSyncAdapterResult {
    const redirectedPaths: string[] = [];

    // 1. Register `hubSkillsDir` in ~/.gemini/config/skills.json with plugin collision exclusions
    const manifestPath = this.getSkillsManifestPath();
    const manifestParent = path.dirname(manifestPath);
    if (!fs.existsSync(manifestParent)) {
      fs.mkdirSync(manifestParent, { recursive: true });
    }

    let existingRaw = '';
    let manifestObj: Record<string, any> = {};
    let manifestWritable = true;
    if (fs.existsSync(manifestPath)) {
      existingRaw = fs.readFileSync(manifestPath, 'utf8');
      try {
        manifestObj = readExistingJsonConfig(manifestPath) ?? {};
      } catch {
        // Malformed manifest: abort the write instead of destroying user settings.
        manifestWritable = false;
      }
    }

    if (manifestWritable) {
      const excludes = Array.from(context.antigravityPluginSkills).sort();
      const hubEntry: Record<string, any> = {
        path: hubSkillsDir,
        ...(excludes.length > 0 ? { exclude: excludes } : {}),
      };

      const existingEntries = Array.isArray(manifestObj.entries) ? manifestObj.entries : [];
      const filteredEntries = existingEntries.filter((e: any) => {
        // Preserve entries we do not understand (non-objects / non-string paths)
        // instead of silently dropping them.
        if (!e || typeof e !== 'object' || typeof e.path !== 'string') return true;
        const resolved = e.path.startsWith('~/')
          ? path.join(os.homedir(), e.path.slice(2))
          : e.path;
        return path.resolve(resolved) !== path.resolve(hubSkillsDir);
      });

      manifestObj.entries = [hubEntry, ...filteredEntries];
      const nextRaw = stringifyJson(manifestObj);
      if (nextRaw !== existingRaw) {
        if (context.writeOptions?.backup && fs.existsSync(manifestPath)) {
          createBackup(manifestPath);
        }
        fs.writeFileSync(manifestPath, nextRaw, 'utf8');
      }
    }

    // 2. Redirect legacy/shared skill folders directly to `hubSkillsDir`
    for (const legacyDir of this.getLegacySkillPaths()) {
      if (redirectSkillsDirToHub(legacyDir, hubSkillsDir)) {
        redirectedPaths.push(legacyDir);
      }
    }

    return { redirectedPaths };
  }
}
