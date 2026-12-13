import AppKit
import SwiftUI
import NoPearCoreMac

/// Inline `/new` draft session composer rendered directly inside an empty split pane (no modal dialog),
/// matching `web/src/routes/new-session.tsx` 1:1.
struct InlineNewSessionPaneView: View {
    @EnvironmentObject private var store: AppStore
    @EnvironmentObject private var workbench: WorkbenchController

    let paneId: String
    let isFocused: Bool
    let onFocus: () -> Void

    @State private var workerId: String = ""
    @State private var projectId: String = ""
    @State private var runtime: String = "pi"
    @State private var model: String = ""
    @State private var thinking: String = "high"
    @State private var approvalMode: String = "yolo"
    @State private var cwd: String = ""
    @State private var promptText: String = ""
    @State private var attachments: [AttachmentPayload] = []
    @State private var showDirBrowser = false
    @State private var dirEntries: [FileEntryModel] = []
    @State private var busy = false
    @State private var errorMsg: String?

    private var prefill: DraftPanePrefill? {
        workbench.draftPrefills[paneId]
    }

    private var onlineMachines: [MachineModel] {
        store.machines.filter(\.isEffectivelyOnline)
    }

    private var selectableMachines: [MachineModel] {
        let localId = store.localWorker.localWorkerId
        return store.machines.sorted { a, b in
            let aLocal = (a.workerId == localId)
            let bLocal = (b.workerId == localId)
            if a.isEffectivelyOnline != b.isEffectivelyOnline {
                return a.isEffectivelyOnline && !b.isEffectivelyOnline
            }
            if aLocal != bLocal { return aLocal }
            return a.displayName.localizedStandardCompare(b.displayName) == .orderedAscending
        }
    }

    private var selectedMachine: MachineModel? {
        store.machines.first(where: { $0.workerId == workerId })
    }

    private var activeWorkerInfo: WorkerInfoModel? {
        store.workerInfo[workerId]
    }

    private var availableRuntimes: [RuntimeInfoModel] {
        activeWorkerInfo?.runtimes ?? []
    }

    private var availableModels: [ModelInfoModel] {
        if let rt = availableRuntimes.first(where: { $0.id == runtime }) {
            return rt.models
        }
        return activeWorkerInfo?.models ?? []
    }

