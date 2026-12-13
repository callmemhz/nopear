import Combine
import Foundation

@MainActor
public final class WorkbenchController: ObservableObject {
    @Published public private(set) var root: SplitNode {
        didSet { persist() }
    }
    @Published public var focusedPaneId: String {
        didSet { persist() }
    }
    @Published public var zoomedPaneId: String?
    /// Per-pane prefill when a pane is showing the inline `/new` draft composer (`session == nil`).
    @Published public var draftPrefills: [String: DraftPanePrefill] = [:]
    /// Incremented whenever the user explicitly clicks `+` so an empty pane knows not to auto-hijack with an existing session.
    @Published public private(set) var explicitDraftNonce: Int = 0

    private let storageKey: String
    private let defaults: UserDefaults

    private struct SavedLayout: Codable {
        var root: SplitNode
        var focusedPaneId: String
    }

    public init(defaults: UserDefaults = .standard, storageKey: String = "nopear.macos.splitTree.v1") {
        self.defaults = defaults
        self.storageKey = storageKey

        if let data = defaults.data(forKey: storageKey),
           let saved = try? JSONDecoder().decode(SavedLayout.self, from: data),
           !saved.root.leaves.isEmpty {
            self.root = saved.root
            if saved.root.findLeaf(id: saved.focusedPaneId) != nil {
                self.focusedPaneId = saved.focusedPaneId
            } else {
                self.focusedPaneId = saved.root.leaves[0].id
            }
        } else {
            let initial = PaneLeaf()
            self.root = .leaf(initial)
            self.focusedPaneId = initial.id
        }
    }

    private func persist() {
        let payload = SavedLayout(root: root, focusedPaneId: focusedPaneId)
        if let data = try? JSONEncoder().encode(payload) {
            defaults.set(data, forKey: storageKey)
        }
    }

    public var leaves: [PaneLeaf] { root.leaves }
    public var paneCount: Int { root.leafCount }

    public var focusedLeaf: PaneLeaf? {
        root.findLeaf(id: focusedPaneId) ?? root.leaves.first
    }

    public var focusedSession: SessionRef? {
        focusedLeaf?.session
    }

    public var openSessionKeys: Set<String> {
        Set(root.leaves.compactMap { $0.session?.key })
    }

    public func focusPane(_ paneId: String) {
        guard root.findLeaf(id: paneId) != nil else { return }
        focusedPaneId = paneId
        if let zoomed = zoomedPaneId, zoomed != paneId {
            zoomedPaneId = paneId
        }
    }

    /// Open a session either in the focused pane (or jump focus if already open in another pane) or in a new split pane.
    public func openSession(_ ref: SessionRef, split: SplitDirection? = nil, targetPaneId: String? = nil) {
        if let targetPaneId, root.findLeaf(id: targetPaneId) != nil {
            root = root.setSession(paneId: targetPaneId, session: ref)
            focusedPaneId = targetPaneId
            return
        }

        if let split {
            if zoomedPaneId != nil { zoomedPaneId = nil }
            let anchorId = focusedLeaf?.id ?? root.leaves[0].id
            let (nextTree, createdId) = root.splitPane(paneId: anchorId, direction: split, newSession: ref)
            root = nextTree
            focusedPaneId = createdId
            return
        }

        // If already open in a pane, jump focus to that pane rather than duplicating
        if let existingPane = root.paneContaining(session: ref) {
            focusedPaneId = existingPane.id
            if let zoomed = zoomedPaneId, zoomed != existingPane.id {
                zoomedPaneId = nil
            }
            return
        }

        let anchorId = focusedLeaf?.id ?? root.leaves[0].id
        root = root.setSession(paneId: anchorId, session: ref)
        focusedPaneId = anchorId
    }

    @discardableResult
    public func splitFocused(direction: SplitDirection, session: SessionRef? = nil) -> String {
        if zoomedPaneId != nil { zoomedPaneId = nil }
        let anchorId = focusedLeaf?.id ?? root.leaves[0].id
        let (nextTree, createdId) = root.splitPane(paneId: anchorId, direction: direction, newSession: session)
        root = nextTree
        focusedPaneId = createdId
        return createdId
    }

