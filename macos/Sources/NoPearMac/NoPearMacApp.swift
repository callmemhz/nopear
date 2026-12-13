import AppKit
import SwiftUI
import UserNotifications
import NoPearCoreMac

@main
struct NoPearMacApp: App {
    @NSApplicationDelegateAdaptor(NoPearAppDelegate.self) private var appDelegate

    var body: some Scene {
        WindowGroup {
            RootWindowView()
                .environmentObject(appDelegate.store)
                .environmentObject(appDelegate.workbench)
                .onOpenURL { url in
                    appDelegate.store.handleDeepLink(url)
                    appDelegate.showMainWindow()
                }
        }
        .windowStyle(.hiddenTitleBar)
        .defaultSize(width: 1320, height: 840)
        .commands {
            CommandGroup(replacing: .newItem) {
                Button("新会话") {
                    appDelegate.showMainWindow()
                    appDelegate.store.presentNewSession(inNewSplit: false)
                }
                .keyboardShortcut("n", modifiers: [.command])

                Button("在新分屏开启新会话") {
                    appDelegate.showMainWindow()
                    appDelegate.store.presentNewSession(inNewSplit: true)
                }
                .keyboardShortcut("n", modifiers: [.command, .shift])

                Divider()

                Button("向右分屏") {
                    appDelegate.store.activeTab = .workbench
                    _ = appDelegate.workbench.splitFocused(direction: .horizontal)
                }
                .keyboardShortcut("d", modifiers: [.command])

                Button("向下分屏") {
                    appDelegate.store.activeTab = .workbench
                    _ = appDelegate.workbench.splitFocused(direction: .vertical)
                }
                .keyboardShortcut("d", modifiers: [.command, .shift])

                Button("关闭当前分屏") {
                    if appDelegate.store.activeTab == .workbench && appDelegate.workbench.paneCount > 1 {
                        _ = appDelegate.workbench.closePane()
                    } else {
                        NSApp.keyWindow?.performClose(nil)
                    }
                }
                .keyboardShortcut("w", modifiers: [.command])
            }

            CommandMenu("分屏与视图") {
                Button("切换左侧栏") {
                    appDelegate.store.sidebarVisible.toggle()
                }
                .keyboardShortcut("b", modifiers: [.command])

                Button("最大化 / 还原当前分屏") {
                    appDelegate.store.activeTab = .workbench
                    appDelegate.workbench.toggleZoom()
                }
                .keyboardShortcut(.return, modifiers: [.command, .shift])

                Divider()

                Button("聚焦下一个分屏") {
                    appDelegate.store.activeTab = .workbench
                    appDelegate.workbench.cycleFocus(forward: true)
                }
                .keyboardShortcut("]", modifiers: [.command])

                Button("聚焦上一个分屏") {
                    appDelegate.store.activeTab = .workbench
                    appDelegate.workbench.cycleFocus(forward: false)
                }
                .keyboardShortcut("[", modifiers: [.command])

                Divider()

                Button("布局：单屏 (1×1)") {
                    applyPreset(.single)
                }
                .keyboardShortcut("1", modifiers: [.command])

                Button("布局：左右双栏") {
                    applyPreset(.twoColumns)
                }
                .keyboardShortcut("2", modifiers: [.command])

                Button("布局：上下双栏") {
                    applyPreset(.twoRows)
                }
                .keyboardShortcut("3", modifiers: [.command])

                Button("布局：四宫格 (2×2)") {
                    applyPreset(.grid2x2)
                }
                .keyboardShortcut("4", modifiers: [.command])

                Divider()

                Button("打开任务看板") {
                    appDelegate.store.activeTab = .board
                }
                .keyboardShortcut("k", modifiers: [.command, .shift])

                Button("打开机器管理") {
                    appDelegate.store.activeTab = .machines
                }
                .keyboardShortcut("m", modifiers: [.command, .shift])
            }

            CommandGroup(replacing: .appSettings) {
                Button("设置…") {
                    appDelegate.showMainWindow()
                    appDelegate.store.activeTab = .settings
                }
                .keyboardShortcut(",", modifiers: [.command])
            }
        }
    }

