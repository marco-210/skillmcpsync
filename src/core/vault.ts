import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  CanonicalMcpServer,
  CanonicalSkill,
  CanonicalRule,
  VaultManifest,
  SharedMemoryData,
  BlackboardState,
  Permission,
} from './types.js';
import { parseJsonSafe, stringifyJson } from '../utils/json.js';
import { SecretManager } from './secrets.js';
import { GitManager } from './git.js';
import {
  ensureSkillFrontmatter,
  readSkillsFromParentDir,
  resolveSkillDirEntry,
} from './skill_hub.js';

export interface VaultData {
  manifest: VaultManifest;
  servers: Record<string, CanonicalMcpServer>;
  skills: CanonicalSkill[];
  rules: CanonicalRule[];
  memory?: SharedMemoryData;
  blackboard?: BlackboardState;
}

export class VaultManager {
  private vaultPath: string;

  constructor(vaultPath: string) {
    this.vaultPath = vaultPath;
  }

  getPath(): string {
    return this.vaultPath;
  }

  /**
   * Writes a file atomically by writing to a sibling temp file and renaming it
   * into place, so concurrent readers never observe a partially written file.
   */
  private writeFileAtomic(filePath: string, content: string): void {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const tmpPath = path.join(
      dir,
      `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random()
        .toString(36)
        .slice(2)}.tmp`
    );
    try {
      fs.writeFileSync(tmpPath, content, 'utf8');
      fs.renameSync(tmpPath, filePath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup failure
      }
      throw err;
    }
  }

  ensureStructure(): void {
    if (!fs.existsSync(this.vaultPath)) {
      fs.mkdirSync(this.vaultPath, { recursive: true });
    }

    const dirs = ['skills', 'rules', 'memory'];
    for (const d of dirs) {
      const full = path.join(this.vaultPath, d);
      if (!fs.existsSync(full)) {
        fs.mkdirSync(full, { recursive: true });
      }
    }

    // .gitignore in vault
    const gitignorePath = path.join(this.vaultPath, '.gitignore');
    if (!fs.existsSync(gitignorePath)) {
      const gitignoreContent = [
        '# Local secrets and caches',
        '.env',
        '*.local',
        '.DS_Store',
        'Thumbs.db',
        '*.bak',
        '',
      ].join('\n');
      fs.writeFileSync(gitignorePath, gitignoreContent, 'utf8');
    }

    // Default README
    const readmePath = path.join(this.vaultPath, 'README.md');
    if (!fs.existsSync(readmePath)) {
      const readmeContent = [
        '# Agent Synchronization Vault',
        '',
        'This repository is managed by `skillmcpsync`.',
        'It contains canonical MCP server configurations, skills, and agent rules.',
        '',
        '## Structure',
        '- `mcp-servers.json`: Canonical Model Context Protocol server definitions',
        '- `skills/`: Custom agent skills and workflows',
        '- `rules/`: Global coding standards and agent prompts',
        '- `env.template`: Required environment variable keys',
        '',
      ].join('\n');
      fs.writeFileSync(readmePath, readmeContent, 'utf8');
    }

    // Default manifest
    const manifestPath = path.join(this.vaultPath, 'manifest.json');
    if (!fs.existsSync(manifestPath)) {
      const manifest: VaultManifest = {
        version: '1.0.0',
        updatedAt: new Date().toISOString(),
        updatedBy: os.userInfo().username,
      };
      fs.writeFileSync(manifestPath, stringifyJson(manifest), 'utf8');
    }

    // Default mcp-servers.json
    const serversPath = path.join(this.vaultPath, 'mcp-servers.json');
    if (!fs.existsSync(serversPath)) {
      fs.writeFileSync(serversPath, stringifyJson({}), 'utf8');
    }

    // Default memory/shared-memory.json
    const memoryPath = path.join(this.vaultPath, 'memory', 'shared-memory.json');
    if (!fs.existsSync(memoryPath)) {
      const defaultMemory: SharedMemoryData = {
        version: '1.0.0',
        updatedAt: new Date().toISOString(),
        entries: {},
        history: [],
        conflicts: [],
      };
      fs.writeFileSync(memoryPath, stringifyJson(defaultMemory), 'utf8');
    }

        // Default memory/acl.json
    const aclPath = path.join(this.vaultPath, 'memory', 'acl.json');
    if (!fs.existsSync(aclPath)) {
      const defaultAcl: Record<string, Record<string, Permission>> = {
        researcher: { research: 'read_write', code: 'read', review: 'read', shared: 'read_write' },
        coder: { code: 'read_write', research: 'read', review: 'read', shared: 'read_write' },
        reviewer: { review: 'read_write', research: 'read', code: 'read', shared: 'read_write' },
        system: { '*': 'read_write' },
      };
      fs.writeFileSync(aclPath, stringifyJson(defaultAcl), 'utf8');
    }
  }

