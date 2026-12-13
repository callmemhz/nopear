import Foundation

// MARK: - Session Identifier Reference

public struct SessionRef: Codable, Hashable, Sendable, Identifiable {
    public var workerId: String
    public var sessionId: String

    public init(workerId: String, sessionId: String) {
        self.workerId = workerId
        self.sessionId = sessionId
    }

    public var key: String { "\(workerId)/\(sessionId)" }
    public var id: String { key }
}

// MARK: - Auth & Settings Slice

public struct UserInfo: Codable, Equatable, Sendable {
    public var id: String
    public var email: String
}

public struct AccessInfo: Codable, Equatable, Sendable {
    public var role: String?
    public var allowlistEnabled: Bool
}

public struct AutoCompactModel: Codable, Equatable, Sendable {
    public var enabled: Bool
    public var thresholdTokens: Int
    public var keepRecentTokens: Int
}

public struct AccountSettingsModel: Codable, Equatable, Sendable {
    public var e2e: Bool
    public var autoCompact: AutoCompactModel
    public var crossMachineSpawn: Bool?
}

public struct AuthSlice: Codable, Equatable, Sendable {
    public var saasUrl: String
    public var hasToken: Bool
    public var user: UserInfo?
    public var access: AccessInfo?
    public var settings: AccountSettingsModel?
    public var syncing: Bool
    public var error: String?
    public var clientPub: String?

    public static let initial = AuthSlice(
        saasUrl: "http://localhost:8790",
        hasToken: false,
        user: nil,
        access: nil,
        settings: nil,
        syncing: false,
        error: nil,
        clientPub: nil
    )
}

public struct SaasConfigModel: Codable, Equatable, Sendable {
    public var googleEnabled: Bool
    public var devLogin: Bool
    public var publicUrl: String
    public var previewEnabled: Bool?
}

// MARK: - Machines & WorkerInfo Slice

public struct MachineUpdateViewModel: Codable, Equatable, Sendable {
    public var label: String
    public var tone: String
    public var canUpdate: Bool
    public var hint: String?
    public var command: String?
}

public struct MachineModel: Codable, Equatable, Sendable, Identifiable {
    public var workerId: String
    public var label: String
    public var workerPub: String
    public var online: Bool
    public var lastSeenAt: String?
    public var version: String
    public var conn: String
    public var updateView: MachineUpdateViewModel?

    public var id: String { workerId }
    public var isEffectivelyOnline: Bool { online && conn != "offline" }
    public var displayName: String { label.isEmpty ? workerId : label }
}

public struct ModelInfoModel: Codable, Equatable, Sendable, Identifiable {
    public var id: String
    public var name: String
    public var reasoning: Bool
}

public struct RuntimeInfoModel: Codable, Equatable, Sendable, Identifiable {
    public var id: String
    public var name: String
    public var available: Bool
    public var defaultModel: String
    public var models: [ModelInfoModel]
}

public struct WorkerInfoModel: Codable, Equatable, Sendable {
    public var workerId: String
    public var label: String
    public var version: String
    public var defaultCwd: String
    public var defaultModel: String
    public var defaultThinking: String
    public var models: [ModelInfoModel]
    public var runtimes: [RuntimeInfoModel]?
}

public struct MachinesSlice: Codable, Equatable, Sendable {
    public var machines: [MachineModel]
    public var workerInfo: [String: WorkerInfoModel]
}

// MARK: - Sessions Slice

public struct SessionModel: Codable, Equatable, Sendable, Identifiable {
    public var id: String
    public var workerId: String
    public var kind: String
    public var runtime: String?
    public var projectId: String?
    public var parentSessionId: String?
    public var parentWorkerId: String?
    public var title: String
    public var cwd: String
    public var status: String
    public var createdAt: String
    public var lastActivityAt: String
    public var preview: String
    public var pinned: Bool
    public var starred: Bool
    public var archived: Bool
    public var model: String
    public var thinking: String
    public var approvalMode: String?
    public var promptCount: Int
    public var taskCount: Int
    public var activity: String?

    public var ref: SessionRef { SessionRef(workerId: workerId, sessionId: id) }
    public var key: String { "\(workerId)/\(id)" }
    public var displayTitle: String { title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "未命名会话" : title }
    public var effectiveActivity: String {
        if let activity { return activity }
        if status == "running" { return "running" }
        if status == "error" { return "error" }
        if taskCount > 0 { return "background" }
        return "idle"
    }
    public var runtimeBadge: String? {
        guard let rt = runtime, rt != "pi" else { return nil }
        switch rt {
        case "claude": return "CC"
        case "codex": return "CX"
        case "agy": return "AGY"
        case "grok": return "GK"
        default: return rt.uppercased()
        }
    }
}

public struct SessionsSlice: Codable, Equatable, Sendable {
    public var list: [SessionModel]
}

// MARK: - Collaboration (Projects & Kanban Board) Slice

public struct ProjectModel: Codable, Equatable, Sendable, Identifiable {
    public var id: String
    public var name: String
    public var description: String
    public var paths: [String: String]
    public var archived: Bool?
    public var createdAt: String
    public var updatedAt: String
}

