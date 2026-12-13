import AppKit
import SwiftUI
import UniformTypeIdentifiers
import NoPearCoreMac

struct SplitWorkbenchView: View {
    @EnvironmentObject private var store: AppStore
    @EnvironmentObject private var workbench: WorkbenchController

    /// Tracks active session watches at the workbench root so tree restructures / splits / zoom never drop SSE streams.
    @State private var watchedRefs: [SessionRef] = []

    var body: some View {
        ZStack {
            NPTheme.appBg.ignoresSafeArea()

            if let zoomedId = workbench.zoomedPaneId,
               let zoomedLeaf = workbench.root.findLeaf(id: zoomedId) {
                PaneContainerView(leaf: zoomedLeaf, isZoomed: true, isTopLeftPane: true)
            } else if workbench.paneCount == 1, let singleLeaf = workbench.leaves.first {
                // Single-pane mode: zero extra outer frame/padding, 100% seamless minimal layout like web!
                PaneContainerView(leaf: singleLeaf, isZoomed: false, isTopLeftPane: true)
            } else {
                NPTheme.sideBg.ignoresSafeArea()
                SplitNodeRecursiveView(node: workbench.root, topLeftLeafId: workbench.leaves.first?.id ?? "")
                    .padding(4)
            }
        }
        .onAppear {
            syncWatches(with: workbench.leaves.compactMap(\.session))
        }
        .onChange(of: workbench.leaves.map(\.session)) { _, _ in
            syncWatches(with: workbench.leaves.compactMap(\.session))
        }
        .onDisappear {
            syncWatches(with: [])
        }
    }

    // MARK: - Watch Reference Sync

    private func syncWatches(with desired: [SessionRef]) {
        var oldCounts: [SessionRef: Int] = [:]
        for r in watchedRefs { oldCounts[r, default: 0] += 1 }
        var newCounts: [SessionRef: Int] = [:]
        for r in desired { newCounts[r, default: 0] += 1 }

        let allRefs = Set(oldCounts.keys).union(newCounts.keys)
        for ref in allRefs {
            let prev = oldCounts[ref] ?? 0
            let next = newCounts[ref] ?? 0
            if next > prev {
                for _ in 0..<(next - prev) { store.acquireSessionWatch(ref) }
            } else if prev > next {
                for _ in 0..<(prev - next) { store.releaseSessionWatch(ref) }
            }
        }
        watchedRefs = desired
    }

    private func autoPopulateFirstSessionIfEmpty() {
        guard workbench.paneCount == 1,
              let only = workbench.leaves.first,
              only.session == nil,
              let latest = store.sessions.first(where: { !$0.archived }) else {
            return
        }
        workbench.openSession(latest.ref, targetPaneId: only.id)
    }
}

// MARK: - Recursive Split Node Renderer

private struct SplitNodeRecursiveView: View {
    @EnvironmentObject private var workbench: WorkbenchController
    let node: SplitNode
    let topLeftLeafId: String

    var body: some View {
        switch node {
        case .leaf(let leaf):
            PaneContainerView(leaf: leaf, isZoomed: false, isTopLeftPane: leaf.id == topLeftLeafId)

        case .split(let branch):
            GeometryReader { geo in
                let sashThickness: CGFloat = 6
                if branch.direction == .horizontal {
                    let available = max(1, geo.size.width - sashThickness)
                    let firstW = floor(available * branch.ratio)
                    let secondW = max(1, available - firstW)
                    HStack(spacing: 0) {
                        SplitNodeRecursiveView(node: branch.first, topLeftLeafId: topLeftLeafId)
                            .frame(width: firstW, height: geo.size.height)

                        SplitSashView(
                            direction: .horizontal,
                            onDrag: { loc in
                                let ratio = Double(loc / max(1, geo.size.width))
                                workbench.updateRatio(branchId: branch.id, ratio: ratio)
                            },
                            onDoubleClick: {
                                withAnimation(.easeInOut(duration: 0.15)) {
                                    workbench.resetRatio(branchId: branch.id)
                                }
                            }
                        )
                        .frame(width: sashThickness, height: geo.size.height)

                        SplitNodeRecursiveView(node: branch.second, topLeftLeafId: topLeftLeafId)
                            .frame(width: secondW, height: geo.size.height)
                    }
                } else {
                    let available = max(1, geo.size.height - sashThickness)
                    let firstH = floor(available * branch.ratio)
                    let secondH = max(1, available - firstH)
                    VStack(spacing: 0) {
                        SplitNodeRecursiveView(node: branch.first, topLeftLeafId: topLeftLeafId)
                            .frame(width: geo.size.width, height: firstH)

                        SplitSashView(
                            direction: .vertical,
                            onDrag: { loc in
                                let ratio = Double(loc / max(1, geo.size.height))
                                workbench.updateRatio(branchId: branch.id, ratio: ratio)
                            },
                            onDoubleClick: {
                                withAnimation(.easeInOut(duration: 0.15)) {
                                    workbench.resetRatio(branchId: branch.id)
                                }
                            }
                        )
                        .frame(width: geo.size.width, height: sashThickness)

                        SplitNodeRecursiveView(node: branch.second, topLeftLeafId: topLeftLeafId)
                            .frame(width: geo.size.width, height: secondH)
                    }
                }
            }
        }
    }
}

