import AppKit
import Combine
import Foundation

public enum MainNavTab: String, CaseIterable, Identifiable, Sendable {
    case workbench = "工作台"
    case board = "看板"
    case machines = "机器"
    case projects = "项目"
    case memory = "共享记忆"
    case settings = "设置"

    public var id: String { rawValue }

    public var systemImage: String {
        switch self {
        case .workbench: return "rectangle.split.2x1"
        case .board: return "rectangle.3.group"
        case .machines: return "server.rack"
        case .projects: return "folder"
        case .memory: return "book.closed"
        case .settings: return "gearshape"
        }
    }
}

public struct NativeStatusSnapshot: Equatable, Sendable {
    public var unreadCount: Int
    public var runningCount: Int
    public var promptCount: Int
    public var topSessions: [SessionModel]

    public init(unreadCount: Int, runningCount: Int, promptCount: Int, topSessions: [SessionModel]) {
        self.unreadCount = unreadCount
        self.runningCount = runningCount
        self.promptCount = promptCount
        self.topSessions = topSessions
    }
}

@MainActor
public final class AppStore: ObservableObject {
    @Published public private(set) var isBooted = false
    @Published public private(set) var auth: AuthSlice = .initial
    @Published public private(set) var machines: [MachineModel] = []
    @Published public private(set) var workerInfo: [String: WorkerInfoModel] = [:]
    @Published public private(set) var sessions: [SessionModel] = []
    @Published public private(set) var projects: [ProjectModel] = []
    @Published public private(set) var cards: [CardModel] = []
    @Published public private(set) var board: BoardColumnsModel = .empty
    @Published public private(set) var timelines: [String: TimelineSlice] = [:]
    @Published public private(set) var drafts: [String: String] = [:]
    @Published public private(set) var unreadByKey: [String: EngineNoticeModel] = [:]
    @Published public private(set) var blobDataCache: [String: Data] = [:]

    @Published public var activeTab: MainNavTab = .workbench
    @Published public var sidebarVisible: Bool = true
    @Published public var showNewSessionSheet: Bool = false
    @Published public var newSessionInitialWorkerId: String?
    @Published public var newSessionInitialProjectId: String?
    @Published public var newSessionTargetPaneId: String?
    @Published public var pendingClaim: (workerId: String, token: String)?
    @Published public var localBannerError: String?

    /// Hook set by the Workbench to route external session opens (from Tray, Notifications, Board cards).
    public var onRequestOpenSession: ((_ ref: SessionRef, _ split: SplitDirection?) -> Void)?
    public var onRequestNewSessionDraft: ((_ workerId: String?, _ projectId: String?, _ inNewSplit: Bool) -> Void)?
    /// Hook set by AppDelegate to update Dock badge + Menu Bar status item.
    public var onStatusSnapshotChanged: ((NativeStatusSnapshot) -> Void)?
    /// Hook set by AppDelegate to post macOS user notifications.
    public var onPostNotification: ((EngineNoticeModel) -> Void)?

    public private(set) var runtime: JSCEngineRuntime!
    public let localWorker: LocalWorkerSupervisor
    private let enableLocalWorkerAutoStart: Bool
    private var hasReceivedMachinesList = false
    private var workerCancellable: AnyCancellable?
    private var openPaneRefCounts: [String: Int] = [:]
    private var inFlightBlobs: Set<String> = []
    private let unreadDefaultsKey = "nopear.macos.unread.v1"

    public init(
        storage: EngineStorageSuite = .macOSDefault(),
        autoBoot: Bool = true,
        localWorker: LocalWorkerSupervisor? = nil,
        enableLocalWorkerAutoStart: Bool = true
    ) {
        self.localWorker = localWorker ?? LocalWorkerSupervisor()
        self.enableLocalWorkerAutoStart = enableLocalWorkerAutoStart
        loadPersistedUnread()
        do {
            self.runtime = try JSCEngineRuntime(storage: storage) { [weak self] kind, data in
                Task { @MainActor [weak self] in
                    self?.handleBridgeEvent(kind: kind, data: data)
                }
            }
        } catch {
            self.localBannerError = "初始化核心引擎失败：\(error.localizedDescription)"
        }

        self.localWorker.issueInstallCode = { [weak self] label in
            guard let self, let rt = self.runtime else {
                throw BridgeInvokeError(code: "no_runtime", message: "Runtime unavailable", status: nil)
            }
            let res: InstallCodeModel = try await rt.invoke("createInstallCode", args: ["label": label])
            return res.code
        }
        self.localWorker.isWorkerClaimedOnAccount = { [weak self] wid in
            guard let self else { return false }
            return self.machines.contains(where: { $0.workerId == wid })
        }
        self.localWorker.isWorkerOnlineOnSaas = { [weak self] wid in
            guard let self, self.auth.hasToken, !self.auth.syncing, self.hasReceivedMachinesList else { return nil }
            guard let m = self.machines.first(where: { $0.workerId == wid }) else { return nil }
            return m.isEffectivelyOnline
        }
        self.workerCancellable = self.localWorker.objectWillChange.sink { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.objectWillChange.send()
                self?.emitNativeSnapshot()
            }
        }

