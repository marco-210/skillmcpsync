import fs from 'node:fs';
import path from 'node:path';
import { CanonicalSkill } from './types.js';
import { AgentAdapter, WriteOptions } from '../adapters/base.js';

export interface ResolvedDirEntry {
  exists: boolean;
  isDir: boolean;
  isSymlink: boolean;
  isBrokenSymlink: boolean;
  realPath?: string;
}

export interface SkillHubReconcileOptions extends WriteOptions {
  dryRun?: boolean;
}

export interface SkillHubReconcileResult {
  hubSkillsDir: string;
  skills: CanonicalSkill[];
  pluginSkillNames: string[];
  antigravityPluginSkillNames: string[];
  redirectedPaths: string[];
  bridgedAgents: string[];
}

const IGNORED_NAMES = new Set(['.DS_Store', 'Thumbs.db', '.git', 'node_modules', '.trash']);

/**
 * Inspects a filesystem path safely without throwing on broken symlinks.
 * Unlike Dirent.isDirectory(), this resolves valid directory symlinks while
 * explicitly flagging broken symlinks.
 */
export function resolveSkillDirEntry(entryPath: string): ResolvedDirEntry {
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(entryPath);
  } catch {
    return {
      exists: false,
      isDir: false,
      isSymlink: false,
      isBrokenSymlink: false,
    };
  }

  if (lstat.isSymbolicLink()) {
    try {
      const stat = fs.statSync(entryPath);
      if (stat.isDirectory()) {
        return {
          exists: true,
          isDir: true,
          isSymlink: true,
          isBrokenSymlink: false,
          realPath: fs.realpathSync(entryPath),
        };
      }
      return {
        exists: true,
        isDir: false,
        isSymlink: true,
        isBrokenSymlink: false,
      };
    } catch {
      return {
        exists: false,
        isDir: false,
        isSymlink: true,
        isBrokenSymlink: true,
      };
    }
  }

  if (lstat.isDirectory()) {
    let realPath = path.resolve(entryPath);
    try {
      realPath = fs.realpathSync(entryPath);
    } catch {
      // fallback to resolved path
    }
    return {
      exists: true,
      isDir: true,
      isSymlink: false,
      isBrokenSymlink: false,
      realPath,
    };
  }

  return {
    exists: true,
    isDir: false,
    isSymlink: false,
    isBrokenSymlink: false,
  };
}

/**
 * Reads a file as UTF-8 only if it does not contain binary null bytes.
 */
export function readTextFileSafe(fullPath: string): string | undefined {
  try {
    const buf = fs.readFileSync(fullPath);
    const probeLen = Math.min(buf.length, 8192);
    for (let i = 0; i < probeLen; i++) {
      if (buf[i] === 0) {
        return undefined;
      }
    }
    return buf.toString('utf8');
  } catch {
    return undefined;
  }
}

function unquoteYamlScalar(val: string): string {
  const trimmed = val.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    const inner = trimmed.slice(1, -1);
    return trimmed.startsWith('"') ? inner.replace(/\\"/g, '"').replace(/\\\\/g, '\\') : inner;
  }
  return trimmed;
}

function extractFrontmatterDescription(fmLines: string[]): string | undefined {
  for (let i = 0; i < fmLines.length; i++) {
    const match = fmLines[i].match(/^description\s*:\s*(.*)$/);
    if (!match) continue;

    const inline = match[1].trim();
    const isBlockIndicator = inline === '>-' || inline === '>' || inline === '|-' || inline === '|';
    const isQuoted =
      (inline.startsWith('"') && inline.endsWith('"') && inline.length >= 2) ||
      (inline.startsWith("'") && inline.endsWith("'") && inline.length >= 2);

    if (isQuoted) {
      const unquoted = unquoteYamlScalar(inline).trim();
      return unquoted || undefined;
    }

    const parts: string[] = [];
    if (!isBlockIndicator && inline.length > 0) {
      parts.push(inline);
    }

    for (let j = i + 1; j < fmLines.length; j++) {
      const cont = fmLines[j];
      if (/^\s+\S/.test(cont)) {
        parts.push(cont.trim());
      } else if (/^\s*$/.test(cont) && isBlockIndicator) {
        continue;
      } else {
        break;
      }
    }

    const joined = parts.join(' ').replace(/\s+/g, ' ').trim();
    return joined || undefined;
  }
  return undefined;
}

