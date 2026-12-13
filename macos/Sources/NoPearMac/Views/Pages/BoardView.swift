import SwiftUI
import UniformTypeIdentifiers
import NoPearCoreMac

struct BoardView: View {
    @EnvironmentObject private var store: AppStore

    @State private var filterProjectId: String = ""
    @State private var showNewCardSheet = false
    @State private var editingCard: CardModel?

    private var filteredBoard: BoardColumnsModel {
        guard !filterProjectId.isEmpty else { return store.board }
        let match: (CardModel) -> Bool = { card in
            if filterProjectId == "__none__" { return (card.projectId ?? "").isEmpty }
            return card.projectId == filterProjectId
        }
        var queued: [String: [CardModel]] = [:]
        for (wid, list) in store.board.queued {
            queued[wid] = list.filter(match)
        }
        return BoardColumnsModel(
            inbox: store.board.inbox.filter(match),
            queued: queued,
            running: store.board.running.filter(match),
            review: store.board.review.filter(match),
            done: store.board.done.filter(match)
        )
    }

    var body: some View {
        VStack(spacing: 0) {
            // Header
            HStack(spacing: 12) {
                if !store.sidebarVisible {
                    Color.clear.frame(width: 68, height: 1)
                    Button {
                        store.sidebarVisible = true
                    } label: {
                        Image(systemName: "sidebar.left")
                    }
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

                Text("看板")
                    .font(.system(size: 15, weight: .bold))
                    .foregroundStyle(NPTheme.ink)

                Text("把卡片拖入或派发到某台机器的「待开始」队列，机器会自动开会话执行")
                    .font(.system(size: 12))
                    .foregroundStyle(NPTheme.subtle)
                    .lineLimit(1)

                Spacer()

                Picker("项目", selection: $filterProjectId) {
                    Text("全部项目").tag("")
                    Text("无项目").tag("__none__")
                    ForEach(store.projects) { p in
                        Text(p.name).tag(p.id)
                    }
                }
                .frame(width: 170)

                Button {
                    showNewCardSheet = true
                } label: {
                    Label("新建卡片", systemImage: "plus")
                }
                .buttonStyle(.borderedProminent)
                .tint(NPTheme.accent)
                .controlSize(.small)
            }
            .padding(.horizontal, 16)
            .frame(height: 46)
            .background(NPTheme.sideBg)

            Divider().overlay(NPTheme.line)

            // Columns
            ScrollView(.horizontal, showsIndicators: true) {
                HStack(alignment: .top, spacing: 12) {
                    boardColumn(
                        title: "收件箱",
                        subtitle: "未指派",
                        cards: filteredBoard.inbox,
                        dropTarget: ("inbox", nil)
                    )

                    ForEach(store.machines) { machine in
                        boardColumn(
                            title: "待开始 · \(machine.displayName)",
                            subtitle: machine.isEffectivelyOnline ? "在线自动接单" : "离线排队",
                            cards: filteredBoard.queued[machine.workerId] ?? [],
                            dropTarget: ("queued", machine.workerId),
                            onlineIndicator: machine.isEffectivelyOnline
                        )
                    }

                    boardColumn(
                        title: "执行中",
                        subtitle: "Agent 工作中",
                        cards: filteredBoard.running,
                        dropTarget: nil
                    )

                    boardColumn(
                        title: "待验收",
                        subtitle: "点击会话查看结果",
                        cards: filteredBoard.review,
                        dropTarget: nil
                    )

                    boardColumn(
                        title: "已完成",
                        subtitle: "归档完成",
                        cards: filteredBoard.done,
                        dropTarget: ("done", nil)
                    )
                }
                .padding(16)
            }
            .background(NPTheme.appBg)
        }
        .sheet(isPresented: $showNewCardSheet) {
            CardEditorSheet(existing: nil, defaultProjectId: filterProjectId == "__none__" ? "" : filterProjectId)
        }
        .sheet(item: $editingCard) { card in
            CardEditorSheet(existing: card, defaultProjectId: card.projectId ?? "")
        }
    }

    private func boardColumn(
        title: String,
        subtitle: String,
        cards: [CardModel],
        dropTarget: (state: String, workerId: String?)?,
        onlineIndicator: Bool? = nil
    ) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                if let online = onlineIndicator {
                    Circle()
                        .fill(online ? Color.green : Color.gray)
                        .frame(width: 7, height: 7)
                }
                Text(title)
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(NPTheme.ink)
                    .lineLimit(1)
                Spacer()
                Text("\(cards.count)")
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(NPTheme.faint)
            }
            Text(subtitle)
                .font(.system(size: 11))
                .foregroundStyle(NPTheme.faint)

