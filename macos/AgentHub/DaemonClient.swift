import Foundation
import Combine
import AppKit
import SwiftUI

/// Thread-safe one-shot continuation gate used by the CLI sync watchdog.
private final class SyncContinuationGate: @unchecked Sendable {
    private let lock = NSLock()
    private var resumed = false
    private let continuation: CheckedContinuation<Void, Never>

    init(_ continuation: CheckedContinuation<Void, Never>) {
        self.continuation = continuation
    }

    func resumeOnce() {
        lock.lock()
        defer { lock.unlock() }
        guard !resumed else { return }
        resumed = true
        continuation.resume()
    }
}

@MainActor
public class DaemonClient: ObservableObject {
    public static let shared = DaemonClient()

    @Published public var isConnected: Bool = false
    @Published public var isSyncing: Bool = false
    @Published public var statusMessage: String = "Ready"

    // Real Detected Items
    @Published public var agents: [AgentStatusItem] = []
    @Published public var servers: [MCPServerItem] = []
    @Published public var skills: [SkillItem] = []
    @Published public var tools: [ToolItem] = []
    @Published public var memoryEntries: [MemoryEntryItem] = []
    @Published public var blackboardSolution: String = ""
    @Published public var scratchpadNotes: [String: [String]] = [:]
    @Published public var syncLogs: [SyncLogItem] = []
    @Published public var toastMessage: String? = nil
    private var toastWorkItem: DispatchWorkItem?

    // Curated Presets
    public let mcpPresets: [McpPresetItem] = [
        McpPresetItem(
            name: "fetch",
            title: "Fetch HTTP / Web API",
            category: "Network",
            description: "讀取網頁 HTML 與轉換 Markdown，支援各類 RESTful API 呼叫",
            icon: "network",
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-fetch"]
        ),
        McpPresetItem(
            name: "filesystem",
            title: "Filesystem Local Access",
            category: "Files",
            description: "安全存取與檢索指定本機目錄，支援目錄瀏覽與檔案讀寫",
            icon: "folder",
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-filesystem", "\(FileManager.default.homeDirectoryForCurrentUser.path)/Documents"]
        ),
        McpPresetItem(
            name: "brave-search",
            title: "Brave Search Web Engine",
            category: "Search",
            description: "即時聯網搜尋引擎，取得最新技術文件、StackOverflow 與即時資料",
            icon: "magnifyingglass",
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-brave-search"]
        ),
        McpPresetItem(
            name: "memory",
            title: "Memory Knowledge Graph",
            category: "Memory",
            description: "以知識圖譜實體 (Entity) 與關係 (Relation) 持久化長期記憶",
            icon: "brain",
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-memory"]
        ),
        McpPresetItem(
            name: "sqlite",
            title: "SQLite Database Explorer",
            category: "Database",
            description: "分析本地 SQLite 資料庫 Schema、執行 SQL 查詢與資料檢視",
            icon: "cylinder.split.1x2",
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-sqlite", "--db-path", "\(FileManager.default.homeDirectoryForCurrentUser.path)/AgentHub/database.sqlite"]
        ),
        McpPresetItem(
            name: "puppeteer",
            title: "Puppeteer Browser Automation",
            category: "Automation",
            description: "Headless Chrome 瀏覽器自動化，截圖與動態網頁渲染",
            icon: "safari",
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-puppeteer"]
        ),
        McpPresetItem(
            name: "github",
            title: "GitHub Repos & Issues",
            category: "Developer",
            description: "檢索 GitHub Repositories、Pull Requests、Issues 與檔案內容",
            icon: "chevron.left.forwardslash.chevron.right",
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-github"]
        )
    ]

    // Project Memory & Recents
    @Published public var currentProjectPath: String = {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let candidate = "\(home)/Documents/skillmcpsync"
        if FileManager.default.fileExists(atPath: candidate) {
            return candidate
        }
        return "\(home)/Documents"
    }()
    public var currentProjectName: String {
        let name = URL(fileURLWithPath: currentProjectPath).lastPathComponent
        return name.isEmpty ? "Project" : name
    }
    @Published public var agentHubPath: String = {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        return "\(home)/AgentHub"
    }()
    @Published public var recentProjects: [RecentProjectItem] = []
    @Published public var projectActions: [ProjectActionItem] = []
    @Published public var projectMemoryRawText: String = ""
    @Published public var currentProjectAudit: ProjectRuleAudit = ProjectRuleAudit()
    @Published public var currentSectors: ProjectCognitiveSectors = ProjectCognitiveSectors()

    @Published public var overview: DashboardOverview = DashboardOverview(
        vaultPath: "~/AgentHub",
        gitBranch: "main",
        isGitClean: true,
        totalServers: 0,
        totalSkills: 0,
        totalTools: 0,
        totalMemoryEntries: 0,
        activeAgentsCount: 2,
        lastSyncTime: nil
    )

    private let daemonBaseURL = URL(string: "http://127.0.0.1:4949")!
    private var cancellables = Set<AnyCancellable>()

    public init() {
        loadRecentProjects()
        refreshRealSystemState()
        Task { await checkDaemonConnection() }
    }

    // MARK: - Recent Projects Management

    public func loadRecentProjects() {
        if let data = UserDefaults.standard.data(forKey: "recent_projects_v2"),
           let items = try? JSONDecoder().decode([RecentProjectItem].self, from: data), !items.isEmpty {
            self.recentProjects = items
            if let saved = UserDefaults.standard.string(forKey: "active_project_path_v2"),
               FileManager.default.fileExists(atPath: saved) {
                self.currentProjectPath = saved
            } else if let first = items.first(where: { FileManager.default.fileExists(atPath: $0.path) }) {
                self.currentProjectPath = first.path
            }
        } else {
            // Seed defaults from ~/Documents if present
            let home = FileManager.default.homeDirectoryForCurrentUser.path
            var defaults: [RecentProjectItem] = []
            let skillSyncDir = "\(home)/Documents/skillmcpsync"
            if FileManager.default.fileExists(atPath: skillSyncDir) {
                defaults.append(RecentProjectItem(
                    name: "skillmcpsync",
                    path: skillSyncDir,
                    hasMemoryFile: FileManager.default.fileExists(atPath: "\(skillSyncDir)/AGENT_MEMORY.md"),
                    actionCount: 2,
                    isPinned: true
                ))
            }
            let focusInDir = "\(home)/Documents/FocusIn"
            if FileManager.default.fileExists(atPath: focusInDir) {
                defaults.append(RecentProjectItem(
                    name: "FocusIn",
                    path: focusInDir,
                    hasMemoryFile: FileManager.default.fileExists(atPath: "\(focusInDir)/AGENT_MEMORY.md"),
                    actionCount: 9,
                    isPinned: false
                ))
            }
            self.recentProjects = defaults
            self.currentProjectPath = defaults.first?.path ?? "\(home)/Documents"
            saveRecentProjects()
        }
        scanLocalProjects()
    }

    public func saveRecentProjects() {
        if let data = try? JSONEncoder().encode(recentProjects) {
            UserDefaults.standard.set(data, forKey: "recent_projects_v2")
        }
    }

    public func addOrUpdateRecent(path: String) {
        let name = URL(fileURLWithPath: path).lastPathComponent
        let hasMem = FileManager.default.fileExists(atPath: "\(path)/AGENT_MEMORY.md")

        if let idx = recentProjects.firstIndex(where: { $0.path == path }) {
            recentProjects[idx].lastVisited = Date()
            recentProjects[idx].hasMemoryFile = hasMem
        } else {
            let newItem = RecentProjectItem(
                name: name,
                path: path,
                lastVisited: Date(),
                hasMemoryFile: hasMem,
                actionCount: 0,
                isPinned: false
            )
            recentProjects.insert(newItem, at: 0)
        }
        // Keep pinned at top, then by last visited
        sortRecentProjects()
        saveRecentProjects()
    }

    public func togglePinProject(path: String) {
        if let idx = recentProjects.firstIndex(where: { $0.path == path }) {
            recentProjects[idx].isPinned.toggle()
            sortRecentProjects()
            saveRecentProjects()
        }
    }

    public func removeRecentProject(path: String) {
        recentProjects.removeAll(where: { $0.path == path })
        saveRecentProjects()
        if currentProjectPath == path {
            if let first = recentProjects.first(where: { FileManager.default.fileExists(atPath: $0.path) }) {
                switchProject(to: first.path)
            } else {
                // No valid project left: fall back to ~/Documents and persist so the path never dangles.
                let home = FileManager.default.homeDirectoryForCurrentUser.path
                let fallback = "\(home)/Documents"
                currentProjectPath = fallback
                UserDefaults.standard.set(fallback, forKey: "active_project_path_v2")
                refreshProjectMemory()
                addLog("📂 已移除最近專案，切換至預設目錄：\(fallback)")
            }
        }
    }

    public func sortRecentProjects() {
        recentProjects.sort { (a, b) in
            if a.isPinned != b.isPinned {
                return a.isPinned && !b.isPinned
            }
            return a.lastVisited > b.lastVisited
        }
    }

    public func scanLocalProjects() {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let documentsDir = "\(home)/Documents"
        guard let subdirs = try? FileManager.default.contentsOfDirectory(atPath: documentsDir) else { return }

        var changed = false
        for sub in subdirs where !sub.hasPrefix(".") {
            let fullPath = "\(documentsDir)/\(sub)"
            var isDir: ObjCBool = false
            if FileManager.default.fileExists(atPath: fullPath, isDirectory: &isDir), isDir.boolValue {
                let hasMem = FileManager.default.fileExists(atPath: "\(fullPath)/AGENT_MEMORY.md")
                let hasGit = FileManager.default.fileExists(atPath: "\(fullPath)/.git")
                let hasPkg = FileManager.default.fileExists(atPath: "\(fullPath)/package.json") || FileManager.default.fileExists(atPath: "\(fullPath)/Package.swift")

                if (hasMem || (hasGit && hasPkg)) && !recentProjects.contains(where: { $0.path == fullPath }) {
                    recentProjects.append(RecentProjectItem(
                        name: sub,
                        path: fullPath,
                        lastVisited: Date(timeIntervalSince1970: 0),
                        hasMemoryFile: hasMem,
                        actionCount: 0,
                        isPinned: false
                    ))
                    changed = true
                }
            }
        }
        if changed {
            sortRecentProjects()
            saveRecentProjects()
        }
    }

    public func switchProject(to newPath: String) {
        var isDir: ObjCBool = false
        guard FileManager.default.fileExists(atPath: newPath, isDirectory: &isDir), isDir.boolValue else {
            showToast("⚠️ 專案路徑不存在：\(newPath)")
            addLog("切換專案失敗：路徑不存在 \(newPath)", isError: true)
            return
        }
        currentProjectPath = newPath
        UserDefaults.standard.set(newPath, forKey: "active_project_path_v2")
        addOrUpdateRecent(path: newPath)
        refreshProjectMemory()
        addLog("📂 切換當前專案至：\(newPath)")
    }

    // MARK: - Real System Scan (Zero Mock Data)

    public func refreshAll() async {
        statusMessage = "掃描本機 Agent 設定與資源中..."
        refreshRealSystemState()
        await checkDaemonConnection()
    }

    // MARK: - JSONC Parsing (port of src/utils/json.ts stripJsonComments)