/**
 * Extracts a clean, single-line human-readable description from SKILL.md content.
 */
export function extractSkillDescription(rawContent: string): string | undefined {
  if (!rawContent || !rawContent.trim()) return undefined;

  const fmMatch = rawContent.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  let body = rawContent;

  if (fmMatch) {
    const fmLines = fmMatch[1].split(/\r?\n/);
    const fmDesc = extractFrontmatterDescription(fmLines);
    if (fmDesc) return fmDesc;
    body = rawContent.slice(fmMatch[0].length);
  }

  let firstHeading: string | undefined;
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('```') || line.startsWith('<!--')) continue;
    if (line.startsWith('#')) {
      if (!firstHeading) {
        firstHeading = line.replace(/^#+\s*/, '').trim();
      }
      continue;
    }
    const clean = line.replace(/^[-*>]\s*/, '').trim();
    if (clean) {
      return clean.length > 220 ? `${clean.slice(0, 217)}...` : clean;
    }
  }

  return firstHeading;
}

/**
 * Idempotently guarantees that SKILL.md contains valid YAML frontmatter with
 * `name` matching `skillName` and a non-empty `description` (required by
 * Antigravity and OpenCode skill loaders), while preserving all custom YAML fields.
 */
export function ensureSkillFrontmatter(
  skillName: string,
  rawContent: string,
  fallbackDescription?: string
): string {
  const derivedDesc = (
    fallbackDescription ||
    extractSkillDescription(rawContent) ||
    `Skill instructions and workflow for ${skillName}.`
  )
    .replace(/\s+/g, ' ')
    .trim();

  const fmMatch = rawContent.match(/^---\r?\n([\s\S]*?)\r?\n---(\r?\n[\s\S]*|$)/);
  if (fmMatch) {
    const fmLines = fmMatch[1].split(/\r?\n/);
    const rest = fmMatch[2];
    let changed = false;

    // 1. Check `name:`
    const nameIdx = fmLines.findIndex((l) => /^name\s*:/.test(l));
    if (nameIdx === -1) {
      fmLines.unshift(`name: ${skillName}`);
      changed = true;
    } else {
      const rawVal = fmLines[nameIdx].replace(/^name\s*:\s*/, '');
      if (unquoteYamlScalar(rawVal) !== skillName) {
        fmLines[nameIdx] = `name: ${skillName}`;
        changed = true;
      }
    }

    // 2. Check `description:`
    const existingDesc = extractFrontmatterDescription(fmLines);
    if (!existingDesc) {
      const emptyDescIdx = fmLines.findIndex((l) => /^description\s*:/.test(l));
      const encodedDesc = JSON.stringify(derivedDesc);
      if (emptyDescIdx !== -1) {
        fmLines[emptyDescIdx] = `description: ${encodedDesc}`;
      } else {
        const currentNameIdx = fmLines.findIndex((l) => /^name\s*:/.test(l));
        fmLines.splice(currentNameIdx + 1, 0, `description: ${encodedDesc}`);
      }
      changed = true;
    }

    if (!changed) {
      return rawContent;
    }

    const normalizedRest = rest ? (rest.startsWith('\n') || rest.startsWith('\r\n') ? rest : `\n${rest}`) : '\n';
    return `---\n${fmLines.join('\n')}\n---${normalizedRest}`;
  }

  const trimmedBody = rawContent.trim()
    ? rawContent.replace(/^\r?\n+/, '')
    : `# ${skillName}\n`;
  const finalBody = trimmedBody.endsWith('\n') ? trimmedBody : `${trimmedBody}\n`;

  return [
    '---',
    `name: ${skillName}`,
    `description: ${JSON.stringify(derivedDesc)}`,
    '---',
    '',
    finalBody,
  ].join('\n');
}

/**
 * Reads a single skill folder (supporting both real directories and valid symlinks).
 * Returns null if the entry is not a directory, is a broken symlink, or is unreadable.
 */
