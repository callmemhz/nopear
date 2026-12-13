import Darwin
import Foundation

public enum LocalWorkerStatus: Equatable, Sendable {
    case stopped
    case bootstrapping(step: String)
    case starting
    case running(pid: Int32)
    case externalRunning(pid: Int32, launchdLabel: String?)
    case error(message: String)

    public var isOnlineOrRunning: Bool {
        switch self {
        case .running, .externalRunning:
            return true
        default:
            return false
        }
    }

    public var shortLabel: String {
        switch self {
        case .stopped:
            return "未启动"
        case .bootstrapping(let step):
            return step
        case .starting:
            return "正在启动…"
        case .running(let pid):
            return "客户端托管运行中 (PID \(pid))"
        case .externalRunning(let pid, let label):
            if let label {
                return "外部服务运行中 (\(label) · PID \(pid))"
            }
            return "外部进程运行中 (PID \(pid))"
        case .error(let msg):
            return "异常：\(msg)"
        }
    }
}

/// Supervises the local `@nopear/worker` child process directly inside `NoPear.app`
/// so the user never needs to manage launchd / terminal commands manually.
@MainActor
public final class LocalWorkerSupervisor: ObservableObject {
    @Published public private(set) var status: LocalWorkerStatus = .stopped
    @Published public private(set) var localWorkerId: String?
    @Published public private(set) var recentLogs: [String] = []
    @Published public var autoStartEnabled: Bool {
        didSet {
            defaults.set(autoStartEnabled, forKey: Self.autoStartKey)
        }
    }
    @Published public var preventSleepEnabled: Bool {
        didSet {
            defaults.set(preventSleepEnabled, forKey: Self.preventSleepKey)
            syncCaffeinateProcess()
        }
    }

    private static let autoStartKey = "nopear.macos.localWorker.autoStart"
    private static let preventSleepKey = "nopear.macos.localWorker.preventSleep"
    private static let maxLogLines = 250

    private let defaults: UserDefaults
    private let nopearHomeURL: URL
    private let managedInstallURL: URL
    private var childProcess: Process?
    private var ownsSpawnedWorker = false
    private var caffeinateProcess: Process?
    private var restartTask: Task<Void, Never>?
    private var monitorTimer: Timer?
    private var intentionalStop = false
    private var currentSaasUrl: String = ""
    private var offlineObservedTicks: Int = 0

    /// Callback provided by `AppStore` to mint a one-time `installCode` when this Mac isn't claimed yet.
    public var issueInstallCode: ((_ label: String) async throws -> String)?
    /// Callback provided by `AppStore` to check if `workerId` is already claimed on the active SaaS account.
    public var isWorkerClaimedOnAccount: ((_ workerId: String) -> Bool)?
    /// Callback provided by `AppStore` to check whether SaaS currently sees `workerId` online (nil = still syncing).
    public var isWorkerOnlineOnSaas: ((_ workerId: String) -> Bool?)?

