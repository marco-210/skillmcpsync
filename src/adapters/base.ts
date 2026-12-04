import fs from 'node:fs';
import path from 'node:path';
import { CanonicalMcpServer, CanonicalSkill, CanonicalRule, AgentStatus } from '../core/types.js';
import { parseJsonSafe } from '../utils/json.js';

export interface WriteOptions {
  backup?: boolean;
  merge?: boolean; // if true, merges with existing instead of replacing
}

export interface SkillHubSyncContext {
  allPluginSkills: Set<string>;
  antigravityPluginSkills: Set<string>;
  writeOptions?: WriteOptions;
}

export interface SkillHubSyncAdapterResult {
  redirectedPaths?: string[];
}

/**
 * Reads an existing JSON/JSONC config file.
 *
 * Returns `null` when the file does not exist (callers may then create a fresh
 * config). Throws when the file exists but cannot be parsed, so callers never
 * silently overwrite a malformed config with a partial object (which would
 * destroy the user's other settings).
 */
export function readExistingJsonConfig(configPath: string): Record<string, any> | null {
  if (!fs.existsSync(configPath)) return null;
  const raw = fs.readFileSync(configPath, 'utf8');
  let parsed: unknown;
  try {
    parsed = parseJsonSafe<unknown>(raw);
  } catch (err: any) {
    throw new Error(
      `Refusing to overwrite malformed config file ${configPath}: ${err.message}`
    );
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(
      `Refusing to overwrite config file ${configPath}: expected a JSON object at the top level`
    );
  }
  return parsed as Record<string, any>;
}

/**
 * Validates a skill name used as a single path segment.
 * Rejects empty names, `.`/`..`, path separators, NUL bytes and absolute paths.
 */
export function assertSafeSkillName(name: string): void {
  if (
    typeof name !== 'string' ||
    name.length === 0 ||
    name === '.' ||
    name === '..' ||
    name.includes('/') ||
    name.includes('\\') ||
    name.includes('\0') ||
    path.isAbsolute(name)
  ) {
    throw new Error(`Invalid skill name: ${JSON.stringify(name)}`);
  }
}

/**
 * Resolves `<skillsDir>/<skillName>` after validating the name and asserting
 * that the resolved path stays directly under `skillsDir`.
 */
export function resolveSkillDirSafe(skillsDir: string, skillName: string): string {
  assertSafeSkillName(skillName);
  const base = path.resolve(skillsDir);
  const resolved = path.resolve(base, skillName);
  if (resolved === base || !resolved.startsWith(base + path.sep)) {
    throw new Error(
      `Refusing to write skill outside of ${skillsDir}: ${JSON.stringify(skillName)}`
    );
  }
  return resolved;
}

export abstract class AgentAdapter {
  abstract readonly id: string;
  abstract readonly name: string;

  abstract isInstalled(): boolean;
  abstract getConfigPath(): string;
  abstract getStatus(): AgentStatus;

  abstract readMcpServers(): Record<string, CanonicalMcpServer>;
  abstract writeMcpServers(
    servers: Record<string, CanonicalMcpServer>,
    options?: WriteOptions
  ): void;

  getSkillsPath?(): string;
  getLegacySkillPaths?(): string[];
  getPluginSkillsDirs?(): string[];

  readSkills?(): CanonicalSkill[];
  writeSkills?(skills: CanonicalSkill[], options?: WriteOptions): void;
  syncSkillHub?(
    hubSkillsDir: string,
    skills: CanonicalSkill[],
    context: SkillHubSyncContext
  ): SkillHubSyncAdapterResult | void;

  readRules?(): CanonicalRule[];
  writeRules?(rules: CanonicalRule[], options?: WriteOptions): void;
}