    var body: some View {
        VStack(spacing: 0) {
            // Center Empty Hero Area
            VStack(spacing: 8) {
                Spacer()
                if onlineMachines.isEmpty {
                    Text("没有在线的机器")
                        .font(.system(size: 15, weight: .medium))
                        .foregroundStyle(NPTheme.ink)
                    Text("先在「机器」页启动本机内置 Worker 或认领一台机器。")
                        .font(.system(size: 12.5))
                        .foregroundStyle(NPTheme.subtle)
                    Button("去管理机器") {
                        store.activeTab = .machines
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(NPTheme.accent)
                    .controlSize(.small)
                    .padding(.top, 4)
                } else {
                    Text("开始一段新对话")
                        .font(.system(size: 16, weight: .medium))
                        .foregroundStyle(NPTheme.ink.opacity(0.9))
                    Text("在下方选好执行机器、目录和 Agent 引擎，直接发送即可开始。")
                        .font(.system(size: 12.5))
                        .foregroundStyle(NPTheme.subtle)
                }
                Spacer()
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .padding(.horizontal, 20)

            // Bottom Inline Composer Card (matches `new-session.tsx`)
            if !store.machines.isEmpty {
                VStack(alignment: .leading, spacing: 0) {
                    // Top metadata bar: [🟢 Machine] · [Project] · [CWD + Folder button]
                    HStack(spacing: 6) {
                        Circle()
                            .fill((selectedMachine?.isEffectivelyOnline ?? false) ? Color.green : Color.orange)
                            .frame(width: 6, height: 6)

                        Menu {
                            ForEach(selectableMachines) { m in
                                let isLocal = (m.workerId == store.localWorker.localWorkerId)
                                let suffix = (isLocal ? " (本机)" : "") + (m.isEffectivelyOnline ? "" : " · 离线")
                                Button {
                                    workerId = m.workerId
                                } label: {
                                    HStack {
                                        Text(m.displayName + suffix)
                                        if m.workerId == workerId { Image(systemName: "checkmark") }
                                    }
                                }
                            }
                        } label: {
                            let isLocal = (workerId == store.localWorker.localWorkerId)
                            let baseName = store.machineName(for: workerId)
                            let statusSuffix = (selectedMachine?.isEffectivelyOnline ?? false) ? "" : " (连接中/离线)"
                            Text(baseName + (isLocal ? " · 本机" : "") + statusSuffix)
                                .font(.system(size: 12, weight: .medium))
                                .foregroundStyle(NPTheme.ink.opacity(0.85))
                                .lineLimit(1)
                        }
                        .menuStyle(.borderlessButton)
                        .fixedSize()

                        if selectedMachine?.isEffectivelyOnline == false && workerId == store.localWorker.localWorkerId {
                            Button("重连本机") {
                                Task {
                                    if case .externalRunning(_, let label) = store.localWorker.status, label != nil {
                                        await store.localWorker.takeoverFromLaunchd(saasUrl: store.auth.saasUrl)
                                    } else {
                                        await store.localWorker.restart(saasUrl: store.auth.saasUrl)
                                    }
                                }
                            }
                            .controlSize(.mini)
                        }

                        Text("·").foregroundStyle(NPTheme.faint)

                        Menu {
                            Button("未分类") { projectId = "" }
                            let activeProjs = store.projects.filter { $0.archived != true }
                            if !activeProjs.isEmpty {
                                Divider()
                                ForEach(activeProjs) { p in
                                    Button {
                                        projectId = p.id
                                    } label: {
                                        HStack {
                                            Text(p.name)
                                            if p.id == projectId { Image(systemName: "checkmark") }
                                        }
                                    }
                                }
                            }
                        } label: {
                            Text(store.project(for: projectId)?.name ?? "未分类")
                                .font(.system(size: 12))
                                .foregroundStyle(projectId.isEmpty ? NPTheme.subtle : NPTheme.ink.opacity(0.85))
                                .lineLimit(1)
                        }
                        .menuStyle(.borderlessButton)
                        .fixedSize()

                        Text("·").foregroundStyle(NPTheme.faint)

                        TextField(activeWorkerInfo?.defaultCwd ?? "~", text: $cwd)
                            .textFieldStyle(.plain)
                            .font(.system(size: 11.5, design: .monospaced))
                            .foregroundStyle(NPTheme.subtle)

                        Button {
                            showDirBrowser = true
                            Task { await loadRemoteDirs(path: cwd.isEmpty ? nil : cwd) }
                        } label: {
                            Image(systemName: "folder")
                                .font(.system(size: 12))
                                .foregroundStyle(NPTheme.faint)
                        }
                        .buttonStyle(.plain)
                        .help("浏览远端目录")
                        .popover(isPresented: $showDirBrowser) {
                            remoteDirPopover
                        }
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 7)
                    .background(NPTheme.hoverBg.opacity(0.45))

                    Divider().overlay(NPTheme.line.opacity(0.65))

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
                            .padding(.horizontal, 12)
                            .padding(.top, 8)
                        }
                    }

                    NativeComposerTextView(
                        text: $promptText,
                        placeholder: "发一条消息开始…（Enter 发送，Shift+Enter 换行；可直接粘贴图片）",
                        isDisabled: busy,
                        onTextChange: { _ in },
                        onPasteImage: { attachments.append($0) },
                        onSubmit: { Task { await submit() } }
                    )
                    .frame(minHeight: 46, maxHeight: 130)
                    .padding(.horizontal, 8)
                    .padding(.top, 6)

                    if let errorMsg {
                        Text(errorMsg)
                            .font(.system(size: 11.5))
                            .foregroundStyle(.red)
                            .padding(.horizontal, 12)
                            .padding(.top, 2)
                    }

                    // Bottom toolbar: [📎] [Runtime] [Model] [Thinking] [Approval] --- [→]
                    HStack(spacing: 8) {
                        Button {
                            pickAttachments()
                        } label: {
                            Image(systemName: "paperclip")
                                .font(.system(size: 13))
                                .foregroundStyle(NPTheme.subtle)
                        }
                        .buttonStyle(.plain)
                        .help("添加图片或文件附件")

                        if !availableRuntimes.isEmpty {
                            Menu {
                                ForEach(availableRuntimes) { rt in
                                    Button {
                                        runtime = rt.id
                                        model = rt.defaultModel
                                    } label: {
                                        HStack {
                                            Text(rt.available ? rt.name : "\(rt.name)（未安装）")
                                            if rt.id == runtime { Image(systemName: "checkmark") }
                                        }
                                    }
                                    .disabled(!rt.available)
                                }
                            } label: {
                                Text(availableRuntimes.first(where: { $0.id == runtime })?.name ?? runtime)
                                    .font(.system(size: 12))
                                    .foregroundStyle(NPTheme.subtle)
                                    .lineLimit(1)
                            }
                            .menuStyle(.borderlessButton)
                            .fixedSize()
                        }

                        if !availableModels.isEmpty {
                            Menu {
                                ForEach(availableModels) { m in
                                    Button {
                                        model = m.id
                                    } label: {
                                        HStack {
                                            Text(m.name)
                                            if m.id == model { Image(systemName: "checkmark") }
                                        }
                                    }
                                }
                            } label: {
                                Text(model.components(separatedBy: "/").last ?? (model.isEmpty ? "默认模型" : model))
                                    .font(.system(size: 12))
                                    .foregroundStyle(NPTheme.subtle)
                                    .lineLimit(1)
                            }
                            .menuStyle(.borderlessButton)
                            .frame(maxWidth: 160)
                        }

                        Menu {
                            ForEach(["off", "low", "medium", "high", "xhigh"], id: \.self) { lv in
                                Button {
                                    thinking = lv
                                } label: {
                                    HStack {
                                        Text("思考: \(lv)")
                                        if thinking == lv { Image(systemName: "checkmark") }
                                    }
                                }
                            }
                        } label: {
                            Text(thinking)
                                .font(.system(size: 11))
                                .foregroundStyle(NPTheme.faint)
                        }
                        .menuStyle(.borderlessButton)
                        .fixedSize()

                        if runtime != "pi" {
                            Menu {
                                ForEach(["yolo", "autoEdits", "ask", "plan"], id: \.self) { m in
                                    Button {
                                        approvalMode = m
                                    } label: {
                                        HStack {
                                            Text(m)
                                            if approvalMode == m { Image(systemName: "checkmark") }
                                        }
                                    }
                                }
                            } label: {
                                Text(approvalMode)
                                    .font(.system(size: 11))
                                    .foregroundStyle(approvalMode == "yolo" ? NPTheme.accent : NPTheme.subtle)
                            }
                            .menuStyle(.borderlessButton)
                            .fixedSize()
                        }

                        Spacer()

                        let canSend = !busy && (selectedMachine?.isEffectivelyOnline ?? false) && (!promptText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !attachments.isEmpty)
                        Button {
                            Task { await submit() }
                        } label: {
                            ZStack {
                                Circle()
                                    .fill(canSend ? NPTheme.accent : NPTheme.faint.opacity(0.35))
                                    .frame(width: 28, height: 28)
                                if busy {
                                    ProgressView().controlSize(.mini).tint(.white)
                                } else {
                                    Image(systemName: "arrow.right")
                                        .font(.system(size: 12, weight: .bold))
                                        .foregroundStyle(.white)
                                }
                            }
                        }
                        .buttonStyle(.plain)
                        .disabled(!canSend)
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                }
                .background(NPTheme.elevBg)
                .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .strokeBorder(isFocused ? NPTheme.lineStrong : NPTheme.line, lineWidth: 1)
                )
                .shadow(color: .black.opacity(0.04), radius: 8, y: 2)
                .frame(maxWidth: 720)
                .padding(.horizontal, 14)
                .padding(.bottom, 14)
            }
        }
        .frame(maxWidth: .infinity)
        .background(NPTheme.appBg)
        .contentShape(Rectangle())
        .simultaneousGesture(TapGesture().onEnded { onFocus() })
        .onAppear {
            applyPrefillAndMachine()
        }
        .onChange(of: onlineMachines.map(\.workerId)) { _, _ in
            if !onlineMachines.contains(where: { $0.workerId == workerId }), let first = onlineMachines.first {
                workerId = first.workerId
            }
        }
        .onChange(of: prefill) { _, _ in
            applyPrefillAndMachine()
        }
        .onChange(of: workerId) { _, _ in Task { await refreshDefaults() } }
        .onChange(of: projectId) { _, _ in Task { await refreshDefaults() } }
    }

