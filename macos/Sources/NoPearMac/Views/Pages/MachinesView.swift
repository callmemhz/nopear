import AppKit
import SwiftUI
import NoPearCoreMac

struct MachinesView: View {
    @EnvironmentObject private var store: AppStore

    @State private var installLabel: String = ""
    @State private var installResult: InstallCodeModel?
    @State private var generatingInstall = false
    @State private var copiedInstall = false

    @State private var claimInput: String = ""
    @State private var claimLabel: String = ""
    @State private var claiming = false

    @State private var renamingMachine: MachineModel?
    @State private var renameText: String = ""
    @State private var memoryMachine: MachineModel?
    @State private var showWorkerLogs: Bool = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                HStack {
                    if !store.sidebarVisible {
                        Color.clear.frame(width: 68, height: 1)
                        Button { store.sidebarVisible = true } label: { Image(systemName: "sidebar.left") }
                            .buttonStyle(.borderless)
                    }
                    Button {
                        store.activeTab = .settings
                    } label: {
                        HStack(spacing: 3) {
                            Image(systemName: "chevron.left")
                            Text("设置")
                        }
                        .font(.system(size: 12.5))
                        .foregroundStyle(NPTheme.subtle)
                    }
                    .buttonStyle(.plain)

                    Text("机器")
                        .font(.system(size: 18, weight: .bold))
                    Spacer()
                    Text("共 \(store.machines.count) 台机器 · \(store.machines.filter(\.isEffectivelyOnline).count) 台在线")
                        .font(.system(size: 12))
                        .foregroundStyle(NPTheme.subtle)
                }

                // Built-in Local Mac Worker Supervisor Card
                localWorkerSupervisorCard

