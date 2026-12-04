import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { AgentAdapter, WriteOptions, readExistingJsonConfig } from './base.js';
import { CanonicalMcpServer, AgentStatus } from '../core/types.js';
import { parseJsonSafe, stringifyJson } from '../utils/json.js';
import { createBackup } from '../utils/backup.js';

export class ClaudeDesktopAdapter extends AgentAdapter {
  readonly id = 'claude_desktop';
  readonly name = 'Claude Desktop';

  getConfigPath(): string {
    const platform = process.platform;
    const homedir = os.homedir();

    if (platform === 'darwin') {
      return path.join(
        homedir,
        'Library',
        'Application Support',
        'Claude',
        'claude_desktop_config.json'
      );
    } else if (platform === 'win32') {
      const appData = process.env.APPDATA || path.join(homedir, 'AppData', 'Roaming');
      return path.join(appData, 'Claude', 'claude_desktop_config.json');
    } else {
      // Linux
      const configHome = process.env.XDG_CONFIG_HOME || path.join(homedir, '.config');
      return path.join(configHome, 'Claude', 'claude_desktop_config.json');
    }
  }

  isInstalled(): boolean {
    const configPath = this.getConfigPath();
    const configDir = path.dirname(configPath);
    return fs.existsSync(configPath) || fs.existsSync(configDir);
  }

  getStatus(): AgentStatus {
    const installed = this.isInstalled();
    const configPath = this.getConfigPath();
    let mcpCount = 0;

    if (installed && fs.existsSync(configPath)) {
      try {
        const servers = this.readMcpServers();
        mcpCount = Object.keys(servers).length;
      } catch {
        // ignore
      }
    }

    return {
      id: this.id,
      name: this.name,
      installed,
      configPath,
      mcpCount,
      skillCount: 0,
      ruleCount: 0,
    };
  }

  readMcpServers(): Record<string, CanonicalMcpServer> {
    const configPath = this.getConfigPath();
    if (!fs.existsSync(configPath)) return {};

    const raw = fs.readFileSync(configPath, 'utf8');
    const config = parseJsonSafe<Record<string, any>>(raw, {});
    const mcpServers = config.mcpServers || {};

    const result: Record<string, CanonicalMcpServer> = {};

    for (const [name, s] of Object.entries(mcpServers)) {
      if (typeof s !== 'object' || s === null) continue;
      const srv = s as Record<string, any>;
      const url = srv.url || srv.serverUrl;
      const isRemote =
        srv.type === 'remote' || srv.type === 'http' || srv.type === 'sse' || Boolean(url);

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

    const mcpServers: Record<string, any> = options.merge
      ? { ...(existingConfig.mcpServers || {}) }
      : {};

    for (const [name, s] of Object.entries(servers)) {
      if (s.enabled === false) continue;
      if (s.type === 'remote' || (s.url && !s.command)) {
        // Current Claude Desktop supports remote MCP servers via url + headers.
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
}
