import { loadConfig } from '../core/config.js';
import { VaultManager } from '../core/vault.js';
import { SecretManager } from '../core/secrets.js';
import { AdapterRegistry } from '../adapters/registry.js';
import { CanonicalMcpServer } from '../core/types.js';
import { logger } from '../utils/logger.js';
import pc from 'picocolors';

export interface DiffOptions {
  agent?: string;
  vault?: string;
}

function describeServerTarget(server: CanonicalMcpServer): string {
  if (server.type === 'remote' || (server.url && !server.command)) {
    return `url: ${server.url || '(none)'}`;
  }
  return `command: ${server.command || ''} ${(server.args || []).join(' ')}`.trim();
}

export async function diffCommand(options: DiffOptions): Promise<void> {
  const config = loadConfig();
  const vaultPath = options.vault || config.vaultPath;
  const vault = new VaultManager(vaultPath);
  const secretManager = new SecretManager(config.envFile);

  logger.header('Configuration Diff');

  const vaultServers = vault.readMcpServers();
  const targetAdapters = AdapterRegistry.resolve(options.agent ? [options.agent] : undefined);

  for (const adapter of targetAdapters) {
    if (!adapter.isInstalled()) continue;

    console.log(pc.bold(`\nDifferences for ${pc.cyan(adapter.name)}:`));
    let hasDiff = false;

    try {
      const agentServers = adapter.readMcpServers();
      const allNames = Array.from(
        new Set([...Object.keys(vaultServers), ...Object.keys(agentServers)])
      ).sort();

      for (const name of allNames) {
        const rawVaultServer = vaultServers[name];
        const vServer = rawVaultServer ? secretManager.resolveObject(rawVaultServer) : undefined;
        const aServer = agentServers[name];

        if (vServer && !aServer) {
          console.log(pc.green(`  + [Vault Only] ${name}`));
          console.log(pc.dim(`      ${describeServerTarget(rawVaultServer)}`));
          hasDiff = true;
        } else if (!vServer && aServer) {
          console.log(pc.red(`  - [Local Only] ${name}`));
          console.log(pc.dim(`      ${describeServerTarget(aServer)}`));
          hasDiff = true;
        } else if (vServer && aServer) {
          // Compare fields (both stdio command+args and remote url)
          const vTarget = describeServerTarget(vServer);
          const aTarget = describeServerTarget(aServer);

          if (vTarget !== aTarget) {
            console.log(pc.yellow(`  ~ [Modified] ${name}`));
            console.log(pc.green(`      vault: ${describeServerTarget(rawVaultServer)}`));
            console.log(pc.red(`      local: ${aTarget}`));
            hasDiff = true;
          }
        }
      }
    } catch (err: any) {
      console.log(pc.red(`  Could not read config for ${adapter.name}: ${err.message}`));
    }

    if (!hasDiff) {
      console.log(pc.green('  ✔ Up to date with vault.'));
    }
  }

  logger.divider();
}
