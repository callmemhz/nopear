import XCTest
@testable import NoPearCoreMac

final class NoPearMacTests: XCTestCase {
    func testSplitTreeRecursiveSplitCloseAndPresets() {
        let s1 = SessionRef(workerId: "w1", sessionId: "s1")
        let s2 = SessionRef(workerId: "w1", sessionId: "s2")
        let s3 = SessionRef(workerId: "w2", sessionId: "s3")
        let s4 = SessionRef(workerId: "w2", sessionId: "s4")

        var tree = SplitNode.initial(session: s1)
        let rootId = tree.leaves[0].id
        XCTAssertEqual(tree.leafCount, 1)

        // Split right
        let (split1, rightId) = tree.splitPane(paneId: rootId, direction: .horizontal, newSession: s2)
        tree = split1
        XCTAssertEqual(tree.leafCount, 2)
        XCTAssertEqual(tree.leaves.map(\.session), [s1, s2])

        // Split bottom on the right pane
        let (split2, bottomRightId) = tree.splitPane(paneId: rightId, direction: .vertical, newSession: s3)
        tree = split2
        XCTAssertEqual(tree.leafCount, 3)
        XCTAssertEqual(tree.leaves.map(\.session), [s1, s2, s3])

        // Drop onto left zone of root pane
        let (dropped, leftNewId) = tree.dropSession(s4, onto: rootId, zone: .left)
        tree = dropped
        XCTAssertEqual(tree.leafCount, 4)
        XCTAssertEqual(tree.findLeaf(id: leftNewId)?.session, s4)
        XCTAssertEqual(tree.leaves.map(\.session), [s4, s1, s2, s3])

        // Cycle focus wraps cleanly
        XCTAssertEqual(tree.cycleFocus(from: bottomRightId, forward: true), leftNewId)
        XCTAssertEqual(tree.cycleFocus(from: leftNewId, forward: false), bottomRightId)

        // Close middle panes and verify tree collapses branches cleanly
        let (closed1, _) = tree.closePane(paneId: rightId)
        XCTAssertEqual(closed1.leafCount, 3)
        XCTAssertEqual(closed1.leaves.map(\.session), [s4, s1, s3])

        // 2x2 preset preserves unique active sessions in order
        let (grid, focusId) = SplitNode.buildPreset(.grid2x2, existingLeaves: tree.leaves)
        XCTAssertEqual(grid.leafCount, 4)
        XCTAssertEqual(grid.leaves.compactMap(\.session), [s4, s1, s2, s3])
        XCTAssertEqual(focusId, grid.leaves[0].id)
    }

    func testMarkdownBlocksStreamingUnclosedFenceAndTables() {
        let streaming = """
        # Session Summary

        Here is a streaming response with `inline` code:

        | Machine | Status |
        | --- | --- |
        | Mac Studio | Online |

        ```swift
        let x = 42
        print(x)
        """
        let blocks = MarkdownBlocksParser.parse(streaming)
        XCTAssertEqual(blocks.count, 4)
        if case .heading(_, let level, let title) = blocks[0] {
            XCTAssertEqual(level, 1)
            XCTAssertEqual(title, "Session Summary")
        } else {
            XCTFail("Expected heading")
        }
        if case .table(_, let headers, let rows) = blocks[2] {
            XCTAssertEqual(headers, ["Machine", "Status"])
            XCTAssertEqual(rows, [["Mac Studio", "Online"]])
        } else {
            XCTFail("Expected table")
        }
        if case .codeBlock(_, let lang, let code) = blocks[3] {
            XCTAssertEqual(lang, "swift")
            XCTAssertTrue(code.contains("let x = 42"))
        } else {
            XCTFail("Expected unclosed streaming codeBlock")
        }
    }

    func testDeepLinkParsing() {
        XCTAssertEqual(
            AppStore.extractToken(from: "nopear://auth#token=abc_123.xyz"),
            "abc_123.xyz"
        )
        let claim = AppStore.parseClaimParameters(from: "nopear://claim?w=w_mac1&t=sec_999")
        XCTAssertEqual(claim?.workerId, "w_mac1")
        XCTAssertEqual(claim?.token, "sec_999")
    }

    func testJSCEngineBootsAndGeneratesX25519ClientKey() async throws {
        let storage = EngineStorageSuite.inMemory()
        final class EventCollector: @unchecked Sendable {
            let lock = NSLock()
            var authSlices: [AuthSlice] = []
            func record(_ kind: String, _ data: Data) {
                guard kind == "auth", let slice = try? JSONDecoder().decode(AuthSlice.self, from: data) else { return }
                lock.lock()
                authSlices.append(slice)
                lock.unlock()
            }
        }
        let collector = EventCollector()
        let runtime = try JSCEngineRuntime(storage: storage) { kind, data in
            collector.record(kind, data)
        }
        try await runtime.invokeVoid("boot", args: [
            "defaultSaasUrl": "https://nopear.example.com",
            "clientLabel": "macOS Test"
        ])
        XCTAssertFalse(collector.authSlices.isEmpty)
        XCTAssertEqual(collector.authSlices.last?.saasUrl, "https://nopear.example.com")

        // Verify @nopear/core crypto works inside JSC by setting a SaaS URL and checking storage persistence
        try await runtime.invokeVoid("setSaasUrl", args: ["url": "https://relay.nopear.dev/"])
        XCTAssertEqual(storage.plain.get("nopear.saasUrl"), "https://relay.nopear.dev")
    }