private struct SplitSashView: View {
    let direction: SplitDirection
    let onDrag: (CGFloat) -> Void
    let onDoubleClick: () -> Void

    @State private var hovering = false
    @State private var dragging = false

    var body: some View {
        ZStack {
            Color.clear
            if direction == .horizontal {
                Capsule()
                    .fill((hovering || dragging) ? NPTheme.accent : NPTheme.lineStrong.opacity(0.5))
                    .frame(width: (hovering || dragging) ? 3 : 1.5, height: (hovering || dragging) ? 44 : 24)
            } else {
                Capsule()
                    .fill((hovering || dragging) ? NPTheme.accent : NPTheme.lineStrong.opacity(0.5))
                    .frame(width: (hovering || dragging) ? 44 : 24, height: (hovering || dragging) ? 3 : 1.5)
            }
        }
        .contentShape(Rectangle())
        .onHover { inside in
            hovering = inside
            if inside {
                if direction == .horizontal {
                    NSCursor.resizeLeftRight.push()
                } else {
                    NSCursor.resizeUpDown.push()
                }
            } else {
                NSCursor.pop()
            }
        }
        .onTapGesture(count: 2, perform: onDoubleClick)
        .gesture(
            DragGesture(minimumDistance: 1, coordinateSpace: .named("SPLIT_BRANCH"))
                .onChanged { value in
                    dragging = true
                    // Use parent geometry via global conversion fallback in GeometryReader:
                    _ = value
                }
        )
        // Use GeometryReader local-to-parent calculation for smooth dragging:
        .overlay(
            SashDragTrackingReader(direction: direction, dragging: $dragging, onDrag: onDrag)
        )
    }
}

private struct SashDragTrackingReader: NSViewRepresentable {
    let direction: SplitDirection
    @Binding var dragging: Bool
    let onDrag: (CGFloat) -> Void

    func makeNSView(context: Context) -> SashTrackingNSView {
        let v = SashTrackingNSView()
        v.direction = direction
        v.onDragInSuperview = onDrag
        v.onDragState = { isDown in dragging = isDown }
        return v
    }

    func updateNSView(_ nsView: SashTrackingNSView, context: Context) {
        nsView.direction = direction
        nsView.onDragInSuperview = onDrag
    }
}

final class SashTrackingNSView: NSView {
    var direction: SplitDirection = .horizontal
    var onDragInSuperview: ((CGFloat) -> Void)?
    var onDragState: ((Bool) -> Void)?

    override func mouseDown(with event: NSEvent) {
        if event.clickCount == 2 {
            super.mouseDown(with: event)
            return
        }
        onDragState?(true)
    }

    override func mouseDragged(with event: NSEvent) {
        // Walk up to the split branch container view
        guard let branchContainer = self.superview?.superview else { return }
        let pt = branchContainer.convert(event.locationInWindow, from: nil)
        if direction == .horizontal {
            onDragInSuperview?(pt.x)
        } else {
            // AppKit y=0 can be bottom if not flipped; SwiftUI hosting views are flipped (y=0 at top)
            let y = branchContainer.isFlipped ? pt.y : (branchContainer.bounds.height - pt.y)
            onDragInSuperview?(y)
        }
    }

    override func mouseUp(with event: NSEvent) {
        onDragState?(false)
    }
}

// MARK: - Single Pane Container (Header Chrome + Drop Zones + Session / Empty Picker)

