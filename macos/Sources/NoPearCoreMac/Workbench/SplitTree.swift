import Foundation

public enum SplitDirection: String, Codable, Equatable, Sendable {
    case horizontal // Left | Right
    case vertical   // Top / Bottom
}

public enum PaneDropZone: String, Equatable, Sendable {
    case center
    case left
    case right
    case top
    case bottom
}

public enum WorkbenchLayoutPreset: String, CaseIterable, Identifiable, Sendable {
    case single = "1×1"
    case twoColumns = "双栏"
    case twoRows = "上下"
    case grid2x2 = "2×2"
    case threeColumns = "三栏"

    public var id: String { rawValue }

    public var systemImage: String {
        switch self {
        case .single: return "rectangle"
        case .twoColumns: return "rectangle.split.2x1"
        case .twoRows: return "rectangle.split.1x2"
        case .grid2x2: return "rectangle.split.2x2"
        case .threeColumns: return "rectangle.split.3x1"
        }
    }
}

public struct PaneLeaf: Codable, Equatable, Sendable, Identifiable {
    public var id: String
    public var session: SessionRef?

    public init(id: String = UUID().uuidString, session: SessionRef? = nil) {
        self.id = id
        self.session = session
    }
}

public struct SplitBranch: Codable, Equatable, Sendable, Identifiable {
    public var id: String
    public var direction: SplitDirection
    public var ratio: Double
    public var first: SplitNode
    public var second: SplitNode

    public init(
        id: String = UUID().uuidString,
        direction: SplitDirection,
        ratio: Double = 0.5,
        first: SplitNode,
        second: SplitNode
    ) {
        self.id = id
        self.direction = direction
        self.ratio = Self.clampRatio(ratio)
        self.first = first
        self.second = second
    }

    public static func clampRatio(_ value: Double) -> Double {
        min(0.85, max(0.15, value))
    }
}