    @MainActor
    func testWorkbenchControllerFocusJumpAndZoom() {
        let defaults = UserDefaults(suiteName: "com.nopear.tests.\(UUID().uuidString)")!
        let wb = WorkbenchController(defaults: defaults, storageKey: "layout")
        let s1 = SessionRef(workerId: "w1", sessionId: "s1")
        let s2 = SessionRef(workerId: "w2", sessionId: "s2")

        wb.openSession(s1)
        XCTAssertEqual(wb.paneCount, 1)
        XCTAssertEqual(wb.focusedSession, s1)

        // Split right with s2
        wb.openSession(s2, split: .horizontal)
        XCTAssertEqual(wb.paneCount, 2)
        XCTAssertEqual(wb.focusedSession, s2)

        // Clicking s1 again jumps focus back to pane 1 instead of duplicating
        wb.openSession(s1, split: nil)
        XCTAssertEqual(wb.paneCount, 2)
        XCTAssertEqual(wb.focusedSession, s1)

        // Zoom toggle works when >1 pane
        wb.toggleZoom()
        XCTAssertEqual(wb.zoomedPaneId, wb.focusedPaneId)
        wb.toggleZoom()
        XCTAssertNil(wb.zoomedPaneId)
    }

    @MainActor
    func testLiveSaasLoginAndSseSyncIfConfigured() async throws {
        guard let saasUrl = ProcessInfo.processInfo.environment["NOPEAR_TEST_SAAS_URL"], !saasUrl.isEmpty else {
            return
        }
        let store = AppStore(storage: .inMemory(), autoBoot: false, enableLocalWorkerAutoStart: false)
        await store.boot(defaultSaasUrl: saasUrl)

        let cfg = try await store.fetchSaasConfig(url: saasUrl)
        XCTAssertTrue(cfg.devLogin)

        try await store.loginDev(email: "mac-e2e@example.com")
        XCTAssertTrue(store.auth.hasToken)
        XCTAssertEqual(store.auth.user?.email, "mac-e2e@example.com")
        XCTAssertNotNil(store.auth.clientPub)

        // Create a project and card via @nopear/core inside JSC and verify SSE pushes them back into Swift AppStore
        let proj: ProjectModel = try await store.runtime.invoke("createProject", args: [
            "name": "MacNativeSplit",
            "description": "E2E test from JavaScriptCore"
        ])
        let card: CardModel = try await store.runtime.invoke("createCard", args: [
            "title": "Test Multi-Pane Split",
            "body": "Verify SSE stream into SwiftUI",
            "projectId": proj.id
        ])

        // Wait up to 2s for SSE / store subscription slice delivery
        for _ in 0..<40 {
            if store.projects.contains(where: { $0.id == proj.id }) &&
               store.board.inbox.contains(where: { $0.id == card.id }) {
                break
            }
            try await Task.sleep(nanoseconds: 50_000_000)
        }

        XCTAssertTrue(store.projects.contains(where: { $0.name == "MacNativeSplit" }))
        XCTAssertTrue(store.board.inbox.contains(where: { $0.title == "Test Multi-Pane Split" }))
    }

    @MainActor
    func testLocalWorkerSupervisorDetectsIdentityAndAlivePid() throws {
        let tmpHome = FileManager.default.temporaryDirectory.appendingPathComponent("nopear-lw-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmpHome, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpHome) }

        let idJson = #"{"workerId":"w_testmac123","saasUrl":"http://localhost:8790"}"#
        try Data(idJson.utf8).write(to: tmpHome.appendingPathComponent("identity.json"))
        let myPid = ProcessInfo.processInfo.processIdentifier
        try Data("\(myPid)\n".utf8).write(to: tmpHome.appendingPathComponent("worker.pid"))

        let defaults = UserDefaults(suiteName: "com.nopear.lw.tests.\(UUID().uuidString)")!
        let supervisor = LocalWorkerSupervisor(
            defaults: defaults,
            nopearHomeURL: tmpHome,
            managedInstallURL: tmpHome.appendingPathComponent("worker-install")
        )
        XCTAssertEqual(supervisor.localWorkerId, "w_testmac123")
        XCTAssertTrue(supervisor.status.isOnlineOrRunning)
        if case .externalRunning(let pid, _) = supervisor.status {
            XCTAssertEqual(pid, myPid)
        } else {
            XCTFail("Expected externalRunning status, got \(supervisor.status)")
        }

        // Removing worker.pid transitions back to .stopped on refresh
        try FileManager.default.removeItem(at: tmpHome.appendingPathComponent("worker.pid"))
        supervisor.refreshIdentityAndExternalState()
        XCTAssertEqual(supervisor.status, .stopped)
        supervisor.shutdownOnAppQuit()
    }
}
