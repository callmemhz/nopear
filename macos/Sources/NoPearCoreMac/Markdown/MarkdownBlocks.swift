import Foundation

public enum MarkdownBlock: Equatable, Sendable, Identifiable {
    case heading(index: Int, level: Int, text: String)
    case codeBlock(index: Int, language: String, code: String)
    case blockquote(index: Int, text: String)
    case list(index: Int, items: [ListItem])
    case table(index: Int, headers: [String], rows: [[String]])
    case divider(index: Int)
    case paragraph(index: Int, text: String)

    public struct ListItem: Equatable, Sendable, Identifiable {
        public var id: Int
        public var marker: String
        public var text: String

        public init(id: Int, marker: String, text: String) {
            self.id = id
            self.marker = marker
            self.text = text
        }
    }

    public var id: Int {
        switch self {
        case .heading(let i, _, _),
             .codeBlock(let i, _, _),
             .blockquote(let i, _),
             .list(let i, _),
             .table(let i, _, _),
             .divider(let i),
             .paragraph(let i, _):
            return i
        }
    }
}

/// Incremental, streaming-friendly block Markdown parser.
/// Handles unclosed fenced code blocks gracefully while tokens stream in.
public enum MarkdownBlocksParser {
    public static func parse(_ source: String) -> [MarkdownBlock] {
        guard !source.isEmpty else { return [] }
        let lines = source.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
        var blocks: [MarkdownBlock] = []
        var nextId = 0
        var i = 0

        func emit(_ make: (Int) -> MarkdownBlock) {
            blocks.append(make(nextId))
            nextId += 1
        }

        while i < lines.count {
            let line = lines[i]
            let trimmed = line.trimmingCharacters(in: .whitespaces)

            if trimmed.isEmpty {
                i += 1
                continue
            }

            // 1) Fenced code block (``` or ~~~)
            if let fence = parseFenceOpening(trimmed) {
                var codeLines: [String] = []
                i += 1
                while i < lines.count {
                    let candidate = lines[i].trimmingCharacters(in: .whitespaces)
                    if candidate.hasPrefix(fence.marker) && candidate.dropFirst(fence.marker.count).trimmingCharacters(in: .whitespaces).isEmpty {
                        i += 1
                        break
                    }
                    codeLines.append(lines[i])
                    i += 1
                }
                let code = codeLines.joined(separator: "\n")
                emit { .codeBlock(index: $0, language: fence.language, code: code) }
                continue
            }

            // 2) ATX Heading (# .. ######)
            if let heading = parseHeading(trimmed) {
                emit { .heading(index: $0, level: heading.level, text: heading.text) }
                i += 1
                continue
            }

            // 3) Horizontal rule (---, ***, ___)
            if isThematicBreak(trimmed) {
                emit { .divider(index: $0) }
                i += 1
                continue
            }

            // 4) GFM Table (header row + separator row `| --- | --- |`)
            if trimmed.contains("|"), i + 1 < lines.count, isTableSeparator(lines[i + 1]) {
                let headers = splitTableRow(lines[i])
                i += 2
                var rows: [[String]] = []
                while i < lines.count {
                    let rowTrim = lines[i].trimmingCharacters(in: .whitespaces)
                    if rowTrim.isEmpty || !rowTrim.contains("|") { break }
                    rows.append(splitTableRow(lines[i]))
                    i += 1
                }
                emit { .table(index: $0, headers: headers, rows: rows) }
                continue
            }

            // 5) Blockquote (> ...)
            if trimmed.hasPrefix(">") {
                var quoteLines: [String] = []
                while i < lines.count {
                    let t = lines[i].trimmingCharacters(in: .whitespaces)
                    guard t.hasPrefix(">") else { break }
                    var stripped = String(t.dropFirst())
                    if stripped.hasPrefix(" ") { stripped.removeFirst() }
                    quoteLines.append(stripped)
                    i += 1
                }
                emit { .blockquote(index: $0, text: quoteLines.joined(separator: "\n")) }
                continue
            }

            // 6) Bullet or Ordered List
            if let firstItem = parseListItem(lines[i]) {
                var items: [MarkdownBlock.ListItem] = [
                    .init(id: 0, marker: firstItem.marker, text: firstItem.text)
                ]
                i += 1
                while i < lines.count {
                    let raw = lines[i]
                    if raw.trimmingCharacters(in: .whitespaces).isEmpty { break }
                    if let nextItem = parseListItem(raw) {
                        items.append(.init(id: items.count, marker: nextItem.marker, text: nextItem.text))
                        i += 1
                    } else if raw.hasPrefix("  ") || raw.hasPrefix("\t") {
                        items[items.count - 1].text += "\n" + raw.trimmingCharacters(in: .whitespaces)
                        i += 1
                    } else {
                        break
                    }
                }
                emit { .list(index: $0, items: items) }
                continue
            }

            // 7) Paragraph
            var paraLines: [String] = [line]
            i += 1
            while i < lines.count {
                let nextRaw = lines[i]
                let nextTrim = nextRaw.trimmingCharacters(in: .whitespaces)
                if nextTrim.isEmpty ||
                    parseFenceOpening(nextTrim) != nil ||
                    parseHeading(nextTrim) != nil ||
                    isThematicBreak(nextTrim) ||
                    nextTrim.hasPrefix(">") ||
                    parseListItem(nextRaw) != nil ||
                    (nextTrim.contains("|") && i + 1 < lines.count && isTableSeparator(lines[i + 1])) {
                    break
                }
                paraLines.append(nextRaw)
                i += 1
            }
            emit { .paragraph(index: $0, text: paraLines.joined(separator: "\n")) }
        }

        return blocks
    }

