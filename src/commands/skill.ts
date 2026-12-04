import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../core/config.js';
import { VaultManager } from '../core/vault.js';
import {
  SkillHub,
  ensureSkillFrontmatter,
  resolveSkillDirEntry,
} from '../core/skill_hub.js';
import { AdapterRegistry } from '../adapters/registry.js';
import { assertSafeSkillName } from '../adapters/base.js';
import { logger } from '../utils/logger.js';
import pc from 'picocolors';

/**
 * Rejects skill names that could escape the vault skills directory
 * (path separators, `..`, absolute paths, NUL bytes).
 */
function assertValidSkillNameOrExit(skillName: string): void {
  try {
    assertSafeSkillName(skillName);
  } catch (err: any) {
    logger.error(err.message);
    process.exit(1);
  }
}

export function skillListCommand(options: { vault?: string }): void {
  const config = loadConfig();
  const vaultPath = options.vault || config.vaultPath;
  const vault = new VaultManager(vaultPath);

  const skills = vault.readSkills();
  logger.header(`Skills in Vault (${skills.length})`);

  if (skills.length === 0) {
    logger.info('No skills defined in vault.');
    return;
  }

  for (const skill of skills) {
    const fileCount = skill.files ? Object.keys(skill.files).length : 0;
    const fileDesc = fileCount > 0 ? pc.dim(` (${fileCount} subfiles)`) : '';
    console.log(`• ${pc.bold(skill.name)}${fileDesc}`);
    if (skill.description) {
      console.log(`  ${pc.dim(skill.description)}`);
    }
  }
  logger.divider();
}

export function skillAddCommand(skillSourcePath: string, options: { vault?: string; name?: string }): void {
  const config = loadConfig();
  const vaultPath = options.vault || config.vaultPath;
  const vault = new VaultManager(vaultPath);

  const resolved = path.resolve(skillSourcePath);
  if (!fs.existsSync(resolved)) {
    logger.error(`Source path does not exist: ${resolved}`);
    process.exit(1);
  }

  const stat = fs.statSync(resolved);
  const hubSkillsDir = path.join(vaultPath, 'skills');
  if (!fs.existsSync(hubSkillsDir)) {
    fs.mkdirSync(hubSkillsDir, { recursive: true });
  }

  if (stat.isDirectory()) {
    const finalName = options.name || path.basename(resolved);
    assertValidSkillNameOrExit(finalName);
    const destSkillDir = path.join(hubSkillsDir, finalName);
    const destInfo = resolveSkillDirEntry(destSkillDir);
    if (destInfo.isSymlink || destInfo.isBrokenSymlink) {
      fs.unlinkSync(destSkillDir);
    }
    if (path.resolve(resolved) !== path.resolve(destSkillDir)) {
      fs.cpSync(resolved, destSkillDir, { recursive: true, dereference: true, force: true });
    }

    const skillMdPath = path.join(destSkillDir, 'SKILL.md');
    let rawContent = '';
    if (fs.existsSync(skillMdPath)) {
      rawContent = fs.readFileSync(skillMdPath, 'utf8');
    } else {
      const md = fs.readdirSync(destSkillDir).find((f: string) => f.endsWith('.md'));
      if (md) {
        rawContent = fs.readFileSync(path.join(destSkillDir, md), 'utf8');
      }
    }
    fs.writeFileSync(skillMdPath, ensureSkillFrontmatter(finalName, rawContent), 'utf8');

    const hub = new SkillHub(vaultPath, AdapterRegistry.getInstalled());
    hub.reconcile({ backup: config.autoBackup });
    logger.success(`Skill '${pc.bold(finalName)}' imported into canonical hub and linked to agents.`);
  } else {
    // Single markdown file
    const finalName = options.name || path.basename(resolved, path.extname(resolved));
    assertValidSkillNameOrExit(finalName);
    const content = fs.readFileSync(resolved, 'utf8');
    const destSkillDir = path.join(hubSkillsDir, finalName);
    const destInfo = resolveSkillDirEntry(destSkillDir);
    if (destInfo.isSymlink || destInfo.isBrokenSymlink) {
      fs.unlinkSync(destSkillDir);
    }
    fs.mkdirSync(destSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(destSkillDir, 'SKILL.md'),
      ensureSkillFrontmatter(finalName, content),
      'utf8'
    );

    const hub = new SkillHub(vaultPath, AdapterRegistry.getInstalled());
    hub.reconcile({ backup: config.autoBackup });
    logger.success(`Skill '${pc.bold(finalName)}' imported into canonical hub and linked to agents.`);
  }
}

export function skillRemoveCommand(skillName: string, options: { vault?: string }): void {
  assertValidSkillNameOrExit(skillName);
  const config = loadConfig();
  const vaultPath = options.vault || config.vaultPath;
  const vaultDir = path.join(vaultPath, 'skills', skillName);
  const info = resolveSkillDirEntry(vaultDir);

  if (!info.exists && !info.isBrokenSymlink) {
    logger.warn(`Skill '${skillName}' not found in vault.`);
    return;
  }

  if (info.isSymlink || info.isBrokenSymlink) {
    fs.unlinkSync(vaultDir);
  } else {
    fs.rmSync(vaultDir, { recursive: true, force: true });
  }

  const hub = new SkillHub(vaultPath, AdapterRegistry.getInstalled());
  hub.reconcile({ backup: config.autoBackup });
  logger.success(`Removed skill '${pc.bold(skillName)}' from canonical hub.`);
}