    private func applyPreset(_ preset: WorkbenchLayoutPreset) {
        appDelegate.store.activeTab = .workbench
        let refs = appDelegate.store.sessions.filter { !$0.archived }.map(\.ref)
        appDelegate.workbench.applyPreset(preset, fallbackSessions: refs)
    }
}

// MARK: - Root Window Content (Keeps SplitWorkbenchView Mounted Across Tab Switches!)

struct RootWindowView: View {
    @EnvironmentObject private var store: AppStore
    @EnvironmentObject private var workbench: WorkbenchController

    @State private var sidebarWidth: CGFloat = 264

    var body: some View {
        ZStack(alignment: .bottom) {
            if !store.isBooted {
                VStack(spacing: 10) {
                    ProgressView()
                    Text("正在启动 NoPear…")
                        .font(.system(size: 13))
                        .foregroundStyle(NPTheme.subtle)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(NPTheme.appBg)
            } else if !store.auth.hasToken {
                LoginView()
            } else {
                HStack(spacing: 0) {
                    if store.sidebarVisible {
                        SidebarView()
                            .frame(width: sidebarWidth)

                        SidebarResizeHandle(width: $sidebarWidth)
                    }

                    // Keep SplitWorkbenchView alive across tab switches so pane scroll positions & local drafts never reset!
                    ZStack {
                        SplitWorkbenchView()
                            .opacity(store.activeTab == .workbench ? 1 : 0)
                            .allowsHitTesting(store.activeTab == .workbench)

                        switch store.activeTab {
                        case .workbench:
                            EmptyView()
                        case .board:
                            BoardView()
                        case .machines:
                            MachinesView()
                        case .projects:
                            ProjectsView()
                        case .memory:
                            GlobalMemoryView()
                        case .settings:
                            SettingsView()
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }

            // Global Error Toast Banner
            if let err = store.localBannerError ?? store.auth.error {
                HStack(spacing: 10) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(.red)
                    Text(err)
                        .font(.system(size: 12.5))
                        .foregroundStyle(NPTheme.ink)
                        .lineLimit(2)
                    Button("关闭") {
                        store.clearError()
                    }
                    .buttonStyle(.plain)
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(NPTheme.accent)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 9)
                .background(NPTheme.elevBg)
                .clipShape(RoundedRectangle(cornerRadius: 10))
                .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Color.red.opacity(0.4), lineWidth: 1))
                .shadow(color: .black.opacity(0.12), radius: 8, y: 3)
                .padding(.bottom, 16)
            }
        }
        .frame(minWidth: 880, minHeight: 560)
        .background(WindowConfigurator())
    }
}

private struct SidebarResizeHandle: View {
    @Binding var width: CGFloat
    @State private var dragStart: CGFloat?

    var body: some View {
        Rectangle()
            .fill(NPTheme.line)
            .frame(width: 1)
            .overlay(
                Color.clear
                    .frame(width: 7)
                    .contentShape(Rectangle())
                    .onHover { inside in
                        if inside { NSCursor.resizeLeftRight.push() } else { NSCursor.pop() }
                    }
                    .gesture(
                        DragGesture(minimumDistance: 1, coordinateSpace: .global)
                            .onChanged { val in
                                let base = dragStart ?? width
                                if dragStart == nil { dragStart = width }
                                width = min(420, max(210, base + val.translation.width))
                            }
                            .onEnded { _ in dragStart = nil }
                    )
            )
    }
}

/// Configures native NSWindow hiddenInset traffic lights and hide-to-tray on red close button.
private struct WindowConfigurator: NSViewRepresentable {
    func makeNSView(context: Context) -> NSView {
        let view = NSView()
        DispatchQueue.main.async {
            guard let window = view.window else { return }
            window.titleVisibility = .hidden
            window.titlebarAppearsTransparent = true
            window.styleMask.insert(.fullSizeContentView)
            window.isMovableByWindowBackground = false
            if !(window.delegate is MainWindowCloseInterceptor) {
                context.coordinator.interceptor.attach(to: window)
            }
        }
        return view
    }