export function readSkillDirectory(skillDirPath: string, skillNameOverride?: string): CanonicalSkill | null {
  const info = resolveSkillDirEntry(skillDirPath);
  if (!info.isDir || !info.realPath) return null;

  const skillName = skillNameOverride || path.basename(skillDirPath);
  const skillMdPath = path.join(info.realPath, 'SKILL.md');
  let content = '';
  let primaryMdRel = 'SKILL.md';

  if (fs.existsSync(skillMdPath)) {
    try {
      content = fs.readFileSync(skillMdPath, 'utf8');
    } catch {
      // Unreadable (e.g. EACCES) skill: skip it instead of crashing status/export/apply
      return null;
    }
  } else {
    try {
      const sub = fs.readdirSync(info.realPath);
      const md = sub.find((f) => f.endsWith('.md'));
      if (md) {
        primaryMdRel = md;
        content = fs.readFileSync(path.join(info.realPath, md), 'utf8');
      }
    } catch {
      return null;
    }
  }

  const files: Record<string, string> = {};
  // Track visited realpaths so symlink cycles cannot recurse forever (ELOOP).
  const visitedDirs = new Set<string>([info.realPath]);
  const collectFiles = (curDir: string, relPrefix = '') => {
    let items: fs.Dirent[];
    try {
      items = fs.readdirSync(curDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      if (IGNORED_NAMES.has(item.name)) continue;
      const relPath = relPrefix ? `${relPrefix}/${item.name}` : item.name;
      const fullPath = path.join(curDir, item.name);
      const childInfo = resolveSkillDirEntry(fullPath);
      if (childInfo.isDir) {
        const childReal = childInfo.realPath;
        if (!childReal || visitedDirs.has(childReal)) continue;
        visitedDirs.add(childReal);
        collectFiles(fullPath, relPath);
      } else if (childInfo.exists && !childInfo.isBrokenSymlink && relPath !== 'SKILL.md' && relPath !== primaryMdRel) {
        const text = readTextFileSafe(fullPath);
        if (text !== undefined) {
          files[relPath] = text;
        }
      }
    }
  };
  collectFiles(info.realPath);

  const description = extractSkillDescription(content);

  return {
    name: skillName,
    ...(description ? { description } : {}),
    content,
    files: Object.keys(files).length > 0 ? files : undefined,
  };
}

/**
 * Reads all valid skill folders inside a parent `skills/` directory.
 */
export function readSkillsFromParentDir(skillsParentDir: string): CanonicalSkill[] {
  const parentInfo = resolveSkillDirEntry(skillsParentDir);
  if (!parentInfo.isDir) return [];

  let entries: string[];
  try {
    entries = fs.readdirSync(skillsParentDir);
  } catch {
    return [];
  }

  const skills: CanonicalSkill[] = [];
  for (const name of entries.sort()) {
    if (name.startsWith('.') || IGNORED_NAMES.has(name)) continue;
    try {
      const skill = readSkillDirectory(path.join(skillsParentDir, name), name);
      if (skill) {
        skills.push(skill);
      }
    } catch {
      // Skip unreadable skills (EACCES, ELOOP, ...) instead of failing the whole scan
    }
  }
  return skills;
}

/**
 * Copies every entry from `sourceDir` into `hubDir` without overwriting existing
 * hub content. Returns false if any entry could not be harvested.
 */
function harvestDirIntoHub(sourceDir: string, hubDir: string): boolean {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(sourceDir, { withFileTypes: true });
  } catch {
    return false;
  }

  let ok = true;
  for (const entry of entries) {
    if (IGNORED_NAMES.has(entry.name)) continue;
    const srcPath = path.join(sourceDir, entry.name);
    const destPath = path.join(hubDir, entry.name);
    try {
      const info = resolveSkillDirEntry(srcPath);
      if (info.isDir) {
        if (!fs.existsSync(destPath)) {
          fs.cpSync(srcPath, destPath, { recursive: true, dereference: true });
        } else {
          // Merge missing files into the existing hub skill without overwriting it
          fs.cpSync(srcPath, destPath, {
            recursive: true,
            dereference: true,
            force: false,
            errorOnExist: false,
          });
        }
      } else if (info.exists && !info.isBrokenSymlink) {
        if (!fs.existsSync(destPath)) {
          fs.copyFileSync(srcPath, destPath);
        }
      }
    } catch {
      ok = false;
    }
  }
  return ok;
}