public struct CardModel: Codable, Equatable, Sendable, Identifiable {
    public var id: String
    public var projectId: String?
    public var title: String
    public var body: String
    public var state: String
    public var workerId: String?
    public var sessionId: String?
    public var order: Double
    public var createdAt: String
    public var updatedAt: String
    public var error: String?
}

public struct BoardColumnsModel: Codable, Equatable, Sendable {
    public var inbox: [CardModel]
    public var queued: [String: [CardModel]]
    public var running: [CardModel]
    public var review: [CardModel]
    public var done: [CardModel]

    public init(
        inbox: [CardModel],
        queued: [String: [CardModel]],
        running: [CardModel],
        review: [CardModel],
        done: [CardModel]
    ) {
        self.inbox = inbox
        self.queued = queued
        self.running = running
        self.review = review
        self.done = done
    }

    public static let empty = BoardColumnsModel(inbox: [], queued: [:], running: [], review: [], done: [])
}

public struct CollabSlice: Codable, Equatable, Sendable {
    public var projects: [ProjectModel]
    public var cards: [CardModel]
    public var board: BoardColumnsModel
}

public struct DraftsSlice: Codable, Equatable, Sendable {
    public var drafts: [String: String]
}

// MARK: - Timeline & Turn View Models

public struct ImageBlockModel: Codable, Equatable, Sendable, Hashable {
    public var mediaType: String
    public var blob: String
}

public struct FileBlockModel: Codable, Equatable, Sendable, Hashable, Identifiable {
    public var type: String?
    public var name: String
    public var mediaType: String
    public var size: Int
    public var blob: String
    public var title: String?
    public var note: String?

    public var id: String { "\(blob):\(name)" }
}

public struct NoticeViewModel: Codable, Equatable, Sendable {
    public var heading: String
    public var summary: String
    public var tone: String
    public var text: String
}

public struct ToolSummaryModel: Codable, Equatable, Sendable {
    public var text: String
    public var running: Bool
    public var failed: Int
    public var count: Int
}

public struct GroupEntryModel: Codable, Equatable, Sendable, Identifiable {
    public var kind: String // "tool" | "thinking"
    public var key: String
    // tool fields
    public var name: String?
    public var category: String?
    public var state: String? // "ok" | "error" | "running" | "pending"
    public var inputSummary: String?
    public var inputJson: String?
    public var resultText: String?
    public var isError: Bool?
    public var progress: String?
    public var images: [ImageBlockModel]?
    // thinking fields
    public var text: String?
    public var streaming: Bool

    public var id: String { key }
}

public struct SegmentModel: Codable, Equatable, Sendable, Identifiable {
    public var kind: String // "text" | "thinking" | "image" | "file" | "tools" | "error" | "typing"
    public var key: String
    public var text: String?
    public var streaming: Bool?
    public var mediaType: String?
    public var blob: String?
    public var file: FileBlockModel?
    public var summary: ToolSummaryModel?
    public var entries: [GroupEntryModel]?

    public var id: String { key }
}

public struct TurnModel: Codable, Equatable, Sendable, Identifiable {
    public var kind: String // "message" | "assistant"
    public var key: String
    // message turn fields
    public var messageId: String?
    public var role: String?
    public var text: String?
    public var ts: String?
    public var status: String?
    public var clientMsgId: String?
    public var errorText: String?
    public var pendingStatus: String?
    public var pendingAttachmentsCount: Int?
    public var images: [ImageBlockModel]?
    public var files: [FileBlockModel]?
    public var notice: NoticeViewModel?
    // assistant turn fields
    public var live: Bool?
    public var segments: [SegmentModel]?

    public var id: String { key }
}

public struct AskOptionModel: Codable, Equatable, Sendable, Hashable {
    public var label: String
    public var description: String?
}

public struct AskQuestionModel: Codable, Equatable, Sendable {
    public var question: String
    public var header: String
    public var multiSelect: Bool
    public var options: [AskOptionModel]
}

public struct PromptModel: Codable, Equatable, Sendable, Identifiable {
    public var id: String
    public var sessionId: String
    public var questions: [AskQuestionModel]
    public var createdAt: String
}

public struct TaskActivityModel: Codable, Equatable, Sendable {
    public var tool: String?
    public var toolArgs: String?
    public var turns: Int?
    public var tools: Int?
    public var output: String?
    public var lastActivityAt: String?
}

public struct TaskStepModel: Codable, Equatable, Sendable, Identifiable {
    public var key: String
    public var label: String
    public var agent: String
    public var state: String
    public var startedAt: String?
    public var endedAt: String?
    public var model: String?
    public var activity: TaskActivityModel?
    public var error: String?

    public var id: String { key }
}

public struct BackgroundTaskModel: Codable, Equatable, Sendable, Identifiable {
    public var id: String
    public var agent: String
    public var goal: String
    public var state: String
    public var startedAt: String
    public var endedAt: String?
    public var model: String?
    public var activity: TaskActivityModel?
    public var error: String?
    public var steps: [TaskStepModel]?