    @discardableResult
    public func splitPane(_ paneId: String, direction: SplitDirection, session: SessionRef? = nil) -> String {
        if zoomedPaneId != nil { zoomedPaneId = nil }
        let (nextTree, createdId) = root.splitPane(paneId: paneId, direction: direction, newSession: session)
        root = nextTree
        focusedPaneId = createdId
        return createdId
    }

    /// Returns `true` if a split pane was closed (or cleared), `false` if there was only 1 empty pane (caller may close window).
    @discardableResult
    public func closePane(_ paneId: String? = nil) -> Bool {
        let targetId = paneId ?? focusedPaneId
        if root.leafCount == 1 {
            if let only = root.leaves.first, only.session != nil {
                root = root.setSession(paneId: only.id, session: nil)
                zoomedPaneId = nil
                return true
            }
            return false
        }
        if zoomedPaneId == targetId {
            zoomedPaneId = nil
        }
        let (nextTree, nextFocus) = root.closePane(paneId: targetId)
        root = nextTree
        focusedPaneId = nextFocus
        return true
    }

    public func clearPaneSession(_ paneId: String, prefill: DraftPanePrefill? = nil) {
        explicitDraftNonce += 1
        if let prefill {
            draftPrefills[paneId] = prefill
        } else {
            draftPrefills.removeValue(forKey: paneId)
        }
        root = root.setSession(paneId: paneId, session: nil)
        focusedPaneId = paneId
    }

    /// Opens an inline new-session draft inside the focused pane (or in a newly split right pane when `inNewSplit` is true).
    public func openNewSessionDraft(workerId: String? = nil, projectId: String? = nil, inNewSplit: Bool = false) {
        explicitDraftNonce += 1
        let prefill = DraftPanePrefill(workerId: workerId, projectId: projectId)
        if inNewSplit {
            let newId = splitFocused(direction: .horizontal, session: nil)
            draftPrefills[newId] = prefill
        } else {
            let targetId = focusedLeaf?.id ?? root.leaves[0].id
            draftPrefills[targetId] = prefill
            root = root.setSession(paneId: targetId, session: nil)
            focusedPaneId = targetId
        }
    }

    public func updateRatio(branchId: String, ratio: Double) {
        root = root.updateRatio(branchId: branchId, ratio: ratio)
    }

    public func resetRatio(branchId: String) {
        root = root.updateRatio(branchId: branchId, ratio: 0.5)
    }

    public func dropSession(_ ref: SessionRef, onto paneId: String, zone: PaneDropZone) {
        if zoomedPaneId != nil && zone != .center {
            zoomedPaneId = nil
        }
        let (nextTree, nextFocus) = root.dropSession(ref, onto: paneId, zone: zone)
        root = nextTree
        focusedPaneId = nextFocus
    }

    public func swapPanes(_ paneA: String, _ paneB: String) {
        root = root.swapPanes(paneA, paneB)
        focusedPaneId = paneB
    }

    public func toggleZoom(paneId: String? = nil) {
        guard root.leafCount > 1 else {
            zoomedPaneId = nil
            return
        }
        let target = paneId ?? focusedPaneId
        if zoomedPaneId == target {
            zoomedPaneId = nil
        } else {
            focusedPaneId = target
            zoomedPaneId = target
        }
    }

    public func cycleFocus(forward: Bool) {
        let next = root.cycleFocus(from: focusedPaneId, forward: forward)
        focusPane(next)
    }

    public func applyPreset(_ preset: WorkbenchLayoutPreset, fallbackSessions: [SessionRef] = []) {
        zoomedPaneId = nil
        let (nextTree, nextFocus) = SplitNode.buildPreset(
            preset,
            existingLeaves: root.leaves,
            fallbackSessions: fallbackSessions
        )
        root = nextTree
        focusedPaneId = nextFocus
    }
}