/**
 * Redirects `targetSkillsDir` to `hubSkillsDir` using an OS directory symlink.
 * Idempotent: no-ops if `targetSkillsDir` already resolves to `hubSkillsDir`.
 * Any real directory is harvested into the hub first; deletion is refused when
 * harvesting fails so empty/script-only skills can never be lost.
 */
export function redirectSkillsDirToHub(targetSkillsDir: string, hubSkillsDir: string): boolean {
  if (!fs.existsSync(hubSkillsDir)) {
    fs.mkdirSync(hubSkillsDir, { recursive: true });
  }
  const hubReal = fs.realpathSync(hubSkillsDir);
  const targetInfo = resolveSkillDirEntry(targetSkillsDir);

  if (targetInfo.isDir && targetInfo.realPath === hubReal) {
    return false;
  }

  const parentDir = path.dirname(targetSkillsDir);
  if (!fs.existsSync(parentDir)) {
    fs.mkdirSync(parentDir, { recursive: true });
  }

  if (targetInfo.isSymlink || targetInfo.isBrokenSymlink) {
    fs.unlinkSync(targetSkillsDir);
  } else if (targetInfo.exists) {
    // Harvest all directories (including empty/script-only skills) before deleting.
    if (!harvestDirIntoHub(targetSkillsDir, hubReal)) {
      // Refuse to delete a non-empty directory that was not fully harvested.
      return false;
    }
    fs.rmSync(targetSkillsDir, { recursive: true, force: true });
  }

  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(hubSkillsDir, targetSkillsDir, linkType);
  return true;
}

function findPrimaryMarkdownContent(realSkillDir: string): string {
  const skillMd = path.join(realSkillDir, 'SKILL.md');
  if (fs.existsSync(skillMd)) {
    try {
      return fs.readFileSync(skillMd, 'utf8');
    } catch {
      return '';
    }
  }
  try {
    const md = fs.readdirSync(realSkillDir).find((f) => f.endsWith('.md'));
    if (md) {
      return fs.readFileSync(path.join(realSkillDir, md), 'utf8');
    }
  } catch {
    // ignore
  }
  return '';
}

/**
 * SkillHub manages `<vaultPath>/skills` as a single canonical physical hub,
 * harvesting standalone skills, linking plugin skills, normalizing frontmatter,
 * and pointing all installed coding agents directly to the hub.
 */
export class SkillHub {
  private vaultPath: string;
  private hubSkillsDir: string;
  private adapters: AgentAdapter[];

  constructor(vaultPath: string, adapters: AgentAdapter[]) {
    this.vaultPath = vaultPath;
    this.hubSkillsDir = path.join(vaultPath, 'skills');
    this.adapters = adapters;
  }

  getHubSkillsDir(): string {
    return this.hubSkillsDir;
  }

  /**
   * Removes broken symlinks inside `<vaultPath>/skills` (e.g. from uninstalled plugins).
   */
  pruneBrokenHubLinks(): void {
    if (!fs.existsSync(this.hubSkillsDir)) return;
    let entries: string[];
    try {
      entries = fs.readdirSync(this.hubSkillsDir);
    } catch {
      return;
    }

    for (const name of entries) {
      if (name === '.DS_Store' || name === 'Thumbs.db') continue;
      const fullPath = path.join(this.hubSkillsDir, name);
      const info = resolveSkillDirEntry(fullPath);
      if (info.isBrokenSymlink) {
        try {
          fs.unlinkSync(fullPath);
        } catch {
          // ignore
        }
      }
    }
  }

