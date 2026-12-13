import AppKit
import SwiftUI
import NoPearCoreMac

enum SidebarSessionDensity: String, CaseIterable {
    case compact = "compact"
    case detailed = "detailed"

    var label: String {
        switch self {
        case .compact: return "精简"
        case .detailed: return "详细"
        }
    }
}

/// Minimal sidebar aligned 1:1 with the latest web `Sidebar.tsx`:
/// - Top: `NoPear` logo/title (returns to workbench) + `+` (opens inline new-session draft; ⌘+Click splits right)
/// - Search input + Filter popover (精简/详细 view density + 全部/星标/归档 + 项目筛选)
/// - Unread bar
/// - Full-height grouped session tree (with hover project archive & `+`, parent-child `↳`, hover pin/star/archive/split)
/// - Bottom Account bar: Avatar + Email + `X 台在线` (opens Machines) + `⚙️` (opens Settings) + Logout
struct SidebarView: View {
    @EnvironmentObject private var store: AppStore
    @EnvironmentObject private var workbench: WorkbenchController

    @State private var query: String = ""
    @State private var filter: String = "all" // "all" | "starred" | "archived"
    @State private var selectedProjectId: String = ""
    @AppStorage("nopear.macos.sessionDensity") private var densityRaw: String = SidebarSessionDensity.compact.rawValue
    @State private var showFilterPopover = false
    @State private var collapsedGroups: Set<String> = []
    @State private var showArchivedProjects = false

    private var density: SidebarSessionDensity {
        SidebarSessionDensity(rawValue: densityRaw) ?? .compact
    }

    private var hasActiveFilter: Bool {
        filter != "all" || !selectedProjectId.isEmpty
    }

