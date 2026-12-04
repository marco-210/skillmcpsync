import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { loadConfig, getConfigDir, ensureConfigDirs } from '../core/config.js';
import { SecretManager } from '../core/secrets.js';
import { SyncManager, sync_all_resources } from './sync_manager.js';
import { FileLock } from './file_lock.js';
import { AccessControl, SharedMemoryPool, Blackboard } from '../core/memory.js';
import { CanonicalMcpServer, CanonicalSkill } from '../core/types.js';

export interface DaemonOptions {
  port?: number;
  host?: string;
  vaultPath?: string;
}

function readJsonBody(req: http.IncomingMessage, maxBytes = 5 * 1024 * 1024): Promise<any> {
  return new Promise((resolve, reject) => {
    let body = '';
    let size = 0;

    req.on('data', (chunk: Buffer | string) => {
      const str = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      size += Buffer.byteLength(str, 'utf8');
      if (size > maxBytes) {
        reject(new Error('Request payload too large'));
        req.destroy();
        return;
      }
      body += str;
    });

    req.on('end', () => {
      if (!body.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new Error('Invalid JSON request body'));
      }
    });

    req.on('error', (err) => reject(err));
  });
}

function safeTokenEquals(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export class SyncDaemon {
  private server: http.Server | null = null;
  private port: number;
  private host: string;
  private vaultPath: string;
  private authToken = '';
  private tokenPath = '';

  constructor(options: DaemonOptions = {}) {
    this.port = options.port ?? 4949;
    this.host = options.host || '127.0.0.1';
    const config = loadConfig();
    this.vaultPath = options.vaultPath || config.vaultPath;
  }

  /**
   * Generates a fresh per-run bearer token and persists it (raw string, mode
   * 0600) to `<configDir>/daemon-token` so the macOS app can authenticate.
   */
  private initAuthToken(): string {
    ensureConfigDirs();
    const token = crypto.randomBytes(32).toString('hex');
    const tokenPath = path.join(getConfigDir(), 'daemon-token');
    fs.writeFileSync(tokenPath, token, { encoding: 'utf8', mode: 0o600 });
    try {
      fs.chmodSync(tokenPath, 0o600);
    } catch {
      // best-effort on platforms without POSIX modes
    }
    this.authToken = token;
    this.tokenPath = tokenPath;
    return token;
  }

  getTokenPath(): string {
    return this.tokenPath;
  }

  private isAuthorized(req: http.IncomingMessage): boolean {
    const header = req.headers['authorization'];
    if (typeof header !== 'string') return false;
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (!match) return false;
    return safeTokenEquals(match[1].trim(), this.authToken);
  }

  start(): Promise<number> {
    return new Promise((resolve, reject) => {
      this.initAuthToken();
      const syncManager = new SyncManager(this.vaultPath);
      const vault = syncManager.getVault();
      const discovery = syncManager.getDiscovery();

      this.server = http.createServer(async (req, res) => {
        // No wildcard CORS: the daemon is bound to 127.0.0.1 and only the
        // native macOS app (URLSession) is expected to call it.
        if (req.method === 'OPTIONS') {
          res.writeHead(204);
          res.end();
          return;
        }

        const url = new URL(req.url || '/', `http://${this.host}:${this.port || 4949}`);
        const pathname = url.pathname;

        // All mutating endpoints require the per-run bearer token.
        if (req.method === 'POST' && !this.isAuthorized(req)) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Unauthorized: missing or invalid bearer token' }));
          return;
        }

        try {
          if (pathname === '/api/status' && req.method === 'GET') {
            const rawServers = vault.readMcpServers();
            const skills = vault.readSkills();
            const memData = vault.readSharedMemory();
            const blackboard = vault.readBlackboard();

            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                status: 'online',
                vaultPath: this.vaultPath,
                serversCount: Object.keys(rawServers).length,
                skillsCount: skills.length,
                memoryEntriesCount: Object.keys(memData.entries || {}).length,
                blackboardState: blackboard,
              })
            );
            return;
          }

          if (pathname === '/api/introspect' && req.method === 'GET') {
            const servers = vault.readMcpServers();
            const tools = discovery.introspectTools('local', servers);
            const skills = discovery.introspectSkills('local');

            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ servers, tools, skills }));
            return;
          }

          if (pathname === '/api/sync' && req.method === 'POST') {
            let payload: { skills?: CanonicalSkill[]; servers?: Record<string, CanonicalMcpServer> } = {};
            try {
              payload = await readJsonBody(req);
            } catch (err: any) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: err.message }));
              return;
            }

            if (payload.servers && typeof payload.servers === 'object') {
              // Never persist raw secrets received over the wire: tokenize first.
              const config = loadConfig();
              const secretManager = new SecretManager(config.envFile);
              const tokenizedServers: Record<string, CanonicalMcpServer> = {};
              const extractedSecrets: Record<string, string> = {};
              for (const [name, srv] of Object.entries(payload.servers)) {
                const { tokenized, extractedSecrets: srvSecrets } = secretManager.tokenizeObject(
                  srv,
                  name
                );
                tokenizedServers[name] = tokenized;
                Object.assign(extractedSecrets, srvSecrets);
              }
              if (Object.keys(extractedSecrets).length > 0) {
                secretManager.saveSecretsToEnvFile(extractedSecrets, config.envFile);
              }
              const mergedServers = { ...vault.readMcpServers(), ...tokenizedServers };
              vault.writeMcpServers(mergedServers);
            }
            if (Array.isArray(payload.skills) && payload.skills.length > 0) {
              const skillMap = new Map<string, CanonicalSkill>(
                vault.readSkills().map((s) => [s.name, s])
              );
              for (const s of payload.skills) {
                if (s && typeof s.name === 'string') {
                  skillMap.set(s.name, s);
                }
              }
              vault.writeSkills(Array.from(skillMap.values()));
            }

            const result = await sync_all_resources({ vaultPath: this.vaultPath });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(result));
            return;
          }

          if (pathname === '/api/servers' && req.method === 'GET') {
            const servers = discovery.discoverMcpServers();
            const healthResults: any[] = [];
            for (const [name, server] of Object.entries(servers)) {
              const health = await discovery.checkServerHealth(name, server);
              healthResults.push({
                ...server,
                health,
              });
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(healthResults));
            return;
          }

          if (pathname === '/api/tools' && req.method === 'GET') {
            const tools = discovery.introspectTools('local');
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(tools));
            return;
          }

          if (pathname === '/api/skills' && req.method === 'GET') {
            const skills = discovery.introspectSkills('local');
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(skills));
            return;
          }

          if (pathname === '/api/memory' && req.method === 'GET') {
            const memData = vault.readSharedMemory();
            const blackboard = vault.readBlackboard();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ memory: memData, blackboard }));
            return;
          }

          if (pathname === '/api/memory' && req.method === 'POST') {
            let data: any;
            try {
              data = await readJsonBody(req);
            } catch (err: any) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: err.message }));
              return;
            }

            if (!data || typeof data.key !== 'string' || !data.key.trim() || typeof data.value !== 'string') {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'Both string fields "key" and "value" are required' }));
              return;
            }

            // Serialize the read-modify-write cycle against other agents/daemons.
            const memoryFile = path.join(this.vaultPath, 'memory', 'shared-memory.json');
            await FileLock.withLock(
              memoryFile,
              async () => {
                const rawAcl = vault.readAccessControl();
                const acl = Object.keys(rawAcl).length > 0
                  ? new AccessControl(rawAcl)
                  : AccessControl.createDefaultTeamACL();
                const pool = new SharedMemoryPool(acl, 'last_write_wins', vault.readSharedMemory());
                const conflictsBefore = pool.getConflicts().length;

                try {
                  const entry = pool.write(
                    data.agent || 'coder',
                    data.namespace || 'shared',
                    data.key,
                    data.value,
                    {
                      strategy: data.strategy,
                      expectedVersion: data.expectedVersion,
                    }
                  );
                  const blackboard = new Blackboard(pool);
                  vault.writeSharedMemory(pool.exportData());
                  vault.writeBlackboard(blackboard.getState());
                  res.writeHead(200, { 'Content-Type': 'application/json' });
                  res.end(JSON.stringify({ success: true, entry }));
                } catch (writeErr: any) {
                  if (pool.getConflicts().length > conflictsBefore) {
                    vault.writeSharedMemory(pool.exportData());
                  }
                  const statusCode = String(writeErr.message).includes('[AccessControl]') ? 403 : 409;
                  res.writeHead(statusCode, { 'Content-Type': 'application/json' });
                  res.end(JSON.stringify({ success: false, error: writeErr.message }));
                }
              },
              { owner: 'daemon-memory', timeoutMs: 30000, staleAfterMs: 120000 }
            );
            return;
          }

          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Endpoint not found' }));
        } catch (err: any) {
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
          }
          res.end(JSON.stringify({ error: err.message }));
        }
      });

      this.server.listen(this.port, this.host, () => {
        const addr = this.server?.address();
        const boundPort = typeof addr === 'object' && addr ? addr.port : this.port;
        this.port = boundPort;
        resolve(boundPort);
      });

      this.server.on('error', (err) => reject(err));
    });
  }

  stop(): Promise<void> {
    return new Promise((resolve) => {
      if (this.server) {
        this.server.close(() => resolve());
      } else {
        resolve();
      }
    });
  }
}