    private func applyPrefillAndMachine() {
        if let pid = prefill?.projectId {
            projectId = pid
        }
        let localId = store.localWorker.localWorkerId
        if let wid = prefill?.workerId, onlineMachines.contains(where: { $0.workerId == wid }) {
            workerId = wid
        } else if let localId, onlineMachines.contains(where: { $0.workerId == localId }) {
            // Prefer THIS Mac by default when online!
            workerId = localId
        } else if workerId.isEmpty || !store.machines.contains(where: { $0.workerId == workerId }) {
            workerId = onlineMachines.first?.workerId ?? localId ?? store.machines.first?.workerId ?? ""
        }
        Task { await refreshDefaults() }
    }

    private var remoteDirPopover: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Button {
                    let parent = (cwd as NSString).deletingLastPathComponent
                    if !parent.isEmpty { Task { await loadRemoteDirs(path: parent) } }
                } label: {
                    Image(systemName: "arrow.up.folder")
                }
                .buttonStyle(.borderless)
                Text(cwd.isEmpty ? "~" : cwd)
                    .font(.system(size: 11, design: .monospaced))
                    .lineLimit(1)
                    .truncationMode(.head)
                Spacer()
                Button("完成") { showDirBrowser = false }
                    .controlSize(.mini)
            }
            .padding(8)
            Divider()
            List(dirEntries.filter(\.isDirectory)) { dir in
                Button {
                    let next = (cwd as NSString).appendingPathComponent(dir.name)
                    Task { await loadRemoteDirs(path: next) }
                } label: {
                    Label(dir.name, systemImage: "folder")
                        .font(.system(size: 12))
                }
                .buttonStyle(.plain)
            }
            .listStyle(.plain)
        }
        .frame(width: 300, height: 260)
    }

    private func loadRemoteDirs(path: String?) async {
        guard !workerId.isEmpty else { return }
        var args: [String: Any] = ["workerId": workerId]
        if let path, !path.isEmpty { args["path"] = path }
        if let res: FileListingModel = try? await store.runtime.invoke("listDirs", args: args) {
            cwd = res.path
            dirEntries = res.entries
        }
    }

    private func refreshDefaults() async {
        guard !workerId.isEmpty else { return }
        if let defs: ProjectDefaultsModel = try? await store.runtime.invoke("projectDefaults", args: [
            "workerId": workerId,
            "projectId": projectId
        ]) {
            runtime = defs.runtime
            model = defs.model
            thinking = defs.thinking
            if let ap = defs.approvalMode { approvalMode = ap }
            cwd = defs.cwd
        }
    }

    private func submit() async {
        let trimmed = promptText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !workerId.isEmpty, (!trimmed.isEmpty || !attachments.isEmpty) else { return }
        busy = true
        errorMsg = nil
        defer { busy = false }
        do {
            var args: [String: Any] = [
                "workerId": workerId,
                "text": promptText,
                "thinking": thinking,
                "runtime": runtime,
                "approvalMode": approvalMode,
                "cwd": cwd,
                "model": model
            ]
            if !projectId.isEmpty { args["projectId"] = projectId }
            if !attachments.isEmpty {
                args["attachments"] = attachments.map { [
                    "kind": $0.kind,
                    "name": $0.name,
                    "mediaType": $0.mediaType,
                    "dataBase64": $0.dataBase64
                ] }
            }
            let created: SessionModel = try await store.runtime.invoke("createSession", args: args)
            workbench.draftPrefills.removeValue(forKey: paneId)
            workbench.openSession(created.ref, targetPaneId: paneId)
        } catch {
            errorMsg = error.localizedDescription
        }
    }

    private func pickAttachments() {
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
