import AppKit
import SwiftUI
import UniformTypeIdentifiers
import NoPearCoreMac

/// Single session timeline & composer rendered inside one split pane.
struct SessionPaneView: View {
    @EnvironmentObject private var store: AppStore

    let ref: SessionRef
    let isFocused: Bool
    let onFocus: () -> Void
    let onOpenRelatedSession: (_ session: SessionRef, _ split: SplitDirection?) -> Void

    @State private var draftText: String = ""
    @State private var attachments: [AttachmentPayload] = []
    @State private var loadingEarlier = false
    @State private var sending = false
    @State private var deliveryWhileRunning: String = "followUp" // "followUp" | "steer"
    @State private var autoFollow = true

    private var timeline: TimelineSlice? { store.timelines[ref.key] }
    private var session: SessionModel? { store.session(for: ref) }
    private var machine: MachineModel? { store.machine(for: ref.workerId) }
    private var workerInfo: WorkerInfoModel? { store.workerInfo[ref.workerId] }
    private var isOffline: Bool { !(machine?.isEffectivelyOnline ?? false) }
    private var isRunning: Bool { session?.status == "running" }

    var body: some View {
        VStack(spacing: 0) {
            // Timeline Scroll Area
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 14) {
                        if let tl = timeline {
                            if tl.hasMore && !tl.turns.isEmpty {
                                HStack {
                                    Spacer()
                                    Button(loadingEarlier ? "加载中…" : "加载更早的消息") {
                                        Task { await loadEarlier() }
                                    }
                                    .buttonStyle(.bordered)
                                    .controlSize(.small)
                                    .disabled(loadingEarlier)
                                    Spacer()
                                }
                                .padding(.bottom, 4)
                            }

                            if tl.turns.isEmpty {
                                Text(tl.cursor != nil ? "还没有消息" : "正在连接会话流…")
                                    .font(.system(size: 13))
                                    .foregroundStyle(NPTheme.subtle)
                                    .frame(maxWidth: .infinity)
                                    .padding(.vertical, 48)
                            } else {
                                ForEach(Array(tl.turns.enumerated()), id: \.element.id) { idx, turn in
                                    TurnRowView(
                                        workerId: ref.workerId,
                                        sessionId: ref.sessionId,
                                        turn: turn,
                                        isLast: idx == tl.turns.count - 1,
                                        sessionRunning: isRunning,
                                        onRewind: { msgId in Task { await rewind(messageId: msgId) } },
                                        onFork: { msgId, split in Task { await fork(messageId: msgId, split: split) } }
                                    )
                                }
                            }
                        } else {
                            HStack(spacing: 8) {
                                ProgressView().controlSize(.small)
                                Text("同步会话中…")
                                    .font(.system(size: 13))
                                    .foregroundStyle(NPTheme.subtle)
                            }
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 48)
                        }

                        Color.clear
                            .frame(height: 1)
                            .id("BOTTOM_ANCHOR")
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                }
                .onChange(of: timeline?.turns.count) { _, _ in
                    if autoFollow {
                        withAnimation(.easeOut(duration: 0.12)) {
                            proxy.scrollTo("BOTTOM_ANCHOR", anchor: .bottom)
                        }
                    }
                }
                .onChange(of: lastTurnFingerprint) { _, _ in
                    if autoFollow && isRunning {
                        proxy.scrollTo("BOTTOM_ANCHOR", anchor: .bottom)
                    }
                }
                .onAppear {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
                        proxy.scrollTo("BOTTOM_ANCHOR", anchor: .bottom)
                    }
                }
            }

            // Auxiliary floating stacks (/btw, Prompts, Queue)
            VStack(spacing: 6) {
                if let btw = timeline?.btw, !btw.isEmpty {
                    BtwPanelView(workerId: ref.workerId, sessionId: ref.sessionId, items: btw)
                }
                if let prompts = timeline?.prompts, !prompts.isEmpty {
                    ForEach(prompts) { prompt in
                        AskPromptCardView(workerId: ref.workerId, sessionId: ref.sessionId, prompt: prompt)
                    }
                }
                if let queue = timeline?.queue, !queue.isEmpty {
                    QueueBarView(workerId: ref.workerId, sessionId: ref.sessionId, queue: queue)
                }
            }
            .padding(.horizontal, 12)
            .padding(.bottom, (timeline?.btw.isEmpty == false || timeline?.prompts.isEmpty == false || timeline?.queue.isEmpty == false) ? 6 : 0)

            // Per-Pane Composer
            composerSection
        }
        .background(NPTheme.appBg)
        .contentShape(Rectangle())
        .simultaneousGesture(TapGesture().onEnded { onFocus() })
        .onAppear {
            draftText = store.drafts[ref.key] ?? ""
        }
        .onChange(of: store.drafts[ref.key]) { _, externalDraft in
            if let externalDraft, externalDraft != draftText, !sending {
                draftText = externalDraft
            }
        }
    }

    private var lastTurnFingerprint: Int {
        guard let last = timeline?.turns.last else { return 0 }
        var hasher = Hasher()
        hasher.combine(last.key)
        hasher.combine(last.text?.count ?? 0)
        if let segs = last.segments {
            hasher.combine(segs.count)
            if let tail = segs.last {
                hasher.combine(tail.text?.count ?? 0)
                hasher.combine(tail.entries?.count ?? 0)
            }
        }
        return hasher.finalize()
    }

    // MARK: - Composer & Runtime/Model Bar

    private var composerSection: some View {
        VStack(alignment: .leading, spacing: 6) {
            if !attachments.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(attachments) { att in
                            HStack(spacing: 4) {
                                Image(systemName: att.kind == "image" ? "photo" : "doc")
                                    .font(.system(size: 10))
                                Text(att.name)
                                    .font(.system(size: 11))
                                    .lineLimit(1)
                                Button {
                                    attachments.removeAll { $0.id == att.id }
                                } label: {
                                    Image(systemName: "xmark.circle.fill")
                                        .font(.system(size: 11))
                                        .foregroundStyle(NPTheme.faint)
                                }
                                .buttonStyle(.plain)
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(NPTheme.activeBg)
                            .clipShape(RoundedRectangle(cornerRadius: 6))
                        }
                    }
                }
            }

            // Input card (matches `session.tsx` Composer with top Machine · Project · CWD metadata strip!)
            VStack(alignment: .leading, spacing: 0) {
                if let s = session {
                    HStack(spacing: 6) {
                        Circle()
                            .fill(isOffline ? Color.gray : Color.green)
                            .frame(width: 6, height: 6)
                        Text(machine?.displayName ?? ref.workerId)
                            .font(.system(size: 11.5, weight: .medium))
                            .foregroundStyle(NPTheme.ink.opacity(0.8))
                            .lineLimit(1)
                        if isOffline {
                            Text("· 离线")
                                .font(.system(size: 11))
                                .foregroundStyle(.orange)
                        }

                        Text("·").foregroundStyle(NPTheme.faint)

                        Menu {
                            Button("无项目") {
                                updateProjectTag(nil)
                            }
                            if !store.projects.isEmpty {
                                Divider()
                                ForEach(store.projects) { p in
                                    Button {
                                        updateProjectTag(p.id)
                                    } label: {
                                        HStack {
                                            Text(p.name)
                                            if p.id == s.projectId { Image(systemName: "checkmark") }
                                        }
                                    }
                                }
                            }
                        } label: {
                            HStack(spacing: 3) {
                                Image(systemName: "folder")
                                    .font(.system(size: 10))
                                Text(store.project(for: s.projectId)?.name ?? "无项目")
                                    .font(.system(size: 11.5, weight: .medium))
                            }
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(NPTheme.activeBg)
                            .foregroundStyle(NPTheme.subtle)
                            .clipShape(RoundedRectangle(cornerRadius: 5))
                        }
                        .menuStyle(.borderlessButton)
                        .fixedSize()

                        if !s.cwd.isEmpty {
                            Text("·").foregroundStyle(NPTheme.faint)
                            Text(s.cwd)
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(NPTheme.faint)
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }
                        Spacer(minLength: 0)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(NPTheme.hoverBg.opacity(0.4))

                    Divider().overlay(NPTheme.line.opacity(0.65))
                }

                VStack(alignment: .leading, spacing: 6) {
                    NativeComposerTextView(
                        text: $draftText,
                        placeholder: isOffline ? "机器当前离线…" : (isRunning ? "输入排队消息或 /btw 旁路提问（⌘↩ 发送）…" : "发消息…（↩ 发送，⇧↩ 换行，/btw 旁路提问）"),
                        isDisabled: isOffline,
                        onTextChange: { updated in
                            Task {
                                try? await store.runtime.invokeVoid("setDraft", args: [
                                    "workerId": ref.workerId,
                                    "sessionId": ref.sessionId,
                                    "text": updated
                                ])
                            }
                        },
                        onPasteImage: { pasted in
                            attachments.append(pasted)
                        },
                        onSubmit: {
                            Task { await sendMessage() }
                        }
                    )
                    .frame(minHeight: 38, maxHeight: 110)

                    // Bottom toolbar inside composer card
                    HStack(spacing: 8) {
                        Button {
                            pickAttachmentsFromDisk()
                        } label: {
                            Image(systemName: "paperclip")
                                .font(.system(size: 12.5))
                                .foregroundStyle(NPTheme.subtle)
                        }
                        .buttonStyle(.plain)
                        .help("添加图片或文件附件（也可直接粘贴截图）")

                        runtimeAndModelControls

                        Spacer()

                        if isRunning {
                            Picker("", selection: $deliveryWhileRunning) {
                                Text("排队").tag("followUp")
                                Text("插话").tag("steer")
                            }
                            .pickerStyle(.segmented)
                            .controlSize(.mini)
                            .frame(width: 88)
                            .help("Agent 运行时发送消息的方式")

                            Button {
                                Task { await interruptSession() }
                            } label: {
                                Image(systemName: "stop.fill")
                                    .font(.system(size: 10.5))
                                    .foregroundStyle(.white)
                                    .frame(width: 24, height: 24)
                                    .background(Color.red.opacity(0.88))
                                    .clipShape(Circle())
                            }
                            .buttonStyle(.plain)
                            .help("中断当前回合")
                        }

                        let canSend = !isOffline && !sending && (!draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !attachments.isEmpty)
                        Button {
                            Task { await sendMessage() }
                        } label: {
                            Image(systemName: "arrow.up")
                                .font(.system(size: 11.5, weight: .bold))
                                .foregroundStyle(.white)
                                .frame(width: 26, height: 26)
                                .background(canSend ? NPTheme.accent : NPTheme.faint.opacity(0.35))
                                .clipShape(Circle())
                        }
                        .buttonStyle(.plain)
                        .disabled(!canSend)
                        .help("发送 (↩ 或 ⌘↩)")
                    }
                }
                .padding(8)
            }
            .background(NPTheme.elevBg)
            .clipShape(RoundedRectangle(cornerRadius: 13, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 13, style: .continuous)
                    .strokeBorder(isFocused ? NPTheme.lineStrong : NPTheme.line, lineWidth: 1)
            )
            .frame(maxWidth: 740)
            .frame(maxWidth: .infinity)
        }
        .padding(.horizontal, 10)
        .padding(.bottom, 10)
        .padding(.top, 4)
    }

    @ViewBuilder
    private var runtimeAndModelControls: some View {
        if let s = session {
            let currentRuntime = s.runtime ?? "pi"
            let runtimes = workerInfo?.runtimes ?? []
            let activeRtInfo = runtimes.first(where: { $0.id == currentRuntime })
            let models = activeRtInfo?.models ?? workerInfo?.models ?? []

            HStack(spacing: 6) {
                if !runtimes.isEmpty {
                    Menu {
                        ForEach(runtimes) { rt in
                            Button {
                                Task {
                                    try? await store.runtime.invokeVoid("updateSession", args: [
                                        "workerId": ref.workerId,
                                        "sessionId": ref.sessionId,
                                        "patch": [
                                            "runtime": rt.id,
                                            "model": rt.defaultModel
                                        ]
                                    ])
                                }
                            } label: {
                                HStack {
                                    Text(rt.name)
                                    if rt.id == currentRuntime { Image(systemName: "checkmark") }
                                }
                            }
                            .disabled(!rt.available || isRunning)
                        }
                    } label: {
                        Text(currentRuntime.uppercased())
                            .font(.system(size: 10.5, weight: .semibold))
                            .padding(.horizontal, 5)
                            .padding(.vertical, 2)
                            .background(NPTheme.activeBg)
                            .foregroundStyle(NPTheme.subtle)
                            .clipShape(RoundedRectangle(cornerRadius: 4))
                    }
                    .menuStyle(.borderlessButton)
                    .fixedSize()
                }

                if !models.isEmpty {
                    Menu {
                        ForEach(models) { m in
                            Button {
                                Task {
                                    try? await store.runtime.invokeVoid("updateSession", args: [
                                        "workerId": ref.workerId,
                                        "sessionId": ref.sessionId,
                                        "patch": ["model": m.id]
                                    ])
                                }
                            } label: {
                                HStack {
                                    Text(m.name)
                                    if m.id == s.model { Image(systemName: "checkmark") }
                                }
                            }
                            .disabled(isRunning)
                        }
                    } label: {
                        Text(shortModelLabel(s.model))
                            .font(.system(size: 11))
                            .foregroundStyle(NPTheme.subtle)
                            .lineLimit(1)
                    }
                    .menuStyle(.borderlessButton)
                    .frame(maxWidth: 135)
                }

                Menu {
                    ForEach(["off", "low", "medium", "high", "xhigh"], id: \.self) { level in
                        Button {
                            Task {
                                try? await store.runtime.invokeVoid("updateSession", args: [
                                    "workerId": ref.workerId,
                                    "sessionId": ref.sessionId,
                                    "patch": ["thinking": level]
                                ])
                            }
                        } label: {
                            HStack {
                                Text("思考: \(level)")
                                if s.thinking == level { Image(systemName: "checkmark") }
                            }
                        }
                        .disabled(isRunning)
                    }
                } label: {
                    Text(s.thinking)
                        .font(.system(size: 10.5))
                        .foregroundStyle(NPTheme.faint)
                }
                .menuStyle(.borderlessButton)
                .fixedSize()

                if currentRuntime != "pi" {
                    let curApproval = s.approvalMode ?? "yolo"
                    Menu {
                        ForEach(["yolo", "autoEdits", "ask", "plan"], id: \.self) { mode in
                            Button {
                                Task {
                                    try? await store.runtime.invokeVoid("updateSession", args: [
                                        "workerId": ref.workerId,
                                        "sessionId": ref.sessionId,
                                        "patch": ["approvalMode": mode]
                                    ])
                                }
                            } label: {
                                HStack {
                                    Text(mode)
                                    if curApproval == mode { Image(systemName: "checkmark") }
                                }
                            }
                        }
                    } label: {
                        Text(curApproval)
                            .font(.system(size: 10.5))
                            .foregroundStyle(curApproval == "yolo" ? NPTheme.accent : NPTheme.subtle)
                    }
                    .menuStyle(.borderlessButton)
                    .fixedSize()
                }
            }
        }
    }

    private func shortModelLabel(_ raw: String) -> String {
        if raw.isEmpty { return "默认模型" }
        return raw.components(separatedBy: "/").last ?? raw
    }

    private func updateProjectTag(_ pid: String?) {
        let val: Any = pid ?? NSNull()
        Task {
            try? await store.runtime.invokeVoid("updateSession", args: [
                "workerId": ref.workerId,
                "sessionId": ref.sessionId,
                "patch": ["projectId": val] as [String: Any]
            ])
        }
    }

    // MARK: - Actions

    private func sendMessage() async {
        let trimmed = draftText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || !attachments.isEmpty else { return }

        // Support `/btw <question>` side question
        if attachments.isEmpty, trimmed.hasPrefix("/btw ") || trimmed == "/btw" {
            let q = String(trimmed.dropFirst(4)).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !q.isEmpty else { return }
            draftText = ""
            try? await store.runtime.invokeVoid("setDraft", args: ["workerId": ref.workerId, "sessionId": ref.sessionId, "text": ""])
            do {
                try await store.runtime.invokeVoid("btw", args: [
                    "workerId": ref.workerId,
                    "sessionId": ref.sessionId,
                    "question": q
                ])
            } catch {
                store.reportError(error)
            }
            return
        }

        let outgoingText = draftText
        let outgoingAtts = attachments.map { [
            "kind": $0.kind,
            "name": $0.name,
            "mediaType": $0.mediaType,
            "dataBase64": $0.dataBase64
        ] }

        draftText = ""
        attachments = []
        autoFollow = true
        sending = true
        defer { sending = false }

        do {
            var args: [String: Any] = [
                "workerId": ref.workerId,
                "sessionId": ref.sessionId,
                "text": outgoingText
            ]
            if !outgoingAtts.isEmpty { args["attachments"] = outgoingAtts }
            if isRunning { args["delivery"] = deliveryWhileRunning }
            try await store.runtime.invokeVoid("send", args: args)
        } catch {
            store.reportError(error)
        }
    }

    private func interruptSession() async {
        do {
            try await store.runtime.invokeVoid("interrupt", args: [
                "workerId": ref.workerId,
                "sessionId": ref.sessionId
            ])
        } catch {
            store.reportError(error)
        }
    }

    private func loadEarlier() async {
        loadingEarlier = true
        defer { loadingEarlier = false }
        do {
            try await store.runtime.invokeVoid("loadEarlier", args: [
                "workerId": ref.workerId,
                "sessionId": ref.sessionId
            ])
        } catch {
            store.reportError(error)
        }
    }

    private func rewind(messageId: String) async {
        guard !isRunning else {
            store.localBannerError = "运行中不能撤回，请先中断当前回合"
            return
        }
        struct RewindRes: Decodable { var text: String }
        do {
            let res: RewindRes = try await store.runtime.invoke("rewind", args: [
                "workerId": ref.workerId,
                "sessionId": ref.sessionId,
                "messageId": messageId
            ])
            draftText = res.text
        } catch {
            store.reportError(error)
        }
    }

    private func fork(messageId: String?, split: SplitDirection?) async {
        do {
            var args: [String: Any] = [
                "workerId": ref.workerId,
                "sessionId": ref.sessionId
            ]
            if let messageId { args["messageId"] = messageId }
            let created: SessionModel = try await store.runtime.invoke("fork", args: args)
            onOpenRelatedSession(created.ref, split)
        } catch {
            store.reportError(error)
        }
    }

    private func pickAttachmentsFromDisk() {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = true
        panel.canChooseDirectories = false
        panel.canChooseFiles = true
        guard panel.runModal() == .OK else { return }
        for url in panel.urls {
            guard let data = try? Data(contentsOf: url), data.count <= 20 * 1024 * 1024 else { continue }
            let ext = url.pathExtension.lowercased()
            let isImg = ["png", "jpg", "jpeg", "gif", "webp"].contains(ext)
            let mime: String
            switch ext {
            case "png": mime = "image/png"
            case "jpg", "jpeg": mime = "image/jpeg"
            case "gif": mime = "image/gif"
            case "webp": mime = "image/webp"
            case "pdf": mime = "application/pdf"
            default: mime = "application/octet-stream"
            }
            attachments.append(AttachmentPayload(
                kind: isImg ? "image" : "file",
                name: url.lastPathComponent,
                mediaType: mime,
                dataBase64: data.base64EncodedString()
            ))
        }
    }
}