                // One-line install generator
                VStack(alignment: .leading, spacing: 10) {
                    Text("一键接入新机器 (macOS / Linux / WSL2)")
                        .font(.system(size: 13.5, weight: .semibold))
                    HStack(spacing: 8) {
                        TextField("机器备注名称（可选，如 Mac Studio）", text: $installLabel)
                            .textFieldStyle(.roundedBorder)
                        Button(installResult == nil ? "生成安装命令" : "重新生成") {
                            Task { await generateInstallCode() }
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(NPTheme.accent)
                        .disabled(generatingInstall)
                    }

                    if let res = installResult {
                        HStack(spacing: 8) {
                            Text(res.command)
                                .font(.system(size: 11.5, design: .monospaced))
                                .textSelection(.enabled)
                                .padding(8)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(NPTheme.codeBg)
                                .clipShape(RoundedRectangle(cornerRadius: 7))

                            Button(copiedInstall ? "已复制" : "复制") {
                                NSPasteboard.general.clearContents()
                                NSPasteboard.general.setString(res.command, forType: .string)
                                copiedInstall = true
                                DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { copiedInstall = false }
                            }
                        }
                    }
                }
                .padding(14)
                .background(NPTheme.elevBg)
                .clipShape(RoundedRectangle(cornerRadius: 11))
                .overlay(RoundedRectangle(cornerRadius: 11).strokeBorder(NPTheme.line, lineWidth: 1))

                // Claim existing worker
                VStack(alignment: .leading, spacing: 8) {
                    Text("认领已启动的 Worker")
                        .font(.system(size: 13.5, weight: .semibold))
                    HStack(spacing: 8) {
                        TextField("粘贴认领链接 (https://.../claim?w=...&t=... 或 nopear://claim?...)", text: $claimInput)
                            .textFieldStyle(.roundedBorder)
                        TextField("机器名称（可选）", text: $claimLabel)
                            .textFieldStyle(.roundedBorder)
                            .frame(width: 150)
                        Button("认领") {
                            Task { await claimMachine() }
                        }
                        .disabled(claiming || claimInput.trimmingCharacters(in: .whitespaces).isEmpty)
                    }
                }
                .padding(14)
                .background(NPTheme.elevBg)
                .clipShape(RoundedRectangle(cornerRadius: 11))
                .overlay(RoundedRectangle(cornerRadius: 11).strokeBorder(NPTheme.line, lineWidth: 1))

                // Machine Cards
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(store.machines) { m in
                        machineCard(m)
                    }
                }
            }
            .padding(24)
            .frame(maxWidth: 880, alignment: .leading)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(NPTheme.appBg)
        .onAppear {
            if let pending = store.pendingClaim {
                claimInput = "nopear://claim?w=\(pending.workerId)&t=\(pending.token)"
                store.pendingClaim = nil
            }
        }
        .sheet(item: $memoryMachine) { machine in
            MachineMemoryEditorSheet(machine: machine)
        }
    }

    private func machineCard(_ m: MachineModel) -> some View {
        let info = store.workerInfo[m.workerId]
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 10) {
                Circle()
                    .fill(m.isEffectivelyOnline ? Color.green : Color.gray)
                    .frame(width: 9, height: 9)

                if renamingMachine?.workerId == m.workerId {
                    TextField("机器名称", text: $renameText)
                        .textFieldStyle(.roundedBorder)
                        .frame(width: 200)
                        .onSubmit { Task { await commitRename(m) } }
                    Button("保存") { Task { await commitRename(m) } }.controlSize(.small)
                    Button("取消") { renamingMachine = nil }.controlSize(.small)
                } else {
                    Text(m.displayName)
                        .font(.system(size: 14.5, weight: .semibold))
                        .foregroundStyle(NPTheme.ink)
                }

                if m.workerId == store.localWorker.localWorkerId {
                    Text("本机")
                        .font(.system(size: 10.5, weight: .semibold))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1.5)
                        .background(NPTheme.accentSoft)
                        .foregroundStyle(NPTheme.accent)
                        .clipShape(Capsule())
                }

                Text("v\(m.version)")
                    .font(.system(size: 11, design: .monospaced))
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(NPTheme.activeBg)
                    .foregroundStyle(NPTheme.subtle)
                    .clipShape(RoundedRectangle(cornerRadius: 4))

                Text(m.isEffectivelyOnline ? "在线" : "离线 · \(NPFormatters.relativeTime(m.lastSeenAt))")
                    .font(.system(size: 12))
                    .foregroundStyle(m.isEffectivelyOnline ? Color.green : NPTheme.faint)

                Spacer()

                if m.isEffectivelyOnline {
                    Button("新建会话") {
                        store.presentNewSession(workerId: m.workerId)
                    }
                    .controlSize(.small)

                    Button("机器记忆") {
                        memoryMachine = m
                    }
                    .controlSize(.small)
                }

                Menu {
                    Button("重命名") {
                        renameText = m.label
                        renamingMachine = m
                    }
                    Button("复制机器公钥 (\(m.workerPub.prefix(10))…)") {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(m.workerPub, forType: .string)
                    }
                    Divider()
                    Button("移除机器", role: .destructive) {
                        Task {
                            try? await store.runtime.invokeVoid("removeMachine", args: ["workerId": m.workerId])
                        }
                    }
                } label: {
                    Image(systemName: "ellipsis.circle")
                }
                .menuStyle(.borderlessButton)
                .fixedSize()
            }

            if let info {
                HStack(spacing: 12) {
                    Text("默认目录：\(info.defaultCwd)")
                        .font(.system(size: 11.5, design: .monospaced))
                        .foregroundStyle(NPTheme.subtle)
                    if let rts = info.runtimes {
                        let avail = rts.filter(\.available).map(\.name).joined(separator: ", ")
                        if !avail.isEmpty {
                            Text("可用引擎：\(avail)")
                                .font(.system(size: 11.5))
                                .foregroundStyle(NPTheme.subtle)
                        }
                    }
                }
            }

            if let uv = m.updateView {
                HStack(spacing: 10) {
                    Text(uv.label)
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(uv.tone == "warn" ? .orange : (uv.tone == "bad" ? .red : NPTheme.subtle))
                    if uv.canUpdate {
                        Button("远程更新 Worker") {
                            Task {
                                do {
                                    try await store.runtime.invokeVoid("updateMachine", args: ["workerId": m.workerId])
                                } catch {
                                    store.reportError(error)
                                }
                            }
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(NPTheme.accent)
                        .controlSize(.mini)
                    }
                    if let cmd = uv.command {
                        Button("复制手动更新命令") {
                            NSPasteboard.general.clearContents()
                            NSPasteboard.general.setString(cmd, forType: .string)
                        }
                        .controlSize(.mini)
                    }
                }
            }
        }
        .padding(14)
        .background(NPTheme.elevBg)
        .clipShape(RoundedRectangle(cornerRadius: 11))
        .overlay(RoundedRectangle(cornerRadius: 11).strokeBorder(NPTheme.line, lineWidth: 1))
    }

    private var localWorkerSupervisorCard: some View {
        let lw = store.localWorker
        let st = lw.status
        return VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                Circle()
                    .fill(workerDotColor(st))
                    .frame(width: 9, height: 9)

                Text("本机内置 Worker（打开客户端即上线）")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(NPTheme.ink)

                Text(st.shortLabel)
                    .font(.system(size: 11.5, weight: .medium))
                    .padding(.horizontal, 8)
                    .padding(.vertical, 2)
                    .background(NPTheme.activeBg)
                    .foregroundStyle(NPTheme.subtle)
                    .clipShape(Capsule())

                Spacer()

                switch st {
                case .running:
                    Button("重启") {
                        Task { await lw.restart(saasUrl: store.auth.saasUrl) }
                    }
                    .controlSize(.small)

                    Button("停止") {
                        lw.stop()
                    }
                    .controlSize(.small)

                case .externalRunning(_, let label):
                    if label != nil {
                        Button("停用 launchd 服务并改由客户端托管") {
                            Task { await lw.takeoverFromLaunchd(saasUrl: store.auth.saasUrl) }
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(NPTheme.accent)
                        .controlSize(.small)
                    }

                case .starting, .bootstrapping:
                    ProgressView().controlSize(.small)

                case .stopped, .error:
                    Button("立即启动本机 Worker") {
                        Task { await lw.start(saasUrl: store.auth.saasUrl) }
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(NPTheme.accent)
                    .controlSize(.small)
                }

                Button(showWorkerLogs ? "收起日志" : "查看日志") {
                    showWorkerLogs.toggle()
                }
                .controlSize(.small)
            }

            HStack(spacing: 20) {
                Toggle("打开客户端时自动启动本机 Worker（退出客户端自动停止）", isOn: Binding(
                    get: { lw.autoStartEnabled },
                    set: { next in
                        lw.autoStartEnabled = next
                        if next && !lw.status.isOnlineOrRunning {
                            Task { await lw.ensureStartedIfEnabled(saasUrl: store.auth.saasUrl) }
                        }
                    }
                ))
                .font(.system(size: 12))

                Toggle("保持在线防休眠", isOn: Binding(
                    get: { lw.preventSleepEnabled },
                    set: { lw.preventSleepEnabled = $0 }
                ))
                .font(.system(size: 12))
                .help("开启后调用 macOS caffeinate 防止空闲休眠导致会话断线")
            }

            if showWorkerLogs {
                ScrollView {
                    Text(lw.recentLogs.isEmpty ? "暂无日志输出" : lw.recentLogs.suffix(120).joined(separator: "\n"))
                        .font(.system(size: 11, design: .monospaced))
                        .foregroundStyle(NPTheme.subtle)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(8)
                }
                .frame(height: 170)
                .background(NPTheme.codeBg)
                .clipShape(RoundedRectangle(cornerRadius: 8))
            }
        }
        .padding(14)
        .background(NPTheme.elevBg)
        .clipShape(RoundedRectangle(cornerRadius: 11))
        .overlay(RoundedRectangle(cornerRadius: 11).strokeBorder(NPTheme.accent.opacity(0.35), lineWidth: 1.2))
    }

    private func workerDotColor(_ st: LocalWorkerStatus) -> Color {
        switch st {
        case .running: return .green
        case .externalRunning: return .cyan
        case .starting, .bootstrapping: return .orange
        case .error: return .red
        case .stopped: return .gray
        }
    }

    private func generateInstallCode() async {
        generatingInstall = true
        defer { generatingInstall = false }
        do {
            var args: [String: Any] = [:]
            if !installLabel.trimmingCharacters(in: .whitespaces).isEmpty {
                args["label"] = installLabel
            }
            installResult = try await store.runtime.invoke("createInstallCode", args: args)
            copiedInstall = false
        } catch {
            store.reportError(error)
        }
    }

    private func claimMachine() async {
        guard let parsed = AppStore.parseClaimParameters(from: claimInput) else {
            store.localBannerError = "认领链接格式不正确，需包含 ?w=...&t=..."
            return
        }
        claiming = true
        defer { claiming = false }
        do {
            try await store.runtime.invokeVoid("claimMachine", args: [
                "workerId": parsed.workerId,
                "claimToken": parsed.token,
                "label": claimLabel
            ])
            claimInput = ""
            claimLabel = ""
        } catch {
            store.reportError(error)
        }
    }

    private func commitRename(_ m: MachineModel) async {
        let trimmed = renameText.trimmingCharacters(in: .whitespaces)
        renamingMachine = nil
        guard !trimmed.isEmpty else { return }
        do {
            try await store.runtime.invokeVoid("renameMachine", args: [
                "workerId": m.workerId,
                "label": trimmed
            ])
        } catch {
            store.reportError(error)
        }
    }
}