    func updateNSView(_ nsView: NSView, context: Context) {}

    func makeCoordinator() -> Coordinator { Coordinator() }

    @MainActor
    final class Coordinator {
        let interceptor = MainWindowCloseInterceptor()
    }
}

@MainActor
final class MainWindowCloseInterceptor: NSObject, NSWindowDelegate {
    func attach(to window: NSWindow) {
        window.delegate = self
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if NoPearAppDelegate.isTerminatingApp {
            return true
        }
        // Resident Menu Bar behavior: hide the window instead of killing SSE streams
        sender.orderOut(nil)
        return false
    }
}

// MARK: - AppDelegate (Menu Bar StatusItem, Dock Badge, Deep Links, Notifications, Sleep/Wake)

@MainActor
final class NoPearAppDelegate: NSObject, NSApplicationDelegate, UNUserNotificationCenterDelegate {
    nonisolated(unsafe) static var isTerminatingApp = false

    let store = AppStore()
    let workbench = WorkbenchController()

    private var statusItem: NSStatusItem?
    private var latestSnapshot = NativeStatusSnapshot(unreadCount: 0, runningCount: 0, promptCount: 0, topSessions: [])

    func applicationWillFinishLaunching(_ notification: Notification) {
        NSAppleEventManager.shared().setEventHandler(
            self,
            andSelector: #selector(handleGetURLEvent(_:withReplyEvent:)),
            forEventClass: AEEventClass(kInternetEventClass),
            andEventID: AEEventID(kAEGetURL)
        )
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.regular)

        store.onRequestOpenSession = { [weak self] ref, split in
            guard let self else { return }
            self.workbench.openSession(ref, split: split)
            self.showMainWindow()
        }

        store.onRequestNewSessionDraft = { [weak self] workerId, projectId, inNewSplit in
            guard let self else { return }
            self.workbench.openNewSessionDraft(workerId: workerId, projectId: projectId, inNewSplit: inNewSplit)
            self.showMainWindow()
        }

        store.onStatusSnapshotChanged = { [weak self] snap in
            self?.latestSnapshot = snap
            self?.updateDockAndStatusBar(snap)
        }

        store.onPostNotification = { [weak self] notice in
            self?.postNativeNotification(notice)
        }

        setupStatusBarItem()
        setupNotificationsIfBundled()
        setupWorkspaceWakeObserver()
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        store.handleAppDidBecomeActive()
    }

    func applicationDidResignActive(_ notification: Notification) {
        store.handleAppWillResignOrTerminate()
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag {
            showMainWindow()
        }
        return true
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        Self.isTerminatingApp = true
        store.handleAppWillQuit()
        return .terminateNow
    }

    @objc private func handleGetURLEvent(_ event: NSAppleEventDescriptor, withReplyEvent replyEvent: NSAppleEventDescriptor) {
        guard let urlStr = event.paramDescriptor(forKeyword: AEKeyword(keyDirectObject))?.stringValue,
              let url = URL(string: urlStr) else {
            return
        }
        store.handleDeepLink(url)
        showMainWindow()
    }

    func showMainWindow() {
        NSApp.activate(ignoringOtherApps: true)
        if let win = NSApp.windows.first(where: { $0.canBecomeMain }) ?? NSApp.windows.first {
            win.makeKeyAndOrderFront(nil)
        }
    }

    // MARK: - Menu Bar Resident Item

    private func setupStatusBarItem() {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let button = item.button {
            let img = NSImage(systemSymbolName: "rectangle.split.2x2", accessibilityDescription: "NoPear")
            img?.isTemplate = true
            button.image = img
            button.imagePosition = .imageLeading
        }
        self.statusItem = item
        rebuildStatusMenu()
    }