// MARK: - Single Turn Row (User / Notice / Assistant Segments)

private struct TurnRowView: View {
    @EnvironmentObject private var store: AppStore
    let workerId: String
    let sessionId: String
    let turn: TurnModel
    let isLast: Bool
    let sessionRunning: Bool
    let onRewind: (String) -> Void
    let onFork: (String?, SplitDirection?) -> Void

    @State private var hovering = false

    var body: some View {
        if turn.kind == "message" {
            messageTurnBody
        } else {
            assistantTurnBody
        }
    }

    @ViewBuilder
    private var messageTurnBody: some View {
        if let notice = turn.notice {
            HStack(spacing: 8) {
                Circle()
                    .fill(notice.tone == "error" ? Color.red : (notice.tone == "ok" ? Color.green : NPTheme.accent))
                    .frame(width: 7, height: 7)
                VStack(alignment: .leading, spacing: 2) {
                    Text(notice.heading)
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(NPTheme.ink)
                    if !notice.summary.isEmpty {
                        Text(notice.summary)
                            .font(.system(size: 12))
                            .foregroundStyle(NPTheme.subtle)
                    }
                }
                Spacer()
            }
            .padding(9)
            .background(NPTheme.sideBg)
            .clipShape(RoundedRectangle(cornerRadius: 8))
        } else if turn.role == "user" {
            HStack(alignment: .top) {
                Spacer(minLength: 36)
                VStack(alignment: .trailing, spacing: 5) {
                    VStack(alignment: .leading, spacing: 8) {
                        if let imgs = turn.images, !imgs.isEmpty {
                            ForEach(imgs, id: \.blob) { img in
                                BlobImageView(workerId: workerId, blobHash: img.blob, mediaType: img.mediaType, maxHeight: 180)
                            }
                        }
                        if let text = turn.text, !text.isEmpty {
                            Text(text)
                                .font(.system(size: 13.5))
                                .foregroundStyle(NPTheme.ink)
                                .textSelection(.enabled)
                        }
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 9)
                    .background(NPTheme.bubbleBg)
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))

                    HStack(spacing: 8) {
                        if turn.pendingStatus == "sending" {
                            Text("发送中…").font(.system(size: 11)).foregroundStyle(NPTheme.faint)
                        } else if turn.pendingStatus == "failed", let cid = turn.clientMsgId {
                            Text(turn.errorText ?? "发送失败").font(.system(size: 11)).foregroundStyle(.red)
                            Button("重试") {
                                Task {
                                    try? await store.runtime.invokeVoid("retrySend", args: [
                                        "workerId": workerId,
                                        "sessionId": sessionId,
                                        "clientMsgId": cid
                                    ])
                                }
                            }
                            .buttonStyle(.plain)
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(NPTheme.accent)
                        } else if hovering, let msgId = turn.messageId, !msgId.hasPrefix("local:") {
                            Button("撤回") { onRewind(msgId) }
                                .buttonStyle(.plain)
                                .font(.system(size: 11))
                                .foregroundStyle(NPTheme.subtle)
                            Button("分叉到右分屏") { onFork(msgId, .horizontal) }
                                .buttonStyle(.plain)
                                .font(.system(size: 11))
                                .foregroundStyle(NPTheme.subtle)
                        }
                    }
                    .frame(height: 14)
                }
            }
            .onHover { hovering = $0 }
        } else if let sysText = turn.text, !sysText.isEmpty {
            Text(sysText)
                .font(.system(size: 12))
                .foregroundStyle(NPTheme.subtle)
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(NPTheme.sideBg)
                .clipShape(RoundedRectangle(cornerRadius: 7))
        }
    }

    private var assistantTurnBody: some View {
        VStack(alignment: .leading, spacing: 9) {
            ForEach(turn.segments ?? []) { seg in
                switch seg.kind {
                case "text":
                    if let text = seg.text, !text.isEmpty {
                        MarkdownBlocksView(text: text)
                    }
                case "thinking":
                    ThinkingCardView(text: seg.text ?? "", streaming: seg.streaming ?? false)
                case "tools":
                    if let summary = seg.summary, let entries = seg.entries {
                        ToolGroupCardView(workerId: workerId, summary: summary, entries: entries)
                    }
                case "image":
                    if let blob = seg.blob, let mime = seg.mediaType {
                        BlobImageView(workerId: workerId, blobHash: blob, mediaType: mime)
                    }
                case "file":
                    if let file = seg.file {
                        DeliveredFileCardView(workerId: workerId, file: file)
                    }
                case "error":
                    HStack(spacing: 6) {
                        Image(systemName: "exclamationmark.octagon.fill")
                            .foregroundStyle(.red)
                        Text(seg.text ?? "执行出错")
                            .font(.system(size: 12.5))
                            .foregroundStyle(.red)
                            .textSelection(.enabled)
                        if isLast && !sessionRunning {
                            Spacer()
                            Button("继续执行") {
                                Task {
                                    try? await store.runtime.invokeVoid("resumeSession", args: [
                                        "workerId": workerId,
                                        "sessionId": sessionId
                                    ])
                                }
                            }
                            .controlSize(.small)
                        }
                    }
                    .padding(9)
                    .background(Color.red.opacity(0.08))
                    .clipShape(RoundedRectangle(cornerRadius: 8))
                case "typing":
                    HStack(spacing: 6) {
                        ProgressView().controlSize(.mini)
                        Text("正在生成…")
                            .font(.system(size: 12))
                            .foregroundStyle(NPTheme.faint)
                    }
                default:
                    EmptyView()
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

// MARK: - Native AppKit NSTextView Wrapper (Enter / Cmd+Enter to Send, Shift+Enter Newline, Image Paste)

struct NativeComposerTextView: NSViewRepresentable {
    @Binding var text: String
    let placeholder: String
    let isDisabled: Bool
    let onTextChange: (String) -> Void
    let onPasteImage: (AttachmentPayload) -> Void
    let onSubmit: () -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(self)
    }

    func makeNSView(context: Context) -> NSScrollView {
        let scroll = NSScrollView()
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.borderType = .noBorder

        let tv = ComposerNSTextView()
        tv.delegate = context.coordinator
        tv.isRichText = false
        tv.importsGraphics = false
        tv.allowsUndo = true
        tv.drawsBackground = false
        tv.font = NSFont.systemFont(ofSize: 13.5)
        tv.textColor = NSColor.labelColor
        tv.textContainerInset = NSSize(width: 2, height: 4)
        tv.isVerticallyResizable = true
        tv.isHorizontallyResizable = false
        tv.autoresizingMask = [.width]
        tv.textContainer?.widthTracksTextView = true
        tv.onSubmitShortcut = { [weak coordinator = context.coordinator] in
            coordinator?.parent.onSubmit()
        }
        tv.onPasteImage = { [weak coordinator = context.coordinator] att in
            coordinator?.parent.onPasteImage(att)
        }
        tv.placeholderString = placeholder

        scroll.documentView = tv
        context.coordinator.textView = tv
        return scroll
    }

    func updateNSView(_ nsView: NSScrollView, context: Context) {
        context.coordinator.parent = self
        guard let tv = context.coordinator.textView else { return }
        if tv.string != text {
            tv.string = text
            tv.needsDisplay = true
        }
        tv.isEditable = !isDisabled
        tv.placeholderString = placeholder
    }

    final class Coordinator: NSObject, NSTextViewDelegate {
        var parent: NativeComposerTextView
        weak var textView: ComposerNSTextView?

        init(_ parent: NativeComposerTextView) {
            self.parent = parent
        }

        func textDidChange(_ notification: Notification) {
            guard let tv = textView else { return }
            let val = tv.string
            parent.text = val
            parent.onTextChange(val)
            tv.needsDisplay = true
        }
    }
}

final class ComposerNSTextView: NSTextView {
    var onSubmitShortcut: (() -> Void)?
    var onPasteImage: ((AttachmentPayload) -> Void)?
    var placeholderString: String = "" {
        didSet { if oldValue != placeholderString { needsDisplay = true } }
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        if string.isEmpty && !placeholderString.isEmpty {
            let attrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.systemFont(ofSize: 13.5),
                .foregroundColor: NSColor.placeholderTextColor
            ]
            let rect = NSRect(x: 6, y: 4, width: bounds.width - 12, height: bounds.height - 8)
            placeholderString.draw(in: rect, withAttributes: attrs)
        }
    }

    override func keyDown(with event: NSEvent) {
        // Return (keyCode 36) or Keypad Enter (keyCode 76), when NOT composing IME marked text
        let isReturn = (event.keyCode == 36 || event.keyCode == 76)
        if isReturn && !hasMarkedText() {
            let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
            if flags.contains(.command) || !flags.contains(.shift) {
                onSubmitShortcut?()
                return
            }
        }
        super.keyDown(with: event)
    }

    override func paste(_ sender: Any?) {
        let pb = NSPasteboard.general
        if let imgData = pb.data(forType: .png) {
            onPasteImage?(AttachmentPayload(
                kind: "image",
                name: "clipboard-\(Int(Date().timeIntervalSince1970)).png",
                mediaType: "image/png",
                dataBase64: imgData.base64EncodedString()
            ))
            return
        }
        if let tiff = pb.data(forType: .tiff),
           let rep = NSBitmapImageRep(data: tiff),
           let png = rep.representation(using: .png, properties: [:]) {
            onPasteImage?(AttachmentPayload(
                kind: "image",
                name: "clipboard-\(Int(Date().timeIntervalSince1970)).png",
                mediaType: "image/png",
                dataBase64: png.base64EncodedString()
            ))
            return
        }
        super.paste(sender)
    }
}