struct PaneContainerView: View {
    @EnvironmentObject private var store: AppStore
    @EnvironmentObject private var workbench: WorkbenchController

    let leaf: PaneLeaf
    let isZoomed: Bool
    let isTopLeftPane: Bool

    @State private var activeDropZone: PaneDropZone?
    @State private var paneSize: CGSize = .zero
    @State private var renamingTitle: String?
    @State private var showFilesPopover = false
    @State private var showTasksPopover = false
    @State private var showSessionSwitcher = false

    private var isMultiPane: Bool { workbench.paneCount > 1 }
    private var isFocused: Bool { workbench.focusedPaneId == leaf.id }
    private var session: SessionModel? { leaf.session.flatMap { store.session(for: $0) } }
    private var timeline: TimelineSlice? { leaf.session.flatMap { store.timelines[$0.key] } }

    var body: some View {
        VStack(spacing: 0) {
            if isMultiPane {
                Rectangle()
                    .fill(isFocused ? NPTheme.accent : Color.clear)
                    .frame(height: 2)
            }

            paneHeader

            Divider().overlay(NPTheme.line)

            if let ref = leaf.session {
                SessionPaneView(
                    ref: ref,
                    isFocused: isFocused,
                    onFocus: {
                        workbench.focusPane(leaf.id)
                        store.markSessionRead(ref)
                    },
                    onOpenRelatedSession: { relatedRef, splitDir in
                        if let splitDir {
                            _ = workbench.splitPane(leaf.id, direction: splitDir, session: relatedRef)
                        } else {
                            workbench.openSession(relatedRef, targetPaneId: leaf.id)
                        }
                    }
                )
                .id(ref.key)
            } else {
                InlineNewSessionPaneView(
                    paneId: leaf.id,
                    isFocused: isFocused,
                    onFocus: { workbench.focusPane(leaf.id) }
                )
            }
        }
        .background(NPTheme.appBg)
        .clipShape(RoundedRectangle(cornerRadius: isMultiPane ? 9 : 0, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: isMultiPane ? 9 : 0, style: .continuous)
                .strokeBorder(
                    isMultiPane ? (isFocused ? NPTheme.accent.opacity(0.6) : NPTheme.line) : Color.clear,
                    lineWidth: isMultiPane && isFocused ? 1.5 : 1
                )
        )
        .background(
            GeometryReader { geo in
                Color.clear
                    .onAppear { paneSize = geo.size }
                    .onChange(of: geo.size) { _, newSize in paneSize = newSize }
            }
        )
        .overlay {
            if let zone = activeDropZone {
                PaneDropPreviewOverlay(zone: zone)
                    .allowsHitTesting(false)
            }
        }
        .onDrop(
            of: [UTType.plainText],
            delegate: PaneSessionDropDelegate(
                paneId: leaf.id,
                paneSize: { paneSize },
                activeZone: $activeDropZone,
                onDropSession: { ref, zone in
                    withAnimation(.easeInOut(duration: 0.14)) {
                        workbench.dropSession(ref, onto: leaf.id, zone: zone)
                    }
                }
            )
        )
    }

    // MARK: - Simplified Pane Top Header (matches `session.tsx` & `new-session.tsx`)