    public static func inlineAttributed(_ text: String) -> AttributedString {
        var options = AttributedString.MarkdownParsingOptions()
        options.interpretedSyntax = .inlineOnlyPreservingWhitespace
        if let attr = try? AttributedString(markdown: text, options: options) {
            return attr
        }
        return AttributedString(text)
    }

    private static func parseFenceOpening(_ trimmed: String) -> (marker: String, language: String)? {
        if trimmed.hasPrefix("```") {
            let lang = trimmed.dropFirst(3).trimmingCharacters(in: .whitespaces)
            return ("```", lang)
        }
        if trimmed.hasPrefix("~~~") {
            let lang = trimmed.dropFirst(3).trimmingCharacters(in: .whitespaces)
            return ("~~~", lang)
        }
        return nil
    }

    private static func parseHeading(_ trimmed: String) -> (level: Int, text: String)? {
        var hashes = 0
        for ch in trimmed {
            if ch == "#" { hashes += 1 } else { break }
        }
        guard (1...6).contains(hashes) else { return nil }
        let rest = trimmed.dropFirst(hashes)
        guard rest.first == " " else { return nil }
        return (hashes, rest.trimmingCharacters(in: .whitespaces))
    }

    private static func isThematicBreak(_ trimmed: String) -> Bool {
        let compact = trimmed.replacingOccurrences(of: " ", with: "")
        guard compact.count >= 3 else { return false }
        return compact.allSatisfy({ $0 == "-" }) || compact.allSatisfy({ $0 == "*" }) || compact.allSatisfy({ $0 == "_" })
    }

    private static func parseListItem(_ line: String) -> (marker: String, text: String)? {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        for bullet in ["- ", "* ", "+ "] {
            if trimmed.hasPrefix(bullet) {
                let body = String(trimmed.dropFirst(2))
                if body.hasPrefix("[x] ") || body.hasPrefix("[X] ") {
                    return ("☑", String(body.dropFirst(4)))
                }
                if body.hasPrefix("[ ] ") {
                    return ("☐", String(body.dropFirst(4)))
                }
                return ("•", body)
            }
        }
        var digits = ""
        for ch in trimmed {
            if ch.isNumber { digits.append(ch) } else { break }
        }
        if !digits.isEmpty && digits.count <= 4 {
            let after = trimmed.dropFirst(digits.count)
            if after.hasPrefix(". ") || after.hasPrefix(") ") {
                return ("\(digits).", String(after.dropFirst(2)))
            }
        }
        return nil
    }

    private static func isTableSeparator(_ line: String) -> Bool {
        let cells = splitTableRow(line)
        guard !cells.isEmpty else { return false }
        return cells.allSatisfy { cell in
            let s = cell.trimmingCharacters(in: .whitespaces)
            guard !s.isEmpty else { return false }
            let core = s.trimmingCharacters(in: CharacterSet(charactersIn: ":"))
            return core.count >= 3 && core.allSatisfy { $0 == "-" }
        }
    }

    private static func splitTableRow(_ line: String) -> [String] {
        var s = line.trimmingCharacters(in: .whitespaces)
        if s.hasPrefix("|") { s.removeFirst() }
        if s.hasSuffix("|") { s.removeLast() }
        return s.components(separatedBy: "|").map { $0.trimmingCharacters(in: .whitespaces) }
    }
}