    public var isActive: Bool {
        state == "queued" || state == "running" || state == "paused"
    }
}

public struct QueueItemModel: Codable, Equatable, Sendable, Identifiable {
    public var id: String
    public var text: String
    public var delivery: String // "followUp" | "steer"
    public var attachments: Int
    public var createdAt: String
}

public struct BtwAnswerModel: Codable, Equatable, Sendable, Identifiable {
    public var id: String
    public var question: String
    public var text: String
    public var status: String // "running" | "done" | "error"
    public var error: String?
    public var model: String?
    public var ts: String
}

public struct TimelineSlice: Codable, Equatable, Sendable {
    public var key: String
    public var workerId: String
    public var sessionId: String
    public var cursor: String?
    public var hasMore: Bool
    public var session: SessionModel?
    public var turns: [TurnModel]
    public var prompts: [PromptModel]
    public var tasks: [BackgroundTaskModel]
    public var activeTaskCount: Int
    public var queue: [QueueItemModel]
    public var btw: [BtwAnswerModel]
}

// MARK: - Engine Notices & Auxiliary RPC Models

public struct EngineNoticeModel: Codable, Equatable, Sendable {
    public var kind: String // "session.idle" | "session.error" | "prompt"
    public var workerId: String
    public var sessionId: String?
    public var title: String
}

public struct AttachmentPayload: Codable, Equatable, Sendable, Identifiable {
    public var kind: String // "image" | "file"
    public var name: String
    public var mediaType: String
    public var dataBase64: String

    public var id: String { "\(name):\(dataBase64.prefix(24))" }

    public init(kind: String, name: String, mediaType: String, dataBase64: String) {
        self.kind = kind
        self.name = name
        self.mediaType = mediaType
        self.dataBase64 = dataBase64
    }
}

public struct BlobDataResult: Codable, Equatable, Sendable {
    public var base64: String
    public var mediaType: String
    public var name: String?
}

public struct FileEntryModel: Codable, Equatable, Sendable, Identifiable {
    public var name: String
    public var type: String // "file" | "dir"
    public var size: Int
    public var mtime: String

    public var id: String { "\(type):\(name)" }
    public var isDirectory: Bool { type == "dir" }
}

public struct FileListingModel: Codable, Equatable, Sendable {
    public var path: String
    public var entries: [FileEntryModel]
    public var truncated: Bool
}

public struct ReadFileResult: Codable, Equatable, Sendable {
    public var base64: String
    public var mediaType: String
    public var name: String
    public var size: Int
    public var text: String?
}

public struct InstallCodeModel: Codable, Equatable, Sendable {
    public var code: String
    public var command: String
    public var expiresAt: String
}

public struct MemoryDocModel: Codable, Equatable, Sendable {
    public var scope: String
    public var projectId: String?
    public var content: String
    public var updatedAt: String
}

public struct MemoryFileModel: Codable, Equatable, Sendable {
    public var scope: String
    public var path: String
    public var content: String
    public var exists: Bool
}

public struct MachineMemoryFilesResult: Codable, Equatable, Sendable {
    public var files: [MemoryFileModel]
}

public struct ApiTokenModel: Codable, Equatable, Sendable, Identifiable {
    public var id: String
    public var label: String
    public var createdAt: String
    public var lastUsedAt: String?
}

public struct ClientModel: Codable, Equatable, Sendable, Identifiable {
    public var clientPub: String
    public var label: String
    public var createdAt: String

    public var id: String { clientPub }
}

public struct AllowlistEntryModel: Codable, Equatable, Sendable, Identifiable {
    public var email: String
    public var role: String
    public var addedBy: String
    public var createdAt: String

    public var id: String { email }
}

public struct AccessRequestModel: Codable, Equatable, Sendable, Identifiable {
    public var email: String
    public var status: String
    public var attempts: Int
    public var requestedAt: String
    public var updatedAt: String

    public var id: String { email }
}

public struct ProjectDefaultsModel: Codable, Equatable, Sendable {
    public var runtime: String
    public var model: String
    public var thinking: String
    public var approvalMode: String?
    public var cwd: String
}

public struct PreviewSessionModel: Codable, Equatable, Sendable {
    public var id: String
    public var url: String
    public var origin: String
    public var port: Int
}

public struct QuotaItemModel: Codable, Equatable, Sendable {
    public var group: String
    public var label: String
    public var remainingPct: Double
    public var resetsAt: String?
}

public struct RuntimeQuotaModel: Codable, Equatable, Sendable, Identifiable {
    public var runtime: String
    public var name: String
    public var status: String
    public var billingMode: String?
    public var items: [QuotaItemModel]
    public var note: String?
    public var checkedAt: String

    public var id: String { runtime }
}

public struct WorkerUsageResultModel: Codable, Equatable, Sendable {
    public var runtimes: [RuntimeQuotaModel]
    public var checkedAt: String
}

public struct DraftPanePrefill: Codable, Equatable, Sendable {
    public var workerId: String?
    public var projectId: String?

    public init(workerId: String? = nil, projectId: String? = nil) {
        self.workerId = workerId
        self.projectId = projectId
    }
}
