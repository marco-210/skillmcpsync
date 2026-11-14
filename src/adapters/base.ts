import { CanonicalMcpServer, CanonicalSkill, CanonicalRule, AgentStatus } from '../core/types.js';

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