public indirect enum SplitNode: Codable, Equatable, Sendable, Identifiable {
    case leaf(PaneLeaf)
    case split(SplitBranch)

    public var id: String {
        switch self {
        case .leaf(let leaf): return leaf.id
        case .split(let branch): return branch.id
        }
    }

    public static func initial(session: SessionRef? = nil) -> SplitNode {
        .leaf(PaneLeaf(session: session))
    }

    // MARK: - Queries

    public var leaves: [PaneLeaf] {
        switch self {
        case .leaf(let leaf):
            return [leaf]
        case .split(let branch):
            return branch.first.leaves + branch.second.leaves
        }
    }

    public var leafCount: Int {
        switch self {
        case .leaf:
            return 1
        case .split(let branch):
            return branch.first.leafCount + branch.second.leafCount
        }
    }

    public func findLeaf(id: String) -> PaneLeaf? {
        switch self {
        case .leaf(let leaf):
            return leaf.id == id ? leaf : nil
        case .split(let branch):
            return branch.first.findLeaf(id: id) ?? branch.second.findLeaf(id: id)
        }
    }

    public func paneContaining(session: SessionRef) -> PaneLeaf? {
        leaves.first { $0.session == session }
    }

    // MARK: - Tree Transformations

    public func setSession(paneId: String, session: SessionRef?) -> SplitNode {
        switch self {
        case .leaf(var leaf):
            if leaf.id == paneId {
                leaf.session = session
            }
            return .leaf(leaf)
        case .split(var branch):
            branch.first = branch.first.setSession(paneId: paneId, session: session)
            branch.second = branch.second.setSession(paneId: paneId, session: session)
            return .split(branch)
        }
    }

    public func splitPane(
        paneId: String,
        direction: SplitDirection,
        newSession: SessionRef? = nil,
        insertFirst: Bool = false,
        newPaneId: String = UUID().uuidString
    ) -> (tree: SplitNode, createdPaneId: String) {
        let newLeaf = SplitNode.leaf(PaneLeaf(id: newPaneId, session: newSession))
        func walk(_ node: SplitNode) -> (SplitNode, Bool) {
            switch node {
            case .leaf(let leaf):
                guard leaf.id == paneId else { return (node, false) }
                let branch = SplitBranch(
                    direction: direction,
                    ratio: 0.5,
                    first: insertFirst ? newLeaf : .leaf(leaf),
                    second: insertFirst ? .leaf(leaf) : newLeaf
                )
                return (.split(branch), true)
            case .split(var branch):
                let (f, splitInFirst) = walk(branch.first)
                if splitInFirst {
                    branch.first = f
                    return (.split(branch), true)
                }
                let (s, splitInSecond) = walk(branch.second)
                if splitInSecond {
                    branch.second = s
                    return (.split(branch), true)
                }
                return (node, false)
            }
        }
        let (updated, didSplit) = walk(self)
        if didSplit {
            return (updated, newPaneId)
        }
        // Fallback: split the first leaf if paneId was stale
        if let fallbackId = leaves.first?.id {
            return splitPane(paneId: fallbackId, direction: direction, newSession: newSession, insertFirst: insertFirst, newPaneId: newPaneId)
        }
        return (self, paneId)
    }

    public func closePane(paneId: String) -> (tree: SplitNode, nextFocusedId: String) {
        let ordered = leaves
        guard ordered.count > 1 else {
            // Last remaining pane: clear its session rather than removing the root leaf
            if let only = ordered.first {
                let cleared = setSession(paneId: only.id, session: nil)
                return (cleared, only.id)
            }
            let fresh = PaneLeaf()
            return (.leaf(fresh), fresh.id)
        }

        let closingIdx = ordered.firstIndex(where: { $0.id == paneId }) ?? 0
        let neighborIdx = closingIdx > 0 ? closingIdx - 1 : min(1, ordered.count - 1)
        let fallbackFocus = ordered[neighborIdx].id

        func prune(_ node: SplitNode) -> SplitNode? {
            switch node {
            case .leaf(let leaf):
                return leaf.id == paneId ? nil : node
            case .split(var branch):
                let left = prune(branch.first)
                let right = prune(branch.second)
                switch (left, right) {
                case (nil, nil):
                    return nil
                case (let l?, nil):
                    return l
                case (nil, let r?):
                    return r
                case (let l?, let r?):
                    branch.first = l
                    branch.second = r
                    return .split(branch)
                }
            }
        }

        let nextTree = prune(self) ?? .leaf(PaneLeaf())
        let validFocus = nextTree.findLeaf(id: fallbackFocus) != nil ? fallbackFocus : (nextTree.leaves.first?.id ?? "")
        return (nextTree, validFocus)
    }

    public func updateRatio(branchId: String, ratio: Double) -> SplitNode {
        switch self {
        case .leaf:
            return self
        case .split(var branch):
            if branch.id == branchId {
                branch.ratio = SplitBranch.clampRatio(ratio)
            } else {
                branch.first = branch.first.updateRatio(branchId: branchId, ratio: ratio)
                branch.second = branch.second.updateRatio(branchId: branchId, ratio: ratio)
            }
            return .split(branch)
        }
    }

    public func swapPanes(_ paneA: String, _ paneB: String) -> SplitNode {
        guard paneA != paneB,
              let leafA = findLeaf(id: paneA),
              let leafB = findLeaf(id: paneB) else {
            return self
        }
        return self
            .setSession(paneId: paneA, session: leafB.session)
            .setSession(paneId: paneB, session: leafA.session)
    }

    public func dropSession(
        _ session: SessionRef,
        onto targetPaneId: String,
        zone: PaneDropZone
    ) -> (tree: SplitNode, focusedPaneId: String) {
        switch zone {
        case .center:
            return (setSession(paneId: targetPaneId, session: session), targetPaneId)
        case .left:
            let r = splitPane(paneId: targetPaneId, direction: .horizontal, newSession: session, insertFirst: true)
            return (r.tree, r.createdPaneId)
        case .right:
            let r = splitPane(paneId: targetPaneId, direction: .horizontal, newSession: session, insertFirst: false)
            return (r.tree, r.createdPaneId)
        case .top:
            let r = splitPane(paneId: targetPaneId, direction: .vertical, newSession: session, insertFirst: true)
            return (r.tree, r.createdPaneId)
        case .bottom:
            let r = splitPane(paneId: targetPaneId, direction: .vertical, newSession: session, insertFirst: false)
            return (r.tree, r.createdPaneId)
        }
    }

    public func cycleFocus(from currentId: String, forward: Bool) -> String {
        let all = leaves
        guard !all.isEmpty else { return currentId }
        guard let idx = all.firstIndex(where: { $0.id == currentId }) else {
            return all[0].id
        }
        let nextIdx = forward
            ? (idx + 1) % all.count
            : (idx - 1 + all.count) % all.count
        return all[nextIdx].id
    }

    public static func buildPreset(
        _ preset: WorkbenchLayoutPreset,
        existingLeaves: [PaneLeaf],
        fallbackSessions: [SessionRef] = []
    ) -> (tree: SplitNode, focusedPaneId: String) {
        var pool: [SessionRef] = []
        var seen = Set<SessionRef>()
        for leaf in existingLeaves {
            if let s = leaf.session, seen.insert(s).inserted {
                pool.append(s)
            }
        }
        for s in fallbackSessions where seen.insert(s).inserted {
            pool.append(s)
        }

        func makeLeaf(_ index: Int) -> PaneLeaf {
            if index < existingLeaves.count {
                var reused = existingLeaves[index]
                reused.session = index < pool.count ? pool[index] : nil
                return reused
            }
            return PaneLeaf(session: index < pool.count ? pool[index] : nil)
        }

        switch preset {
        case .single:
            let p0 = makeLeaf(0)
            return (.leaf(p0), p0.id)

        case .twoColumns:
            let p0 = makeLeaf(0)
            let p1 = makeLeaf(1)
            let tree = SplitNode.split(SplitBranch(direction: .horizontal, ratio: 0.5, first: .leaf(p0), second: .leaf(p1)))
            return (tree, p0.id)

        case .twoRows:
            let p0 = makeLeaf(0)
            let p1 = makeLeaf(1)
            let tree = SplitNode.split(SplitBranch(direction: .vertical, ratio: 0.5, first: .leaf(p0), second: .leaf(p1)))
            return (tree, p0.id)

        case .grid2x2:
            let p0 = makeLeaf(0)
            let p1 = makeLeaf(1)
            let p2 = makeLeaf(2)
            let p3 = makeLeaf(3)
            let top = SplitNode.split(SplitBranch(direction: .horizontal, ratio: 0.5, first: .leaf(p0), second: .leaf(p1)))
            let bottom = SplitNode.split(SplitBranch(direction: .horizontal, ratio: 0.5, first: .leaf(p2), second: .leaf(p3)))
            let tree = SplitNode.split(SplitBranch(direction: .vertical, ratio: 0.5, first: top, second: bottom))
            return (tree, p0.id)

        case .threeColumns:
            let p0 = makeLeaf(0)
            let p1 = makeLeaf(1)
            let p2 = makeLeaf(2)
            let rightPair = SplitNode.split(SplitBranch(direction: .horizontal, ratio: 0.5, first: .leaf(p1), second: .leaf(p2)))
            let tree = SplitNode.split(SplitBranch(direction: .horizontal, ratio: 0.333, first: .leaf(p0), second: rightPair))
            return (tree, p0.id)
        }
    }
}