    /// Parses a JSON object that may contain `//` / `/* */` comments and trailing commas (JSONC).
    static func parseJsoncObject(_ data: Data) -> [String: Any]? {
        if let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
            return json
        }
        guard let raw = String(data: data, encoding: .utf8) else { return nil }
        let stripped = stripJsonComments(raw)
        guard let strippedData = stripped.data(using: .utf8) else { return nil }
        return (try? JSONSerialization.jsonObject(with: strippedData)) as? [String: Any]
    }

    /// Removes `//` and `/* */` comments plus trailing commas, while preserving string contents.
    static func stripJsonComments(_ input: String) -> String {
        let chars = Array(input)
        var withoutComments = ""
        withoutComments.reserveCapacity(chars.count)
        var insideString = false
        var isEscaped = false
        var i = 0
        while i < chars.count {
            let char = chars[i]
            let nextChar: Character? = (i + 1 < chars.count) ? chars[i + 1] : nil

            if insideString {
                withoutComments.append(char)
                if char == "\\" && !isEscaped {
                    isEscaped = true
                } else {
                    if char == "\"" && !isEscaped { insideString = false }
                    isEscaped = false
                }
                i += 1
                continue
            }

            if char == "\"" {
                insideString = true
                withoutComments.append(char)
                i += 1
                continue
            }

            if char == "/" && nextChar == "/" {
                var j = i + 2
                while j < chars.count && chars[j] != "\n" { j += 1 }
                i = j
                continue
            }

            if char == "/" && nextChar == "*" {
                var j = i + 2
                while j + 1 < chars.count && !(chars[j] == "*" && chars[j + 1] == "/") { j += 1 }
                i = min(j + 2, chars.count)
                continue
            }

            withoutComments.append(char)
            i += 1
        }

        // Strip trailing commas before closing braces/brackets, only outside strings.
        let chars2 = Array(withoutComments)
        var result = ""
        result.reserveCapacity(chars2.count)
        insideString = false
        isEscaped = false
        var k = 0
        while k < chars2.count {
            let char = chars2[k]
            if insideString {
                result.append(char)
                if char == "\\" && !isEscaped {
                    isEscaped = true
                } else {
                    if char == "\"" && !isEscaped { insideString = false }
                    isEscaped = false
                }
                k += 1
                continue
            }
            if char == "\"" {
                insideString = true
                result.append(char)
                k += 1
                continue
            }
            if char == "," {
                var j = k + 1
                while j < chars2.count && chars2[j].isWhitespace { j += 1 }
                if j < chars2.count && (chars2[j] == "]" || chars2[j] == "}") {
                    k += 1
                    continue
                }
            }
            result.append(char)
            k += 1
        }
        return result
    }

    public func refreshRealSystemState() {
        let home = FileManager.default.homeDirectoryForCurrentUser.path

        // 1. Scan Installed Agents
        var detectedAgents: [AgentStatusItem] = []

        // OpenCode
        let opencodeJsonc = "\(home)/.config/opencode/opencode.jsonc"
        let opencodeConfig = FileManager.default.fileExists(atPath: opencodeJsonc) ? opencodeJsonc : "\(home)/.config/opencode/opencode.json"
        let opencodeSkills = "\(home)/.config/opencode/skills"
        let opencodeInstalled = FileManager.default.fileExists(atPath: opencodeConfig) || FileManager.default.fileExists(atPath: "\(home)/.config/opencode")
        detectedAgents.append(AgentStatusItem(
            id: "opencode",
            name: "OpenCode",
            isInstalled: opencodeInstalled,
            configPath: opencodeConfig,
            skillsPath: opencodeSkills,
            icon: "chevron.left.forwardslash.chevron.right"
        ))

        // Antigravity (Gemini)
        let antigravityConfig = "\(home)/.gemini/config/mcp_config.json"
        let antigravitySkillsManifest = "\(home)/.gemini/config/skills.json"
        let antigravitySkills = FileManager.default.fileExists(atPath: antigravitySkillsManifest) ? antigravitySkillsManifest : "\(agentHubPath)/skills"
        let antigravityInstalled = FileManager.default.fileExists(atPath: "\(home)/.gemini/antigravity") || FileManager.default.fileExists(atPath: antigravityConfig) || FileManager.default.fileExists(atPath: "\(home)/.gemini")
        detectedAgents.append(AgentStatusItem(
            id: "antigravity",
            name: "Antigravity (Gemini)",
            isInstalled: antigravityInstalled,
            configPath: antigravityConfig,
            skillsPath: antigravitySkills,
            icon: "sparkles"
        ))

        // Claude Desktop
        let claudeConfig = "\(home)/Library/Application Support/Claude/claude_desktop_config.json"
        let claudeInstalled = FileManager.default.fileExists(atPath: claudeConfig) || FileManager.default.fileExists(atPath: "\(home)/Library/Application Support/Claude")
        detectedAgents.append(AgentStatusItem(
            id: "claude_desktop",
            name: "Claude Desktop",
            isInstalled: claudeInstalled,
            configPath: claudeConfig,
            skillsPath: "\(home)/.claude/skills",
            icon: "bubble.left.and.text.bubble.right.fill"
        ))

        // Claude Code CLI
        let claudeCodeMcpJson = "\(home)/.claude/mcp.json"
        let claudeCodeRootJson = "\(home)/.claude.json"
        let claudeCodeConfig = FileManager.default.fileExists(atPath: claudeCodeMcpJson) ? claudeCodeMcpJson : claudeCodeRootJson
        let claudeCodeSkills = "\(home)/.claude/skills"
        let claudeCodeInstalled = FileManager.default.fileExists(atPath: "\(home)/.claude") || FileManager.default.fileExists(atPath: claudeCodeRootJson)
        detectedAgents.append(AgentStatusItem(
            id: "claude_code",
            name: "Claude Code CLI",
            isInstalled: claudeCodeInstalled,
            configPath: claudeCodeConfig,
            skillsPath: claudeCodeSkills,
            icon: "terminal"
        ))

        // Cursor
        let cursorConfig = "\(home)/.cursor/mcp.json"
        let cursorInstalled = FileManager.default.fileExists(atPath: "/Applications/Cursor.app") || FileManager.default.fileExists(atPath: "\(home)/Library/Application Support/Cursor") || FileManager.default.fileExists(atPath: "\(home)/.cursor")
        detectedAgents.append(AgentStatusItem(
            id: "cursor",
            name: "Cursor",
            isInstalled: cursorInstalled,
            configPath: cursorConfig,
            skillsPath: "\(home)/.cursor/rules",
            icon: "macwindow"
        ))

        // Windsurf
        let windsurfConfig = "\(home)/.codeium/windsurf/mcp_config.json"
        let windsurfInstalled = FileManager.default.fileExists(atPath: "/Applications/Windsurf.app") || FileManager.default.fileExists(atPath: "\(home)/.codeium/windsurf") || FileManager.default.fileExists(atPath: windsurfConfig)
        detectedAgents.append(AgentStatusItem(
            id: "windsurf",
            name: "Windsurf",
            isInstalled: windsurfInstalled,
            configPath: windsurfConfig,
            skillsPath: "\(home)/.codeium/windsurf/memories",
            icon: "wind"
        ))

        // 2. Scan Real MCP Servers Across Vault & All Agents (AgentHub canonical state first)
        var serverDict: [String: MCPServerItem] = [:]
        var agentMcpCounts: [String: Int] = [:]

        // A. Read AgentHub / Vault MCPs first so canonical enabled/config takes priority
        let hubMcpPaths = [
            "\(agentHubPath)/mcps/mcp-servers.json",
            "\(agentHubPath)/mcp-servers.json",
            "\(home)/.config/skillmcpsync/vault/mcp-servers.json"
        ]
        for hubPath in hubMcpPaths {
            if FileManager.default.fileExists(atPath: hubPath),
               let data = try? Data(contentsOf: URL(fileURLWithPath: hubPath)),
               let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
                for (name, val) in json {
                    if let dict = val as? [String: Any], serverDict[name] == nil {
                        let url = dict["url"] as? String
                        let cmd = dict["command"] as? String
                        let args = dict["args"] as? [String]
                        let type = (dict["type"] as? String) ?? (url != nil ? "remote" : "stdio")
                        serverDict[name] = MCPServerItem(
                            name: name,
                            type: type,
                            command: cmd,
                            args: args,
                            url: url,
                            description: (dict["description"] as? String) ?? "AgentHub Central Server",
                            enabled: (dict["enabled"] as? Bool) ?? true,
                            healthStatus: .healthy,
                            latencyMs: 10,
                            env: dict["env"] as? [String: String],
                            sourceAgents: ["AgentHub"]
                        )
                    }
                }
            }
        }

        func mergeDiscoveredServer(
            name: String,
            type: String,
            command: String?,
            args: [String]?,
            url: String?,
            enabled: Bool,
            latency: Int,
            agentLabel: String,
            agentId: String
        ) {
            agentMcpCounts[agentId, default: 0] += 1
            if var existing = serverDict[name] {
                if !existing.sourceAgents.contains(agentLabel) {
                    existing.sourceAgents.append(agentLabel)
                }
                if existing.command == nil, let command = command {
                    existing.command = command
                }
                if existing.args == nil, let args = args {
                    existing.args = args
                }
                if existing.url == nil, let url = url {
                    existing.url = url
                }
                serverDict[name] = existing
            } else {
                serverDict[name] = MCPServerItem(
                    name: name,
                    type: type,
                    command: command,
                    args: args,
                    url: url,
                    description: "Discovered in \(agentLabel)",
                    enabled: enabled,
                    healthStatus: .healthy,
                    latencyMs: latency,
                    sourceAgents: [agentLabel]
                )
            }
        }

        // B. Read OpenCode MCPs (opencode.jsonc may contain comments / trailing commas)
        if FileManager.default.fileExists(atPath: opencodeConfig),
           let data = try? Data(contentsOf: URL(fileURLWithPath: opencodeConfig)),
           let json = Self.parseJsoncObject(data),
           let mcp = json["mcp"] as? [String: Any] {
            for (name, val) in mcp {
                if let dict = val as? [String: Any] {
                    let url = dict["url"] as? String
                    let isRemote = (dict["type"] as? String) == "remote" || url != nil
                    let cmdArray = dict["command"] as? [String]
                    let cmd: String? = cmdArray?.first ?? (dict["command"] as? String) ?? (isRemote ? nil : "npx")
                    let args: [String]? = cmdArray != nil && cmdArray!.count > 1 ? Array(cmdArray![1...]) : (isRemote ? nil : [])
                    let enabled = (dict["enabled"] as? Bool) ?? true

                    mergeDiscoveredServer(
                        name: name,
                        type: isRemote ? "remote" : "stdio",
                        command: cmd,
                        args: args,
                        url: url,
                        enabled: enabled,
                        latency: 6,
                        agentLabel: "OpenCode",
                        agentId: "opencode"
                    )
                }
            }
        }

        // C. Read standard mcpServers JSON configs (Antigravity, Claude Desktop, Claude Code, Cursor, Windsurf)
        let standardAgentConfigs: [(path: String, label: String, id: String, latency: Int)] = [
            (antigravityConfig, "Antigravity", "antigravity", 8),
            (claudeConfig, "Claude Desktop", "claude_desktop", 12),
            (claudeCodeConfig, "Claude Code", "claude_code", 9),
            (cursorConfig, "Cursor", "cursor", 9),
            (windsurfConfig, "Windsurf", "windsurf", 9)
        ]

        for cfg in standardAgentConfigs {
            if FileManager.default.fileExists(atPath: cfg.path),
               let data = try? Data(contentsOf: URL(fileURLWithPath: cfg.path)),
               let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
                let mcpServers = (json["mcpServers"] as? [String: Any]) ?? (json["mcp_servers"] as? [String: Any]) ?? [:]
                for (name, val) in mcpServers {
                    if let dict = val as? [String: Any] {
                        let url = (dict["url"] as? String) ?? (dict["serverUrl"] as? String)
                        let isRemote = url != nil || (dict["type"] as? String) == "remote" || (dict["type"] as? String) == "http"
                        let cmd = dict["command"] as? String
                        let args = dict["args"] as? [String]
                        let enabled = (dict["enabled"] as? Bool) ?? true
                        mergeDiscoveredServer(
                            name: name,
                            type: isRemote ? "remote" : "stdio",
                            command: cmd,
                            args: args,
                            url: url,
                            enabled: enabled,
                            latency: cfg.latency,
                            agentLabel: cfg.label,
                            agentId: cfg.id
                        )
                    }
                }
            }
        }

        // D. Also check ~/.gemini/antigravity/mcp/ folders
        let antigravityMcpDir = "\(home)/.gemini/antigravity/mcp"
        if let subdirs = try? FileManager.default.contentsOfDirectory(atPath: antigravityMcpDir) {
            for sub in subdirs where !sub.hasPrefix(".") {
                let subPath = "\(antigravityMcpDir)/\(sub)"
                var isDir: ObjCBool = false
                if FileManager.default.fileExists(atPath: subPath, isDirectory: &isDir), isDir.boolValue {
                    mergeDiscoveredServer(
                        name: sub,
                        type: "stdio",
                        command: "npx",
                        args: ["-y", "\(sub)-mcp"],
                        url: nil,
                        enabled: true,
                        latency: 5,
                        agentLabel: "Antigravity",
                        agentId: "antigravity"
                    )
                }
            }
        }

        self.servers = Array(serverDict.values).sorted(by: { $0.name < $1.name })

        // 3. Scan Real Skills (Canonical AgentHub + Plugins + Agent Links/Bridges)
        var skillDict: [String: SkillItem] = [:]
        var agentSkillSets: [String: Set<String>] = [:]

        func parseYamlSkillDescription(_ md: String, fallbackPath: String) -> String {
            let lines = md.components(separatedBy: .newlines)
            if lines.first?.trimmingCharacters(in: .whitespaces) == "---" {
                for i in 1..<lines.count {
                    let trimmed = lines[i].trimmingCharacters(in: .whitespaces)
                    if trimmed == "---" { break }
                    if trimmed.hasPrefix("description:") {
                        var inline = String(trimmed.dropFirst("description:".count)).trimmingCharacters(in: .whitespaces)
                        if inline == ">-" || inline == ">" || inline == "|-" || inline == "|" || inline.isEmpty {
                            var parts: [String] = []
                            for j in (i + 1)..<lines.count {
                                let cont = lines[j]
                                if cont.trimmingCharacters(in: .whitespaces) == "---" { break }
                                if cont.first?.isWhitespace == true && !cont.trimmingCharacters(in: .whitespaces).isEmpty {
                                    parts.append(cont.trimmingCharacters(in: .whitespaces))
                                } else if !cont.trimmingCharacters(in: .whitespaces).isEmpty {
                                    break
                                }
                            }
                            let joined = parts.joined(separator: " ")
                            if !joined.isEmpty { return joined }
                        } else {
                            if (inline.hasPrefix("\"") && inline.hasSuffix("\"")) || (inline.hasPrefix("'") && inline.hasSuffix("'")) {
                                inline = String(inline.dropFirst().dropLast())
                            }
                            if !inline.isEmpty { return inline }
                        }
                    }
                }
            }
            return "Skill synced via \(fallbackPath)"
        }

        var skillDirectories: [(path: String, origin: String, agentId: String?)] = [
            ("\(agentHubPath)/skills", "AgentHub (Central)", nil),
            ("\(home)/.config/opencode/skills", "OpenCode", "opencode"),
            ("\(home)/.claude/skills", "Claude Code", "claude_code"),
            ("\(home)/.gemini/config/skills", "Antigravity", "antigravity"),
            ("\(home)/.gemini/antigravity/skills", "Antigravity", "antigravity"),
            ("\(home)/.agents/skills", "Shared Agent Hub", nil),
            ("\(home)/.gemini/antigravity/builtin/skills", "Antigravity Built-in", "antigravity"),
            ("\(home)/.config/skillmcpsync/vault/skills", "Vault", nil)
        ]

        // Discover installed Antigravity plugin skill folders (~/.gemini/config/plugins/*/skills)
        let antigravityPluginsRoot = "\(home)/.gemini/config/plugins"
        if let plugins = try? FileManager.default.contentsOfDirectory(atPath: antigravityPluginsRoot) {
            for plug in plugins.sorted() where !plug.hasPrefix(".") {
                let pSkills = "\(antigravityPluginsRoot)/\(plug)/skills"
                var isDir: ObjCBool = false
                if FileManager.default.fileExists(atPath: pSkills, isDirectory: &isDir), isDir.boolValue {
                    skillDirectories.append((pSkills, "Plugin (\(plug))", "antigravity"))
                }
            }
        }

        // Also credit Antigravity with hub skills registered via ~/.gemini/config/skills.json
        if FileManager.default.fileExists(atPath: antigravitySkillsManifest),
           let mData = try? Data(contentsOf: URL(fileURLWithPath: antigravitySkillsManifest)),
           let mJson = (try? JSONSerialization.jsonObject(with: mData)) as? [String: Any],
           let entries = mJson["entries"] as? [[String: Any]] {
            for e in entries {
                if let rawPath = e["path"] as? String {
                    let resolved = rawPath.hasPrefix("~/") ? "\(home)/\(rawPath.dropFirst(2))" : rawPath
                    let excluded = Set((e["exclude"] as? [String]) ?? [])
                    if let names = try? FileManager.default.contentsOfDirectory(atPath: resolved) {
                        for n in names where !n.hasPrefix(".") && !excluded.contains(n) {
                            var isDir: ObjCBool = false
                            if FileManager.default.fileExists(atPath: "\(resolved)/\(n)", isDirectory: &isDir), isDir.boolValue {
                                agentSkillSets["antigravity", default: []].insert(n)
                            }
                        }
                    }
                }
            }
        }

        for item in skillDirectories {
            guard FileManager.default.fileExists(atPath: item.path),
                  let entries = try? FileManager.default.contentsOfDirectory(atPath: item.path) else { continue }
            for entry in entries where !entry.hasPrefix(".") {
                let fullPath = "\(item.path)/\(entry)"
                var isDir: ObjCBool = false
                if FileManager.default.fileExists(atPath: fullPath, isDirectory: &isDir), isDir.boolValue {
                    if let aid = item.agentId {
                        agentSkillSets[aid, default: []].insert(entry)
                    }
                    if skillDict[entry] == nil {
                        var content = ""
                        let mdPath = "\(fullPath)/SKILL.md"
                        if let mdContent = try? String(contentsOfFile: mdPath, encoding: .utf8) {
                            content = mdContent
                        }
                        var displayOrigin = item.origin
                        if item.path == "\(agentHubPath)/skills",
                           let linkDest = try? FileManager.default.destinationOfSymbolicLink(atPath: fullPath),
                           linkDest.contains("/plugins/") {
                            let parts = linkDest.components(separatedBy: "/plugins/")
                            if parts.count > 1, let plugName = parts[1].components(separatedBy: "/").first {
                                displayOrigin = "AgentHub · \(plugName)"
                            }
                        }
                        skillDict[entry] = SkillItem(
                            name: entry,
                            originServer: displayOrigin,
                            description: parseYamlSkillDescription(content, fallbackPath: item.path),
                            content: content,
                            enabled: true,
                            version: 1,
                            localPath: fullPath
                        )
                    }
                }
            }
        }

        // Count Cursor & Windsurf bridged skill catalogs if present
        let cursorBridge = "\(home)/.cursor/rules/agenthub-skills.mdc"
        if let cursorMd = try? String(contentsOfFile: cursorBridge, encoding: .utf8) {
            for line in cursorMd.components(separatedBy: .newlines) where line.hasPrefix("- **") {
                agentSkillSets["cursor", default: []].insert(line)
            }
        }
        let windsurfRules = "\(home)/.codeium/windsurf/memories/global_rules.md"
        if let wsMd = try? String(contentsOfFile: windsurfRules, encoding: .utf8),
           let sRange = wsMd.range(of: "<!-- AGENTHUB_SKILLS_START -->"),
           let eRange = wsMd.range(of: "<!-- AGENTHUB_SKILLS_END -->"),
           sRange.upperBound <= eRange.lowerBound {
            let block = String(wsMd[sRange.upperBound..<eRange.lowerBound])
            for line in block.components(separatedBy: .newlines) where line.hasPrefix("- **") {
                agentSkillSets["windsurf", default: []].insert(line)
            }
        }

        self.skills = Array(skillDict.values).sorted(by: { $0.name < $1.name })

        // Populate live MCP & skill counts onto detectedAgents
        for idx in detectedAgents.indices {
            let aid = detectedAgents[idx].id
            detectedAgents[idx].mcpCount = agentMcpCounts[aid] ?? 0
            detectedAgents[idx].skillCount = agentSkillSets[aid]?.count ?? 0
        }
        self.agents = detectedAgents

        // 4. Synthesize Tool Items
        var synthesizedTools: [ToolItem] = []
        for s in self.servers {
            synthesizedTools.append(ToolItem(
                name: s.name,
                originServer: s.sourceAgents.first ?? "local",
                namespacedName: "\(s.sourceAgents.first ?? "local"):\(s.name)",
                description: s.description ?? "MCP Server tool interface",
                transport: s.type ?? "stdio",
                enabled: s.enabled
            ))
        }
        self.tools = synthesizedTools

        // 5. Scan Real Shared Memory from Vault
        let candidateMemPaths = [
            "\(agentHubPath)/memory/shared-memory.json",
            "\(home)/.config/skillmcpsync/vault/memory/shared-memory.json",
            "\(home)/.config/skillmcpsync/vault/memory/shared_memory.json"
        ]
        if let activeMemPath = candidateMemPaths.first(where: { FileManager.default.fileExists(atPath: $0) }),
           let data = try? Data(contentsOf: URL(fileURLWithPath: activeMemPath)),
           let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
            var loadedEntries: [MemoryEntryItem] = []
            if let entries = json["entries"] as? [String: Any] {
                for (key, val) in entries {
                    if let dict = val as? [String: Any] {
                        let parts = key.split(separator: "/", maxSplits: 1)
                        let ns = (dict["namespace"] as? String) ?? (parts.count > 1 ? String(parts[0]) : "shared")
                        let k = (dict["key"] as? String) ?? (parts.count > 1 ? String(parts[1]) : key)
                        let valueStr: String = {
                            if let str = dict["value"] as? String { return str }
                            if let d = dict["value"], let dData = try? JSONSerialization.data(withJSONObject: d), let s = String(data: dData, encoding: .utf8) { return s }
                            return "\(dict["value"] ?? "")"
                        }()
                        let author = (dict["author"] as? String) ?? "agent"
                        let version = (dict["version"] as? Int) ?? 1
                        let tsDate: Date = {
                            if let ms = dict["timestamp"] as? Double {
                                return Date(timeIntervalSince1970: ms > 1_000_000_000_000 ? ms / 1000.0 : ms)
                            }
                            if let msInt = dict["timestamp"] as? Int {
                                let d = Double(msInt)
                                return Date(timeIntervalSince1970: d > 1_000_000_000_000 ? d / 1000.0 : d)
                            }
                            return Date()
                        }()
                        loadedEntries.append(MemoryEntryItem(
                            namespace: ns,
                            key: k,
                            value: valueStr,
                            author: author,
                            version: version,
                            timestamp: tsDate
                        ))
                    }
                }
            }
            self.memoryEntries = loadedEntries.sorted(by: { $0.timestamp > $1.timestamp })
            if let pads = json["scratchpads"] as? [String: [String]] {
                self.scratchpadNotes = pads
            }
        } else {
            self.memoryEntries = []
        }

        // 6. Refresh Project Memory for Current Project
        refreshProjectMemory()

        // 7. Update Overview
        updateOverview()

        // 8. Keep daemon connectivity state fresh (launch / manual refresh)
        Task { await checkDaemonConnection() }
    }

    public func setProjectPath(_ newPath: String) {
        switchProject(to: newPath)
    }

    // MARK: - Robust Project Memory Parser & Cognitive Sectors

    public func refreshProjectMemory() {
        var targetDir = currentProjectPath
        if !FileManager.default.fileExists(atPath: targetDir) {
            let home = FileManager.default.homeDirectoryForCurrentUser.path
            targetDir = recentProjects.first?.path ?? "\(home)/Documents"
        }
        currentProjectPath = targetDir

        // Audit rules
        auditProjectRules(targetDir: targetDir)

        let memPath = "\(targetDir)/AGENT_MEMORY.md"
        guard FileManager.default.fileExists(atPath: memPath),
              let content = try? String(contentsOfFile: memPath, encoding: .utf8) else {
            projectActions = []
            projectMemoryRawText = ""
            currentSectors = ProjectCognitiveSectors()
            return
        }

        projectMemoryRawText = content

        // Extract cognitive sectors
        var sectors = ProjectCognitiveSectors()
        sectors.semanticMemory = extractBetween(content: content, startMarker: "<!-- SEMANTIC_START -->", endMarker: "<!-- SEMANTIC_END -->")
        sectors.proceduralRules = extractBetween(content: content, startMarker: "<!-- PROCEDURAL_START -->", endMarker: "<!-- PROCEDURAL_END -->")
        sectors.reflectiveNotes = extractBetween(content: content, startMarker: "<!-- REFLECTIVE_START -->", endMarker: "<!-- REFLECTIVE_END -->")
        self.currentSectors = sectors

        // Parse episodic actions with multi-line decisions
        var actions: [ProjectActionItem] = []
        let lines = content.components(separatedBy: "\n")
        var currentAgent = ""
        var currentTimestamp = ""
        var currentSummary = ""
        var currentFiles: [String] = []
        var currentDecisions: [String] = []
        var isParsingDecisions = false

        for rawLine in lines {
            let line = rawLine.trimmingCharacters(in: .whitespaces)

            if line.contains("### 🔹 [") {
                if !currentSummary.isEmpty {
                    actions.append(ProjectActionItem(
                        timestampStr: currentTimestamp,
                        agent: currentAgent,
                        summary: currentSummary,
                        filesTouched: currentFiles,
                        keyDecisions: currentDecisions,
                        tags: inferTags(summary: currentSummary, files: currentFiles, decisions: currentDecisions)
                    ))
                    currentSummary = ""
                    currentFiles = []
                    currentDecisions = []
                    isParsingDecisions = false
                }

                // Reset per-action fields so values never leak from the previous action.
                currentAgent = ""
                currentTimestamp = ""

                // Parse timestamp e.g. [2026-10-25T04:14:00.000Z]
                if let start = line.range(of: "["), let end = line.range(of: "]") {
                    currentTimestamp = String(line[start.upperBound..<end.lowerBound])
                }
                // Parse agent e.g. @Antigravity
                if let atRange = line.range(of: "@") {
                    currentAgent = String(line[atRange.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
                }
            } else if line.hasPrefix("- **Summary**:") {
                isParsingDecisions = false
                currentSummary = line.replacingOccurrences(of: "- **Summary**:", with: "").trimmingCharacters(in: .whitespaces)
            } else if line.contains("**Files Touched**:") {
                isParsingDecisions = false
                let text = line.replacingOccurrences(of: "- **Files Touched**:", with: "")
                               .replacingOccurrences(of: "**Files Touched**:", with: "")
                               .trimmingCharacters(in: .whitespaces)
                let cleaned = text.replacingOccurrences(of: "`", with: "")
                currentFiles = cleaned.components(separatedBy: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
            } else if line.contains("**Key Decisions**:") {
                isParsingDecisions = true
                let inlineText = line.replacingOccurrences(of: "- **Key Decisions**:", with: "")
                                     .replacingOccurrences(of: "**Key Decisions**:", with: "")
                                     .trimmingCharacters(in: .whitespaces)
                if !inlineText.isEmpty {
                    currentDecisions.append(inlineText)
                }
            } else if isParsingDecisions && (line.hasPrefix("- ") || line.hasPrefix("* ")) {
                let bulletText = line.dropFirst(2).trimmingCharacters(in: .whitespaces)
                if !bulletText.isEmpty {
                    currentDecisions.append(bulletText)
                }
            } else if isParsingDecisions && (line.hasPrefix("### ") || line.hasPrefix("## ") || line.hasPrefix("---")) {
                isParsingDecisions = false
            }
        }

        if !currentSummary.isEmpty {
            actions.append(ProjectActionItem(
                timestampStr: currentTimestamp,
                agent: currentAgent,
                summary: currentSummary,
                filesTouched: currentFiles,
                keyDecisions: currentDecisions,
                tags: inferTags(summary: currentSummary, files: currentFiles, decisions: currentDecisions)
            ))
        }

        self.projectActions = actions

        // Update count in recent list
        if let idx = recentProjects.firstIndex(where: { $0.path == targetDir }) {
            recentProjects[idx].actionCount = actions.count
            recentProjects[idx].hasMemoryFile = true
            recentProjects[idx].lastVisited = Date()
            saveRecentProjects()
        }
    }

    private func extractBetween(content: String, startMarker: String, endMarker: String) -> String {
        guard let startRange = content.range(of: startMarker),
              let endRange = content.range(of: endMarker, range: startRange.upperBound..<content.endIndex) else {
            return ""
        }
        return String(content[startRange.upperBound..<endRange.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func inferTags(summary: String, files: [String], decisions: [String]) -> [String] {
        var tags = Set<String>()
        let combined = (summary + " " + files.joined(separator: " ") + " " + decisions.joined(separator: " ")).lowercased()

        if combined.contains("audio") || combined.contains("sound") || combined.contains("avaudio") {
            tags.insert("Audio")
        }
        if combined.contains("screen") || combined.contains("capture") || combined.contains("display") {
            tags.insert("ScreenCapture")
        }
        if combined.contains("ui") || combined.contains("view") || combined.contains("studio") || combined.contains("theme") {
            tags.insert("UI/Design")
        }
        if combined.contains("wifi") || combined.contains("wi-fi") || combined.contains("network") || combined.contains("multicast") {
            tags.insert("Network")
        }
        if combined.contains("dmg") || combined.contains("build") || combined.contains("sign") || combined.contains("release") {
            tags.insert("Build/DMG")
        }
        if combined.contains("memory") || combined.contains("agent") || combined.contains("rule") || combined.contains("directive") {
            tags.insert("Agent Memory")
        }

        return Array(tags).sorted()
    }

    private func auditProjectRules(targetDir: String) {
        var audit = ProjectRuleAudit()
        audit.hasAgentMemory = FileManager.default.fileExists(atPath: "\(targetDir)/AGENT_MEMORY.md")
        audit.hasClaudeRules = FileManager.default.fileExists(atPath: "\(targetDir)/CLAUDE.md")
        audit.hasCursorRules = FileManager.default.fileExists(atPath: "\(targetDir)/.cursorrules") || FileManager.default.fileExists(atPath: "\(targetDir)/.cursor/rules")
        audit.hasWindsurfRules = FileManager.default.fileExists(atPath: "\(targetDir)/.windsurfrules")
        audit.hasOpenCodeRules = FileManager.default.fileExists(atPath: "\(targetDir)/.opencode/rules/agent_memory.md") || FileManager.default.fileExists(atPath: "\(targetDir)/.opencode/rules/focusin_directive.md") || FileManager.default.fileExists(atPath: "\(targetDir)/.opencode/rules")
        self.currentProjectAudit = audit
    }

    // MARK: - Prompt Context Generator

    public func buildPromptContext() -> String {
        var lines: [String] = []
        let projName = currentProjectName
        lines.append("# 🧠 Agent Context Brief: \(projName)")
        lines.append("> **專案目錄 Project**: `\(currentProjectPath)`")
        lines.append("> **生成時間 Timestamp**: `\(Date())`\n")

        lines.append("## 🎯 核心開工準則 (\(projName) Directive)")
        lines.append("""
        1. 每次開工前，優先從 AGENT_MEMORY.md 與 shared memory 搜尋本專案相關：架構約束、專案約定、過往失敗方案與踩坑記錄。
        2. 每完成一輪重要決策、找到 bug 根因、確認一個架構選擇，自動寫入專案記憶庫（標記來源 Agent）。
        3. 長期高價值原則：不要記瑣碎對話，只存長期有用知識。
        """)

        if !projectActions.isEmpty {
            lines.append("\n## 🕒 最近 Agent 執行歷史 (Recent Actions)")
            for action in projectActions.prefix(3) {
                lines.append("### 🔹 @\(action.agent): \(action.summary)")
                if !action.filesTouched.isEmpty {
                    lines.append("- **異動檔案**: `\(action.filesTouched.joined(separator: "`, `"))`")
                }
                if !action.keyDecisions.isEmpty {
                    lines.append("- **核心決策**:")
                    for dec in action.keyDecisions.prefix(3) {
                        lines.append("  - \(dec)")
                    }
                }
            }
        }

        if !currentSectors.reflectiveNotes.isEmpty {
            lines.append("\n## 🚫 防踩坑與已知問題 (Avoid Gotchas)")
            let snippet = currentSectors.reflectiveNotes.components(separatedBy: "\n").prefix(20).joined(separator: "\n")
            lines.append(snippet)
        }

        return lines.joined(separator: "\n")
    }

    public func copyPromptContextToClipboard() {
        let text = buildPromptContext()
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        addLog("✔ 已複製 Agent 開工 Context 到系統剪貼簿！", isSuccess: true)
    }

    public func checkDaemonConnection() async {
        do {
            let url = daemonBaseURL.appendingPathComponent("/api/status")
            let (_, response) = try await URLSession.shared.data(from: url)
            if let httpRes = response as? HTTPURLResponse, httpRes.statusCode == 200 {
                self.isConnected = true
                self.statusMessage = "Daemon Online (port 4949)"
            } else {
                self.isConnected = false
                self.statusMessage = "原生檔案直連模式 (Direct Native Bridge)"
            }
        } catch {
            self.isConnected = false
            self.statusMessage = "原生檔案直連模式 (Direct Native Bridge)"
        }
    }

    /// Reads the daemon bearer token from ~/.config/skillmcpsync/daemon-token (plain text).
    /// Returns nil when the file is missing/empty so older daemon builds still work.
    private func daemonBearerToken() -> String? {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let tokenPath = "\(home)/.config/skillmcpsync/daemon-token"
        guard let raw = try? String(contentsOfFile: tokenPath, encoding: .utf8) else { return nil }
        let token = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return token.isEmpty ? nil : token
    }

    // MARK: - Real One-Click Cross-Agent Sync

    public func triggerSync() async {
        self.isSyncing = true
        defer { self.isSyncing = false }
        self.statusMessage = "正在執行跨 Agent 雙向全同步..."
        addLog("⚡️ 觸發跨 Agent 雙向全同步 (MCP + Skills + Memory)...")

        var syncedViaDaemon = false
        do {
            let url = daemonBaseURL.appendingPathComponent("/api/sync")
            var request = URLRequest(url: url)
            request.httpMethod = "POST"
            if let token = daemonBearerToken() {
                request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            }
            let (data, response) = try await URLSession.shared.data(for: request)
            if let httpRes = response as? HTTPURLResponse, httpRes.statusCode == 200 {
                syncedViaDaemon = true
                addLog("✔ Daemon 同步成功完成！", isSuccess: true)
                if let str = String(data: data, encoding: .utf8) {
                    addLog("回應: \(str)")
                }
            } else {
                self.isConnected = false
            }
        } catch {
            syncedViaDaemon = false
            self.isConnected = false
        }

        if !syncedViaDaemon {
            addLog("ℹ Daemon 未在背景監聽，改由本機原生引擎直接執行同步指令...")
            await executeLocalCliSync()
        }

        await checkDaemonConnection()
        refreshRealSystemState()
        self.overview.lastSyncTime = Date()
        self.statusMessage = "同步完成！所有 Agent 已獲得最新 MCP、Skills 與 Memory。"
        addLog("✔ 跨 Agent 資源同步全數完成！已更新所有設定檔。", isSuccess: true)
    }

    private func executeLocalCliSync() async {
        let projectDir = self.currentProjectPath
        await withCheckedContinuation { continuation in
            let gate = SyncContinuationGate(continuation)
            DispatchQueue.global(qos: .userInitiated).async {
                let process = Process()
                process.executableURL = URL(fileURLWithPath: "/bin/zsh")

                let home = FileManager.default.homeDirectoryForCurrentUser.path
                let possibleScriptPaths = [
                    Bundle.main.resourcePath.map { "\($0)/dist/bin.js" } ?? "",
                    "\(projectDir)/dist/bin.js",
                    "\(home)/Documents/skillmcpsync/dist/bin.js"
                ]

                var scriptPath = "\(home)/Documents/skillmcpsync/dist/bin.js"
                for p in possibleScriptPaths where !p.isEmpty && FileManager.default.fileExists(atPath: p) {
                    scriptPath = p
                    break
                }

                let cmd = """
                NVM_BIN=""
                if [ -d "$HOME/.nvm/versions/node" ]; then
                  LATEST_NODE="$(ls "$HOME/.nvm/versions/node" 2>/dev/null | sort -V | tail -n 1)"
                  if [ -n "$LATEST_NODE" ]; then
                    NVM_BIN="$HOME/.nvm/versions/node/$LATEST_NODE/bin:"
                  fi
                fi
                export PATH="${NVM_BIN}/usr/local/bin:/opt/homebrew/bin:$PATH"
                node "\(scriptPath)" sync
                """

                process.arguments = ["-l", "-c", cmd]

                let pipe = Pipe()
                process.standardOutput = pipe
                process.standardError = pipe

                // Resume exactly once: on termination, watchdog kill, or launch failure.
                process.terminationHandler = { _ in
                    let data = pipe.fileHandleForReading.readDataToEndOfFile()
                    if let output = String(data: data, encoding: .utf8), !output.isEmpty {
                        let lines = output.components(separatedBy: "\n")
                        DispatchQueue.main.async {
                            for line in lines where !line.trimmingCharacters(in: .whitespaces).isEmpty {
                                self.addLog(line)
                            }
                        }
                    }
                    gate.resumeOnce()
                }

                do {
                    try process.run()
                } catch {
                    DispatchQueue.main.async {
                        self.addLog("執行同步指令錯誤: \(error.localizedDescription)", isError: true)
                    }
                    gate.resumeOnce()
                    return
                }

                // Watchdog: never let a hung node process keep isSyncing stuck forever.
                DispatchQueue.global().asyncAfter(deadline: .now() + 120) {
                    guard process.isRunning else { return }
                    process.terminate()
                    DispatchQueue.main.async {
                        self.addLog("⚠️ 同步指令逾時 (120s)，已強制終止。", isError: true)
                    }
                    DispatchQueue.global().asyncAfter(deadline: .now() + 5) {
                        if process.isRunning {
                            kill(process.processIdentifier, SIGKILL)
                        }
                        gate.resumeOnce()
                    }
                }
            }
        }
    }

    public func addLog(_ message: String, isSuccess: Bool = false, isError: Bool = false) {
        let item = SyncLogItem(message: message, isError: isError, isSuccess: isSuccess)
        syncLogs.insert(item, at: 0)
        if syncLogs.count > 100 {
            syncLogs.removeLast()
        }
    }

    private func updateOverview() {
        let installedCount = agents.filter { $0.isInstalled }.count
        self.overview = DashboardOverview(
            vaultPath: agentHubPath,
            gitBranch: "main",
            isGitClean: true,
            totalServers: servers.count,
            totalSkills: skills.count,
            totalTools: tools.count,
            totalMemoryEntries: memoryEntries.count,
            activeAgentsCount: installedCount,
            lastSyncTime: overview.lastSyncTime
        )
    }

    // MARK: - Memory & Project Directives

    public var currentProjectDirectiveText: String {
        let name = currentProjectName
        return """
        # 🎯 \(name) 專案 Agent 開工核心準則 (\(name) Agent Directive)
        > ⚠️ 所有 Agent (OpenCode / Claude / Cursor / Windsurf) 必讀核心約束：
        > 1. 產品設計與技術方案先行：
        >    - 任何新功能必須先進行產品設計思考，評估是否需要構建 Demo 原型。
        >    - 正式編碼前，產出結構清晰的技術方案文字檔案 (TECH_PROPOSAL.txt 或 <feature>_proposal.txt)。
        > 2. 每次開工前，優先查閱專案記憶庫：
        >    - 閱讀 AGENT_MEMORY.md 與 shared memory：掌握架構約定、技術棧規範、過往失敗方案與踩坑記錄。
        > 3. 改動前編寫測試與 AI 自主重複測試：
        >    - 每次修改功能前，必須先編寫或更新相關測試用例。
        >    - 程式碼實作完成後，AI 必須自主重複運行測試指令，確保 100% 通過無回歸後方可交付，並準備人工驗證步驟。
        > 4. Git 工具與版本回溯規範 (Git Tools & Version Rollback)：
        >    - 每次改動必須 Git Commit：每完成一個獨立功能或 Bug 修復，必須立即執行清楚語意的 git commit。
        >    - 便利隨時回溯歷史版本 (Convenience to Check Back Versions)：確保使用者與 Agent 可隨時利用 git log、git diff 檢視歷史變更，並在需要時透過 git checkout / restore 安全回退版本。
        > 5. 重要決策自動記入歷程時間軸：
        >    - 每完成一輪重要決策、找到 bug 根因、確認架構選擇，自動寫入 AGENT_MEMORY.md（標記來源 Agent）。
        > 6. 長期高價值原則：不要記瑣碎對話，只存長期有用知識。
        """
    }

    public var focusinDirectiveText: String {
        return currentProjectDirectiveText
    }

    @discardableResult
    public func injectProjectDirective(toPath: String? = nil) -> Bool {
        let targetDir = toPath ?? currentProjectPath
        let rawName = URL(fileURLWithPath: targetDir).lastPathComponent
        let projectName = rawName.isEmpty ? "Project" : rawName
        var failedPaths = Set<String>()
        let directive = """
        # 🎯 \(projectName) 專案 Agent 開工核心準則 (\(projectName) Agent Directive)
        > ⚠️ **所有 Agent (OpenCode / Claude / Cursor / Windsurf) 必讀核心約束：**
        > 1. **產品設計與技術方案先行**：
        >    - 任何新功能必須先進行產品設計思考，評估是否需要構建 Demo 原型。
        >    - 正式編碼前，產出結構清晰的技術方案檔案 (`TECH_PROPOSAL.txt` 或 `<feature>_proposal.txt`)。
        > 2. **每次開工前，優先查閱專案記憶庫**：
        >    - 閱讀 `AGENT_MEMORY.md` 與 shared memory：掌握架構約定、技術棧規範、過往失敗方案與踩坑記錄。
        > 3. **改動前編寫測試與 AI 自主重複測試**：
        >    - 每次修改功能前，必須先編寫或更新相關測試用例。
        >    - 程式碼實作完成後，AI 必須自主重複運行測試指令，確保 100% 通過無回歸後方可交付，並準備人工驗證步驟。
        > 4. **Git 工具與版本回溯規範 (Git Tools & Version Rollback)**：
        >    - **每次改動必須 Git Commit**：每完成一個獨立功能或 Bug 修復，必須立即執行清楚語意的 `git commit`。
        >    - **便利隨時回溯歷史版本 (Convenience to Check Back Versions)**：確保使用者與 Agent 可隨時利用 `git log`、`git diff` 檢視歷史變更，並在需要時透過 `git checkout / restore` 安全回退版本。
        > 5. **重要決策自動記入歷程時間軸**：
        >    - 每完成一輪重要決策、找到 bug 根因、確認架構選擇，自動寫入 `AGENT_MEMORY.md`（標記來源 Agent）。
        > 6. **長期高價值原則**：
        >    - 不要記瑣碎對話，只存長期有用知識。
        """

        let mandatoryInstruction = """
        # 🧠 AGENT MEMORY MANDATORY INSTRUCTION
        > **CRITICAL WORKFLOW RULE FOR ALL CODING AGENTS (OpenCode, Claude Code, Cursor, Windsurf, Copilot):**
        > 1. **BEFORE executing tasks or generating code**: ALWAYS inspect and read `AGENT_MEMORY.md` in the project root.
        >    Review what previous agents did, active architectural decisions, and known gotchas.
        > 2. **AFTER completing tasks or making design choices**: Log your actions into the Episodic Action Timeline in `AGENT_MEMORY.md`.
        """

        for ruleFile in ["\(targetDir)/CLAUDE.md", "\(targetDir)/.cursorrules", "\(targetDir)/.windsurfrules"] {
            if !appendRule(path: ruleFile, rule: directive, signature: "\(projectName) Agent Directive") {
                failedPaths.insert(ruleFile)
            }
            if !appendRule(path: ruleFile, rule: mandatoryInstruction, signature: "AGENT MEMORY MANDATORY INSTRUCTION") {
                failedPaths.insert(ruleFile)
            }
        }

        let cursorRulesDir = "\(targetDir)/.cursor/rules"
        do {
            try FileManager.default.createDirectory(atPath: cursorRulesDir, withIntermediateDirectories: true)
        } catch {
            failedPaths.insert(cursorRulesDir)
        }
        let mdcPath = "\(cursorRulesDir)/agent-memory.mdc"
        if FileManager.default.fileExists(atPath: mdcPath) {
            if !appendRule(path: mdcPath, rule: directive, signature: "\(projectName) Agent Directive") {
                failedPaths.insert(mdcPath)
            }
            if !appendRule(path: mdcPath, rule: mandatoryInstruction, signature: "AGENT MEMORY MANDATORY INSTRUCTION") {
                failedPaths.insert(mdcPath)
            }
        } else {
            let mdc = """
            ---
            description: \(projectName) Agent Pre-Task Retrieval & Post-Decision Directive
            globs: *
            ---

            \(directive)

            \(mandatoryInstruction)
            """
            do {
                try mdc.write(toFile: mdcPath, atomically: true, encoding: .utf8)
            } catch {
                failedPaths.insert(mdcPath)
            }
        }

        let opencodeDir = "\(targetDir)/.opencode/rules"
        do {
            try FileManager.default.createDirectory(atPath: opencodeDir, withIntermediateDirectories: true)
        } catch {
            failedPaths.insert(opencodeDir)
        }
        let opencodeRulePath = "\(opencodeDir)/agent_memory.md"
        if !appendRule(path: opencodeRulePath, rule: directive, signature: "\(projectName) Agent Directive") {
            failedPaths.insert(opencodeRulePath)
        }
        if !appendRule(path: opencodeRulePath, rule: mandatoryInstruction, signature: "AGENT MEMORY MANDATORY INSTRUCTION") {
            failedPaths.insert(opencodeRulePath)
        }

        // Ensure AGENT_MEMORY.md exists
        let memFile = "\(targetDir)/AGENT_MEMORY.md"
        if !FileManager.default.fileExists(atPath: memFile) {
            let initial = """
            # 🧠 Project Agent Memory: \(projectName)

            > **專案名稱 Project**: `\(projectName)`
            > **最後更新時間 Last Updated**: `\(Date())`
            > **適用 Agents**: OpenCode, Claude Desktop, Claude Code, Cursor, Windsurf

            ---

            \(directive)

            ---

            ## 🕒 1. Episodic Action Timeline (以前的 Agent 做了些什麼)
            <!-- EPISODIC_LOG_START -->
            ### 🔹 [\(ISO8601DateFormatter().string(from: Date()))] @system
            - **Summary**: Initialized project memory & injected \(projectName) directive.
            - **Files Touched**: `AGENT_MEMORY.md`, `CLAUDE.md`, `.cursorrules`, `.windsurfrules`
            - **Key Decisions**: Enabled multi-agent memory tracking across OpenCode, Claude, Cursor, and Windsurf.

            ---

            ## 🧠 2. Semantic Memory (專案核心事實、架構與約定)
            <!-- SEMANTIC_START -->
            - **專案目標**: \(projectName)
            - **技術棧 (Tech Stack)**: 
            - **核心架構與目錄結構**: 
            <!-- SEMANTIC_END -->

            ---

            ## 🛠 3. Procedural Rules (工作規範與防踩坑指南)
            <!-- PROCEDURAL_START -->
            - **開發規範**: 遵循專案現有的程式碼格式與建置流程。
            - **測試驗證**: 每次修改後執行相應測試確保無破壞性變更。
            <!-- PROCEDURAL_END -->

            ---

            ## 🔍 4. Reflective Notes & Known Issues (反思與已知問題)
            <!-- REFLECTIVE_START -->
            - **已知問題與待辦事項**: 
            <!-- REFLECTIVE_END -->
            """
            do {
                try initial.write(toFile: memFile, atomically: true, encoding: .utf8)
            } catch {
                failedPaths.insert(memFile)
            }
        }

        refreshProjectMemory()
        if failedPaths.isEmpty {
            addLog("✔ 已將 \(projectName) 開工準則與強制閱讀規則注入至: \(targetDir)", isSuccess: true)
            statusMessage = "已成功注入 \(projectName) 專案開工準則！"
            return true
        } else {
            let failedList = failedPaths.sorted().joined(separator: ", ")
            addLog("❌ 注入專案準則部分失敗：\(failedList)", isError: true)
            statusMessage = "注入失敗：\(failedList)"
            showToast("⚠️ 部分規則注入失敗，請檢查檔案權限")
            return false
        }
    }

    public func injectFocusinPrompt(toPath: String? = nil) {
        injectProjectDirective(toPath: toPath)
    }

    // MARK: - Master Prompt Template Generator (Git Commit & Test-First Rules)

    public func generateMasterPromptTemplate(projectName: String? = nil) -> String {
        let name = projectName ?? currentProjectName
        let lang = LanguageManager.shared.currentLanguage

        switch lang {
        case .english:
            return """
            # 🚀 Master Agent Prompt & Workflow Template: \(name)
            > **Target Project**: `\(name)`
            > **Applicable Coding Agents**: OpenCode, Claude Desktop, Claude Code, Cursor, Windsurf, Copilot
            > **Role & Standard**: Senior Staff Systems Architect & Pair Programmer. High precision, zero regressions.

            ---

            ## 🔄 Standard 6-Stage Feature Engineering Lifecycle

            ### 1. 🎨 Product Design & Requirement Scoping (產品設計)
            - Before touching any code, thoroughly analyze the feature intent, user journeys, edge cases, and visual/UX interactions.
            - Clearly define: Why build this? What is the expected behavior? What are the non-goals and constraints?

            ### 2. 💡 Demo / Prototype Evaluation (評估 Demo 原型)
            - Assess whether a lightweight interactive prototype (Demo) or Proof-of-Concept is required to de-risk design assumptions and validate technical viability.

            ### 3. 📝 Technical Proposal Text File (產出技術方案 .txt 檔案)
            - Prior to writing production code, author a concise and structured technical proposal file (e.g. `TECH_PROPOSAL.txt` or `<feature>_proposal.txt`).
            - Detail the architecture diagrams, impacted modules, data structures, state flow, dependencies, and failure handling.

            ### 4. 💻 Implementation & Clean Coding (產品實現)
            - Implement production code strictly following the approved technical proposal and codebase conventions.
            - Adhere to defensive programming, clean architecture, high cohesion, low coupling, and type safety.

            ### 5. 🤖 AI Automated Repeated Testing (AI 自主重複測試)
            - The AI must autonomously run all test suites repeatedly (e.g., `npm test`, `cargo test`, `pytest`, `swift test`).
            - Ensure 100% test pass rate with zero flaky tests, zero warnings, and zero regressions before human review.

            ### 6. 👤 Human Verification Ready (準備人工驗證)
            - Provide a clear, step-by-step "Human Verification Checklist" so the user can easily perform manual validation and visual spot-checks.

            ### 7. 🔁 Continuous Modification Cycle (每次修改功能必先寫代碼與重新測試)
            - Whenever modifying an existing feature or fixing a bug, enforce the loop: write/update tests -> implement code changes -> repeatedly re-run tests until 100% verified.

            ---

            ## ⚡️ Non-Negotiable Core Workflow Rules

            ### 1. 🧪 Test-First & 100% Verification Before Delivery (測試優先與驗證保證)
            - **Mandatory Pre-requisite**: Before making any code changes, always write or update corresponding unit/integration tests covering the intended behavior and edge cases.
            - **Verification Guarantee**: Before delivering your work to the user, you MUST run all test suites and ensure 100% tests pass with zero failures and zero regressions.

            ### 2. 📦 Git Tools & Version History Rollback Protocol (Git 工具使用與版本回溯規範)
            - **Remember: Every change please Git commit!** For every distinct feature modification, bug fix, or refactor, you must execute an immediate, atomic `git commit`.
            - **Convenience to Check Back Versions**: The primary objective is to give users and agents complete convenience to check back versions, inspect line-by-line diffs, isolate regressions, and roll back safely whenever needed.
            - **Active Use of Git Tools**:
              - `git status` & `git diff`: Inspect exact modified lines before staging to avoid collateral changes.
              - `git commit -m "feat/fix/test: ..."`: Atomic commits with clear, descriptive messages. Never leave files unstaged.
              - `git log --oneline -n 10`: Inspect recent commits to easily check back version history.
              - `git checkout <hash> -- <file>` or `git restore <file>`: Conveniently check back or restore files to a previous known-good version if unexpected issues arise.

            ### 3. 🧠 Pre-Task Inspection of AGENT_MEMORY.md (開工前必讀專案記憶)
            - **Read Memory First**: Before executing instructions or generating new code, ALWAYS inspect `AGENT_MEMORY.md` in the project root and search shared memory.
            - **Prevent Regressions**: Review architectural boundaries, established tech-stack conventions, and past failed attempts or known gotchas.

            ### 4. 🕒 Post-Task Logging to Episodic Timeline (完成後回寫時間軸)
            - **Episodic Action Timeline**: Upon completing any significant task, architectural decision, or root-cause bug fix, immediately append a record to the `Episodic Action Timeline` in `AGENT_MEMORY.md` (specifying timestamp, agent name, files touched, and key decisions).

            ### 5. 🛡 Codebase Preservation & Integrity
            - Maintain documentation and existing comments unless specifically instructed otherwise.
            - Avoid introducing unnecessary heavy dependencies when native or standard libraries suffice.

            ---

            ## 📋 Task Kickoff Briefing (Copy into Agent Chat to start work)
            ```markdown
            You are working on the project "\(name)".
            Before starting any code changes:
            1. Conduct product design and evaluate if a quick demo prototype is needed.
            2. Produce a technical proposal text file (<feature>_proposal.txt).
            3. Read `AGENT_MEMORY.md` and review recent decisions and constraints.
            4. Write or update tests covering the task scope.
            5. Implement changes with precision, preserving existing code style.
            6. Repeatedly run the full test suite and confirm 100% pass before presenting the solution.
            7. Provide a concise human verification checklist.
            8. Git Tools & Version Control: Remember every change please git commit to give convenience to check back versions anytime (use git log, git diff, and atomic commits).
            9. Log your completed actions and decisions into `AGENT_MEMORY.md`.
            ```
            """
        case .simplifiedChinese:
            return """
            # 🚀 新项目 Agent 开工核心规范提示词范本: \(name)
            > **目标项目**: `\(name)`
            > **适用 Agents**: OpenCode, Claude Desktop, Claude Code, Cursor, Windsurf, Copilot
            > **执行准则**: 资深系统架构师标准，高可靠性、防御性编程、零破坏性变更。

            ---

            ## 🔄 研发标准六阶段完整生命周期 (Feature Lifecycle)

            ### 1. 🎨 阶段一：产品设计与需求梳理 (Product Design)
            - 任何新功能、组件或需求变动，必须先进行严谨的产品设计思考，梳理用户需求、交互流转、界面原型与边缘异常场景。
            - 明确「为什么做」、「达成何种预期」与「系统限制边界」。

            ### 2. 💡 阶段二：评估 Demo / 概念原型 (Demo Evaluation)
            - 评估是否有必要先行建立轻量级 Demo 或概念原型，用以验证交互构想与解除技术不确定性。

            ### 3. 📝 阶段三：给出技术方案文本文件 (Technical Proposal .txt File)
            - 在正式写主干代码前，必须输出结构清晰的技术方案文本文件（例如 `TECH_PROPOSAL.txt` 或 `<feature>_proposal.txt`）。
            - 详列架构设计、模块调用图、受影响档案、资料结构变动、依赖关系与防踩坑策略。

            ### 4. 💻 阶段四：产品实现与编写代码 (Implementation)
            - 严密依照技术方案开展代码编写，严守防守性编程原则、代码可读性与既有架构命名惯例。

            ### 5. 🤖 阶段五：AI 自主重复测试与验证 (AI Repeated Testing)
            - 编写代码完成后，AI 必须自主重复运行单元测试与自动化验证脚本（例如 `npm test`、`cargo test`、`pytest`）。
            - 确保测试 100% 全部通过、零报错、零回归，绝不交付未经自身重复测试的代码。

            ### 6. 👤 阶段六：准备最终人工验证清单 (Human Verification)
            - 交付成果时，必须附带简明清晰的「人工验证操作指南（Human Verification Checklist）」，方便用户一步步进行实际效果验收。

            ### 7. 🔁 阶段七：功能修改闭环 (每次修改功能必先写代码与重新测试)
            - 每修改一个功能之前或修复 Bug 时，均必须遵循闭环：先编写/更新测试用例 -> 实施代码修改 -> 再次重新测试验证，确保全部功能与新逻辑稳固通过。

            ---

            ## ⚡️ 不可逾越的核心开工与交付约束

            ### 1. 🧪 每次改动前必须编写/更新测试，交付前确保 100% 验证通过
            - **改动前编写测试**：在进行任何业务逻辑或程式码改动前，必须先编写或同步更新相对应的单元测试与整合测试用例。
            - **交付前全体验证**：在将成果交付给用户前，必须于本地实际运行测试命令（例如 `npm test`、`cargo test`、`pytest`），确保所有测试与验证 100% 全部通过，严禁提交未经测试的代码。

            ### 2. 📦 Git 工具使用与版本回溯规范 (Git Tools & Version Rollback)
            - **牢记：每次改动必须 Git Commit！** 每完成一个独立模块改动、Bug 修复或功能实现，必须立即执行 `git commit`。
            - **便利随刻回溯历史版本 (Convenience to Check Back Versions)**：每一次提交的根本目的，是给予用户与 Agent 随时检视历史变动、比对程式差异、排查 Regression 回归以及在必要时无损回退历史版本的最大便利。
            - **善用 Git 工具命令**：
              - `git status` 与 `git diff`：在暂存前逐行检视改动，杜绝误动不相关程式码。
              - `git commit -m "feat/fix/test: ..."`：颗粒度适中的原子化提交，绝不遗留未追踪的脏工作区。
              - `git log --oneline -n 10`：随时检视提交历程，便利快速回溯与定位历史版本。
              - `git checkout <commit_hash> -- <file>` 或 `git restore <file>`：若出现异常，可快速安全回退单一档案至已知正常版本。

            ### 3. 🧠 开工前强制查阅 AGENT_MEMORY.md 与 Shared Memory
            - **先读记忆再写代码**：在开始执行任务前，务必先完整阅读项目根目录的 `AGENT_MEMORY.md` 与跨 Agent 共享记忆库。
            - **避免重复踩坑**：确认既有系统边界、架构约定与过往失败经验，确保方案延续性。

            ### 4. 🕒 任务完成后即时回写操作历程时间轴
            - **Episodic Action Timeline**：每完成一轮关键决策、找到 Bug 根因或确认架构选择，立即将时间戳记、Agent 标籤、更动档案与核心决策记录写入 `AGENT_MEMORY.md`。

            ### 5. 🛡 尊重现有架构与保护注释完整性
            - 保留既有文件与注释，严禁任意删除未修改区块的代码或文档。
            - 采用原生标准库优先设计，不引入未经评估的冗余外部依赖。

            ---

            ## 📋 开工提示词直接复制块 (可直接贴入 Agent 对话框)
            ```markdown
            你正在负责「\(name)」专案的开发工作。
            在开始任何程式码修改前，必须严格遵守以下规范：
            1. 先进行产品设计，评估是否需要构建 Demo 原型。
            2. 给出技术方案文本档案 (<feature>_proposal.txt)。
            3. 优先查阅 `AGENT_MEMORY.md` 掌握专案上下文与过往决策。
            4. 每次改动前必须编写或更新相关测试用例。
            5. 执行程式码实作，严守防御性原则与架构约定。
            6. AI 自主重复测试，交付给使用者前必须确保所有测试与验证 100% 全部通过。
            7. 提供清晰的人工验证步骤。
            8. 善用 Git 工具并牢记：每次改动必须即时 git commit，方便随时回溯历史版本（使用 git log 与 git diff 检视）。
            9. 完成后将本次工作摘要与核心决策写入 `AGENT_MEMORY.md` 的历程时间轴。
            ```
            """
        case .traditionalChinese:
            return """
            # 🚀 新專案 Agent 開工核心規範提示詞範本: \(name)
            > **目標專案**: `\(name)`
            > **適用 Agents**: OpenCode, Claude Desktop, Claude Code, Cursor, Windsurf, Copilot
            > **執行準則**: 資深系統架構師標準，高可靠性、防禦性編程、零破壞性變更。

            ---

            ## 🔄 研發標準六階段完整生命週期 (Feature Lifecycle)

            ### 1. 🎨 階段一：產品設計與需求梳理 (Product Design)
            - 任何新功能、組件或需求變動，必須先進行嚴謹的產品設計思考，梳理使用者需求、互動流轉、介面原型與邊界異常場景。
            - 明確「為什麼做」、「達成何種預期」與「系統限制邊界」。

            ### 2. 💡 階段二：評估 Demo / 概念原型 (Demo Evaluation)
            - 評估是否有必要先行建立輕量級 Demo 或概念原型，用以驗證互動構想與消除技術不確定性。

            ### 3. 📝 階段三：給出技術方案文字檔案 (Technical Proposal .txt File)
            - 在正式寫主幹代碼前，必須輸出結構清晰的技術方案文字檔案（例如 `TECH_PROPOSAL.txt` 或 `<feature>_proposal.txt`）。
            - 詳列架構設計、模組調用圖、受影響檔案、資料結構變動、依賴關係與防踩坑策略。

            ### 4. 💻 階段四：產品實現與編寫代碼 (Implementation)
            - 嚴密依照技術方案開展程式碼編寫，嚴守防禦性編程原則、代碼可讀性與既有架構命名慣例。

            ### 5. 🤖 階段五：AI 自主重複測試與驗證 (AI Repeated Testing)
            - 編寫代碼完成後，AI 必須自主重複運行單元測試與自動化驗證腳本（例如 `npm test`、`cargo test`、`pytest`、`swift test`）。
            - 確保測試 100% 全部通過、零報錯、零回歸，絕不交付未經自身重複測試的代碼。

            ### 6. 👤 階段六：準備最終人工驗證清單 (Human Verification)
            - 交付成果時，必須附帶簡明清晰的「人工驗證操作指南（Human Verification Checklist）」，方便用戶一步步進行實際效果驗收。

            ### 7. 🔁 階段七：功能修改閉環 (每次修改功能必先寫代碼與重新測試)
            - 每修改一個功能之前或修復 Bug 時，均必須遵循閉環：先編寫/更新測試用例 -> 實施代碼修改 -> 再次重新測試驗證，確保全部功能與新邏輯穩固通過。

            ---

            ## ⚡️ 不可逾越的核心開工與交付約束

            ### 1. 🧪 每次改動前必須編寫/更新測試，交付前確保 100% 驗證通過
            - **改動前編寫測試**：在進行任何業務邏輯或程式碼改動前，必須先編寫或同步更新相對應的單元測試與整合測試用例。
            - **交付前全體驗證**：在將成果交付給用戶前，必須於本機實際執行測試指令（例如 `npm test`、`cargo test`、`pytest`），確保所有測試與驗證 100% 全部通過，嚴禁交付未經驗證的程式碼。

            ### 2. 📦 Git 工具使用與版本回溯規範 (Git Tools & Version Rollback)
            - **牢記：每次改動必須 Git Commit！** 每完成一個獨立模組改動、Bug 修復或功能實作，必須立即執行 `git commit`。
            - **便利隨時回溯歷史版本 (Convenience to Check Back Versions)**：每一次提交的核心價值在於提供使用者與 Agent 隨時調閱歷史紀錄、檢視程式碼差異、定位問題與安全回退版本的絕對便利。
            - **善用 Git 工具命令**：
              - `git status` 與 `git diff`：在暫存前逐行檢視改動，杜絕誤動不相關程式碼。
              - `git commit -m "feat/fix/test: ..."`：原子化提交，訊息清晰明確，絕不遺留未追蹤的髒工作區。
              - `git log --oneline -n 10`：隨時調閱提交歷史，便利快速回溯與檢視各版本。
              - `git checkout <commit_hash> -- <file>` 或 `git restore <file>`：若出現問題，可快速安全回退單一檔案至已知正常版本。

            ### 3. 🧠 開工前強制查閱 AGENT_MEMORY.md 與 Shared Memory
            - **先讀記憶再寫程式碼**：在開始執行任務前，務必先完整閱讀專案根目錄的 `AGENT_MEMORY.md` 與跨 Agent 共享記憶庫。
            - **避免重複踩坑**：確認既有系統邊界、架構約定與過往失敗經驗，確保方案延續性。

            ### 4. 🕒 任務完成後即時回寫操作歷程時間軸
            - **Episodic Action Timeline**：每完成一輪關鍵決策、找到 Bug 根因或確認架構選擇，立即將時間戳記、Agent 標籤、更動檔案與核心決策記錄寫入 `AGENT_MEMORY.md`。

            ### 5. 🛡 尊重現有架構與保護註解完整性
            - 保留既有文件與註解，嚴禁任意刪除未修改區塊的程式碼或文件。
            - 採用原生標準庫優先設計，不引入未經評估的冗餘外部依賴。

            ---

            ## 📋 開工提示詞直接複製塊 (可直接貼入 Agent 對話框)
            ```markdown
            你正在負責「\(name)」專案的開發工作。
            在開始任何程式碼修改前，必須嚴格遵守以下規範：
            1. 先進行產品設計，評估是否需要構建 Demo 原型。
            2. 給出技術方案文字檔案 (<feature>_proposal.txt)。
            3. 優先查閱 `AGENT_MEMORY.md` 掌握專案上下文與過往決策。
            4. 每次改動前必須編寫或更新相關測試用例。
            5. 執行程式碼實作，嚴守防禦性原則與架構約定。
            6. AI 自主重複測試，交付給使用者前必須確保所有測試與驗證 100% 全部通過。
            7. 提供清晰的人工驗證步驟。
            8. 善用 Git 工具並牢記：每次改動必須即時 git commit，方便隨時回溯歷史版本（使用 git log 與 git diff 檢視）。
            9. 完成後將本次工作摘要與核心決策寫入 `AGENT_MEMORY.md` 的歷程時間軸。
            ```
            """
        }
    }

    public func exportMasterPromptTemplate(toPath: String? = nil) -> String? {
        let targetDir = toPath ?? currentProjectPath
        let filePath = "\(targetDir)/MASTER_PROMPT.md"
        let content = generateMasterPromptTemplate(projectName: URL(fileURLWithPath: targetDir).lastPathComponent)
        do {
            try content.write(toFile: filePath, atomically: true, encoding: .utf8)
            addLog("✔ 已成功輸出 MASTER_PROMPT.md 至：\(filePath)", isSuccess: true)
            return filePath
        } catch {
            addLog("❌ 輸出 MASTER_PROMPT.md 失敗：\(error.localizedDescription)", isSuccess: false)
            return nil
        }
    }

    @discardableResult
    private func appendRule(path: String, rule: String, signature: String? = nil) -> Bool {
        let sig = signature ?? "Agent Directive"
        do {
            if FileManager.default.fileExists(atPath: path) {
                let existing = try String(contentsOfFile: path, encoding: .utf8)
                if existing.contains(sig) { return true }
                let trimmedExisting = existing.trimmingCharacters(in: .whitespacesAndNewlines)
                let updated = trimmedExisting.isEmpty ? (rule + "\n") : (trimmedExisting + "\n\n" + rule + "\n")
                try updated.write(toFile: path, atomically: true, encoding: .utf8)
            } else {
                try (rule + "\n").write(toFile: path, atomically: true, encoding: .utf8)
            }
            return true
        } catch {
            return false
        }
    }

    @discardableResult
    public func logProjectAction(agent: String, summary: String, files: String, decisions: String) -> Bool {
        let memFile = "\(currentProjectPath)/AGENT_MEMORY.md"
        guard var content = try? String(contentsOfFile: memFile, encoding: .utf8) else {
            addLog("❌ 無法讀取 \(memFile)，操作日誌未寫入。", isError: true)
            showToast("⚠️ 無法讀取 AGENT_MEMORY.md，日誌未寫入")
            return false
        }

        let dateStr = ISO8601DateFormatter().string(from: Date())
        let filesFormatted = files.isEmpty ? "" : "\n  - **Files Touched**: `\(files.replacingOccurrences(of: ",", with: "`, `"))`"

        var decisionsFormatted = ""
        if !decisions.isEmpty {
            let parts = decisions.components(separatedBy: "\n").filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty }
            if parts.count > 1 {
                decisionsFormatted = "\n  - **Key Decisions**:\n" + parts.map { "    - \($0)" }.joined(separator: "\n")
            } else {
                decisionsFormatted = "\n  - **Key Decisions**: \(decisions)"
            }
        }

        let newLog = """
        ### 🔹 [\(dateStr)] @\(agent)
        - **Summary**: \(summary)\(filesFormatted)\(decisionsFormatted)
        """

        let marker = "<!-- EPISODIC_LOG_START -->"
        if content.contains(marker) {
            content = content.replacingOccurrences(of: marker, with: "\(marker)\n\(newLog)")
        } else {
            content += "\n" + newLog
        }

        do {
            try content.write(toFile: memFile, atomically: true, encoding: .utf8)
        } catch {
            addLog("❌ 寫入 \(memFile) 失敗：\(error.localizedDescription)", isError: true)
            showToast("⚠️ 寫入 AGENT_MEMORY.md 失敗")
            return false
        }
        refreshProjectMemory()
        addLog("✔ 已將 @\(agent) 的操作日誌記錄進 \(currentProjectPath)/AGENT_MEMORY.md", isSuccess: true)
        return true
    }

    public func generateMemoryMarkdown() -> String {
        var lines: [String] = []
        lines.append("# 🧠 Multi-Agent Unified Memory & Synced Catalog")
        lines.append("> **匯出時間 Generated**: `\(Date())`")
        lines.append("> **本機同步 Agents**: OpenCode, Antigravity (Gemini), Claude Desktop, Cursor, Windsurf\n")
        lines.append("---")
        lines.append("## ⚡️ 已同步 MCP 伺服器 (Total: \(servers.count))")
        for s in servers {
            let agentsStr = s.sourceAgents.joined(separator: ", ")
            lines.append("- **\(s.name)** (\(s.type ?? "stdio")) [來源: \(agentsStr)]")
            if let cmd = s.command {
                let argsStr = (s.args ?? []).joined(separator: " ")
                lines.append("  - 指令: `\(cmd) \(argsStr)`")
            }
        }
        lines.append("\n---\n## 🛠 已同步 Skills (Total: \(skills.count))")
        for sk in skills {
            lines.append("- **\(sk.name)** [來源: \(sk.originServer)]: \(sk.description ?? "Skill")")
        }
        lines.append("\n---\n## 🗂 跨 Agent 共享記憶庫 (Shared Memory Pool)")
        if memoryEntries.isEmpty {
            lines.append("_目前共享記憶庫為空，執行任務時將自動寫入高價值決策。_")
        } else {
            for entry in memoryEntries {
                lines.append("### 🔹 [\(entry.namespace)/\(entry.key)] (v\(entry.version) by @\(entry.author))")
                lines.append("```markdown\n\(entry.value)\n```\n")
            }
        }
        lines.append("\n---\n## 🎯 跨 Agent 開工核心準則 (Universal Agent Directive)")
        lines.append("""
        1. 每次開工前，優先查閱專案 AGENT_MEMORY.md 與 shared memory：了解架構約束、專案約定、過往失敗方案與踩坑記錄。
        2. 每完成一輪重要決策、找到 bug 根因、確認一個架構選擇，自動寫入專案記憶庫（標記來源 Agent）。
        3. 長期高價值原則：不要記瑣碎對話，只存長期有用知識。
        """)
        return lines.joined(separator: "\n")
    }

    public func exportMemoryMarkdownToDesktop() -> String? {
        let md = generateMemoryMarkdown()
        let homeDir = FileManager.default.homeDirectoryForCurrentUser
        let desktopFile = homeDir.appendingPathComponent("Desktop/MEMORY.md")
        
        // Also ensure copy in AgentHub/memory
        let hubMemoryDir = URL(fileURLWithPath: "\(agentHubPath)/memory")
        try? FileManager.default.createDirectory(at: hubMemoryDir, withIntermediateDirectories: true)
        let hubMemoryFile = hubMemoryDir.appendingPathComponent("MEMORY.md")
        try? md.write(to: hubMemoryFile, atomically: true, encoding: .utf8)

        do {
            try md.write(to: desktopFile, atomically: true, encoding: .utf8)
            statusMessage = "已成功儲存 Markdown 檔至：\(desktopFile.path)"
            addLog("✔ 已匯出 MEMORY.md 至桌面及 AgentHub", isSuccess: true)
            return desktopFile.path
        } catch {
            statusMessage = "儲存失敗: \(error.localizedDescription)"
            addLog("匯出失敗: \(error.localizedDescription)", isError: true)
            return nil
        }
    }

    // MARK: - AgentHub Actions

    public func openAgentHubInFinder() {
        let url = URL(fileURLWithPath: agentHubPath)
        if !FileManager.default.fileExists(atPath: agentHubPath) {
            try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        }
        NSWorkspace.shared.open(url)
    }

    public func openSkillsInFinder() {
        let skillsPath = "\(agentHubPath)/skills"
        let url = URL(fileURLWithPath: skillsPath)
        if !FileManager.default.fileExists(atPath: skillsPath) {
            try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        }
        NSWorkspace.shared.open(url)
    }

    public func openMcpsInFinder() {
        let mcpsPath = "\(agentHubPath)/mcps"
        let url = URL(fileURLWithPath: mcpsPath)
        if !FileManager.default.fileExists(atPath: mcpsPath) {
            try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        }
        NSWorkspace.shared.open(url)
    }

    public func createNewSkill(name: String, description: String) -> Bool {
        let sanitizedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "/", with: "-")
            .replacingOccurrences(of: "\\", with: "-")
            .replacingOccurrences(of: "..", with: "")
            .replacingOccurrences(of: " ", with: "-")
            .trimmingCharacters(in: CharacterSet(charactersIn: ".-"))
            .lowercased()
        guard !sanitizedName.isEmpty else { return false }
        let skillFolder = "\(agentHubPath)/skills/\(sanitizedName)"
        let skillFile = "\(skillFolder)/SKILL.md"
        guard !FileManager.default.fileExists(atPath: skillFolder) else {
            addLog("建立 Skill 失敗：\(sanitizedName) 已存在，未覆寫。", isError: true)
            showToast("⚠️ Skill 已存在：\(sanitizedName)")
            return false
        }
        do {
            try FileManager.default.createDirectory(atPath: skillFolder, withIntermediateDirectories: true)
            let descText = description.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "Custom skill module created in AgentHub" : description
            let content = """
            ---
            name: \(sanitizedName)
            description: \(descText)
            ---

            # \(sanitizedName)

            \(descText)

            ## Guidelines & Instructions
            1. Describe instructions and best practices for agents using this skill.
            """
            try content.write(toFile: skillFile, atomically: true, encoding: .utf8)
            addLog("✔ 已成功在 AgentHub 建立新 Skill: \(sanitizedName)", isSuccess: true)
            showToast("✔ 已建立 Skill: \(sanitizedName)")
            refreshRealSystemState()
            return true
        } catch {
            addLog("建立 Skill 失敗: \(error.localizedDescription)", isError: true)
            showToast("建立失敗: \(error.localizedDescription)")
            return false
        }
    }

    public func deleteSkill(name: String) -> Bool {
        // Never allow path traversal or deletion outside the canonical AgentHub skills root.
        guard !name.isEmpty, !name.contains("/"), !name.contains("..") else { return false }
        let skillsRoot = URL(fileURLWithPath: "\(agentHubPath)/skills").standardizedFileURL.path
        let hubFolder = "\(skillsRoot)/\(name)"
        let targetFolder: String
        if FileManager.default.fileExists(atPath: hubFolder) {
            targetFolder = hubFolder
        } else if let local = skills.first(where: { $0.name == name })?.localPath,
                  !local.contains("/builtin/"),
                  !local.contains("/plugins/"),
                  FileManager.default.fileExists(atPath: local) {
            let standardized = URL(fileURLWithPath: local).standardizedFileURL.path
            guard standardized.hasPrefix(skillsRoot + "/") else {
                addLog("刪除失敗：\(name) 不在 AgentHub/skills 之下，已拒絕刪除。", isError: true)
                showToast("⚠️ 僅允許刪除 AgentHub/skills 內的 Skill")
                return false
            }
            targetFolder = standardized
        } else {
            return false
        }

        do {
            try FileManager.default.removeItem(atPath: targetFolder)
            showToast("✔ 已刪除 Skill: \(name)")
            addLog("✔ 已刪除 Skill 模組：\(name)", isSuccess: true)
            refreshRealSystemState()
            return true
        } catch {
            showToast("刪除失敗: \(error.localizedDescription)")
            addLog("刪除失敗: \(error.localizedDescription)", isError: true)
            return false
        }
    }

    public func openSkillInFinder(name: String) {
        let skillFolder = "\(agentHubPath)/skills/\(name)"
        if FileManager.default.fileExists(atPath: skillFolder) {
            NSWorkspace.shared.open(URL(fileURLWithPath: skillFolder))
        } else if let local = skills.first(where: { $0.name == name })?.localPath,
                  FileManager.default.fileExists(atPath: local) {
            NSWorkspace.shared.open(URL(fileURLWithPath: local))
        } else {
            openSkillsInFinder()
        }
    }

    // MARK: - Toast & Clipboard

    public func showToast(_ message: String) {
        toastWorkItem?.cancel()
        toastMessage = message
        let item = DispatchWorkItem { [weak self] in
            withAnimation(.easeOut(duration: 0.3)) {
                self?.toastMessage = nil
            }
        }
        toastWorkItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.5, execute: item)
    }

    public func copyToClipboard(_ text: String, toast: String? = nil) {
        let pb = NSPasteboard.general
        pb.clearContents()
        pb.setString(text, forType: .string)
        if let toast = toast {
            showToast(toast)
        }
    }

    // MARK: - MCP Server Operations

    public func addMcpServer(name: String, type: String = "stdio", command: String, args: [String], env: [String: String] = [:]) -> Bool {
        let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanName.isEmpty else { return false }
        let hubMcpFile = "\(agentHubPath)/mcps/mcp-servers.json"
        let rootMcpFile = "\(agentHubPath)/mcp-servers.json"

        var current: [String: Any] = [:]
        // Merge both canonical files (root first, hub wins) so root-only entries are never lost.
        for filePath in [rootMcpFile, hubMcpFile] {
            if FileManager.default.fileExists(atPath: filePath),
               let data = try? Data(contentsOf: URL(fileURLWithPath: filePath)),
               let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
                for (key, value) in json {
                    current[key] = value
                }
            }
        }

        var serverObj: [String: Any] = [
            "type": type,
            "command": command,
            "args": args,
            "enabled": true
        ]
        if !env.isEmpty {
            serverObj["env"] = env
        }
        current[cleanName] = serverObj

        do {
            let data = try JSONSerialization.data(withJSONObject: current, options: [.prettyPrinted, .sortedKeys])
            let hubDir = "\(agentHubPath)/mcps"
            try FileManager.default.createDirectory(atPath: hubDir, withIntermediateDirectories: true)
            try data.write(to: URL(fileURLWithPath: hubMcpFile), options: .atomic)
            try data.write(to: URL(fileURLWithPath: rootMcpFile), options: .atomic)

            showToast("✔ 已新增 MCP: \(cleanName)")
            addLog("✔ 已在 AgentHub 新增 MCP 伺服器：\(cleanName)", isSuccess: true)
            refreshRealSystemState()
            return true
        } catch {
            showToast("新增失敗: \(error.localizedDescription)")
            addLog("新增 MCP 失敗：\(error.localizedDescription)", isError: true)
            return false
        }
    }

    public func removeMcpServer(name: String) -> Bool {
        let hubMcpFile = "\(agentHubPath)/mcps/mcp-servers.json"
        let rootMcpFile = "\(agentHubPath)/mcp-servers.json"
        var changed = false

        for filePath in [hubMcpFile, rootMcpFile] {
            if FileManager.default.fileExists(atPath: filePath),
               let data = try? Data(contentsOf: URL(fileURLWithPath: filePath)),
               var json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
                if json.removeValue(forKey: name) != nil {
                    if let updatedData = try? JSONSerialization.data(withJSONObject: json, options: [.prettyPrinted, .sortedKeys]) {
                        try? updatedData.write(to: URL(fileURLWithPath: filePath), options: .atomic)
                        changed = true
                    }
                }
            }
        }

        if changed {
            showToast("✔ 已移除 MCP: \(name)")
            addLog("✔ 已自 AgentHub 移除 MCP 伺服器：\(name)", isSuccess: true)
            refreshRealSystemState()
            return true
        } else {
            showToast("移除失敗：找不到或無法編輯")
            return false
        }
    }

    public func toggleMcpServer(name: String) -> Bool {
        let hubMcpFile = "\(agentHubPath)/mcps/mcp-servers.json"
        let rootMcpFile = "\(agentHubPath)/mcp-servers.json"

        // 1. Read the canonical state ONCE (hub first, then root, then discovered servers).
        var canonicalEnabled: Bool?
        for filePath in [hubMcpFile, rootMcpFile] {
            if FileManager.default.fileExists(atPath: filePath),
               let data = try? Data(contentsOf: URL(fileURLWithPath: filePath)),
               let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
               let srv = json[name] as? [String: Any] {
                canonicalEnabled = (srv["enabled"] as? Bool) ?? true
                break
            }
        }
        if canonicalEnabled == nil, let existing = servers.first(where: { $0.name == name }) {
            canonicalEnabled = existing.enabled
        }
        guard let currentEnabled = canonicalEnabled else { return false }
        let newStatus = !currentEnabled

        // 2. Merge both files (root first, hub wins) and write the SAME value to both.
        var merged: [String: Any] = [:]
        for filePath in [rootMcpFile, hubMcpFile] {
            if FileManager.default.fileExists(atPath: filePath),
               let data = try? Data(contentsOf: URL(fileURLWithPath: filePath)),
               let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
                for (key, value) in json {
                    merged[key] = value
                }
            }
        }

        var srvObj = (merged[name] as? [String: Any]) ?? [:]
        if srvObj.isEmpty, let existing = servers.first(where: { $0.name == name }) {
            srvObj["type"] = existing.type ?? "stdio"
            if let cmd = existing.command { srvObj["command"] = cmd }
            if let args = existing.args { srvObj["args"] = args }
            if let url = existing.url { srvObj["url"] = url }
            if let env = existing.env { srvObj["env"] = env }
        }
        srvObj["enabled"] = newStatus
        merged[name] = srvObj

        do {
            let data = try JSONSerialization.data(withJSONObject: merged, options: [.prettyPrinted, .sortedKeys])
            let hubDir = "\(agentHubPath)/mcps"
            try FileManager.default.createDirectory(atPath: hubDir, withIntermediateDirectories: true)
            try data.write(to: URL(fileURLWithPath: hubMcpFile), options: .atomic)
            try data.write(to: URL(fileURLWithPath: rootMcpFile), options: .atomic)
        } catch {
            showToast("切換失敗: \(error.localizedDescription)")
            addLog("切換 MCP 狀態失敗：\(error.localizedDescription)", isError: true)
            return false
        }

        let statusStr = newStatus ? "已啟用" : "已停用"
        showToast("✔ \(name) \(statusStr)")
        addLog("✔ MCP 伺服器 \(name) \(statusStr)")
        refreshRealSystemState()
        return true
    }

    public func copyMcpJson(name: String) {
        if let srv = servers.first(where: { $0.name == name }) {
            var dict: [String: Any] = [
                "type": srv.type ?? "stdio"
            ]
            if let url = srv.url, !url.isEmpty {
                dict["url"] = url
            }
            if let cmd = srv.command, !cmd.isEmpty {
                dict["command"] = cmd
                dict["args"] = srv.args ?? []
            }
            if let data = try? JSONSerialization.data(withJSONObject: [name: dict], options: [.prettyPrinted, .sortedKeys]),
               let str = String(data: data, encoding: .utf8) {
                copyToClipboard(str, toast: "✔ 已複製 \(name) 配置 JSON")
                return
            }
        }
        showToast("找不到伺服器配置")
    }

    // MARK: - External Launchers

    public func openProjectInFinder(path: String? = nil) {
        let p = path ?? currentProjectPath
        NSWorkspace.shared.open(URL(fileURLWithPath: p))
    }

    public func openProjectInTerminal(path: String? = nil) {
        let p = path ?? currentProjectPath
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/open")
        process.arguments = ["-a", "Terminal", p]
        do {
            try process.run()
            showToast("✔ 已在終端機中開啟專案")
        } catch {
            showToast("開啟終端機失敗: \(error.localizedDescription)")
        }
    }

    public func openAgentConfigInFinder(agentId: String) {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let targetPath: String
        switch agentId.lowercased() {
        case "opencode":
            targetPath = "\(home)/.config/opencode"
        case "antigravity":
            targetPath = "\(home)/.gemini/config"
        case "claude", "claude_desktop":
            targetPath = "\(home)/Library/Application Support/Claude"
        case "claude_code":
            targetPath = "\(home)/.claude"
        case "cursor":
            targetPath = "\(home)/.cursor"
        case "windsurf":
            targetPath = "\(home)/.codeium/windsurf"
        default:
            targetPath = agentHubPath
        }
        if FileManager.default.fileExists(atPath: targetPath) {
            NSWorkspace.shared.open(URL(fileURLWithPath: targetPath))
        } else {
            showToast("目錄尚未建立或未安裝：\(agentId)")
        }
    }
}