    private func updateDockAndStatusBar(_ snap: NativeStatusSnapshot) {
        // Dock badge
        NSApp.dockTile.badgeLabel = snap.unreadCount > 0 ? "\(snap.unreadCount)" : nil

        // Menu Bar button title & icon
        if let button = statusItem?.button {
            let symbol = snap.promptCount > 0
                ? "exclamationmark.bubble.fill"
                : (snap.runningCount > 0 ? "rectangle.split.2x2.fill" : "rectangle.split.2x2")
            let img = NSImage(systemSymbolName: symbol, accessibilityDescription: "NoPear")
            img?.isTemplate = true
            button.image = img

            if snap.promptCount > 0 {
                button.title = " \(snap.promptCount)"
            } else if snap.runningCount > 0 {
                button.title = " \(snap.runningCount)"
            } else if snap.unreadCount > 0 {
                button.title = " •"
            } else {
                button.title = ""
            }
        }
        rebuildStatusMenu()
    }

    private func rebuildStatusMenu() {
        let menu = NSMenu()

        let showItem = NSMenuItem(title: "显示 NoPear 主窗口", action: #selector(menuShowWindow), keyEquivalent: "")
        showItem.target = self
        menu.addItem(showItem)

        let newItem = NSMenuItem(title: "新建编码会话…", action: #selector(menuNewSession), keyEquivalent: "n")
        newItem.target = self
        menu.addItem(newItem)

        let splitItem = NSMenuItem(title: "向右新增分屏", action: #selector(menuSplitRight), keyEquivalent: "d")
        splitItem.target = self
        menu.addItem(splitItem)

        menu.addItem(.separator())

        if latestSnapshot.topSessions.isEmpty {
            let empty = NSMenuItem(title: "暂无活跃会话", action: nil, keyEquivalent: "")
            empty.isEnabled = false
            menu.addItem(empty)
        } else {
            let header = NSMenuItem(
                title: "最近与活跃会话（点击直达分屏）",
                action: nil,
                keyEquivalent: ""
            )
            header.isEnabled = false
            menu.addItem(header)

            for s in latestSnapshot.topSessions {
                let statusTag: String
                if s.promptCount > 0 { statusTag = "⚠️ 待确认 · " }
                else if s.status == "running" { statusTag = "🟢 运行中 · " }
                else if store.unreadByKey[s.key] != nil { statusTag = "🟠 未读 · " }
                else { statusTag = "" }

                let machineName = store.machineName(for: s.workerId)
                let item = NSMenuItem(
                    title: "\(statusTag)\(s.displayTitle) (\(machineName))",
                    action: #selector(menuOpenSession(_:)),
                    keyEquivalent: ""
                )
                item.target = self
                item.representedObject = s.ref
                menu.addItem(item)
            }
        }

        menu.addItem(.separator())

        // Local Worker Quick Controls in Menu Bar
        let lw = store.localWorker
        let lwIcon = lw.status.isOnlineOrRunning ? "🟢" : "⚪️"
        let lwStatusItem = NSMenuItem(title: "本机 Worker：\(lwIcon) \(lw.status.shortLabel)", action: nil, keyEquivalent: "")
        lwStatusItem.isEnabled = false
        menu.addItem(lwStatusItem)

        switch lw.status {
        case .running:
            let restartWorker = NSMenuItem(title: "重启本机 Worker", action: #selector(menuRestartLocalWorker), keyEquivalent: "")
            restartWorker.target = self
            menu.addItem(restartWorker)

            let stopWorker = NSMenuItem(title: "停止本机 Worker", action: #selector(menuStopLocalWorker), keyEquivalent: "")
            stopWorker.target = self
            menu.addItem(stopWorker)

        case .externalRunning(_, let label) where label != nil:
            let takeover = NSMenuItem(title: "停用 launchd 并改由客户端托管", action: #selector(menuTakeoverLocalWorker), keyEquivalent: "")
            takeover.target = self
            menu.addItem(takeover)

        case .stopped, .error:
            if store.auth.hasToken {
                let startWorker = NSMenuItem(title: "启动本机 Worker", action: #selector(menuStartLocalWorker), keyEquivalent: "")
                startWorker.target = self
                menu.addItem(startWorker)
            }
        default:
            break
        }

        let caffItem = NSMenuItem(title: "保持本机在线防休眠", action: #selector(menuTogglePreventSleep), keyEquivalent: "")
        caffItem.target = self
        caffItem.state = lw.preventSleepEnabled ? .on : .off
        menu.addItem(caffItem)

        menu.addItem(.separator())

        let boardItem = NSMenuItem(title: "任务看板", action: #selector(menuOpenBoard), keyEquivalent: "")
        boardItem.target = self
        menu.addItem(boardItem)

        let machinesItem = NSMenuItem(title: "机器管理", action: #selector(menuOpenMachines), keyEquivalent: "")
        machinesItem.target = self
        menu.addItem(machinesItem)

        menu.addItem(.separator())

        let quitItem = NSMenuItem(title: "退出 NoPear", action: #selector(menuQuitApp), keyEquivalent: "q")
        quitItem.target = self
        menu.addItem(quitItem)

        statusItem?.menu = menu
    }

    @objc private func menuShowWindow() { showMainWindow() }

    @objc private func menuNewSession() {
        showMainWindow()
        store.presentNewSession()
    }

    @objc private func menuSplitRight() {
        showMainWindow()
        store.activeTab = .workbench
        _ = workbench.splitFocused(direction: .horizontal)
    }

    @objc private func menuOpenBoard() {
        showMainWindow()
        store.activeTab = .board
    }

    @objc private func menuOpenMachines() {
        showMainWindow()
        store.activeTab = .machines
    }

    @objc private func menuStartLocalWorker() {
        Task { await store.localWorker.start(saasUrl: store.auth.saasUrl) }
    }

    @objc private func menuRestartLocalWorker() {
        Task { await store.localWorker.restart(saasUrl: store.auth.saasUrl) }
    }

    @objc private func menuStopLocalWorker() {
        store.localWorker.stop()
    }

    @objc private func menuTakeoverLocalWorker() {
        Task { await store.localWorker.takeoverFromLaunchd(saasUrl: store.auth.saasUrl) }
    }

    @objc private func menuTogglePreventSleep() {
        store.localWorker.preventSleepEnabled.toggle()
        rebuildStatusMenu()
    }

    @objc private func menuOpenSession(_ sender: NSMenuItem) {
        guard let ref = sender.representedObject as? SessionRef else { return }
        let split: SplitDirection? = NSEvent.modifierFlags.contains(.command) ? .horizontal : nil
        store.openSession(ref, split: split)
        showMainWindow()
    }

    @objc private func menuQuitApp() {
        Self.isTerminatingApp = true
        NSApp.terminate(nil)
    }

    // MARK: - Notifications & Wake From Sleep

    private var canUseUserNotificationCenter: Bool {
        Bundle.main.bundleURL.pathExtension == "app" && Bundle.main.bundleIdentifier != nil
    }

    private func setupNotificationsIfBundled() {
        guard canUseUserNotificationCenter else { return }
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        center.requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in }
    }

    private func postNativeNotification(_ notice: EngineNoticeModel) {
        guard canUseUserNotificationCenter else { return }
        let content = UNMutableNotificationContent()
        switch notice.kind {
        case "prompt": content.title = "需要你的确认"
        case "session.error": content.title = "会话任务出错"
        default: content.title = "会话任务已完成"
        }
        content.body = notice.title.isEmpty ? "未命名会话" : notice.title
        content.sound = .default
        if let sid = notice.sessionId {
            content.userInfo = ["workerId": notice.workerId, "sessionId": sid]
        }
        let req = UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)
        UNUserNotificationCenter.current().add(req)
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let info = response.notification.request.content.userInfo
        let wid = info["workerId"] as? String
        let sid = info["sessionId"] as? String
        Task { @MainActor in
            if let wid, let sid {
                self.store.openSession(SessionRef(workerId: wid, sessionId: sid))
            }
            self.showMainWindow()
        }
        completionHandler()
    }

    private func setupWorkspaceWakeObserver() {
        NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didWakeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                self?.store.handleAppDidBecomeActive()
            }
        }
    }
}