    private var paneHeader: some View {
        HStack(spacing: 8) {
            if !store.sidebarVisible && isTopLeftPane {
                Color.clear.frame(width: 64, height: 1)
                Button {
                    withAnimation(.easeInOut(duration: 0.16)) {
                        store.sidebarVisible = true
                    }
                } label: {
                    Image(systemName: "sidebar.left")
                        .font(.system(size: 13))
                        .foregroundStyle(NPTheme.subtle)
                }
                .buttonStyle(.borderless)
                .help("展开侧栏 (⌘B)")
            }

            if let ref = leaf.session {
                let taskCount = timeline?.activeTaskCount ?? session?.taskCount ?? 0
                StatusDotView(activity: session?.effectiveActivity ?? "idle")

                if renamingTitle != nil {
                    TextField("会话标题", text: Binding(
                        get: { renamingTitle ?? "" },
                        set: { renamingTitle = $0 }
                    ))
                    .textFieldStyle(.roundedBorder)
                    .controlSize(.small)
                    .frame(maxWidth: 260)
                    .onSubmit { commitRename(ref: ref) }
                } else {
                    Button {
                        workbench.focusPane(leaf.id)
                        renamingTitle = session?.title ?? ""
                    } label: {
                        Text(session?.displayTitle ?? "未命名会话")
                            .font(.system(size: 13.5, weight: .medium))
                            .foregroundStyle(NPTheme.ink)
                            .lineLimit(1)
                    }
                    .buttonStyle(.plain)
                    .help("点击改名 · 拖拽标题可移至其他分屏")
                    .draggable("nopear-session://\(ref.workerId)/\(ref.sessionId)")
                }

                Spacer(minLength: 4)

                // Files button
                Button {
                    showFilesPopover.toggle()
                } label: {
                    Image(systemName: "folder")
                        .font(.system(size: 13))
                        .foregroundStyle(NPTheme.subtle)
                }
                .buttonStyle(.borderless)
                .help("文件")
                .popover(isPresented: $showFilesPopover) {
                    RemoteFilesInspectorView(workerId: ref.workerId, sessionId: ref.sessionId)
                        .environmentObject(store)
                }

                // Background tasks button
                Button {
                    showTasksPopover.toggle()
                } label: {
                    HStack(spacing: 2) {
                        Image(systemName: "waveform.path.ecg")
                            .font(.system(size: 13))
                        if taskCount > 0 {
                            Text("\(taskCount)")
                                .font(.system(size: 10, weight: .bold))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 4.5)
                                .padding(.vertical, 1)
                                .background(NPTheme.accent)
                                .clipShape(Capsule())
                        }
                    }
                    .foregroundStyle(NPTheme.subtle)
                }
                .buttonStyle(.borderless)
                .help("后台任务")
                .popover(isPresented: $showTasksPopover) {
                    TasksInspectorView(
                        workerId: ref.workerId,
                        sessionId: ref.sessionId,
                        tasks: timeline?.tasks ?? []
                    )
                    .environmentObject(store)
                }

                sessionMoreMenu(ref: ref)
            } else {
                Text("新会话")
                    .font(.system(size: 13.5, weight: .medium))
                    .foregroundStyle(NPTheme.ink)

                Spacer()

                if !store.sessions.isEmpty {
                    Button {
                        showSessionSwitcher.toggle()
                    } label: {
                        Text("选择已有会话…")
                            .font(.system(size: 11.5))
                            .foregroundStyle(NPTheme.subtle)
                    }
                    .buttonStyle(.borderless)
                    .popover(isPresented: $showSessionSwitcher) {
                        QuickSessionPickerPopover(paneId: leaf.id, onPicked: { showSessionSwitcher = false })
                            .environmentObject(store)
                            .environmentObject(workbench)
                            .frame(width: 320, height: 340)
                    }
                }
            }

            Divider().frame(height: 13)

            // Discreet Split & Layout Controls
            Button {
                withAnimation(.easeInOut(duration: 0.15)) {
                    _ = workbench.splitPane(leaf.id, direction: .horizontal)
                }
            } label: {
                Image(systemName: "rectangle.split.2x1")
                    .font(.system(size: 12.5))
                    .foregroundStyle(NPTheme.subtle)
            }
            .buttonStyle(.borderless)
            .help("向右分屏 (⌘D)")

            Menu {
                Button("向右分屏 (⌘D)") {
                    _ = workbench.splitPane(leaf.id, direction: .horizontal)
                }
                Button("向下分屏 (⌘⇧D)") {
                    _ = workbench.splitPane(leaf.id, direction: .vertical)
                }
                if isMultiPane {
                    Button(isZoomed ? "还原分屏网格 (⌘⇧↩)" : "最大化此分屏 (⌘⇧↩)") {
                        workbench.toggleZoom(paneId: leaf.id)
                    }
                }
                Divider()
                ForEach(WorkbenchLayoutPreset.allCases) { preset in
                    Button("布局：\(preset.rawValue)") {
                        let recentRefs = store.sessions.filter { !$0.archived }.map(\.ref)
                        workbench.applyPreset(preset, fallbackSessions: recentRefs)
                    }
                }
                if leaf.session != nil {
                    Divider()
                    Button("在此面板开启新会话") {
                        workbench.clearPaneSession(leaf.id)
                    }
                }
            } label: {
                Image(systemName: "rectangle.split.2x2")
                    .font(.system(size: 12))
                    .foregroundStyle(isZoomed ? NPTheme.accent : NPTheme.subtle)
            }
            .menuStyle(.borderlessButton)
            .fixedSize()
            .help("分屏布局与操作")

            if isMultiPane {
                Button {
                    withAnimation(.easeInOut(duration: 0.14)) {
                        _ = workbench.closePane(leaf.id)
                    }
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(NPTheme.subtle)
                }
                .buttonStyle(.borderless)
                .help("关闭此分屏 (⌘W)")
            }
        }
        .padding(.horizontal, 12)
        .frame(height: 42)
        .background(NPTheme.appBg)
        .contentShape(Rectangle())
        .onTapGesture {
            workbench.focusPane(leaf.id)
        }
    }

    private func sessionMoreMenu(ref: SessionRef) -> some View {
        Menu {
            if let cwd = session?.cwd, !cwd.isEmpty {
                Button("复制工作目录：\(cwd)") {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(cwd, forType: .string)
                }
                Divider()
            }
            if let s = session {
                Button(s.pinned ? "取消置顶" : "置顶会话") {
                    updateSessionPatch(ref: ref, patch: ["pinned": !s.pinned])
                }
                Button(s.starred ? "取消星标" : "标为星标") {
                    updateSessionPatch(ref: ref, patch: ["starred": !s.starred])
                }
                Button(s.archived ? "取消归档" : "归档会话") {
                    updateSessionPatch(ref: ref, patch: ["archived": !s.archived])
                }
                Divider()
            }
            Button("分叉会话（在右侧分屏打开）") {
                Task {
                    if let forked: SessionModel = try? await store.runtime.invoke("fork", args: [
                        "workerId": ref.workerId,
                        "sessionId": ref.sessionId
                    ]) {
                        _ = workbench.splitPane(leaf.id, direction: .horizontal, session: forked.ref)
                    }
                }
            }
            Button("分叉会话（替换当前面板）") {
                Task {
                    if let forked: SessionModel = try? await store.runtime.invoke("fork", args: [
                        "workerId": ref.workerId,
                        "sessionId": ref.sessionId
                    ]) {
                        workbench.openSession(forked.ref, targetPaneId: leaf.id)
                    }
                }
            }
        } label: {
            Image(systemName: "ellipsis.circle")
                .font(.system(size: 12.5))
                .foregroundStyle(NPTheme.subtle)
        }
        .menuStyle(.borderlessButton)
        .fixedSize()
    }

    private func commitRename(ref: SessionRef) {
        let typed = (renamingTitle ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        renamingTitle = nil
        guard !typed.isEmpty, typed != session?.title else { return }
        updateSessionPatch(ref: ref, patch: ["title": typed])
    }

    private func updateSessionPatch(ref: SessionRef, patch: [String: Any]) {
        Task {
            do {
                try await store.runtime.invokeVoid("updateSession", args: [
                    "workerId": ref.workerId,
                    "sessionId": ref.sessionId,
                    "patch": patch
                ])
            } catch {
                store.reportError(error)
            }
        }
    }
}

