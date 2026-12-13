import AppKit
import SwiftUI
import NoPearCoreMac

struct MarkdownBlocksView: View {
    let text: String

    var body: some View {
        let blocks = MarkdownBlocksParser.parse(text)
        VStack(alignment: .leading, spacing: 8) {
            ForEach(blocks) { block in
                MarkdownSingleBlockView(block: block)
            }
        }
        .textSelection(.enabled)
    }
}

private struct MarkdownSingleBlockView: View {
    let block: MarkdownBlock
    @State private var copied = false

    var body: some View {
        switch block {
        case .heading(_, let level, let title):
            Text(MarkdownBlocksParser.inlineAttributed(title))
                .font(headingFont(level))
                .foregroundStyle(NPTheme.ink)
                .padding(.top, level <= 2 ? 4 : 2)

        case .paragraph(_, let bodyText):
            Text(MarkdownBlocksParser.inlineAttributed(bodyText))
                .font(.system(size: 13.5))
                .lineSpacing(3)
                .foregroundStyle(NPTheme.ink)
                .fixedSize(horizontal: false, vertical: true)

        case .codeBlock(_, let language, let code):
            VStack(alignment: .leading, spacing: 0) {
                HStack {
                    Text(language.isEmpty ? "code" : language)
                        .font(.system(size: 11, weight: .medium, design: .monospaced))
                        .foregroundStyle(NPTheme.subtle)
                    Spacer()
                    Button {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(code, forType: .string)
                        copied = true
                        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
                            copied = false
                        }
                    } label: {
                        HStack(spacing: 3) {
                            Image(systemName: copied ? "checkmark" : "doc.on.doc")
                                .font(.system(size: 10))
                            Text(copied ? "已复制" : "复制")
                                .font(.system(size: 11))
                        }
                        .foregroundStyle(copied ? NPTheme.accent : NPTheme.subtle)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(NPTheme.line.opacity(0.35))

                ScrollView(.horizontal, showsIndicators: true) {
                    Text(code)
                        .font(.system(size: 12.5, design: .monospaced))
                        .foregroundStyle(NPTheme.ink)
                        .padding(10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .background(NPTheme.codeBg)
            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .strokeBorder(NPTheme.line, lineWidth: 1)
            )

        case .blockquote(_, let quote):
            HStack(alignment: .top, spacing: 8) {
                RoundedRectangle(cornerRadius: 1.5)
                    .fill(NPTheme.lineStrong)
                    .frame(width: 3)
                Text(MarkdownBlocksParser.inlineAttributed(quote))
                    .font(.system(size: 13))
                    .foregroundStyle(NPTheme.subtle)
            }
            .padding(.vertical, 2)

        case .list(_, let items):
            VStack(alignment: .leading, spacing: 4) {
                ForEach(items) { item in
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(item.marker)
                            .font(.system(size: 12.5, weight: .medium))
                            .foregroundStyle(NPTheme.subtle)
                            .frame(minWidth: 16, alignment: .trailing)
                        Text(MarkdownBlocksParser.inlineAttributed(item.text))
                            .font(.system(size: 13.5))
                            .lineSpacing(2.5)
                            .foregroundStyle(NPTheme.ink)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }

        case .table(_, let headers, let rows):
            ScrollView(.horizontal, showsIndicators: true) {
                VStack(alignment: .leading, spacing: 0) {
                    HStack(spacing: 0) {
                        ForEach(Array(headers.enumerated()), id: \.offset) { _, h in
                            Text(MarkdownBlocksParser.inlineAttributed(h))
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(NPTheme.ink)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .frame(minWidth: 90, alignment: .leading)
                        }
                    }
                    .background(NPTheme.codeBg)

                    ForEach(Array(rows.enumerated()), id: \.offset) { rIdx, row in
                        Divider().overlay(NPTheme.line)
                        HStack(spacing: 0) {
                            ForEach(0..<max(headers.count, row.count), id: \.self) { cIdx in
                                let val = cIdx < row.count ? row[cIdx] : ""
                                Text(MarkdownBlocksParser.inlineAttributed(val))
                                    .font(.system(size: 12))
                                    .foregroundStyle(NPTheme.ink)
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 5)
                                    .frame(minWidth: 90, alignment: .leading)
                            }
                        }
                        .background(rIdx.isMultiple(of: 2) ? Color.clear : NPTheme.codeBg.opacity(0.4))
                    }
                }
                .clipShape(RoundedRectangle(cornerRadius: 7))
                .overlay(
                    RoundedRectangle(cornerRadius: 7)
                        .strokeBorder(NPTheme.line, lineWidth: 1)
                )
            }

        case .divider:
            Divider()
                .overlay(NPTheme.line)
                .padding(.vertical, 4)
        }
    }

    private func headingFont(_ level: Int) -> Font {
        switch level {
        case 1: return .system(size: 17, weight: .semibold)
        case 2: return .system(size: 15, weight: .semibold)
        default: return .system(size: 14, weight: .semibold)
        }
    }
}
