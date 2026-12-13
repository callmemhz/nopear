import AppKit
import SwiftUI
import NoPearCoreMac

/// Settings & Workspace hub aligned 1:1 with `web/src/routes/settings.tsx`:
/// 1) Agent 额度 (`UsagePanel`: Antigravity `agy usage` & Claude Code `/usage`)
/// 2) 工作区 (`WorkspaceSection`: 快速记一条 + 2×2 tiles for 看板 / 项目 / 记忆 / 机器)
/// 3) 跨机器派生会话 / 端到端加密 / 自动压缩 / 白名单成员 / 个人 API Token / 已授权设备
struct SettingsView: View {
    @EnvironmentObject private var store: AppStore

    // UsagePanel state
    @State private var usageWorkerId: String = ""
    @State private var usageResult: WorkerUsageResultModel?
    @State private var loadingUsage = false
    @State private var usageError: String?

    // QuickAdd inbox card state
    @State private var showQuickAdd = false
    @State private var quickCardTitle = ""
    @State private var quickAdding = false

    // Account settings state
    @State private var thresholdK: String = "300"
    @State private var keepK: String = "20"
    @State private var tokens: [ApiTokenModel] = []
    @State private var newTokenLabel: String = ""
    @State private var issuedSecretToken: String?
    @State private var clients: [ClientModel] = []
    @State private var allowlist: [AllowlistEntryModel] = []
    @State private var newAllowEmail: String = ""
    @State private var newAllowRole: String = "member"

    private var settings: AccountSettingsModel? { store.auth.settings }
    private var isAdmin: Bool { store.auth.access?.role == "admin" }
    private var onlineMachines: [MachineModel] { store.machines.filter(\.isEffectivelyOnline) }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                HStack {
                    if !store.sidebarVisible {
                        Color.clear.frame(width: 64, height: 1)
                        Button { store.sidebarVisible = true } label: { Image(systemName: "sidebar.left") }
                            .buttonStyle(.borderless)
                    }
                    Text("设置")
                        .font(.system(size: 20, weight: .semibold))
                        .foregroundStyle(NPTheme.ink)
                    Spacer()
                }

                // 1) Agent 额度 (UsagePanel)
                usageSection

                // 2) 工作区 (WorkspaceSection: 看板 / 项目 / 记忆 / 机器 + 快速记一条)
                workspaceSection

                // 3) 跨机器派生会话 & 端到端加密
                settingsCard(title: "端到端加密与跨机器协作") {
                    VStack(alignment: .leading, spacing: 12) {
                        Toggle(isOn: Binding(
                            get: { settings?.crossMachineSpawn ?? false },
                            set: { next in
                                Task {
                                    do {
                                        try await store.runtime.invokeVoid("setCrossMachineSpawn", args: ["on": next])
                                    } catch {
                                        store.reportError(error)
                                    }
                                }
                            }
                        )) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text("跨机器派生会话")
                                    .font(.system(size: 13, weight: .medium))
                                Text("开启后，Agent 可通过 session_start 把子任务派发到你账号下的其他在线机器。")
                                    .font(.system(size: 11.5))
                                    .foregroundStyle(NPTheme.subtle)
                            }
                        }
                        .disabled(settings == nil)

                        Divider().overlay(NPTheme.line)