            ScrollView {
                LazyVStack(alignment: .leading, spacing: 8) {
                    ForEach(cards) { card in
                        BoardCardItemView(
                            card: card,
                            onEdit: { editingCard = card }
                        )
                    }
                }
                .padding(.vertical, 2)
            }
        }
        .padding(10)
        .frame(width: 265)
        .frame(maxHeight: .infinity, alignment: .top)
        .background(NPTheme.sideBg)
        .clipShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 11, style: .continuous)
                .strokeBorder(NPTheme.line, lineWidth: 1)
        )
        .onDrop(of: [UTType.plainText], isTargeted: nil) { providers in
            guard let dropTarget, let provider = providers.first else { return false }
            provider.loadObject(ofClass: NSString.self) { obj, _ in
                guard let str = obj as? String, str.hasPrefix("nopear-card://") else { return }
                let cardId = String(str.dropFirst("nopear-card://".count))
                Task { @MainActor in
                    await moveCard(id: cardId, state: dropTarget.state, workerId: dropTarget.workerId)
                }
            }
            return true
        }
    }

    private func moveCard(id: String, state: String, workerId: String?) async {
        var patch: [String: Any] = ["state": state]
        if state == "queued", let workerId {
            patch["workerId"] = workerId
        }
        do {
            try await store.runtime.invokeVoid("updateCard", args: [
                "id": id,
                "patch": patch
            ])
        } catch {
            store.reportError(error)
        }
    }
}

private struct BoardCardItemView: View {
    @EnvironmentObject private var store: AppStore
    let card: CardModel
    let onEdit: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .top) {
                Text(card.title)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(NPTheme.ink)
                    .lineLimit(2)
                Spacer()
                Menu {
                    Button("编辑卡片…", action: onEdit)
                    Divider()
                    if !store.machines.isEmpty {
                        Menu("派发给机器（待开始）") {
                            ForEach(store.machines) { m in
                                Button(m.displayName) {
                                    move(state: "queued", workerId: m.workerId)
                                }
                            }
                        }
                    }
                    if card.state != "inbox" {
                        Button("退回收件箱") { move(state: "inbox", workerId: nil) }
                    }
                    if card.state != "done" {
                        Button("标为已完成") { move(state: "done", workerId: nil) }
                    }
                    Divider()
                    Button("删除卡片", role: .destructive) {
                        Task {
                            try? await store.runtime.invokeVoid("deleteCard", args: ["id": card.id])
                        }
                    }
                } label: {
                    Image(systemName: "ellipsis")
                        .font(.system(size: 11))
                        .foregroundStyle(NPTheme.subtle)
                }
                .menuStyle(.borderlessButton)
                .fixedSize()
            }

            if !card.body.isEmpty {
                Text(card.body)
                    .font(.system(size: 11.5))
                    .foregroundStyle(NPTheme.subtle)
                    .lineLimit(3)
            }

            if let err = card.error, !err.isEmpty {
                Text(err)
                    .font(.system(size: 11))
                    .foregroundStyle(.red)
                    .lineLimit(2)
            }

            HStack(spacing: 6) {
                if let pid = card.projectId, let proj = store.project(for: pid) {
                    Text(proj.name)
                        .font(.system(size: 10.5, weight: .medium))
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1.5)
                        .background(NPTheme.activeBg)
                        .foregroundStyle(NPTheme.subtle)
                        .clipShape(RoundedRectangle(cornerRadius: 4))
                }
                if let wid = card.workerId {
                    Text(store.machineName(for: wid))
                        .font(.system(size: 10.5))
                        .foregroundStyle(NPTheme.faint)
                        .lineLimit(1)
                }
                Spacer()
                if let wid = card.workerId, let sid = card.sessionId {
                    let ref = SessionRef(workerId: wid, sessionId: sid)
                    Button("打开会话") {
                        let split: SplitDirection? = NSEvent.modifierFlags.contains(.command) ? .horizontal : nil
                        store.openSession(ref, split: split)
                    }
                    .buttonStyle(.plain)
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(NPTheme.accent)
                    .help("点击打开会话（⌘+点击在分屏打开）")
                }
            }
        }
        .padding(10)
        .background(NPTheme.elevBg)
        .clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .strokeBorder(NPTheme.line, lineWidth: 1)
        )
        .draggable("nopear-card://\(card.id)")
    }

    private func move(state: String, workerId: String?) {
        var patch: [String: Any] = ["state": state]
        if let workerId { patch["workerId"] = workerId }
        Task {
            do {
                try await store.runtime.invokeVoid("updateCard", args: [
                    "id": card.id,
                    "patch": patch
                ])
            } catch {
                store.reportError(error)
            }
        }
    }
}