    public init(
        defaults: UserDefaults = .standard,
        nopearHomeURL: URL = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".nopear", isDirectory: true),
        managedInstallURL: URL = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".nopear-worker", isDirectory: true)
    ) {
        self.defaults = defaults
        self.nopearHomeURL = nopearHomeURL
        self.managedInstallURL = managedInstallURL

        if defaults.object(forKey: Self.autoStartKey) == nil {
            self.autoStartEnabled = true
        } else {
            self.autoStartEnabled = defaults.bool(forKey: Self.autoStartKey)
        }
        self.preventSleepEnabled = defaults.bool(forKey: Self.preventSleepKey)

        refreshIdentityAndExternalState()
        loadInitialLogTail()
        syncCaffeinateProcess()

        self.monitorTimer = Timer.scheduledTimer(withTimeInterval: 4.0, repeats: true) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.periodicHealthCheck()
            }
        }
    }

    // MARK: - Identity & External Process Detection

    private struct IdentityFile: Decodable {
        var workerId: String
        var saasUrl: String?
    }

    public func refreshIdentityAndExternalState() {
        let idFile = nopearHomeURL.appendingPathComponent("identity.json")
        if let data = try? Data(contentsOf: idFile),
           let parsed = try? JSONDecoder().decode(IdentityFile.self, from: data) {
            self.localWorkerId = parsed.workerId
        }

        // If our own managed child is running, keep `.running`
        if let proc = childProcess, proc.isRunning {
            status = .running(pid: proc.processIdentifier)
            return
        }

        // Check `<home>/worker.pid` for an external worker (e.g. legacy launchd service)
        if let extPid = Self.readAliveExternalPid(homeURL: nopearHomeURL, excludingPid: childProcess?.processIdentifier) {
            let label = Self.detectLoadedLaunchdLabel()
            status = .externalRunning(pid: extPid, launchdLabel: label)
        } else if case .externalRunning = status {
            status = .stopped
        }
    }

    nonisolated public static func isPidAlive(_ pid: Int32) -> Bool {
        guard pid > 1 else { return false }
        if kill(pid, 0) == 0 {
            return true
        }
        return errno == EPERM
    }

    nonisolated public static func readAliveExternalPid(homeURL: URL, excludingPid: Int32? = nil) -> Int32? {
        let pidURL = homeURL.appendingPathComponent("worker.pid")
        guard let raw = try? String(contentsOf: pidURL, encoding: .utf8)
            .trimmingCharacters(in: .whitespacesAndNewlines),
              let pid = Int32(raw),
              pid != excludingPid,
              isPidAlive(pid) else {
            return nil
        }
        return pid
    }

    nonisolated public static func detectLoadedLaunchdLabel() -> String? {
        let candidates = ["dev.nopear.worker", "dev.nopear.worker-src"]
        let fm = FileManager.default
        let agentsDir = fm.homeDirectoryForCurrentUser.appendingPathComponent("Library/LaunchAgents")
        for label in candidates {
            let plist = agentsDir.appendingPathComponent("\(label).plist")
            if fm.fileExists(atPath: plist.path) {
                return label
            }
        }
        return nil
    }

    private func periodicHealthCheck() {
        refreshIdentityAndExternalState()
        guard let wid = localWorkerId,
              !currentSaasUrl.isEmpty,
              let saasOnline = isWorkerOnlineOnSaas?(wid) else {
            offlineObservedTicks = 0
            return
        }
        if saasOnline {
            offlineObservedTicks = 0
            return
        }
        if case .running = status {
            offlineObservedTicks += 1
            // 7 ticks × 4s = ~28s local process running while SaaS sees it offline → auto-restart tunnel
            if offlineObservedTicks >= 7 {
                offlineObservedTicks = 0
                appendLog("[NoPearMac] 检测到本机 Worker 进程存活但 SaaS 隧道离线超过 28s，自动重连…")
                let url = currentSaasUrl
                Task { await restart(saasUrl: url) }
            }
        } else {
            offlineObservedTicks = 0
        }
    }

    // MARK: - Locate or Bootstrap Worker Workspace

    /// Finds an existing valid worker root (dev repo checkout or `~/.nopear-worker`), or nil if bootstrap is needed.
    public func locateExistingWorkerRoot() -> URL? {
        let fm = FileManager.default
        var candidates: [URL] = []

        // 1) Standard managed directory `~/.nopear-worker`
        candidates.append(managedInstallURL)

        // 2) If running from a source repo checkout (e.g. ~/src/nopear), allow running directly from it!
        let homeSrc = fm.homeDirectoryForCurrentUser.appendingPathComponent("src/nopear", isDirectory: true)
        candidates.append(homeSrc)

        // 3) Relative to bundle path if running `macos/build/NoPear.app` inside repo
        let bundleRepo = Bundle.main.bundleURL
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        candidates.append(bundleRepo)

        for dir in candidates {
            let mainTs = dir.appendingPathComponent("worker/src/main.ts").path
            let nodeModules = dir.appendingPathComponent("node_modules").path
            if fm.fileExists(atPath: mainTs) && fm.fileExists(atPath: nodeModules) {
                return dir
            }
        }
        return nil
    }

    // MARK: - Start / Stop / Restart / Takeover from launchd

    public func ensureStartedIfEnabled(saasUrl: String) async {
        self.currentSaasUrl = saasUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        refreshIdentityAndExternalState()
        guard autoStartEnabled else { return }
        if status.isOnlineOrRunning { return }
        if case .starting = status { return }
        if case .bootstrapping = status { return }
        await start(saasUrl: currentSaasUrl)
    }

    public func start(saasUrl: String) async {
        let cleanSaas = saasUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanSaas.isEmpty else {
            status = .error(message: "缺少 SaaS 地址")
            return
        }
        self.currentSaasUrl = cleanSaas
        intentionalStop = false
        restartTask?.cancel()

        refreshIdentityAndExternalState()
        if case .externalRunning = status {
            appendLog("[NoPearMac] 检测到外部 Worker 已在运行，跳过重复启动。")
            return
        }
        if let proc = childProcess, proc.isRunning {
            status = .running(pid: proc.processIdentifier)
            return
        }

        // 1) Locate or bootstrap worker files
        var workerRoot = locateExistingWorkerRoot()
        if workerRoot == nil {
            do {
                try await bootstrapWorkerFiles(saasUrl: cleanSaas)
                workerRoot = locateExistingWorkerRoot()
            } catch {
                status = .error(message: error.localizedDescription)
                appendLog("[NoPearMac] 自动初始化 Worker 失败：\(error.localizedDescription)")
                return
            }
        }
        guard let rootDir = workerRoot else {
            status = .error(message: "未找到可用的 Worker 运行目录")
            return
        }

        status = .starting

        // 2) Check if this machine needs an auto-claim installCode
        var installCode: String?
        let idURL = nopearHomeURL.appendingPathComponent("identity.json")
        let existingIdentity = (try? Data(contentsOf: idURL)).flatMap { try? JSONDecoder().decode(IdentityFile.self, from: $0) }
        let alreadyClaimed: Bool = {
            guard let existing = existingIdentity else { return false }
            if let recordedUrl = existing.saasUrl, !recordedUrl.isEmpty,
               recordedUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/")) != cleanSaas.trimmingCharacters(in: CharacterSet(charactersIn: "/")) {
                return false
            }
            return isWorkerClaimedOnAccount?(existing.workerId) ?? true
        }()

        if !alreadyClaimed, let issuer = issueInstallCode {
            let hostLabel = Host.current().localizedName ?? ProcessInfo.processInfo.hostName
            if let code = try? await issuer(hostLabel) {
                installCode = code
                appendLog("[NoPearMac] 已自动申请本机免扫码认领码 (\(hostLabel))")
            }
        }

        // 3) Spawn worker inside user's interactive login zsh so PATH (node, claude, codex, agy, pi) matches Terminal
        do {
            try spawnWorkerProcess(rootDir: rootDir, saasUrl: cleanSaas, installCode: installCode)
        } catch {
            status = .error(message: error.localizedDescription)
            appendLog("[NoPearMac] 启动 Worker 进程失败：\(error.localizedDescription)")
        }
    }

    public func stop() {
        intentionalStop = true
        restartTask?.cancel()
        restartTask = nil
        terminateChildProcess()
        refreshIdentityAndExternalState()
        if !status.isOnlineOrRunning {
            status = .stopped
        }
    }

    public func restart(saasUrl: String) async {
        stop()
        try? await Task.sleep(nanoseconds: 400_000_000)
        await start(saasUrl: saasUrl)
    }

    /// Unloads legacy `launchd` worker plist(s), disables them so macOS doesn't run a separate daemon, and starts app-managed worker!
    public func takeoverFromLaunchd(saasUrl: String) async {
        let uid = getuid()
        let fm = FileManager.default
        let agentsDir = fm.homeDirectoryForCurrentUser.appendingPathComponent("Library/LaunchAgents")
        let backupDir = nopearHomeURL.appendingPathComponent("disabled-launchagents", isDirectory: true)
        try? fm.createDirectory(at: backupDir, withIntermediateDirectories: true)

        for label in ["dev.nopear.worker", "dev.nopear.worker-src"] {
            let plist = agentsDir.appendingPathComponent("\(label).plist")
            _ = Self.runSyncCommand("/bin/launchctl", args: ["bootout", "gui/\(uid)/\(label)"])
            if fm.fileExists(atPath: plist.path) {
                let dst = backupDir.appendingPathComponent("\(label).plist.bak")
                try? fm.removeItem(at: dst)
                try? fm.moveItem(at: plist, to: dst)
                appendLog("[NoPearMac] 已停用并移出后台服务 \(label).plist → ~/.nopear/disabled-launchagents/")
            }
        }

        // Wait up to 2.5s for the old worker to release worker.pid
        for _ in 0..<10 {
            if Self.readAliveExternalPid(homeURL: nopearHomeURL) == nil { break }
            try? await Task.sleep(nanoseconds: 250_000_000)
        }

        autoStartEnabled = true
        refreshIdentityAndExternalState()
        await start(saasUrl: saasUrl)
    }

    /// Synchronous cleanup on app termination (`⌘Q`).
    public func shutdownOnAppQuit() {
        intentionalStop = true
        restartTask?.cancel()
        monitorTimer?.invalidate()
        terminateChildProcess()
        stopCaffeinateProcess()
    }

    // MARK: - Bootstrap & Process Spawning Internals

    private func bootstrapWorkerFiles(saasUrl: String) async throws {
        status = .bootstrapping(step: "正在下载并初始化本机 Worker 运行环境…")
        appendLog("[NoPearMac] 首次初始化本机 Worker 到 \(managedInstallURL.path)…")

        let destPath = managedInstallURL.path
        let script = """
        set -eo pipefail
        export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
        [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh" || true
        export PATH="$HOME/.npm-global/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

        node_ok() {
          command -v node >/dev/null 2>&1 &&
          node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)'
        }
        if ! node_ok; then
          if [ ! -s "$NVM_DIR/nvm.sh" ]; then
            curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
          fi
          . "$NVM_DIR/nvm.sh"
          nvm install 22
          nvm use 22 >/dev/null
        fi

        mkdir -p "\(destPath)"
        curl -fsSL "\(saasUrl)/install/worker.tgz" | tar -xzf - -C "\(destPath)"
        cd "\(destPath)"
        npm install -w @nopear/worker --include-workspace-root
        """

        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: "/bin/zsh")
            proc.arguments = ["-lic", script]

            let pipe = Pipe()
            proc.standardOutput = pipe
            proc.standardError = pipe

            pipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
                let data = handle.availableData
                guard !data.isEmpty, let str = String(data: data, encoding: .utf8) else { return }
                Task { @MainActor [weak self] in
                    self?.appendLogChunk(str)
                }
            }

            proc.terminationHandler = { finished in
                pipe.fileHandleForReading.readabilityHandler = nil
                if finished.terminationStatus == 0 {
                    cont.resume()
                } else {
                    cont.resume(throwing: BridgeInvokeError(
                        code: "bootstrap_failed",
                        message: "初始化 Worker 退出码 \(finished.terminationStatus)，请查看日志",
                        status: nil
                    ))
                }
            }

            do {
                try proc.run()
            } catch {
                pipe.fileHandleForReading.readabilityHandler = nil
                cont.resume(throwing: error)
            }
        }
    }

    private func spawnWorkerProcess(rootDir: URL, saasUrl: String, installCode: String?) throws {
        let workerDir = rootDir.appendingPathComponent("worker", isDirectory: true)
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/bin/zsh")
        proc.currentDirectoryURL = workerDir

        // Run inside login zsh and `exec` into node/npm so signals reach the worker process cleanly!
        let cmd = """
        export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
        [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh" || true
        export PATH="$HOME/.npm-global/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
        if [ -x "../node_modules/.bin/tsx" ]; then
          exec ../node_modules/.bin/tsx --env-file-if-exists=.env src/main.ts
        else
          exec npm start
        fi
        """
        proc.arguments = ["-lc", cmd]

        var env = ProcessInfo.processInfo.environment
        env["NOPEAR_SAAS_URL"] = saasUrl
        env["NOPEAR_SERVICE"] = "launchd" // allows clean self-update swap when running from ~/.nopear-worker
        if let installCode, !installCode.isEmpty {
            env["NOPEAR_INSTALL_CODE"] = installCode
        } else {
            env.removeValue(forKey: "NOPEAR_INSTALL_CODE")
        }
        proc.environment = env

        let pipe = Pipe()
        proc.standardOutput = pipe
        proc.standardError = pipe

        let logFileURL = nopearHomeURL.appendingPathComponent("worker.log")
        try? FileManager.default.createDirectory(at: nopearHomeURL, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        if !FileManager.default.fileExists(atPath: logFileURL.path) {
            FileManager.default.createFile(atPath: logFileURL.path, contents: nil)
        }
        let logHandle = try? FileHandle(forWritingTo: logFileURL)
        _ = try? logHandle?.seekToEnd()

        pipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            guard !data.isEmpty else { return }
            try? logHandle?.write(contentsOf: data)
            if let text = String(data: data, encoding: .utf8) {
                Task { @MainActor [weak self] in
                    self?.appendLogChunk(text)
                }
            }
        }

        proc.terminationHandler = { [weak self] finished in
            pipe.fileHandleForReading.readabilityHandler = nil
            try? logHandle?.close()
            let code = finished.terminationStatus
            Task { @MainActor [weak self] in
                self?.handleChildTermination(exitCode: code)
            }
        }

        try proc.run()
        self.childProcess = proc
        self.ownsSpawnedWorker = true
        self.status = .running(pid: proc.processIdentifier)
        appendLog("[NoPearMac] 本机 Worker 已启动 (PID \(proc.processIdentifier)) → \(saasUrl)")

        // Refresh identity shortly after first boot creates identity.json
        Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 1_200_000_000)
            self?.refreshIdentityAndExternalState()
        }
    }

    private func handleChildTermination(exitCode: Int32) {
        self.childProcess = nil
        if intentionalStop {
            status = .stopped
            appendLog("[NoPearMac] 本机 Worker 已停止。")
            return
        }

        // Exit code 78 = EX_CONFIG (permanent registration rejection) -> do not infinite-loop
        if exitCode == 78 {
            status = .error(message: "注册被服务器拒绝 (exit 78)，请重新认领或检查配置")
            appendLog("[NoPearMac] Worker 注册被拒绝 (exit 78)，已停止自动重启。")
            return
        }

        // Exit code 75 = UPDATE_EXIT_CODE (new version swapped in) -> immediate restart!
        let delaySec: UInt64 = (exitCode == 75) ? 1 : 4
        appendLog("[NoPearMac] Worker 退出 (code \(exitCode))，将在 \(delaySec) 秒后自动拉起…")
        status = .starting
        let url = currentSaasUrl
        restartTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: delaySec * 1_000_000_000)
            guard !Task.isCancelled, let self, !self.intentionalStop else { return }
            await self.start(saasUrl: url)
        }
    }

    private func terminateChildProcess() {
        let wasOwned = ownsSpawnedWorker
        ownsSpawnedWorker = false
        guard let proc = childProcess else { return }
        self.childProcess = nil
        let pid = proc.processIdentifier
        if proc.isRunning {
            proc.terminate()
        }
        if wasOwned, let recorded = Self.readAliveExternalPid(homeURL: nopearHomeURL), recorded != pid {
            _ = kill(recorded, SIGTERM)
        }
    }

    // MARK: - Prevent System Sleep (`caffeinate`)

    private func syncCaffeinateProcess() {
        if preventSleepEnabled {
            guard caffeinateProcess?.isRunning != true else { return }
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: "/usr/bin/caffeinate")
            // `-i` prevent idle system sleep, `-w <our_pid>` automatically exits if NoPearMac ever dies!
            proc.arguments = ["-i", "-w", "\(ProcessInfo.processInfo.processIdentifier)"]
            try? proc.run()
            caffeinateProcess = proc
        } else {
            stopCaffeinateProcess()
        }
    }

    private func stopCaffeinateProcess() {
        if let proc = caffeinateProcess, proc.isRunning {
            proc.terminate()
        }
        caffeinateProcess = nil
    }

    // MARK: - Log Ring Buffer

    private func loadInitialLogTail() {
        let logURL = nopearHomeURL.appendingPathComponent("worker.log")
        guard let handle = try? FileHandle(forReadingFrom: logURL) else { return }
        defer { try? handle.close() }
        if let end = try? handle.seekToEnd(), end > 16_384 {
            try? handle.seek(toOffset: end - 16_384)
        } else {
            try? handle.seek(toOffset: 0)
        }
        if let data = try? handle.readToEnd(), let str = String(data: data, encoding: .utf8) {
            let lines = str.components(separatedBy: .newlines).filter { !$0.isEmpty }
            recentLogs = Array(lines.suffix(Self.maxLogLines))
        }
    }

    private func appendLog(_ line: String) {
        recentLogs.append(line)
        if recentLogs.count > Self.maxLogLines {
            recentLogs.removeFirst(recentLogs.count - Self.maxLogLines)
        }
    }

    private func appendLogChunk(_ chunk: String) {
        let lines = chunk.components(separatedBy: .newlines)
        for line in lines where !line.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            appendLog(line)
        }
    }

    nonisolated private static func runSyncCommand(_ launchPath: String, args: [String]) -> Int32 {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: launchPath)
        p.arguments = args
        p.standardOutput = Pipe()
        p.standardError = Pipe()
        do {
            try p.run()
            p.waitUntilExit()
            return p.terminationStatus
        } catch {
            return -1
        }
    }
}