  readManifest(): VaultManifest {
    const p = path.join(this.vaultPath, 'manifest.json');
    if (!fs.existsSync(p)) {
      return {
        version: '1.0.0',
        updatedAt: new Date().toISOString(),
      };
    }
    const raw = fs.readFileSync(p, 'utf8');
    return parseJsonSafe<VaultManifest>(raw, {
      version: '1.0.0',
      updatedAt: new Date().toISOString(),
    });
  }

  writeManifest(manifest: VaultManifest): void {
    const p = path.join(this.vaultPath, 'manifest.json');
    this.writeFileAtomic(p, stringifyJson(manifest));
  }

  readMcpServers(): Record<string, CanonicalMcpServer> {
    const p = path.join(this.vaultPath, 'mcp-servers.json');
    if (!fs.existsSync(p)) return {};
    const raw = fs.readFileSync(p, 'utf8');
    return parseJsonSafe<Record<string, CanonicalMcpServer>>(raw, {});
  }

  writeMcpServers(servers: Record<string, CanonicalMcpServer>): void {
    const p = path.join(this.vaultPath, 'mcp-servers.json');
    this.writeFileAtomic(p, stringifyJson(servers));

    // Also mirror to mcps/ folder for clean user visibility
    const mcpsDir = path.join(this.vaultPath, 'mcps');
    if (!fs.existsSync(mcpsDir)) {
      try {
        fs.mkdirSync(mcpsDir, { recursive: true });
      } catch {
        // ignore
      }
    }
    try {
      this.writeFileAtomic(path.join(mcpsDir, 'mcp-servers.json'), stringifyJson(servers));
    } catch {
      // ignore
    }
  }

  readSkills(): CanonicalSkill[] {
    const skillsDir = path.join(this.vaultPath, 'skills');
    return readSkillsFromParentDir(skillsDir);
  }

  writeSkills(skills: CanonicalSkill[]): void {
    const skillsDir = path.join(this.vaultPath, 'skills');
    if (!fs.existsSync(skillsDir)) {
      fs.mkdirSync(skillsDir, { recursive: true });
    }
    const resolvedSkillsDir = path.resolve(skillsDir) + path.sep;

    for (const skill of skills) {
      if (!skill || typeof skill.name !== 'string') continue;

      // Reject path traversal / absolute / separator-bearing skill names.
      const skillName = skill.name;
      if (
        !skillName ||
        skillName === '.' ||
        skillName === '..' ||
        skillName.includes('/') ||
        skillName.includes('\\') ||
        skillName.includes('\0') ||
        path.isAbsolute(skillName)
      ) {
        continue;
      }

      const skillFolder = path.resolve(skillsDir, skillName);
      if (!skillFolder.startsWith(resolvedSkillsDir)) {
        continue;
      }

      const entryInfo = resolveSkillDirEntry(skillFolder);

      // Preserve valid plugin symlinks without mutating the external plugin target
      if (entryInfo.isDir && entryInfo.isSymlink) {
        continue;
      }
      if (entryInfo.isBrokenSymlink) {
        fs.unlinkSync(skillFolder);
      }

      if (!fs.existsSync(skillFolder)) {
        fs.mkdirSync(skillFolder, { recursive: true });
      }

      const skillMd = path.join(skillFolder, 'SKILL.md');
      const normalizedContent = ensureSkillFrontmatter(
        skillName,
        skill.content || '',
        skill.description
      );
      this.writeFileAtomic(skillMd, normalizedContent);

      if (skill.files) {
        const resolvedBase = path.resolve(skillFolder) + path.sep;
        for (const [relPath, content] of Object.entries(skill.files)) {
          if (typeof relPath !== 'string' || relPath.includes('\0') || path.isAbsolute(relPath)) {
            continue;
          }
          const fullPath = path.resolve(skillFolder, relPath);
          if (!fullPath.startsWith(resolvedBase)) continue;
          this.writeFileAtomic(fullPath, content);
        }
      }
    }
  }