  /**
   * Harvests standalone skill folders from `sourceDir` into `hubSkillsDir`,
   * preserving binary assets & executable permissions while healing 0-byte SKILL.md files.
   */
  harvestStandaloneDir(sourceDir: string): void {
    if (!fs.existsSync(this.hubSkillsDir)) {
      fs.mkdirSync(this.hubSkillsDir, { recursive: true });
    }
    const hubReal = fs.realpathSync(this.hubSkillsDir);
    const srcInfo = resolveSkillDirEntry(sourceDir);
    if (!srcInfo.isDir || !srcInfo.realPath || srcInfo.realPath === hubReal) {
      return;
    }

    let entries: string[];
    try {
      entries = fs.readdirSync(sourceDir);
    } catch {
      return;
    }

    for (const name of entries) {
      if (name.startsWith('.') || IGNORED_NAMES.has(name)) continue;
      const srcSkillPath = path.join(sourceDir, name);
      const itemInfo = resolveSkillDirEntry(srcSkillPath);

      // Never harvest broken symlinks or non-directories
      if (!itemInfo.isDir || !itemInfo.realPath) continue;

      const srcMd = findPrimaryMarkdownContent(itemInfo.realPath);
      if (!srcMd.trim()) continue;

      const destSkillPath = path.join(this.hubSkillsDir, name);
      const destInfo = resolveSkillDirEntry(destSkillPath);

      if (destInfo.isBrokenSymlink) {
        fs.unlinkSync(destSkillPath);
      }

      if (!destInfo.exists || destInfo.isBrokenSymlink) {
        fs.cpSync(itemInfo.realPath, destSkillPath, {
          recursive: true,
          dereference: true,
        });
        const destSkillMd = path.join(destSkillPath, 'SKILL.md');
        if (!fs.existsSync(destSkillMd)) {
          fs.writeFileSync(destSkillMd, srcMd, 'utf8');
        }
      } else if (destInfo.isDir && !destInfo.isSymlink && destInfo.realPath !== itemInfo.realPath) {
        const destMd = findPrimaryMarkdownContent(destSkillPath);
        if (!destMd.trim()) {
          // Heal corrupted 0-byte SKILL.md in hub from intact standalone copy!
          fs.cpSync(itemInfo.realPath, destSkillPath, {
            recursive: true,
            dereference: true,
            force: true,
          });
          const destSkillMd = path.join(destSkillPath, 'SKILL.md');
          if (!fs.existsSync(destSkillMd)) {
            fs.writeFileSync(destSkillMd, srcMd, 'utf8');
          }
        } else {
          // Copy any missing helper files/scripts without overwriting non-empty hub files
          fs.cpSync(itemInfo.realPath, destSkillPath, {
            recursive: true,
            dereference: true,
            force: false,
          });
        }
      }
    }
  }

  /**
   * Symlinks plugin-provided skills (e.g. Antigravity `pstack`) into `hubSkillsDir`
   * without mutating the external plugin folders.
   */
  linkPluginSkillsDir(pluginSkillsDir: string): string[] {
    const linkedNames: string[] = [];
    const dirInfo = resolveSkillDirEntry(pluginSkillsDir);
    if (!dirInfo.isDir || !dirInfo.realPath) return linkedNames;

    let entries: string[];
    try {
      entries = fs.readdirSync(dirInfo.realPath);
    } catch {
      return linkedNames;
    }

    const linkType = process.platform === 'win32' ? 'junction' : 'dir';

    for (const name of entries) {
      if (name.startsWith('.') || IGNORED_NAMES.has(name)) continue;
      const srcPath = path.join(dirInfo.realPath, name);
      const srcInfo = resolveSkillDirEntry(srcPath);
      if (!srcInfo.isDir || !srcInfo.realPath) continue;

      const srcMd = findPrimaryMarkdownContent(srcInfo.realPath);
      if (!srcMd.trim()) continue;

      linkedNames.push(name);

      const destPath = path.join(this.hubSkillsDir, name);
      const destInfo = resolveSkillDirEntry(destPath);

      if (destInfo.isBrokenSymlink) {
        fs.unlinkSync(destPath);
      }

      if (!destInfo.exists || destInfo.isBrokenSymlink) {
        fs.symlinkSync(srcInfo.realPath, destPath, linkType);
      } else if (destInfo.isSymlink) {
        if (destInfo.realPath !== srcInfo.realPath) {
          fs.unlinkSync(destPath);
          fs.symlinkSync(srcInfo.realPath, destPath, linkType);
        }
      } else if (destInfo.isDir && !destInfo.isSymlink) {
        // Standalone directory exists in hub: only replace if its SKILL.md was empty/corrupted
        const destMd = findPrimaryMarkdownContent(destPath);
        if (!destMd.trim()) {
          fs.rmSync(destPath, { recursive: true, force: true });
          fs.symlinkSync(srcInfo.realPath, destPath, linkType);
        }
      }
    }

    return linkedNames;
  }