private struct CardEditorSheet: View {
    @EnvironmentObject private var store: AppStore
    @Environment(\.dismiss) private var dismiss

    let existing: CardModel?
    let defaultProjectId: String

    @State private var title: String = ""
    @State private var cardBody: String = ""
    @State private var projectId: String = ""
    @State private var assignWorkerId: String = ""
    @State private var busy = false

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(existing == nil ? "新建看板卡片" : "编辑卡片")
                .font(.system(size: 15, weight: .bold))

            TextField("卡片标题（也是派发给 Agent 的任务主题）", text: $title)
                .textFieldStyle(.roundedBorder)

            HStack(spacing: 12) {
                Picker("项目", selection: $projectId) {
                    Text("无项目").tag("")
                    ForEach(store.projects) { p in
                        Text(p.name).tag(p.id)
                    }
                }

                if existing == nil {
                    Picker("直接派发给", selection: $assignWorkerId) {
                        Text("先放入收件箱").tag("")
                        ForEach(store.machines) { m in
                            Text(m.displayName).tag(m.workerId)
                        }
                    }
                }
            }

            VStack(alignment: .leading, spacing: 4) {
                Text("详细需求描述 (Markdown)")
                    .font(.system(size: 11.5))
                    .foregroundStyle(NPTheme.subtle)
                TextEditor(text: $cardBody)
                    .font(.system(size: 13))
                    .frame(height: 140)
                    .padding(4)
                    .background(NPTheme.elevBg)
                    .clipShape(RoundedRectangle(cornerRadius: 8))
                    .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(NPTheme.line, lineWidth: 1))
            }

            HStack {
                Button("取消") { dismiss() }.keyboardShortcut(.cancelAction)
                Spacer()
                Button(existing == nil ? "创建" : "保存") {
                    Task { await save() }
                }
                .buttonStyle(.borderedProminent)
                .tint(NPTheme.accent)
                .keyboardShortcut(.defaultAction)
                .disabled(busy || title.trimmingCharacters(in: .whitespaces).isEmpty)
            }
        }
        .padding(20)
        .frame(width: 500)
        .onAppear {
            if let existing {
                title = existing.title
                cardBody = existing.body
                projectId = existing.projectId ?? ""
            } else {
                projectId = defaultProjectId
            }
        }
    }

    private func save() async {
        busy = true
        defer { busy = false }
        let projectVal: Any = projectId.isEmpty ? NSNull() : projectId
        do {
            if let existing {
                try await store.runtime.invokeVoid("updateCard", args: [
                    "id": existing.id,
                    "patch": [
                        "title": title,
                        "body": cardBody,
                        "projectId": projectVal
                    ] as [String: Any]
                ])
            } else {
                let created: CardModel = try await store.runtime.invoke("createCard", args: [
                    "title": title,
                    "body": cardBody,
                    "projectId": projectVal
                ])
                if !assignWorkerId.isEmpty {
                    try await store.runtime.invokeVoid("updateCard", args: [
                        "id": created.id,
                        "patch": [
                            "state": "queued",
                            "workerId": assignWorkerId
                        ]
                    ])
                }
            }
            dismiss()
        } catch {
            store.reportError(error)
        }
    }
}