// MARK: - Popover Session Switcher

private struct QuickSessionPickerPopover: View {
    @EnvironmentObject private var store: AppStore
    @EnvironmentObject private var workbench: WorkbenchController

    let paneId: String
    var onPicked: (() -> Void)? = nil
    @State private var query: String = ""

    private var filteredSessions: [SessionModel] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return store.sessions.filter { s in
            if s.archived { return false }
            if q.isEmpty { return true }
            let mName = store.machineName(for: s.workerId).lowercased()
            return s.displayTitle.lowercased().contains(q)
                || s.preview.lowercased().contains(q)
                || mName.contains(q)
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            TextField("搜索已有会话…", text: $query)
                .textFieldStyle(.roundedBorder)
                .controlSize(.small)

            ScrollView {
                LazyVStack(alignment: .leading, spacing: 3) {
                    ForEach(filteredSessions.prefix(40)) { s in
                        Button {
                            workbench.openSession(s.ref, targetPaneId: paneId)
                            store.markSessionRead(s.ref)
                            onPicked?()
                        } label: {
                            HStack(spacing: 7) {
                                StatusDotView(activity: s.effectiveActivity)
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(s.displayTitle)
                                        .font(.system(size: 12.5, weight: .medium))
                                        .foregroundStyle(NPTheme.ink)
                                        .lineLimit(1)
                                    Text(store.machineName(for: s.workerId))
                                        .font(.system(size: 10.5))
                                        .foregroundStyle(NPTheme.faint)
                                }
                                Spacer()
                                Text(NPFormatters.relativeTime(s.lastActivityAt))
                                    .font(.system(size: 10.5))
                                    .foregroundStyle(NPTheme.faint)
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 5)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
        .padding(10)
    }
}

// MARK: - 5-Zone Directional Drag-and-Drop Overlay & Delegate

private struct PaneDropPreviewOverlay: View {
    let zone: PaneDropZone

    var body: some View {
        GeometryReader { geo in
            let rect = previewFrame(in: geo.size)
            ZStack(alignment: .topLeading) {
                Color.clear
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(NPTheme.accent.opacity(0.18))
                    .overlay(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .strokeBorder(NPTheme.accent, lineWidth: 2)
                    )
                    .overlay(
                        Text(label)
                            .font(.system(size: 12, weight: .semibold))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(NPTheme.elevBg)
                            .foregroundStyle(NPTheme.accent)
                            .clipShape(Capsule())
                            .shadow(radius: 3)
                    )
                    .frame(width: rect.width, height: rect.height)
                    .offset(x: rect.minX, y: rect.minY)
                    .animation(.easeOut(duration: 0.1), value: zone)
            }
        }
    }

    private var label: String {
        switch zone {
        case .left: return "向左分屏"
        case .right: return "向右分屏"
        case .top: return "向上分屏"
        case .bottom: return "向下分屏"
        case .center: return "在此分屏打开"
        }
    }

    private func previewFrame(in size: CGSize) -> CGRect {
        let pad: CGFloat = 4
        switch zone {
        case .left:
            return CGRect(x: pad, y: pad, width: max(20, size.width / 2 - pad * 1.5), height: max(20, size.height - pad * 2))
        case .right:
            return CGRect(x: size.width / 2 + pad * 0.5, y: pad, width: max(20, size.width / 2 - pad * 1.5), height: max(20, size.height - pad * 2))
        case .top:
            return CGRect(x: pad, y: pad, width: max(20, size.width - pad * 2), height: max(20, size.height / 2 - pad * 1.5))
        case .bottom:
            return CGRect(x: pad, y: size.height / 2 + pad * 0.5, width: max(20, size.width - pad * 2), height: max(20, size.height / 2 - pad * 1.5))
        case .center:
            return CGRect(x: pad, y: pad, width: max(20, size.width - pad * 2), height: max(20, size.height - pad * 2))
        }
    }
}

private struct PaneSessionDropDelegate: DropDelegate {
    let paneId: String
    let paneSize: () -> CGSize
    @Binding var activeZone: PaneDropZone?
    let onDropSession: (SessionRef, PaneDropZone) -> Void

    private func computeZone(at location: CGPoint) -> PaneDropZone {
        let size = paneSize()
        guard size.width > 40, size.height > 40 else { return .center }
        let nx = location.x / size.width
        let ny = location.y / size.height
        if nx < 0.24 { return .left }
        if nx > 0.76 { return .right }
        if ny < 0.22 { return .top }
        if ny > 0.78 { return .bottom }
        return .center
    }

    func dropEntered(info: DropInfo) {
        activeZone = computeZone(at: info.location)
    }

    func dropUpdated(info: DropInfo) -> DropProposal? {
        activeZone = computeZone(at: info.location)
        return DropProposal(operation: .move)
    }

    func dropExited(info: DropInfo) {
        activeZone = nil
    }

    func performDrop(info: DropInfo) -> Bool {
        let zone = activeZone ?? computeZone(at: info.location)
        activeZone = nil
        guard let provider = info.itemProviders(for: [UTType.plainText]).first else {
            return false
        }
        provider.loadObject(ofClass: NSString.self) { item, _ in
            guard let raw = item as? String,
                  let ref = Self.parseDraggedSession(raw) else { return }
            DispatchQueue.main.async {
                onDropSession(ref, zone)
            }
        }
        return true
    }

    private static func parseDraggedSession(_ raw: String) -> SessionRef? {
        let prefix = "nopear-session://"
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix(prefix) else { return nil }
        let rest = String(trimmed.dropFirst(prefix.count))
        guard let slash = rest.firstIndex(of: "/") else { return nil }
        let w = String(rest[..<slash])
        let s = String(rest[rest.index(after: slash)...])
        guard !w.isEmpty, !s.isEmpty else { return nil }
        return SessionRef(workerId: w, sessionId: s)
    }
}