  /**
   * Normalizes YAML frontmatter on standalone (non-symlink) skill folders in `hubSkillsDir`
   * so strict loaders (Antigravity, OpenCode) never drop skills authored in Claude Code.
   */
  normalizeStandaloneHubSkills(): void {
    if (!fs.existsSync(this.hubSkillsDir)) return;
    let entries: string[];
    try {
      entries = fs.readdirSync(this.hubSkillsDir);
    } catch {
      return;
    }

    for (const name of entries) {
      if (name.startsWith('.') || IGNORED_NAMES.has(name)) continue;
      const skillDir = path.join(this.hubSkillsDir, name);
      const info = resolveSkillDirEntry(skillDir);

      // Never mutate external plugin files through symlinks!
      if (!info.isDir || info.isSymlink) continue;

      const skillMdPath = path.join(skillDir, 'SKILL.md');
      const raw = findPrimaryMarkdownContent(skillDir);
      const normalized = ensureSkillFrontmatter(name, raw);
      if (!fs.existsSync(skillMdPath) || fs.readFileSync(skillMdPath, 'utf8') !== normalized) {
        fs.writeFileSync(skillMdPath, normalized, 'utf8');
      }
    }
  }

  /**
   * Executes full idempotent hub reconciliation across all installed adapters.
   */
  reconcile(options: SkillHubReconcileOptions = {}): SkillHubReconcileResult {
    if (!fs.existsSync(this.hubSkillsDir) && !options.dryRun) {
      fs.mkdirSync(this.hubSkillsDir, { recursive: true });
    }

    const pluginSkillSet = new Set<string>();
    const antigravityPluginSkillSet = new Set<string>();
    const redirectedPaths: string[] = [];
    const bridgedAgents: string[] = [];

    if (!options.dryRun) {
      // 1. Prune stale symlinks from uninstalled plugins
      this.pruneBrokenHubLinks();

      // 2. Harvest standalone skill folders from installed adapters (primary + legacy paths)
      for (const adapter of this.adapters) {
        if (!adapter.isInstalled()) continue;
        if (adapter.getSkillsPath) {
          this.harvestStandaloneDir(adapter.getSkillsPath());
        }
        if (adapter.getLegacySkillPaths) {
          for (const legacyDir of adapter.getLegacySkillPaths()) {
            this.harvestStandaloneDir(legacyDir);
          }
        }
      }

      // 3. Link plugin skills (e.g. ~/.gemini/config/plugins/*/skills, ~/.claude/plugins/*/skills)
      for (const adapter of this.adapters) {
        if (!adapter.isInstalled() || !adapter.getPluginSkillsDirs) continue;
        for (const pDir of adapter.getPluginSkillsDirs()) {
          const names = this.linkPluginSkillsDir(pDir);
          for (const n of names) {
            pluginSkillSet.add(n);
            if (adapter.id === 'antigravity') {
              antigravityPluginSkillSet.add(n);
            }
          }
        }
      }

      // 4. Normalize frontmatter on standalone hub directories
      this.normalizeStandaloneHubSkills();
    }

    const skills = readSkillsFromParentDir(this.hubSkillsDir);

    if (!options.dryRun) {
      // 5. Point / bridge every installed adapter to `hubSkillsDir`
      for (const adapter of this.adapters) {
        if (!adapter.isInstalled()) continue;
        if (adapter.syncSkillHub) {
          const res = adapter.syncSkillHub(this.hubSkillsDir, skills, {
            allPluginSkills: pluginSkillSet,
            antigravityPluginSkills: antigravityPluginSkillSet,
            writeOptions: options,
          });
          if (res?.redirectedPaths) {
            redirectedPaths.push(...res.redirectedPaths);
          }
          bridgedAgents.push(adapter.id);
        }
      }
    }

    return {
      hubSkillsDir: this.hubSkillsDir,
      skills,
      pluginSkillNames: Array.from(pluginSkillSet).sort(),
      antigravityPluginSkillNames: Array.from(antigravityPluginSkillSet).sort(),
      redirectedPaths,
      bridgedAgents,
    };
  }
}