private struct MachineMemoryEditorSheet: View {
    @EnvironmentObject private var store: AppStore
    @Environment(\.dismiss) private var dismiss
    let machine: MachineModel

    @State private var content: String = ""
    @State private var pathLabel: String = ""
    @State private var loading = true
    @State private var saving = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("\(machine.displayName) · 机器本地 AGENTS.md 记忆")
                    .font(.system(size: 15, weight: .bold))
                Spacer()
                Text(pathLabel)
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(NPTheme.subtle)
            }

            if loading {
                ProgressView("读取远端机器记忆…")
                    .frame(maxWidth: .infinity, minHeight: 240)
            } else {
                TextEditor(text: $content)
                    .font(.system(size: 12.5, design: .monospaced))
                    .frame(minHeight: 280)
                    .padding(6)
                    .background(NPTheme.elevBg)
                    .clipShape(RoundedRectangle(cornerRadius: 8))
                    .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(NPTheme.line, lineWidth: 1))
            }

            HStack {
                Button("关闭") { dismiss() }.keyboardShortcut(.cancelAction)
                Spacer()
                Button("保存到机器") {
                    Task {
                        saving = true
                        defer { saving = false }
                        do {
                            try await store.runtime.invokeVoid("putMachineMemory", args: [
                                "workerId": machine.workerId,
                                "scope": "global",
                                "content": content
                            ])
                            dismiss()
                        } catch {
                            store.reportError(error)
                        }
                    }
                }
                .buttonStyle(.borderedProminent)
                .tint(NPTheme.accent)
                .disabled(loading || saving)
            }
        }
        .padding(20)
        .frame(width: 600, height: 420)
        .task {
            defer { loading = false }
            if let res: MachineMemoryFilesResult = try? await store.runtime.invoke("getMachineMemory", args: [
                "workerId": machine.workerId
            ]), let globalFile = res.files.first(where: { $0.scope == "global" }) ?? res.files.first {
                content = globalFile.content
                pathLabel = globalFile.path
            }
        }
    }
}