    var body: some View {
        VStack(spacing: 0) {
            // 1) Top Header: traffic-light clearance + NoPear brand button + `+` New Session
            HStack(spacing: 6) {
                Color.clear.frame(width: 64, height: 1) // macOS traffic lights inset

                Button {
                    store.activeTab = .workbench
                } label: {
                    HStack(spacing: 7) {
                        ZStack {
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(NPTheme.accent)
                                .frame(width: 22, height: 22)
                            Text("梨")
                                .font(.system(size: 11.5, weight: .bold))
                                .foregroundStyle(.white)
                        }
                        Text("NoPear")
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(NPTheme.ink)
                            .lineLimit(1)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("回到会话工作台")

                Spacer()

                Button {
                    let inSplit = NSEvent.modifierFlags.contains(.command)
                    store.presentNewSession(inNewSplit: inSplit)
                } label: {
                    Image(systemName: "plus")
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(NPTheme.subtle)
                        .frame(width: 28, height: 28)
                        .background(Color.clear)
                        .clipShape(RoundedRectangle(cornerRadius: 7))
                }
                .buttonStyle(.plain)
                .help("新会话（⌘N · 按住 ⌘ 点击可在新分屏打开）")
            }
            .padding(.horizontal, 10)
            .padding(.top, 8)
            .padding(.bottom, 6)

            // 2) Search + Filter/Density Popover Button
            HStack(spacing: 6) {
                HStack(spacing: 6) {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: 12))
                        .foregroundStyle(NPTheme.faint)
                    TextField("搜索会话", text: $query)
                        .textFieldStyle(.plain)
                        .font(.system(size: 12.5))
                    if !query.isEmpty {
                        Button {
                            query = ""
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(.system(size: 11))
                                .foregroundStyle(NPTheme.faint)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 9)
                .frame(height: 30)
                .background(NPTheme.elevBg.opacity(0.6))
                .clipShape(RoundedRectangle(cornerRadius: 8))
                .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(NPTheme.line, lineWidth: 1))

                Button {
                    showFilterPopover.toggle()
                } label: {
                    ZStack(alignment: .topTrailing) {
                        Image(systemName: "line.3.horizontal.decrease")
                            .font(.system(size: 13))
                            .foregroundStyle(hasActiveFilter ? NPTheme.ink : NPTheme.subtle)
                            .frame(width: 30, height: 30)
                            .background(hasActiveFilter ? NPTheme.activeBg : Color.clear)
                            .clipShape(RoundedRectangle(cornerRadius: 8))

                        if hasActiveFilter {
                            Circle()
                                .fill(NPTheme.accent)
                                .frame(width: 6, height: 6)
                                .offset(x: -4, y: 4)
                        }
                    }
                }
                .buttonStyle(.plain)
                .help("筛选与视图")
                .popover(isPresented: $showFilterPopover, arrowEdge: .bottom) {
                    filterPopoverContent
                }
            }
            .padding(.horizontal, 8)
            .padding(.bottom, 6)

            // 3) Unread Banner
            if !store.unreadByKey.isEmpty {
                HStack(spacing: 6) {
                    Circle().fill(NPTheme.accent).frame(width: 6, height: 6)
                    Text("\(store.unreadByKey.count) 个已完成未读")
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(NPTheme.ink)
                        .lineLimit(1)
                    Spacer()
                    Button("全部已读") {
                        store.clearAllUnread()
                    }
                    .buttonStyle(.plain)
                    .font(.system(size: 11))
                    .foregroundStyle(NPTheme.subtle)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(NPTheme.accentSoft)
                .clipShape(RoundedRectangle(cornerRadius: 8))
                .padding(.horizontal, 8)
                .padding(.bottom, 4)
            }

            if filter != "all" {
                HStack {
                    Text("只看\(filter == "starred" ? "星标" : "归档")")
                        .font(.system(size: 11))
                        .foregroundStyle(NPTheme.subtle)
                    Spacer()
                }
                .padding(.horizontal, 14)
                .padding(.bottom, 2)
            }

            // 4) Full-Height Session List
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 1.5) {
                    let grouped = computeGroupedSessions()
                    if grouped.pinned.isEmpty && grouped.projectGroups.isEmpty && grouped.archivedGroups.isEmpty {
                        Text(!query.trimmingCharacters(in: .whitespaces).isEmpty
                             ? "没有匹配的会话"
                             : (filter == "archived" ? "没有归档的会话" : (filter == "starred" ? "没有星标会话" : "还没有会话")))
                            .font(.system(size: 12))
                            .foregroundStyle(NPTheme.faint)
                            .frame(maxWidth: .infinity, alignment: .center)
                            .padding(.vertical, 36)
                    } else {
                        if !grouped.pinned.isEmpty {
                            SidebarSectionHeader(
                                title: "置顶",
                                count: nil,
                                collapsed: collapsedGroups.contains("__pinned__"),
                                isArchived: false,
                                onToggle: { toggleGroup("__pinned__") },
                                onNewInProject: nil,
                                onArchiveProjectToggle: nil
                            )
                            if !collapsedGroups.contains("__pinned__") {
                                ForEach(grouped.pinned) { s in
                                    SessionRowTree(session: s, density: density, childrenMap: grouped.childrenByParent)
                                }
                            }
                        }

                        ForEach(grouped.projectGroups, id: \.id) { group in
                            let isUngrouped = group.id == "__ungrouped__"
                            SidebarSectionHeader(
                                title: group.name,
                                count: group.sessions.count,
                                collapsed: collapsedGroups.contains(group.id),
                                isArchived: false,
                                onToggle: { toggleGroup(group.id) },
                                onNewInProject: isUngrouped ? nil : { startNewInProject(group) },
                                onArchiveProjectToggle: isUngrouped ? nil : { toggleArchiveProject(group.id, archived: true) }
                            )
                            if !collapsedGroups.contains(group.id) {
                                ForEach(group.sessions) { s in
                                    SessionRowTree(session: s, density: density, childrenMap: grouped.childrenByParent)
                                }
                            }
                        }

                        if !grouped.archivedGroups.isEmpty {
                            Divider().overlay(NPTheme.line.opacity(0.6)).padding(.top, 8).padding(.bottom, 2)
                            Button {
                                showArchivedProjects.toggle()
                            } label: {
                                HStack(spacing: 5) {
                                    Image(systemName: showArchivedProjects ? "chevron.down" : "chevron.right")
                                        .font(.system(size: 9.5, weight: .semibold))
                                    Image(systemName: "archivebox")
                                        .font(.system(size: 11))
                                    Text("已归档项目")
                                        .font(.system(size: 12, weight: .medium))
                                    Text("\(grouped.archivedGroups.count)")
                                        .font(.system(size: 11.5))
                                        .foregroundStyle(NPTheme.faint)
                                    Spacer()
                                }
                                .foregroundStyle(NPTheme.faint)
                                .padding(.horizontal, 8)
                                .frame(height: 26)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)

                            if showArchivedProjects || !query.trimmingCharacters(in: .whitespaces).isEmpty {
                                ForEach(grouped.archivedGroups, id: \.id) { group in
                                    SidebarSectionHeader(
                                        title: group.name,
                                        count: group.sessions.count,
                                        collapsed: collapsedGroups.contains(group.id),
                                        isArchived: true,
                                        onToggle: { toggleGroup(group.id) },
                                        onNewInProject: { startNewInProject(group) },
                                        onArchiveProjectToggle: { toggleArchiveProject(group.id, archived: false) }
                                    )
                                    if !collapsedGroups.contains(group.id) {
                                        if group.sessions.isEmpty {
                                            Text("暂无活跃会话")
                                                .font(.system(size: 11.5))
                                                .foregroundStyle(NPTheme.faint)
                                                .padding(.horizontal, 16)
                                                .padding(.vertical, 3)
                                        } else {
                                            ForEach(group.sessions) { s in
                                                SessionRowTree(session: s, density: density, childrenMap: grouped.childrenByParent)
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                .padding(.horizontal, 8)
                .padding(.bottom, 10)
            }

            Divider().overlay(NPTheme.line)

            // 5) Bottom Account Bar (matches `Account` in `Sidebar.tsx`)
            accountFooter
        }
        .background(NPTheme.sideBg)
    }

    // MARK: - Filter & Density Popover

    private var filterPopoverContent: some View {
        VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 5) {
                Text("视图")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(NPTheme.subtle)
                Picker("", selection: $densityRaw) {
                    ForEach(SidebarSessionDensity.allCases, id: \.rawValue) { d in
                        Text(d.label).tag(d.rawValue)
                    }
                }
                .pickerStyle(.segmented)
                .labelsHidden()
            }

            VStack(alignment: .leading, spacing: 5) {
                Text("筛选")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(NPTheme.subtle)
                Picker("", selection: $filter) {
                    Text("全部").tag("all")
                    Text("星标").tag("starred")
                    Text("归档").tag("archived")
                }
                .pickerStyle(.segmented)
                .labelsHidden()
            }

            Picker("项目", selection: $selectedProjectId) {
                Text("全部项目").tag("")
                Text("无项目").tag("__none__")
                ForEach(store.projects.filter { $0.archived != true }) { p in
                    Text(p.name).tag(p.id)
                }
            }
            .labelsHidden()

            if hasActiveFilter {
                Button("清除筛选") {
                    filter = "all"
                    selectedProjectId = ""
                }
                .frame(maxWidth: .infinity)
                .controlSize(.small)
            }
        }
        .padding(12)
        .frame(width: 220)
    }

    // MARK: - Bottom Account Bar

    private var accountFooter: some View {
        let onlineCount = store.machines.filter(\.isEffectivelyOnline).count
        let isSettingsActive = store.activeTab != .workbench && store.activeTab != .machines
        return HStack(spacing: 8) {
            ZStack {
                Circle()
                    .fill(NPTheme.ink)
                    .frame(width: 28, height: 28)
                Text(initials(store.auth.user?.email))
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(NPTheme.appBg)
            }

            VStack(alignment: .leading, spacing: 1.5) {
                Text(store.auth.user?.email ?? "…")
                    .font(.system(size: 12.5))
                    .foregroundStyle(NPTheme.ink)
                    .lineLimit(1)

                Button {
                    store.activeTab = (store.activeTab == .machines) ? .workbench : .machines
                } label: {
                    HStack(spacing: 4) {
                        Circle()
                            .fill(onlineCount > 0 ? Color.green : NPTheme.lineStrong)
                            .frame(width: 6, height: 6)
                        Text(store.auth.syncing ? "同步中…" : "\(onlineCount) 台在线")
                            .font(.system(size: 11))
                            .foregroundStyle(store.activeTab == .machines ? NPTheme.ink : NPTheme.subtle)
                    }
                }
                .buttonStyle(.plain)
                .help("共 \(store.machines.count) 台机器（点击管理机器与本机 Worker）")
            }

            Spacer(minLength: 2)

            Button {
                store.activeTab = (store.activeTab == .settings) ? .workbench : .settings
            } label: {
                Image(systemName: "gearshape")
                    .font(.system(size: 14))
                    .foregroundStyle(isSettingsActive || store.activeTab == .settings ? NPTheme.ink : NPTheme.subtle)
                    .frame(width: 28, height: 28)
                    .background(isSettingsActive || store.activeTab == .settings ? NPTheme.activeBg : Color.clear)
                    .clipShape(RoundedRectangle(cornerRadius: 7))
            }
            .buttonStyle(.plain)
            .help("设置与工作区（看板 · 项目 · 记忆 · 额度）")

            Button {
                Task { await store.logout() }
            } label: {
                Image(systemName: "rectangle.portrait.and.arrow.right")
                    .font(.system(size: 13.5))
                    .foregroundStyle(NPTheme.subtle)
                    .frame(width: 28, height: 28)
            }
            .buttonStyle(.plain)
            .help("退出登录")
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
    }

    // MARK: - Actions & Grouping

    private func toggleGroup(_ id: String) {
        if collapsedGroups.contains(id) {
            collapsedGroups.remove(id)
        } else {
            collapsedGroups.insert(id)
        }
    }

    private func startNewInProject(_ group: SessionBucket) {
        let recentWorkers = Array(Set(group.sessions.map(\.workerId)))
        let inSplit = NSEvent.modifierFlags.contains(.command)
        Task {
            struct TargetRes: Decodable { var workerId: String? }
            var args: [String: Any] = ["projectId": group.id, "recent": recentWorkers]
            if let cur = workbench.focusedSession?.workerId {
                args["currentWorkerId"] = cur
            }
            let target = try? await store.runtime.invoke("pickProjectWorker", args: args) as TargetRes
            store.presentNewSession(workerId: target?.workerId, projectId: group.id, inNewSplit: inSplit)
        }
    }

    private func toggleArchiveProject(_ projectId: String, archived: Bool) {
        Task {
            do {
                try await store.runtime.invokeVoid("updateProject", args: [
                    "id": projectId,
                    "patch": ["archived": archived]
                ])
            } catch {
                store.reportError(error)
            }
        }
    }

    private func initials(_ email: String?) -> String {
        let name = (email ?? "").components(separatedBy: "@").first ?? ""
        let parts = name.components(separatedBy: CharacterSet(charactersIn: "._-+")).filter { !$0.isEmpty }
        let s: String
        if parts.count >= 2, let c1 = parts[0].first, let c2 = parts[1].first {
            s = String([c1, c2])
        } else {
            s = String(name.prefix(2))
        }
        return (s.isEmpty ? "?" : s).uppercased()
    }

    fileprivate struct SessionBucket {
        var id: String
        var name: String
        var sessions: [SessionModel]
    }

    private struct GroupedResult {
        var pinned: [SessionModel]
        var projectGroups: [SessionBucket]
        var archivedGroups: [SessionBucket]
        var childrenByParent: [String: [SessionModel]]
    }

    private func computeGroupedSessions() -> GroupedResult {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let filtered = store.sessions.filter { s in
            switch filter {
            case "starred":
                if !s.starred || s.archived { return false }
            case "archived":
                if !s.archived { return false }
            default:
                if s.archived { return false }
            }
            if selectedProjectId == "__none__" {
                if let pid = s.projectId, !pid.isEmpty { return false }
            } else if !selectedProjectId.isEmpty {
                if s.projectId != selectedProjectId { return false }
            }
            if !q.isEmpty {
                let mName = store.machineName(for: s.workerId).lowercased()
                let match = s.displayTitle.lowercased().contains(q)
                    || s.preview.lowercased().contains(q)
                    || s.cwd.lowercased().contains(q)
                    || mName.contains(q)
                if !match { return false }
            }
            return true
        }

        let presentKeys = Set(filtered.map(\.key))
        var childrenByParent: [String: [SessionModel]] = [:]
        var childKeys = Set<String>()
        for s in filtered {
            guard let pid = s.parentSessionId, !pid.isEmpty else { continue }
            let pKey = "\(s.parentWorkerId ?? s.workerId)/\(pid)"
            if pKey != s.key && presentKeys.contains(pKey) {
                childrenByParent[pKey, default: []].append(s)
                childKeys.insert(s.key)
            }
        }

        let topLevel = filtered.filter { !childKeys.contains($0.key) }
        let pinned = filter == "archived" ? [] : topLevel.filter(\.pinned)
        let rest = filter == "archived" ? topLevel : topLevel.filter { !$0.pinned }

        var byProject: [String: [SessionModel]] = [:]
        for s in rest {
            let pid = (s.projectId?.isEmpty == false) ? s.projectId! : "__ungrouped__"
            byProject[pid, default: []].append(s)
        }

        let projLookup = Dictionary(uniqueKeysWithValues: store.projects.map { ($0.id, $0) })
        var activeBuckets: [SessionBucket] = []
        var archivedBuckets: [SessionBucket] = []

        for proj in store.projects {
            let list = byProject[proj.id] ?? []
            if proj.archived == true {
                archivedBuckets.append(SessionBucket(id: proj.id, name: proj.name, sessions: list))
            } else if !list.isEmpty {
                activeBuckets.append(SessionBucket(id: proj.id, name: proj.name, sessions: list))
            }
        }

        // Include any unknown project IDs present on sessions
        for (pid, list) in byProject where pid != "__ungrouped__" && projLookup[pid] == nil {
            activeBuckets.append(SessionBucket(id: pid, name: pid, sessions: list))
        }

        activeBuckets.sort { ($0.sessions.first?.lastActivityAt ?? "") > ($1.sessions.first?.lastActivityAt ?? "") }
        archivedBuckets.sort { $0.name.localizedStandardCompare($1.name) == .orderedAscending }

        if let ungrouped = byProject["__ungrouped__"], !ungrouped.isEmpty {
            activeBuckets.append(SessionBucket(id: "__ungrouped__", name: "未分类", sessions: ungrouped))
        }

        return GroupedResult(
            pinned: pinned,
            projectGroups: activeBuckets,
            archivedGroups: archivedBuckets,
            childrenByParent: childrenByParent
        )
    }
}

// MARK: - Section Header with Hover Archive & `+` (matches `SectionHeader` in `SessionList.tsx`)

private struct SidebarSectionHeader: View {
    let title: String
    let count: Int?
    let collapsed: Bool
    let isArchived: Bool
    let onToggle: () -> Void
    let onNewInProject: (() -> Void)?
    let onArchiveProjectToggle: (() -> Void)?

    @State private var hovering = false

    var body: some View {
        HStack(spacing: 3) {
            Button(action: onToggle) {
                HStack(spacing: 4) {
                    Image(systemName: collapsed ? "chevron.right" : "chevron.down")
                        .font(.system(size: 9, weight: .semibold))
                    Text(title)
                        .font(.system(size: 12, weight: .medium))
                        .lineLimit(1)
                    if let count {
                        Text("\(count)")
                            .font(.system(size: 11.5))
                            .foregroundStyle(NPTheme.faint)
                    }
                    Spacer()
                }
                .foregroundStyle(hovering ? NPTheme.ink : NPTheme.subtle)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if hovering || isArchived {
                if let onArchiveProjectToggle {
                    Button(action: onArchiveProjectToggle) {
                        Image(systemName: isArchived ? "tray.and.arrow.up" : "archivebox")
                            .font(.system(size: 11))
                            .foregroundStyle(NPTheme.subtle)
                            .frame(width: 22, height: 22)
                    }
                    .buttonStyle(.plain)
                    .help(isArchived ? "取消归档项目「\(title)」" : "归档项目「\(title)」")
                }
            }

            if hovering, let onNewInProject {
                Button(action: onNewInProject) {
                    Image(systemName: "plus")
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(NPTheme.subtle)
                        .frame(width: 22, height: 22)
                }
                .buttonStyle(.plain)
                .help("在「\(title)」新建会话（按住 ⌘ 点击可在新分屏打开）")
            }
        }
        .padding(.leading, 6)
        .padding(.trailing, 2)
        .padding(.top, 7)
        .padding(.bottom, 1)
        .onHover { hovering = $0 }
    }
}

// MARK: - Session Row with Compact/Detailed Density & Hover Quick Actions

private struct SessionRowTree: View {
    let session: SessionModel
    let density: SidebarSessionDensity
    let childrenMap: [String: [SessionModel]]
    var depth: Int = 0
    var parentWorkerId: String? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: 1) {
            SidebarSessionRow(
                session: session,
                density: density,
                isChild: depth > 0,
                crossMachine: depth > 0 && parentWorkerId != nil && parentWorkerId != session.workerId
            )
            if depth < 4, let kids = childrenMap[session.key], !kids.isEmpty {
                VStack(alignment: .leading, spacing: 1) {
                    ForEach(kids) { child in
                        SessionRowTree(
                            session: child,
                            density: density,
                            childrenMap: childrenMap,
                            depth: depth + 1,
                            parentWorkerId: session.workerId
                        )
                    }
                }
                .padding(.leading, 12)
            }
        }
    }
}

private struct SidebarSessionRow: View {
    @EnvironmentObject private var store: AppStore
    @EnvironmentObject private var workbench: WorkbenchController

    let session: SessionModel
    let density: SidebarSessionDensity
    let isChild: Bool
    let crossMachine: Bool

    @State private var hovering = false

    private var isFocusedInWorkbench: Bool {
        store.activeTab == .workbench && workbench.focusedSession == session.ref
    }

    private var isOpenInAnyPane: Bool {
        workbench.openSessionKeys.contains(session.key)
    }

    private var unread: EngineNoticeModel? {
        store.unreadByKey[session.key]
    }

    var body: some View {
        let machineLabel = store.machineName(for: session.workerId)
        let previewText = session.preview.replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression).trimmingCharacters(in: .whitespacesAndNewlines)

        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 6) {
                if isChild {
                    Text("↳")
                        .font(.system(size: 10.5))
                        .foregroundStyle(NPTheme.faint)
                }

                StatusDotView(activity: session.effectiveActivity, size: 7.5)

                if let badge = session.runtimeBadge {
                    Text(badge)
                        .font(.system(size: 9.5, weight: .semibold))
                        .padding(.horizontal, 4)
                        .padding(.vertical, 1)
                        .background(NPTheme.activeBg)
                        .foregroundStyle(NPTheme.subtle)
                        .clipShape(RoundedRectangle(cornerRadius: 3))
                }

                if crossMachine {
                    Text(machineLabel)
                        .font(.system(size: 9.5))
                        .padding(.horizontal, 4)
                        .padding(.vertical, 1)
                        .background(NPTheme.activeBg)
                        .foregroundStyle(NPTheme.subtle)
                        .clipShape(RoundedRectangle(cornerRadius: 3))
                }

                Text(session.displayTitle)
                    .font(.system(size: 13, weight: unread != nil ? .semibold : .regular))
                    .foregroundStyle(isFocusedInWorkbench || unread != nil ? NPTheme.ink : NPTheme.ink.opacity(0.88))
                    .lineLimit(1)

                Spacer(minLength: 2)

                if session.promptCount > 0 {
                    Text("待答 \(session.promptCount)")
                        .font(.system(size: 10, weight: .medium))
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1.5)
                        .background(Color.orange.opacity(0.18))
                        .foregroundStyle(.orange)
                        .clipShape(RoundedRectangle(cornerRadius: 4))
                }

                if hovering {
                    HStack(spacing: 2) {
                        Button {
                            store.openSession(session.ref, split: .horizontal)
                        } label: {
                            Image(systemName: "rectangle.split.2x1")
                                .font(.system(size: 11))
                        }
                        .buttonStyle(.plain)
                        .foregroundStyle(NPTheme.subtle)
                        .frame(width: 20, height: 20)
                        .help("向右分屏打开 (⌘+点击)")

                        Button {
                            togglePatch(["pinned": !session.pinned])
                        } label: {
                            Image(systemName: session.pinned ? "pin.fill" : "pin")
                                .font(.system(size: 10.5))
                        }
                        .buttonStyle(.plain)
                        .foregroundStyle(NPTheme.subtle)
                        .frame(width: 20, height: 20)
                        .help(session.pinned ? "取消置顶" : "置顶")

                        Button {
                            togglePatch(["starred": !session.starred])
                        } label: {
                            Image(systemName: session.starred ? "star.fill" : "star")
                                .font(.system(size: 10.5))
                        }
                        .buttonStyle(.plain)
                        .foregroundStyle(session.starred ? Color.yellow : NPTheme.subtle)
                        .frame(width: 20, height: 20)
                        .help(session.starred ? "取消星标" : "星标")

                        Button {
                            togglePatch(["archived": !session.archived])
                        } label: {
                            Image(systemName: session.archived ? "tray.and.arrow.up" : "archivebox")
                                .font(.system(size: 10.5))
                        }
                        .buttonStyle(.plain)
                        .foregroundStyle(NPTheme.subtle)
                        .frame(width: 20, height: 20)
                        .help(session.archived ? "取消归档" : "归档")
                    }
                } else {
                    if isOpenInAnyPane && !isFocusedInWorkbench {
                        Image(systemName: "rectangle.split.2x1.fill")
                            .font(.system(size: 9.5))
                            .foregroundStyle(NPTheme.accent.opacity(0.8))
                            .help("正在其他分屏中显示")
                    }
                    if unread != nil {
                        Circle()
                            .fill(NPTheme.accent)
                            .frame(width: 7, height: 7)
                    }
                    if session.starred {
                        Image(systemName: "star.fill")
                            .font(.system(size: 10))
                            .foregroundStyle(Color.orange.opacity(0.85))
                    }
                    Text(NPFormatters.relativeTime(session.lastActivityAt))
                        .font(.system(size: 11))
                        .foregroundStyle(NPTheme.faint)
                }
            }

            if density == .detailed {
                HStack(spacing: 4) {
                    Text(machineLabel)
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(NPTheme.subtle)
                    if !previewText.isEmpty {
                        Text("·")
                            .font(.system(size: 11))
                            .foregroundStyle(NPTheme.faint)
                        Text(previewText)
                            .font(.system(size: 11))
                            .foregroundStyle(NPTheme.faint)
                            .lineLimit(1)
                    }
                }
                .padding(.leading, 14)
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, density == .detailed ? 6 : 5)
        .background(
            isFocusedInWorkbench
                ? NPTheme.activeBg
                : (hovering ? NPTheme.hoverBg : (isOpenInAnyPane ? NPTheme.accentSoft.opacity(0.35) : Color.clear))
        )
        .clipShape(RoundedRectangle(cornerRadius: 7))
        .contentShape(Rectangle())
        .onHover { hovering = $0 }
        .onTapGesture {
            let flags = NSEvent.modifierFlags
            if flags.contains(.command) {
                store.openSession(session.ref, split: .horizontal)
            } else if flags.contains(.option) {
                store.openSession(session.ref, split: .vertical)
            } else {
                store.openSession(session.ref, split: nil)
            }
        }
        .draggable("nopear-session://\(session.workerId)/\(session.id)")
        .contextMenu {
            Button("打开会话") {
                store.openSession(session.ref, split: nil)
            }
            Button("向右分屏打开 (⌘+点击)") {
                store.openSession(session.ref, split: .horizontal)
            }
            Button("向下分屏打开 (⌥+点击)") {
                store.openSession(session.ref, split: .vertical)
            }
            Divider()
            Button(session.pinned ? "取消置顶" : "置顶") {
                togglePatch(["pinned": !session.pinned])
            }
            Button(session.starred ? "取消星标" : "星标") {
                togglePatch(["starred": !session.starred])
            }
            Button(session.archived ? "取消归档" : "归档") {
                togglePatch(["archived": !session.archived])
            }
        }
    }

    private func togglePatch(_ patch: [String: Any]) {
        Task {
            try? await store.runtime.invokeVoid("updateSession", args: [
                "workerId": session.workerId,
                "sessionId": session.id,
                "patch": patch
            ])
        }
    }
}