                        Toggle(isOn: Binding(
                            get: { settings?.e2e ?? false },
                            set: { next in
                                Task {
                                    do {
                                        try await store.runtime.invokeVoid("setE2e", args: ["on": next])
                                    } catch {
                                        store.reportError(error)
                                    }
                                }
                            }
                        )) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text("端到端加密（E2E）")
                                    .font(.system(size: 13, weight: .medium))
                                Text("开启后客户端与机器之间的数据面帧全部加密（X25519 + AES-256-GCM），中转服务器只见密文。")
                                    .font(.system(size: 11.5))
                                    .foregroundStyle(NPTheme.subtle)
                            }
                        }
                        .disabled(settings == nil)
                    }
                }

                // 4) 自动上下文压缩
                settingsCard(title: "上下文自动压缩") {
                    HStack(spacing: 12) {
                        Toggle("启用自动压缩", isOn: Binding(
                            get: { settings?.autoCompact.enabled ?? true },
                            set: { next in
                                Task {
                                    try? await store.runtime.invokeVoid("setAutoCompact", args: [
                                        "patch": ["enabled": next]
                                    ])
                                }
                            }
                        ))
                        Spacer()
                        Text("阈值 (k tokens):")
                            .font(.system(size: 12))
                            .foregroundStyle(NPTheme.subtle)
                        TextField("300", text: $thresholdK)
                            .textFieldStyle(.roundedBorder)
                            .frame(width: 68)
                        Text("保留最近 (k):")
                            .font(.system(size: 12))
                            .foregroundStyle(NPTheme.subtle)
                        TextField("20", text: $keepK)
                            .textFieldStyle(.roundedBorder)
                            .frame(width: 58)
                        Button("保存") {
                            if let th = Int(thresholdK), let kp = Int(keepK) {
                                Task {
                                    do {
                                        try await store.runtime.invokeVoid("setAutoCompact", args: [
                                            "patch": [
                                                "thresholdTokens": th * 1000,
                                                "keepRecentTokens": kp * 1000
                                            ]
                                        ])
                                    } catch {
                                        store.reportError(error)
                                    }
                                }
                            }
                        }
                        .controlSize(.small)
                    }
                }

                // 5) 管理员白名单
                if isAdmin {
                    settingsCard(title: "成员白名单（管理员）") {
                        VStack(alignment: .leading, spacing: 10) {
                            HStack {
                                TextField("user@example.com", text: $newAllowEmail)
                                    .textFieldStyle(.roundedBorder)
                                Picker("", selection: $newAllowRole) {
                                    Text("member").tag("member")
                                    Text("admin").tag("admin")
                                }
                                .frame(width: 110)
                                Button("添加成员") {
                                    Task {
                                        try? await store.runtime.invokeVoid("putAllowlist", args: [
                                            "email": newAllowEmail,
                                            "role": newAllowRole
                                        ])
                                        newAllowEmail = ""
                                        await reloadLists()
                                    }
                                }
                                .disabled(newAllowEmail.trimmingCharacters(in: .whitespaces).isEmpty)
                            }

                            ForEach(allowlist) { entry in
                                HStack {
                                    Text(entry.email).font(.system(size: 12.5))
                                    Text(entry.role)
                                        .font(.system(size: 10.5, design: .monospaced))
                                        .padding(.horizontal, 5)
                                        .padding(.vertical, 1)
                                        .background(NPTheme.activeBg)
                                        .clipShape(RoundedRectangle(cornerRadius: 4))
                                    Spacer()
                                    Button("移除", role: .destructive) {
                                        Task {
                                            try? await store.runtime.invokeVoid("deleteAllowlist", args: ["email": entry.email])
                                            await reloadLists()
                                        }
                                    }
                                    .controlSize(.mini)
                                }
                            }
                        }
                    }
                }

                // 6) 个人 API Token (MCP)
                settingsCard(title: "个人 API Token（接入 Claude Code / Cursor MCP）") {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack(spacing: 8) {
                            TextField("用途备注（如 MacBook Claude Code）", text: $newTokenLabel)
                                .textFieldStyle(.roundedBorder)
                            Button("创建 Token") {
                                Task { await createToken() }
                            }
                            .buttonStyle(.borderedProminent)
                            .tint(NPTheme.accent)
                            .disabled(newTokenLabel.trimmingCharacters(in: .whitespaces).isEmpty)
                        }

                        if let secret = issuedSecretToken {
                            VStack(alignment: .leading, spacing: 6) {
                                Text("请立即复制（关闭后不再显示明文）：")
                                    .font(.system(size: 11.5, weight: .semibold))
                                    .foregroundStyle(NPTheme.accent)
                                HStack {
                                    Text(secret)
                                        .font(.system(size: 11.5, design: .monospaced))
                                        .textSelection(.enabled)
                                    Spacer()
                                    Button("复制 MCP JSON 配置") {
                                        let mcpJson = """
                                        {
                                          "mcpServers": {
                                            "nopear": {
                                              "type": "http",
                                              "url": "\(store.auth.saasUrl)/mcp",
                                              "headers": {
                                                "Authorization": "Bearer \(secret)"
                                              }
                                            }
                                          }
                                        }
                                        """
                                        NSPasteboard.general.clearContents()
                                        NSPasteboard.general.setString(mcpJson, forType: .string)
                                    }
                                    .controlSize(.small)
                                }
                            }
                            .padding(10)
                            .background(NPTheme.accentSoft)
                            .clipShape(RoundedRectangle(cornerRadius: 8))
                        }

                        ForEach(tokens) { tok in
                            HStack {
                                Text(tok.label).font(.system(size: 12.5, weight: .medium))
                                Spacer()
                                Text("创建于 \(NPFormatters.relativeTime(tok.createdAt))")
                                    .font(.system(size: 11))
                                    .foregroundStyle(NPTheme.faint)
                                Button(role: .destructive) {
                                    Task {
                                        try? await store.runtime.invokeVoid("deleteApiToken", args: ["id": tok.id])
                                        await reloadLists()
                                    }
                                } label: {
                                    Image(systemName: "trash")
                                }
                                .buttonStyle(.borderless)
                            }
                        }
                    }
                }

                // 7) 账号与已授权设备
                settingsCard(title: "当前连接与已授权客户端 (\(clients.count))") {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack {
                            Text("\(store.auth.user?.email ?? "") · \(store.auth.saasUrl)")
                                .font(.system(size: 12))
                                .foregroundStyle(NPTheme.subtle)
                            Spacer()
                            Button("退出登录", role: .destructive) {
                                Task { await store.logout() }
                            }
                            .controlSize(.small)
                        }

                        if !clients.isEmpty {
                            Divider().overlay(NPTheme.line)
                            ForEach(clients) { client in
                                HStack {
                                    Text(client.label)
                                        .font(.system(size: 12.5, weight: .medium))
                                    if client.clientPub == store.auth.clientPub {
                                        Text("本机")
                                            .font(.system(size: 10, weight: .semibold))
                                            .padding(.horizontal, 5)
                                            .padding(.vertical, 1)
                                            .background(NPTheme.accentSoft)
                                            .foregroundStyle(NPTheme.accent)
                                            .clipShape(Capsule())
                                    }
                                    Spacer()
                                    Text("\(client.clientPub.prefix(12))…")
                                        .font(.system(size: 11, design: .monospaced))
                                        .foregroundStyle(NPTheme.faint)
                                    if client.clientPub != store.auth.clientPub {
                                        Button("撤销") {
                                            Task {
                                                try? await store.runtime.invokeVoid("deleteClient", args: ["clientPub": client.clientPub])
                                                await reloadLists()
                                            }
                                        }
                                        .controlSize(.mini)
                                    }
                                }
                            }
                        }
                    }
                }
            }
            .padding(24)
            .frame(maxWidth: 800, alignment: .leading)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(NPTheme.appBg)
        .task {
            if let ac = settings?.autoCompact {
                thresholdK = String(ac.thresholdTokens / 1000)
                keepK = String(ac.keepRecentTokens / 1000)
            }
            if usageWorkerId.isEmpty || !onlineMachines.contains(where: { $0.workerId == usageWorkerId }) {
                usageWorkerId = onlineMachines.first?.workerId ?? ""
            }
            if !usageWorkerId.isEmpty {
                Task { await loadUsage(refresh: false) }
            }
            await reloadLists()
        }
    }

    // MARK: - 1) UsagePanel (`Agent 额度`)

    private var usageSection: some View {
        let selected = onlineMachines.contains(where: { $0.workerId == usageWorkerId })
            ? usageWorkerId
            : (onlineMachines.first?.workerId ?? "")

        return VStack(alignment: .leading, spacing: 10) {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Agent 额度")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(NPTheme.ink)
                    Text("实时查询 Antigravity (agy usage) 与 Claude Code (/usage) 剩余配额。")
                        .font(.system(size: 12))
                        .foregroundStyle(NPTheme.subtle)
                }
                Spacer()
                if onlineMachines.count > 1 {
                    Picker("", selection: Binding(
                        get: { selected },
                        set: { next in
                            usageWorkerId = next
                            Task { await loadUsage(target: next, refresh: false) }
                        }
                    )) {
                        ForEach(onlineMachines) { m in
                            Text(m.displayName).tag(m.workerId)
                        }
                    }
                    .labelsHidden()
                    .frame(width: 150)
                }
                Button(loadingUsage ? "查询中…" : "刷新额度") {
                    Task { await loadUsage(target: selected, refresh: true) }
                }
                .controlSize(.small)
                .disabled(selected.isEmpty || loadingUsage)
            }

            if selected.isEmpty {
                Text("当前没有在线的机器，无法查询额度。")
                    .font(.system(size: 12))
                    .foregroundStyle(NPTheme.subtle)
                    .padding(14)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(NPTheme.elevBg)
                    .clipShape(RoundedRectangle(cornerRadius: 11))
                    .overlay(RoundedRectangle(cornerRadius: 11).strokeBorder(NPTheme.line, lineWidth: 1))
            } else if let usageError {
                Text("查询失败：\(usageError)")
                    .font(.system(size: 12))
                    .foregroundStyle(.red)
                    .padding(14)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(NPTheme.elevBg)
                    .clipShape(RoundedRectangle(cornerRadius: 11))
                    .overlay(RoundedRectangle(cornerRadius: 11).strokeBorder(NPTheme.line, lineWidth: 1))
            } else if usageResult == nil && loadingUsage {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("正在从机器查询额度（Claude Code /usage 约需 5–8 秒）…")
                        .font(.system(size: 12))
                        .foregroundStyle(NPTheme.subtle)
                }
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(NPTheme.elevBg)
                .clipShape(RoundedRectangle(cornerRadius: 11))
                .overlay(RoundedRectangle(cornerRadius: 11).strokeBorder(NPTheme.line, lineWidth: 1))
            } else if let data = usageResult {
                HStack(alignment: .top, spacing: 12) {
                    ForEach(data.runtimes) { rt in
                        runtimeQuotaCard(rt)
                    }
                }
                HStack {
                    Spacer()
                    Text("更新于 \(NPFormatters.relativeTime(data.checkedAt))")
                        .font(.system(size: 11))
                        .foregroundStyle(NPTheme.faint)
                }
            }
        }
    }

    private func runtimeQuotaCard(_ rt: RuntimeQuotaModel) -> some View {
        let badge: String = {
            if rt.status == "unavailable" { return "未安装" }
            if rt.status == "error" { return "查询失败" }
            if rt.billingMode == "api" { return "API 计费" }
            return "订阅额度"
        }()

        return VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(rt.name)
                    .font(.system(size: 13.5, weight: .medium))
                    .foregroundStyle(NPTheme.ink)
                Spacer()
                Text(badge)
                    .font(.system(size: 10.5, weight: .medium))
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(NPTheme.activeBg)
                    .foregroundStyle(NPTheme.subtle)
                    .clipShape(RoundedRectangle(cornerRadius: 5))
            }

            if rt.items.isEmpty {
                Text(rt.note ?? "暂无配额信息")
                    .font(.system(size: 12))
                    .foregroundStyle(NPTheme.subtle)
            } else {
                ForEach(Array(rt.items.enumerated()), id: \.offset) { _, item in
                    VStack(alignment: .leading, spacing: 4) {
                        HStack {
                            Text("\(item.group) · \(item.label)")
                                .font(.system(size: 11.5))
                                .foregroundStyle(NPTheme.ink)
                                .lineLimit(1)
                            Spacer()
                            Text("剩余 \(Int(item.remainingPct.rounded()))%")
                                .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                                .foregroundStyle(NPTheme.ink)
                        }
                        GeometryReader { geo in
                            let pct = max(0, min(100, item.remainingPct)) / 100.0
                            ZStack(alignment: .leading) {
                                Capsule().fill(NPTheme.activeBg)
                                Capsule()
                                    .fill(pct <= 0.15 ? Color.red : (pct <= 0.35 ? Color.orange : Color.green))
                                    .frame(width: geo.size.width * pct)
                            }
                        }
                        .frame(height: 6)

                        if let resets = item.resetsAt, !resets.isEmpty {
                            Text("重置：\(resets)")
                                .font(.system(size: 10.5))
                                .foregroundStyle(NPTheme.faint)
                        }
                    }
                }
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .topLeading)
        .background(NPTheme.elevBg)
        .clipShape(RoundedRectangle(cornerRadius: 11))
        .overlay(RoundedRectangle(cornerRadius: 11).strokeBorder(NPTheme.line, lineWidth: 1))
    }

    // MARK: - 2) WorkspaceSection (`工作区` 2×2 Tiles + QuickAdd)

    private var workspaceSection: some View {
        let onlineCount = onlineMachines.count
        return VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("工作区")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(NPTheme.ink)
                Spacer()
                Button {
                    showQuickAdd.toggle()
                } label: {
                    Label(showQuickAdd ? "收起快速记一条" : "快速记一条", systemImage: "tray.and.arrow.down")
                        .font(.system(size: 12))
                }
                .buttonStyle(.borderless)
                .foregroundStyle(NPTheme.subtle)
            }

            if showQuickAdd {
                HStack(spacing: 8) {
                    TextField("记一条待办卡片到看板收件箱…", text: $quickCardTitle)
                        .textFieldStyle(.roundedBorder)
                        .onSubmit { Task { await submitQuickCard() } }
                    Button("添加") {
                        Task { await submitQuickCard() }
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(NPTheme.accent)
                    .disabled(quickAdding || quickCardTitle.trimmingCharacters(in: .whitespaces).isEmpty)
                }
                .padding(12)
                .background(NPTheme.elevBg)
                .clipShape(RoundedRectangle(cornerRadius: 10))
                .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(NPTheme.line, lineWidth: 1))
            }

            LazyVGrid(columns: [GridItem(.flexible(), spacing: 10), GridItem(.flexible(), spacing: 10)], spacing: 10) {
                workspaceTile(
                    icon: "rectangle.3.group",
                    label: "看板",
                    hint: "管理待办卡片并派发给机器",
                    target: .board
                )
                workspaceTile(
                    icon: "folder",
                    label: "项目",
                    hint: store.projects.isEmpty ? "跨机器项目与路径配置" : "共 \(store.projects.count) 个项目",
                    target: .projects
                )
                workspaceTile(
                    icon: "book.closed",
                    label: "记忆",
                    hint: "全局记忆与机器 AGENTS.md",
                    target: .memory
                )
                workspaceTile(
                    icon: "server.rack",
                    label: "机器",
                    hint: "\(onlineCount) / \(store.machines.count) 台在线 · 本机 Worker 托管",
                    target: .machines
                )
            }
        }
    }

    private func workspaceTile(icon: String, label: String, hint: String, target: MainNavTab) -> some View {
        Button {
            store.activeTab = target
        } label: {
            HStack(spacing: 12) {
                ZStack {
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(NPTheme.sideBg)
                        .frame(width: 36, height: 36)
                    Image(systemName: icon)
                        .font(.system(size: 15))
                        .foregroundStyle(NPTheme.subtle)
                }
                VStack(alignment: .leading, spacing: 2) {
                    Text(label)
                        .font(.system(size: 13.5, weight: .medium))
                        .foregroundStyle(NPTheme.ink)
                    Text(hint)
                        .font(.system(size: 11.5))
                        .foregroundStyle(NPTheme.subtle)
                        .lineLimit(1)
                }
                Spacer()
                Image(systemName: "chevron.right")
                    .font(.system(size: 11.5))
                    .foregroundStyle(NPTheme.faint)
            }
            .padding(13)
            .background(NPTheme.elevBg)
            .clipShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 11, style: .continuous)
                    .strokeBorder(NPTheme.line, lineWidth: 1)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func settingsCard<Content: View>(title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(title)
                .font(.system(size: 13.5, weight: .semibold))
                .foregroundStyle(NPTheme.ink)
            content()
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(NPTheme.elevBg)
        .clipShape(RoundedRectangle(cornerRadius: 11))
        .overlay(RoundedRectangle(cornerRadius: 11).strokeBorder(NPTheme.line, lineWidth: 1))
    }

    // MARK: - Data Actions

    private func loadUsage(target: String? = nil, refresh: Bool) async {
        let wid = target ?? usageWorkerId
        guard !wid.isEmpty else { return }
        loadingUsage = true
        usageError = nil
        defer { loadingUsage = false }
        do {
            let res: WorkerUsageResultModel = try await store.runtime.invoke("getWorkerUsage", args: [
                "workerId": wid,
                "refresh": refresh
            ])
            usageResult = res
        } catch {
            usageError = error.localizedDescription
        }
    }

    private func submitQuickCard() async {
        let trimmed = quickCardTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        quickAdding = true
        defer { quickAdding = false }
        do {
            _ = try await store.runtime.invoke("createCard", args: ["title": trimmed]) as CardModel
            quickCardTitle = ""
            showQuickAdd = false
        } catch {
            store.reportError(error)
        }
    }

    private func createToken() async {
        struct CreatedRes: Decodable { var token: String }
        do {
            let res: CreatedRes = try await store.runtime.invoke("createApiToken", args: [
                "label": newTokenLabel.trimmingCharacters(in: .whitespaces)
            ])
            issuedSecretToken = res.token
            newTokenLabel = ""
            await reloadLists()
        } catch {
            store.reportError(error)
        }
    }

    private func reloadLists() async {
        struct TokensRes: Decodable { var tokens: [ApiTokenModel] }
        struct ClientsRes: Decodable { var clients: [ClientModel] }
        struct AllowRes: Decodable { var entries: [AllowlistEntryModel] }

        if let t: TokensRes = try? await store.runtime.invoke("listApiTokens") {
            tokens = t.tokens
        }
        if let c: ClientsRes = try? await store.runtime.invoke("listClients") {
            clients = c.clients
        }
        if isAdmin, let a: AllowRes = try? await store.runtime.invoke("listAllowlist") {
            allowlist = a.entries
        }
    }
}
