import fs from 'node:fs';
import os from 'node:os';
import { loadConfig } from '../core/config.js';
import { VaultManager } from '../core/vault.js';
import { SkillHub } from '../core/skill_hub.js';
import { SecretManager } from '../core/secrets.js';
import { AdapterRegistry } from '../adapters/registry.js';
import { CanonicalMcpServer, CanonicalRule } from '../core/types.js';
import { logger } from '../utils/logger.js';
import pc from 'picocolors';

export interface ExportOptions {
  agents?: string[];
  vault?: string;
  skipSecrets?: boolean;
}

export async function exportCommand(options: ExportOptions): Promise<void> {
  logger.header('Exporting to Vault');

  const config = loadConfig();
  const vaultPath = options.vault || config.vaultPath;
  const vault = new VaultManager(vaultPath);
  vault.ensureStructure();

  const secretManager = new SecretManager(config.envFile);
  const targetAdapters = AdapterRegistry.resolve(options.agents);

  if (targetAdapters.length === 0) {
    logger.warn('No active agents found to export from.');
    return;
  }

  const existingServers = vault.readMcpServers();
  const existingRules = vault.readRules();

  const mergedServers: Record<string, CanonicalMcpServer> = { ...existingServers };
  const ruleMap = new Map<string, CanonicalRule>(existingRules.map((r) => [r.name, r]));

  const allExtractedSecrets: Record<string, string> = {};
  let totalServersExported = 0;
  let totalRulesExported = 0;

  const hub = new SkillHub(vaultPath, targetAdapters);
  hub.pruneBrokenHubLinks();

  for (const adapter of targetAdapters) {
    if (!adapter.isInstalled()) continue;

    logger.info(`Reading from ${pc.bold(adapter.name)}...`);

    // 1. Read MCP Servers
    try {
      const servers = adapter.readMcpServers();
      const sCount = Object.keys(servers).length;
      if (sCount > 0) {
        logger.dim(`  Found ${sCount} MCP server(s)`);
        for (const [name, server] of Object.entries(servers)) {
          if (options.skipSecrets) {
            mergedServers[name] = server;
          } else {
            const { tokenized, extractedSecrets } = secretManager.tokenizeObject(server, name);
            mergedServers[name] = tokenized;
            Object.assign(allExtractedSecrets, extractedSecrets);
          }
          totalServersExported++;
        }
      }
    } catch (err: any) {
      logger.warn(`  Failed to read MCP servers from ${adapter.name}: ${err.message}`);
    }

    // 2. Harvest Standalone & Plugin Skills into Canonical Hub (preserving binaries & chmod +x)
    try {
      let adapterSkillCount = 0;
      if (adapter.getSkillsPath) {
        hub.harvestStandaloneDir(adapter.getSkillsPath());
      }
      if (adapter.getLegacySkillPaths) {
        for (const legacyDir of adapter.getLegacySkillPaths()) {
          hub.harvestStandaloneDir(legacyDir);
        }
      }
      if (adapter.getPluginSkillsDirs) {
        for (const pluginDir of adapter.getPluginSkillsDirs()) {
          hub.linkPluginSkillsDir(pluginDir);
        }
      }
      if (adapter.readSkills) {
        adapterSkillCount = adapter.readSkills().length;
      }
      if (adapterSkillCount > 0) {
        logger.dim(`  Found ${adapterSkillCount} skill(s)`);
      }
    } catch (err: any) {
      logger.warn(`  Failed to harvest skills from ${adapter.name}: ${err.message}`);
    }

    // 3. Read Rules
    if (adapter.readRules) {
      try {
        const rules = adapter.readRules();
        if (rules.length > 0) {
          logger.dim(`  Found ${rules.length} rule(s)`);
          for (const rule of rules) {
            ruleMap.set(rule.name, rule);
            totalRulesExported++;
          }
        }
      } catch (err: any) {
        logger.warn(`  Failed to read rules from ${adapter.name}: ${err.message}`);
      }
    }
  }

  hub.normalizeStandaloneHubSkills();
  const hubSkills = vault.readSkills();

  // Write into vault
  vault.writeMcpServers(mergedServers);
  vault.writeRules(Array.from(ruleMap.values()));

  // Update manifest
  const manifest = vault.readManifest();
  manifest.updatedAt = new Date().toISOString();
  manifest.updatedBy = `${os.userInfo().username}@${os.hostname()}`;
  vault.writeManifest(manifest);

  // Update env.template in vault
  const placeholders = vault.updateEnvTemplate(secretManager);

  // If secrets were extracted, write them to local ~/.config/skillmcpsync/.env
  if (Object.keys(allExtractedSecrets).length > 0) {
    logger.info(`Extracted ${Object.keys(allExtractedSecrets).length} secret(s) to local .env`);
    secretManager.saveSecretsToEnvFile(allExtractedSecrets, config.envFile);
    logger.success(`Saved local secrets to: ${pc.dim(config.envFile)}`);
  }

  logger.divider();
  logger.success('Export completed successfully:');
  console.log(`  • MCP Servers in Vault : ${pc.bold(String(Object.keys(mergedServers).length))}`);
  console.log(`  • Skills in Hub        : ${pc.bold(String(hubSkills.length))}`);
  console.log(`  • Rules in Vault       : ${pc.bold(String(ruleMap.size))}`);
  console.log(`  • Env Placeholders     : ${pc.bold(String(placeholders.length))}`);
  logger.divider();
}