        if autoBoot {
            Task { await boot() }
        }
    }

    public func boot(defaultSaasUrl: String = "http://localhost:8790") async {
        guard let runtime else { return }
        let hostName = Host.current().localizedName ?? "Mac"
        do {
            try await runtime.invokeVoid("boot", args: [
                "defaultSaasUrl": defaultSaasUrl,
                "clientLabel": "macOS · \(hostName)"
            ])
            isBooted = true
        } catch {
            localBannerError = error.localizedDescription
            isBooted = true
        }
    }

    // MARK: - Event Handling from @nopear/core

    private func handleBridgeEvent(kind: String, data: Data) {
        let decoder = JSONDecoder()
        switch kind {
        case "auth":
            if let slice = try? decoder.decode(AuthSlice.self, from: data) {
                self.auth = slice
                if !slice.hasToken {
                    self.hasReceivedMachinesList = false
                    self.timelines.removeAll()
                    self.blobDataCache.removeAll()
                    self.localWorker.stop()
                }
            }
        case "machines":
            if let slice = try? decoder.decode(MachinesSlice.self, from: data) {
                self.machines = slice.machines.sorted { $0.displayName.localizedStandardCompare($1.displayName) == .orderedAscending }
                self.workerInfo = slice.workerInfo
                if !hasReceivedMachinesList && auth.hasToken {
                    hasReceivedMachinesList = true
                    if enableLocalWorkerAutoStart {
                        let url = auth.saasUrl
                        Task { await localWorker.ensureStartedIfEnabled(saasUrl: url) }
                    }
                }
            }
        case "sessions":
            if let slice = try? decoder.decode(SessionsSlice.self, from: data) {
                self.sessions = slice.list.sorted { $0.lastActivityAt > $1.lastActivityAt }
                emitNativeSnapshot()
            }
        case "collab":
            if let slice = try? decoder.decode(CollabSlice.self, from: data) {
                self.projects = slice.projects
                self.cards = slice.cards
                self.board = slice.board
            }
        case "drafts":
            if let slice = try? decoder.decode(DraftsSlice.self, from: data) {
                self.drafts = slice.drafts
            }
        case "timeline":
            if let slice = try? decoder.decode(TimelineSlice.self, from: data) {
                self.timelines[slice.key] = slice
            }
        case "notice":
            if let notice = try? decoder.decode(EngineNoticeModel.self, from: data) {
                handleNotice(notice)
            }
        default:
            break
        }
    }

    private func handleNotice(_ notice: EngineNoticeModel) {
        guard let sid = notice.sessionId else { return }
        let key = "\(notice.workerId)/\(sid)"
        let appActive = NSApp?.isActive ?? false
        let visibleInWorkbench = appActive && activeTab == .workbench && (openPaneRefCounts[key] ?? 0) > 0
        if visibleInWorkbench {
            return
        }
        unreadByKey[key] = notice
        persistUnread()
        emitNativeSnapshot()
        onPostNotification?(notice)
    }

    public func emitNativeSnapshot() {
        let activeSessions = sessions.filter { !$0.archived }
        let running = activeSessions.filter { $0.status == "running" }.count
        let prompts = activeSessions.reduce(0) { $0 + $1.promptCount }
        let top = activeSessions
            .sorted { a, b in
                let aAttn = (a.promptCount > 0 ? 4 : 0) + (a.status == "running" ? 2 : 0) + (unreadByKey[a.key] != nil ? 1 : 0)
                let bAttn = (b.promptCount > 0 ? 4 : 0) + (b.status == "running" ? 2 : 0) + (unreadByKey[b.key] != nil ? 1 : 0)
                if aAttn != bAttn { return aAttn > bAttn }
                return a.lastActivityAt > b.lastActivityAt
            }
            .prefix(10)
        onStatusSnapshotChanged?(NativeStatusSnapshot(
            unreadCount: unreadByKey.count,
            runningCount: running,
            promptCount: prompts,
            topSessions: Array(top)
        ))
    }

    // MARK: - Unread Persistence & Pane Visibility Ref-Counting

    private func loadPersistedUnread() {
        guard let data = UserDefaults.standard.data(forKey: unreadDefaultsKey),
              let map = try? JSONDecoder().decode([String: EngineNoticeModel].self, from: data) else {
            return
        }
        self.unreadByKey = map
    }

    private func persistUnread() {
        if let data = try? JSONEncoder().encode(unreadByKey) {
            UserDefaults.standard.set(data, forKey: unreadDefaultsKey)
        }
    }

    public func markSessionRead(_ ref: SessionRef) {
        if unreadByKey.removeValue(forKey: ref.key) != nil {
            persistUnread()
            emitNativeSnapshot()
        }
    }

    public func clearAllUnread() {
        guard !unreadByKey.isEmpty else { return }
        unreadByKey.removeAll()
        persistUnread()
        emitNativeSnapshot()
    }

    public func markAllVisiblePanesRead() {
        var changed = false
        for (key, count) in openPaneRefCounts where count > 0 {
            if unreadByKey.removeValue(forKey: key) != nil {
                changed = true
            }
        }
        if changed {
            persistUnread()
            emitNativeSnapshot()
        }
    }

    public func acquireSessionWatch(_ ref: SessionRef) {
        openPaneRefCounts[ref.key, default: 0] += 1
        markSessionRead(ref)
        Task {
            try? await runtime?.invokeVoid("openSession", args: [
                "workerId": ref.workerId,
                "sessionId": ref.sessionId
            ])
        }
    }

    public func releaseSessionWatch(_ ref: SessionRef) {
        let next = (openPaneRefCounts[ref.key] ?? 1) - 1
        if next <= 0 {
            openPaneRefCounts.removeValue(forKey: ref.key)
        } else {
            openPaneRefCounts[ref.key] = next
        }
        Task {
            try? await runtime?.invokeVoid("closeSession", args: [
                "workerId": ref.workerId,
                "sessionId": ref.sessionId
            ])
        }
    }

    public var openSessionKeys: Set<String> {
        Set(openPaneRefCounts.filter { $0.value > 0 }.map(\.key))
    }

    // MARK: - Helpers Lookup

    public func machine(for workerId: String) -> MachineModel? {
        machines.first { $0.workerId == workerId }
    }

    public func machineName(for workerId: String) -> String {
        machine(for: workerId)?.displayName ?? workerId
    }

    public func session(for ref: SessionRef) -> SessionModel? {
        timelines[ref.key]?.session ?? sessions.first { $0.workerId == ref.workerId && $0.id == ref.sessionId }
    }

    public func project(for projectId: String?) -> ProjectModel? {
        guard let projectId, !projectId.isEmpty else { return nil }
        return projects.first { $0.id == projectId }
    }

    public func clearError() {
        localBannerError = nil
        Task { try? await runtime?.invokeVoid("clearError") }
    }

    public func reportError(_ error: Error) {
        localBannerError = error.localizedDescription
    }

    // MARK: - Lifecycle Hooks (Wake / Background / Quit)

    public func handleAppDidBecomeActive() {
        markAllVisiblePanesRead()
        Task { try? await runtime?.invokeVoid("resume") }
    }

    public func handleAppWillResignOrTerminate() {
        Task { try? await runtime?.invokeVoid("flushCache") }
    }

    public func handleAppWillQuit() {
        localWorker.shutdownOnAppQuit()
        Task { try? await runtime?.invokeVoid("flushCache") }
    }

    // MARK: - Deep Link (`nopear://auth` & `nopear://claim`)

    public func handleDeepLink(_ url: URL) {
        let abs = url.absoluteString
        if url.host == "auth" || url.path.contains("/auth") {
            if let token = Self.extractToken(from: abs) {
                Task {
                    do {
                        try await completeLogin(token: token)
                    } catch {
                        reportError(error)
                    }
                }
            } else if abs.contains("error=not_allowed") || abs.contains("error=forbidden") {
                localBannerError = "该账号不在登录白名单，请联系管理员"
            } else if abs.contains("error=access_pending") {
                localBannerError = "已提交加入申请，等管理员批准后重新登录即可"
            }
            return
        }

        if let claim = Self.parseClaimParameters(from: abs) {
            self.pendingClaim = (workerId: claim.workerId, token: claim.token)
            self.activeTab = .machines
        }
    }

    nonisolated public static func extractToken(from urlString: String) -> String? {
        guard let range = urlString.range(of: #"[#?&]token=([^&#]+)"#, options: .regularExpression) else {
            return nil
        }
        let matched = String(urlString[range])
        guard let eqIdx = matched.firstIndex(of: "=") else { return nil }
        let raw = String(matched[matched.index(after: eqIdx)...])
        return raw.removingPercentEncoding ?? raw
    }

    nonisolated public static func parseClaimParameters(from raw: String) -> (workerId: String, token: String)? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let comp = URLComponents(string: trimmed) else { return nil }
        let isClaim = comp.host == "claim" || comp.path.hasSuffix("/claim")
        guard isClaim, let items = comp.queryItems else { return nil }
        let w = items.first(where: { $0.name == "w" })?.value ?? ""
        let t = items.first(where: { $0.name == "t" })?.value ?? ""
        guard !w.isEmpty, !t.isEmpty else { return nil }
        return (w, t)
    }

    // MARK: - Auth Actions

    public func fetchSaasConfig(url: String? = nil) async throws -> SaasConfigModel {
        var args: [String: Any] = [:]
        if let url { args["url"] = url }
        return try await runtime.invoke("saasConfig", args: args)
    }

    public func setSaasUrl(_ url: String) async throws {
        let cleaned = url.trimmingCharacters(in: .whitespacesAndNewlines)
        try await runtime.invokeVoid("setSaasUrl", args: ["url": cleaned])
    }

    public func startGoogleLogin(url: String? = nil) async throws {
        struct UrlRes: Decodable { var url: String }
        var args: [String: Any] = ["redirect": "nopear://auth"]
        if let url { args["url"] = url }
        let res: UrlRes = try await runtime.invoke("googleStartUrl", args: args)
        if let authUrl = URL(string: res.url) {
            NSWorkspace.shared.open(authUrl)
        }
    }

    public func loginDev(email: String) async throws {
        try await runtime.invokeVoid("loginDev", args: ["email": email])
    }

    public func completeLogin(token: String) async throws {
        try await runtime.invokeVoid("completeLogin", args: ["token": token])
    }

    public func logout() async {
        try? await runtime.invokeVoid("logout")
    }

    // MARK: - Blob Loading (E2EE Decrypted Images & Files)

    public func loadBlobIfNeeded(workerId: String, hash: String) {
        let cacheKey = "\(workerId)/\(hash)"
        guard blobDataCache[cacheKey] == nil, !inFlightBlobs.contains(cacheKey) else { return }
        inFlightBlobs.insert(cacheKey)
        Task {
            defer { inFlightBlobs.remove(cacheKey) }
            guard let res: BlobDataResult = try? await runtime.invoke("getBlob", args: [
                "workerId": workerId,
                "hash": hash
            ]), let data = Data(base64Encoded: res.base64) else {
                return
            }
            blobDataCache[cacheKey] = data
        }
    }

    public func fetchBlob(workerId: String, hash: String) async throws -> (data: Data, mediaType: String, name: String?) {
        let cacheKey = "\(workerId)/\(hash)"
        let res: BlobDataResult = try await runtime.invoke("getBlob", args: [
            "workerId": workerId,
            "hash": hash
        ])
        guard let data = Data(base64Encoded: res.base64) else {
            throw BridgeInvokeError(code: "decode_error", message: "无法解码二进制文件数据", status: nil)
        }
        blobDataCache[cacheKey] = data
        return (data, res.mediaType, res.name)
    }

    // MARK: - Open Inline New Session Draft

    public func presentNewSession(targetPaneId: String? = nil, workerId: String? = nil, projectId: String? = nil, inNewSplit: Bool = false) {
        activeTab = .workbench
        if let onRequestNewSessionDraft, targetPaneId == nil {
            onRequestNewSessionDraft(workerId, projectId, inNewSplit)
        } else {
            self.newSessionTargetPaneId = targetPaneId
            self.newSessionInitialWorkerId = workerId
            self.newSessionInitialProjectId = projectId
            self.onRequestNewSessionDraft?(workerId, projectId, false)
        }
    }

    public func openSession(_ ref: SessionRef, split: SplitDirection? = nil) {
        activeTab = .workbench
        markSessionRead(ref)
        onRequestOpenSession?(ref, split)
    }
}