  readRules(): CanonicalRule[] {
    const rulesDir = path.join(this.vaultPath, 'rules');
    if (!fs.existsSync(rulesDir)) return [];

    const entries = fs.readdirSync(rulesDir, { withFileTypes: true });
    const rules: CanonicalRule[] = [];

    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.md')) {
        const ruleName = entry.name.replace(/\.md$/, '');
        const content = fs.readFileSync(path.join(rulesDir, entry.name), 'utf8');
        rules.push({
          name: ruleName,
          content,
        });
      }
    }

    return rules;
  }

  writeRules(rules: CanonicalRule[]): void {
    const rulesDir = path.join(this.vaultPath, 'rules');
    if (!fs.existsSync(rulesDir)) {
      fs.mkdirSync(rulesDir, { recursive: true });
    }

    for (const rule of rules) {
      const filePath = path.join(rulesDir, `${rule.name}.md`);
      this.writeFileAtomic(filePath, rule.content);
    }
  }

  updateEnvTemplate(secretManager: SecretManager): string[] {
    const servers = this.readMcpServers();
    const placeholders = secretManager.findPlaceholders({ servers });

    const envTemplatePath = path.join(this.vaultPath, 'env.template');
    const lines = [
      '# Required environment variables for synced MCP servers',
      '# Copy this file to ~/.config/skillmcpsync/.env and populate your secrets.',
      '',
    ];

    for (const v of placeholders) {
      lines.push(`${v}=`);
    }

    this.writeFileAtomic(envTemplatePath, lines.join('\n') + '\n');
    return placeholders;
  }

  readSharedMemory(): SharedMemoryData {
    const p = path.join(this.vaultPath, 'memory', 'shared-memory.json');
    if (!fs.existsSync(p)) {
      return {
        version: '1.0.0',
        updatedAt: new Date().toISOString(),
        entries: {},
        history: [],
        conflicts: [],
      };
    }
    const raw = fs.readFileSync(p, 'utf8');
    return parseJsonSafe<SharedMemoryData>(raw, {
      version: '1.0.0',
      updatedAt: new Date().toISOString(),
      entries: {},
      history: [],
      conflicts: [],
    });
  }

  writeSharedMemory(data: SharedMemoryData): void {
    const memDir = path.join(this.vaultPath, 'memory');
    if (!fs.existsSync(memDir)) {
      fs.mkdirSync(memDir, { recursive: true });
    }
    const p = path.join(memDir, 'shared-memory.json');
    this.writeFileAtomic(p, stringifyJson(data));
  }

  readAccessControl(): Record<string, Record<string, Permission>> {
    const p = path.join(this.vaultPath, 'memory', 'acl.json');
    if (!fs.existsSync(p)) return {};
    const raw = fs.readFileSync(p, 'utf8');
    return parseJsonSafe<Record<string, Record<string, Permission>>>(raw, {});
  }

  writeAccessControl(acl: Record<string, Record<string, Permission>>): void {
    const memDir = path.join(this.vaultPath, 'memory');
    if (!fs.existsSync(memDir)) {
      fs.mkdirSync(memDir, { recursive: true });
    }
    const p = path.join(memDir, 'acl.json');
    this.writeFileAtomic(p, stringifyJson(acl));
  }

  readBlackboard(): BlackboardState {
    const p = path.join(this.vaultPath, 'memory', 'blackboard.json');
    if (!fs.existsSync(p)) {
      return {
        version: '1.0.0',
        updatedAt: new Date().toISOString(),
        namespaceSummaries: {},
      };
    }
    const raw = fs.readFileSync(p, 'utf8');
    return parseJsonSafe<BlackboardState>(raw, {
      version: '1.0.0',
      updatedAt: new Date().toISOString(),
      namespaceSummaries: {},
    });
  }

  writeBlackboard(state: BlackboardState): void {
    const memDir = path.join(this.vaultPath, 'memory');
    if (!fs.existsSync(memDir)) {
      fs.mkdirSync(memDir, { recursive: true });
    }
    const p = path.join(memDir, 'blackboard.json');
    this.writeFileAtomic(p, stringifyJson(state));
  }

  writeMemoryMarkdown(markdownContent: string, filename = 'MEMORY.md'): string {
    const targetPath = path.join(this.vaultPath, filename);
    this.writeFileAtomic(targetPath, markdownContent);
    return targetPath;
  }

  readMemoryMarkdown(filename = 'MEMORY.md'): string | null {
    const targetPath = path.join(this.vaultPath, filename);
    if (!fs.existsSync(targetPath)) return null;
    return fs.readFileSync(targetPath, 'utf8');
  }

  readAll(): VaultData {
    return {
      manifest: this.readManifest(),
      servers: this.readMcpServers(),
      skills: this.readSkills(),
      rules: this.readRules(),
      memory: this.readSharedMemory(),
      blackboard: this.readBlackboard(),
    };
  }
}
