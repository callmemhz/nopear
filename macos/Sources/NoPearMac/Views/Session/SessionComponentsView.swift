import AppKit
import SwiftUI
import UniformTypeIdentifiers
import WebKit
import NoPearCoreMac

// MARK: - E2EE Decrypted Blob Image View

struct BlobImageView: View {
    @EnvironmentObject private var store: AppStore
    let workerId: String
    let blobHash: String
    let mediaType: String
    var maxHeight: CGFloat = 260

    @State private var showFullSheet = false

    private var cacheKey: String { "\(workerId)/\(blobHash)" }

    var body: some View {
        Group {
            if let data = store.blobDataCache[cacheKey], let nsImage = NSImage(data: data) {
                Button {
                    showFullSheet = true
                } label: {
                    Image(nsImage: nsImage)
                        .resizable()
                        .scaledToFit()
                        .frame(maxHeight: maxHeight)
                        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .strokeBorder(NPTheme.line, lineWidth: 1)
                        )
                }
                .buttonStyle(.plain)
                .sheet(isPresented: $showFullSheet) {
                    ImageLightboxSheet(nsImage: nsImage, data: data, defaultName: "\(blobHash.prefix(12)).webp")
                }
            } else {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("加载图片…")
                        .font(.system(size: 12))
                        .foregroundStyle(NPTheme.subtle)
                }
                .frame(height: 56)
                .padding(.horizontal, 14)
                .background(NPTheme.codeBg)
                .clipShape(RoundedRectangle(cornerRadius: 8))
            }
        }
        .onAppear {
            store.loadBlobIfNeeded(workerId: workerId, hash: blobHash)
        }
    }
}

private struct ImageLightboxSheet: View {
    @Environment(\.dismiss) private var dismiss
    let nsImage: NSImage
    let data: Data
    let defaultName: String

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text(defaultName)
                    .font(.system(size: 13, weight: .medium))
                Spacer()
                Button("另存为…") {
                    saveDataToDisk(data: data, suggestedName: defaultName)
                }
                Button("关闭") { dismiss() }
                    .keyboardShortcut(.cancelAction)
            }
            .padding(12)
            .background(NPTheme.sideBg)

            Divider()

            ScrollView([.horizontal, .vertical]) {
                Image(nsImage: nsImage)
                    .resizable()
                    .scaledToFit()
                    .frame(maxWidth: 960, maxHeight: 680)
                    .padding(16)
            }
            .background(NPTheme.appBg)
        }
        .frame(minWidth: 640, minHeight: 480)
    }
}

@MainActor
func saveDataToDisk(data: Data, suggestedName: String) {
    let panel = NSSavePanel()
    panel.nameFieldStringValue = suggestedName
    panel.canCreateDirectories = true
    if panel.runModal() == .OK, let url = panel.url {
        try? data.write(to: url)
    }
}

// MARK: - Delivered File Card & Preview Sheet (with on-demand HTML sandbox preview)

struct DeliveredFileCardView: View {
    @EnvironmentObject private var store: AppStore
    let workerId: String
    let file: FileBlockModel

    @State private var showPreview = false
    @State private var saving = false

    var body: some View {
        HStack(spacing: 10) {
            ZStack {
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(NPTheme.accentSoft)
                    .frame(width: 34, height: 34)
                Image(systemName: iconForFile(file))
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(NPTheme.accent)
            }

            VStack(alignment: .leading, spacing: 2) {
                Text(file.title ?? file.name)
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(NPTheme.ink)
                    .lineLimit(1)
                HStack(spacing: 6) {
                    Text(file.name)
                        .font(.system(size: 11, design: .monospaced))
                        .foregroundStyle(NPTheme.subtle)
                        .lineLimit(1)
                    Text("·")
                        .foregroundStyle(NPTheme.faint)
                    Text(NPFormatters.formatBytes(file.size))
                        .font(.system(size: 11))
                        .foregroundStyle(NPTheme.faint)
                }
                if let note = file.note, !note.isEmpty {
                    Text(note)
                        .font(.system(size: 11.5))
                        .foregroundStyle(NPTheme.subtle)
                        .lineLimit(2)
                }
            }

            Spacer()

            Button("预览") {
                showPreview = true
            }
            .controlSize(.small)

            Button {
                Task {
                    saving = true
                    defer { saving = false }
                    if let res = try? await store.fetchBlob(workerId: workerId, hash: file.blob) {
                        saveDataToDisk(data: res.data, suggestedName: file.name)
                    }
                }
            } label: {
                Image(systemName: "arrow.down.to.line")
            }
            .controlSize(.small)
            .disabled(saving)
            .help("保存到本地")
        }
        .padding(10)
        .background(NPTheme.elevBg)
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(NPTheme.line, lineWidth: 1)
        )
        .sheet(isPresented: $showPreview) {
            DeliveredFilePreviewSheet(workerId: workerId, file: file)
        }
    }

    private func iconForFile(_ f: FileBlockModel) -> String {
        if f.mediaType.hasPrefix("image/") { return "photo" }
        if f.mediaType.contains("html") || f.name.lowercased().hasSuffix(".html") { return "safari" }
        if f.mediaType.contains("pdf") { return "doc.richtext" }
        if f.mediaType.hasPrefix("video/") { return "film" }
        return "doc.text"
    }
}

private struct DeliveredFilePreviewSheet: View {
    @EnvironmentObject private var store: AppStore
    @Environment(\.dismiss) private var dismiss
    let workerId: String
    let file: FileBlockModel

    @State private var loadedData: Data?
    @State private var errorMsg: String?
    @State private var renderHtml = true

    private var isHtml: Bool {
        file.mediaType.contains("html") || file.name.lowercased().hasSuffix(".html")
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Text(file.title ?? file.name)
                    .font(.system(size: 13.5, weight: .semibold))
                Text(NPFormatters.formatBytes(file.size))
                    .font(.system(size: 11.5))
                    .foregroundStyle(NPTheme.subtle)
                Spacer()
                if isHtml {
                    Picker("", selection: $renderHtml) {
                        Text("交互预览").tag(true)
                        Text("源码").tag(false)
                    }
                    .pickerStyle(.segmented)
                    .frame(width: 140)
                }
                if let loadedData {
                    Button("另存为…") {
                        saveDataToDisk(data: loadedData, suggestedName: file.name)
                    }
                }
                Button("关闭") { dismiss() }
                    .keyboardShortcut(.cancelAction)
            }
            .padding(12)
            .background(NPTheme.sideBg)

            Divider()

            Group {
                if let errorMsg {
                    VStack(spacing: 8) {
                        Image(systemName: "exclamationmark.triangle")
                            .font(.system(size: 24))
                            .foregroundStyle(.red)
                        Text(errorMsg)
                            .font(.system(size: 13))
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if let data = loadedData {
                    if let img = NSImage(data: data), file.mediaType.hasPrefix("image/") {
                        ScrollView([.horizontal, .vertical]) {
                            Image(nsImage: img)
                                .resizable()
                                .scaledToFit()
                                .padding(16)
                        }
                    } else if isHtml && renderHtml, let html = String(data: data, encoding: .utf8) {
                        SandboxedHTMLPreview(html: html)
                    } else if let text = String(data: data, encoding: .utf8) {
                        ScrollView {
                            Text(text)
                                .font(.system(size: 12.5, design: .monospaced))
                                .textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(14)
                        }
                    } else {
                        VStack(spacing: 10) {
                            Text("二进制文件（\(file.mediaType)）")
                                .foregroundStyle(NPTheme.subtle)
                            Button("保存到本地打开") {
                                saveDataToDisk(data: data, suggestedName: file.name)
                            }
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                    }
                } else {
                    ProgressView("正在解密并加载文件…")
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .background(NPTheme.appBg)
        }
        .frame(minWidth: 720, minHeight: 520)
        .task {
            do {
                let res = try await store.fetchBlob(workerId: workerId, hash: file.blob)
                loadedData = res.data
            } catch {
                errorMsg = error.localizedDescription
            }
        }
    }
}

/// Mounted ONLY inside the modal preview sheet when viewing an agent-delivered `.html` file; zero WebView in main app.
private struct SandboxedHTMLPreview: NSViewRepresentable {
    let html: String

    func makeNSView(context: Context) -> WKWebView {
        let cfg = WKWebViewConfiguration()
        let web = WKWebView(frame: .zero, configuration: cfg)
        web.loadHTMLString(html, baseURL: nil)
        return web
    }

    func updateNSView(_ nsView: WKWebView, context: Context) {}
}

// MARK: - Collapsible Thinking & Tool Group Cards

struct ThinkingCardView: View {
    let text: String
    let streaming: Bool
    @State private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button {
                withAnimation(.easeInOut(duration: 0.15)) { expanded.toggle() }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: expanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(NPTheme.faint)
                    if streaming {
                        ProgressView().controlSize(.mini)
                    } else {
                        Image(systemName: "sparkles")
                            .font(.system(size: 11))
                            .foregroundStyle(NPTheme.subtle)
                    }
                    Text(streaming ? "思考中…" : "思考过程")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(NPTheme.subtle)
                    if !expanded {
                        Text(text.replacingOccurrences(of: "\n", with: " "))
                            .font(.system(size: 11.5))
                            .foregroundStyle(NPTheme.faint)
                            .lineLimit(1)
                    }
                    Spacer()
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if expanded && !text.isEmpty {
                Text(text)
                    .font(.system(size: 12.5))
                    .foregroundStyle(NPTheme.subtle)
                    .textSelection(.enabled)
                    .padding(.leading, 16)
                    .padding(.vertical, 2)
            }
        }
        .padding(.vertical, 3)
    }
}

struct ToolGroupCardView: View {
    let workerId: String
    let summary: ToolSummaryModel
    let entries: [GroupEntryModel]

    @State private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(.easeInOut(duration: 0.15)) { expanded.toggle() }
            } label: {
                HStack(spacing: 7) {
                    Image(systemName: expanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(NPTheme.faint)

                    if summary.running {
                        ProgressView().controlSize(.mini)
                    } else if summary.failed > 0 {
                        Image(systemName: "xmark.circle.fill")
                            .font(.system(size: 12))
                            .foregroundStyle(.red)
                    } else {
                        Image(systemName: "checkmark.circle.fill")
                            .font(.system(size: 12))
                            .foregroundStyle(.green.opacity(0.85))
                    }

                    Text(summary.text.isEmpty ? "调用了 \(entries.count) 个步骤" : summary.text)
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(summary.failed > 0 ? Color.red : NPTheme.subtle)
                        .lineLimit(1)

                    Spacer()

                    Text("\(summary.count)")
                        .font(.system(size: 11, design: .monospaced))
                        .foregroundStyle(NPTheme.faint)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if expanded {
                Divider().overlay(NPTheme.line)
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(entries) { entry in
                        if entry.kind == "thinking" {
                            ThinkingCardView(text: entry.text ?? "", streaming: entry.streaming)
                                .padding(.horizontal, 8)
                        } else {
                            SingleToolCallRow(workerId: workerId, entry: entry)
                        }
                    }
                }
                .padding(8)
            }
        }
        .background(NPTheme.sideBg.opacity(0.7))
        .clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .strokeBorder(NPTheme.line, lineWidth: 1)
        )
    }
}

private struct SingleToolCallRow: View {
    let workerId: String
    let entry: GroupEntryModel
    @State private var showDetail = false

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Button {
                showDetail.toggle()
            } label: {
                HStack(spacing: 6) {
                    statusIcon
                    Text(entry.name ?? "tool")
                        .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                        .foregroundStyle(NPTheme.ink)
                    if let summary = entry.inputSummary, !summary.isEmpty {
                        Text(summary)
                            .font(.system(size: 11.5, design: .monospaced))
                            .foregroundStyle(NPTheme.subtle)
                            .lineLimit(1)
                    }
                    Spacer()
                    Image(systemName: showDetail ? "chevron.up" : "chevron.down")
                        .font(.system(size: 9))
                        .foregroundStyle(NPTheme.faint)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if let progress = entry.progress, !progress.isEmpty, entry.state == "running" {
                Text(progress.suffix(240))
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(NPTheme.subtle)
                    .lineLimit(3)
                    .padding(6)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(NPTheme.codeBg)
                    .clipShape(RoundedRectangle(cornerRadius: 6))
            }

            if showDetail {
                VStack(alignment: .leading, spacing: 6) {
                    if let inputJson = entry.inputJson, !inputJson.isEmpty {
                        Text("参数")
                            .font(.system(size: 10.5, weight: .semibold))
                            .foregroundStyle(NPTheme.faint)
                        ScrollView(.horizontal) {
                            Text(inputJson)
                                .font(.system(size: 11.5, design: .monospaced))
                                .textSelection(.enabled)
                        }
                        .frame(maxHeight: 140)
                        .padding(7)
                        .background(NPTheme.codeBg)
                        .clipShape(RoundedRectangle(cornerRadius: 6))
                    }

                    if let out = entry.resultText, !out.isEmpty {
                        Text(entry.isError == true ? "错误输出" : "输出")
                            .font(.system(size: 10.5, weight: .semibold))
                            .foregroundStyle(entry.isError == true ? .red : NPTheme.faint)
                        ScrollView {
                            Text(out.prefix(12_000))
                                .font(.system(size: 11.5, design: .monospaced))
                                .foregroundStyle(entry.isError == true ? Color.red : NPTheme.ink)
                                .textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .frame(maxHeight: 200)
                        .padding(7)
                        .background(NPTheme.codeBg)
                        .clipShape(RoundedRectangle(cornerRadius: 6))
                    }

                    if let imgs = entry.images, !imgs.isEmpty {
                        ForEach(imgs, id: \.blob) { img in
                            BlobImageView(workerId: workerId, blobHash: img.blob, mediaType: img.mediaType, maxHeight: 180)
                        }
                    }
                }
                .padding(.leading, 16)
                .padding(.top, 2)
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 5)
        .background(NPTheme.elevBg.opacity(0.75))
        .clipShape(RoundedRectangle(cornerRadius: 7))
    }

    @ViewBuilder
    private var statusIcon: some View {
        switch entry.state {
        case "running":
            ProgressView().controlSize(.mini)
        case "error":
            Circle().fill(Color.red).frame(width: 7, height: 7)
        case "ok":
            Circle().fill(Color.green).frame(width: 7, height: 7)
        default:
            Circle().fill(NPTheme.faint).frame(width: 7, height: 7)
        }
    }
}

// MARK: - Interactive AskCard (Agent Prompt)

struct AskPromptCardView: View {
    @EnvironmentObject private var store: AppStore
    let workerId: String
    let sessionId: String
    let prompt: PromptModel

    @State private var selections: [String: Set<String>] = [:]
    @State private var note: String = ""
    @State private var submitting = false

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Label("需要你的确认", systemImage: "questionmark.bubble.fill")
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(NPTheme.accent)
                Spacer()
            }

            ForEach(Array(prompt.questions.enumerated()), id: \.offset) { idx, q in
                let key = q.header.isEmpty ? "q\(idx)" : q.header
                VStack(alignment: .leading, spacing: 6) {
                    if !q.header.isEmpty {
                        Text(q.header)
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(NPTheme.subtle)
                    }
                    Text(q.question)
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(NPTheme.ink)

                    VStack(alignment: .leading, spacing: 5) {
                        ForEach(q.options, id: \.label) { opt in
                            let selected = selections[key]?.contains(opt.label) ?? false
                            Button {
                                toggleOption(key: key, label: opt.label, multi: q.multiSelect)
                            } label: {
                                HStack(alignment: .top, spacing: 8) {
                                    Image(systemName: q.multiSelect
                                          ? (selected ? "checkmark.square.fill" : "square")
                                          : (selected ? "largecircle.fill.circle" : "circle"))
                                        .foregroundStyle(selected ? NPTheme.accent : NPTheme.subtle)
                                        .font(.system(size: 13))
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(opt.label)
                                            .font(.system(size: 12.5, weight: .medium))
                                            .foregroundStyle(NPTheme.ink)
                                        if let desc = opt.description, !desc.isEmpty {
                                            Text(desc)
                                                .font(.system(size: 11.5))
                                                .foregroundStyle(NPTheme.subtle)
                                        }
                                    }
                                    Spacer()
                                }
                                .padding(7)
                                .background(selected ? NPTheme.accentSoft : NPTheme.sideBg)
                                .clipShape(RoundedRectangle(cornerRadius: 7))
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }

            HStack(spacing: 8) {
                TextField("补充说明（可选）", text: $note)
                    .textFieldStyle(.roundedBorder)
                    .controlSize(.small)
                Button("提交回答") {
                    Task { await submit() }
                }
                .buttonStyle(.borderedProminent)
                .tint(NPTheme.accent)
                .controlSize(.small)
                .disabled(submitting)
            }
        }
        .padding(12)
        .background(NPTheme.elevBg)
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(NPTheme.accent.opacity(0.45), lineWidth: 1.25)
        )
    }

    private func toggleOption(key: String, label: String, multi: Bool) {
        var cur = selections[key] ?? []
        if multi {
            if cur.contains(label) { cur.remove(label) } else { cur.insert(label) }
        } else {
            cur = [label]
        }
        selections[key] = cur
    }

    private func submit() async {
        submitting = true
        defer { submitting = false }
        var answers: [String: String] = [:]
        for (idx, q) in prompt.questions.enumerated() {
            let key = q.header.isEmpty ? "q\(idx)" : q.header
            let picked = Array(selections[key] ?? [])
            if !picked.isEmpty {
                answers[q.question] = picked.joined(separator: ", ")
            } else if let first = q.options.first {
                answers[q.question] = first.label
            }
        }
        do {
            try await store.runtime.invokeVoid("answerPrompt", args: [
                "workerId": workerId,
                "sessionId": sessionId,
                "promptId": prompt.id,
                "answers": answers,
                "note": note
            ])
        } catch {
            store.reportError(error)
        }
    }
}

// MARK: - /btw Panel & Queued Messages Bar

struct BtwPanelView: View {
    @EnvironmentObject private var store: AppStore
    let workerId: String
    let sessionId: String
    let items: [BtwAnswerModel]

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(items) { item in
                VStack(alignment: .leading, spacing: 4) {
                    HStack {
                        Text("/btw · \(item.question)")
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(NPTheme.subtle)
                            .lineLimit(1)
                        Spacer()
                        if item.status == "running" {
                            ProgressView().controlSize(.mini)
                        }
                        Button {
                            Task {
                                try? await store.runtime.invokeVoid("dismissBtw", args: [
                                    "workerId": workerId,
                                    "sessionId": sessionId,
                                    "id": item.id
                                ])
                            }
                        } label: {
                            Image(systemName: "xmark")
                                .font(.system(size: 10))
                        }
                        .buttonStyle(.plain)
                    }
                    if let err = item.error, !err.isEmpty {
                        Text(err).font(.system(size: 12)).foregroundStyle(.red)
                    } else if !item.text.isEmpty {
                        Text(item.text)
                            .font(.system(size: 12.5))
                            .foregroundStyle(NPTheme.ink)
                            .textSelection(.enabled)
                    }
                }
                .padding(10)
                .background(NPTheme.sideBg)
                .clipShape(RoundedRectangle(cornerRadius: 8))
                .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(NPTheme.line, lineWidth: 1))
            }
        }
    }
}

struct QueueBarView: View {
    @EnvironmentObject private var store: AppStore
    let workerId: String
    let sessionId: String
    let queue: [QueueItemModel]

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            ForEach(queue) { item in
                HStack(spacing: 8) {
                    Text(item.delivery == "steer" ? "插话" : "排队")
                        .font(.system(size: 10.5, weight: .semibold))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(item.delivery == "steer" ? NPTheme.accentSoft : NPTheme.activeBg)
                        .foregroundStyle(item.delivery == "steer" ? NPTheme.accent : NPTheme.subtle)
                        .clipShape(RoundedRectangle(cornerRadius: 4))

                    Text(item.text)
                        .font(.system(size: 12))
                        .foregroundStyle(NPTheme.ink)
                        .lineLimit(1)

                    Spacer()

                    Button(item.delivery == "steer" ? "改为排队" : "立即插话") {
                        let next = item.delivery == "steer" ? "followUp" : "steer"
                        Task {
                            try? await store.runtime.invokeVoid("updateQueued", args: [
                                "workerId": workerId,
                                "sessionId": sessionId,
                                "id": item.id,
                                "patch": ["delivery": next]
                            ])
                        }
                    }
                    .buttonStyle(.plain)
                    .font(.system(size: 11))
                    .foregroundStyle(NPTheme.accent)

                    Button {
                        Task {
                            try? await store.runtime.invokeVoid("removeQueued", args: [
                                "workerId": workerId,
                                "sessionId": sessionId,
                                "id": item.id
                            ])
                        }
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .foregroundStyle(NPTheme.faint)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(NPTheme.sideBg)
                .clipShape(RoundedRectangle(cornerRadius: 7))
            }
        }
    }
}

// MARK: - Remote Files Browser & Background Tasks Inspector Popovers

struct RemoteFilesInspectorView: View {
    @EnvironmentObject private var store: AppStore
    let workerId: String
    let sessionId: String

    @State private var currentPath: String = ""
    @State private var entries: [FileEntryModel] = []
    @State private var loading = false
    @State private var errorMsg: String?
    @State private var previewFile: ReadFileResult?

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                Button {
                    let parent = (currentPath as NSString).deletingLastPathComponent
                    if !parent.isEmpty && parent != currentPath {
                        Task { await loadDir(path: parent) }
                    }
                } label: {
                    Image(systemName: "chevron.left")
                }
                .buttonStyle(.borderless)
                .disabled(currentPath.isEmpty || currentPath == "/")

                Text(currentPath.isEmpty ? "工作目录" : currentPath)
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(NPTheme.subtle)
                    .lineLimit(1)
                    .truncationMode(.head)

                Spacer()

                Button {
                    Task { await loadDir(path: currentPath.isEmpty ? nil : currentPath) }
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .buttonStyle(.borderless)
            }
            .padding(10)
            .background(NPTheme.sideBg)

            Divider()

            if loading {
                ProgressView()
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let errorMsg {
                Text(errorMsg)
                    .font(.system(size: 12))
                    .foregroundStyle(.red)
                    .padding()
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                List(entries) { entry in
                    Button {
                        let full = currentPath.isEmpty ? entry.name : (currentPath as NSString).appendingPathComponent(entry.name)
                        if entry.isDirectory {
                            Task { await loadDir(path: full) }
                        } else {
                            Task { await openFile(path: full) }
                        }
                    } label: {
                        HStack(spacing: 8) {
                            Image(systemName: entry.isDirectory ? "folder.fill" : "doc.text")
                                .foregroundStyle(entry.isDirectory ? NPTheme.accent : NPTheme.subtle)
                                .font(.system(size: 12))
                            Text(entry.name)
                                .font(.system(size: 12.5))
                                .lineLimit(1)
                            Spacer()
                            if !entry.isDirectory {
                                Text(NPFormatters.formatBytes(entry.size))
                                    .font(.system(size: 10.5))
                                    .foregroundStyle(NPTheme.faint)
                            }
                        }
                    }
                    .buttonStyle(.plain)
                }
                .listStyle(.plain)
            }
        }
        .frame(width: 340, height: 380)
        .task { await loadDir(path: nil) }
        .sheet(item: Binding(
            get: { previewFile.map { PreviewBox(file: $0) } },
            set: { if $0 == nil { previewFile = nil } }
        )) { box in
            RemoteFileContentSheet(file: box.file)
        }
    }

    private struct PreviewBox: Identifiable {
        let file: ReadFileResult
        var id: String { file.name }
    }

    private func loadDir(path: String?) async {
        loading = true
        errorMsg = nil
        defer { loading = false }
        do {
            var args: [String: Any] = ["workerId": workerId, "sessionId": sessionId]
            if let path { args["path"] = path }
            let listing: FileListingModel = try await store.runtime.invoke("listFiles", args: args)
            currentPath = listing.path
            entries = listing.entries.sorted {
                if $0.isDirectory != $1.isDirectory { return $0.isDirectory }
                return $0.name.localizedStandardCompare($1.name) == .orderedAscending
            }
        } catch {
            errorMsg = error.localizedDescription
        }
    }

    private func openFile(path: String) async {
        do {
            let res: ReadFileResult = try await store.runtime.invoke("readFile", args: [
                "workerId": workerId,
                "sessionId": sessionId,
                "path": path
            ])
            previewFile = res
        } catch {
            store.reportError(error)
        }
    }
}

private struct RemoteFileContentSheet: View {
    @Environment(\.dismiss) private var dismiss
    let file: ReadFileResult

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text(file.name).font(.system(size: 13.5, weight: .semibold))
                Text(NPFormatters.formatBytes(file.size)).font(.system(size: 11.5)).foregroundStyle(NPTheme.subtle)
                Spacer()
                if let data = Data(base64Encoded: file.base64) {
                    Button("另存为…") { saveDataToDisk(data: data, suggestedName: file.name) }
                }
                Button("关闭") { dismiss() }.keyboardShortcut(.cancelAction)
            }
            .padding(12)
            .background(NPTheme.sideBg)

            Divider()

            if let text = file.text {
                ScrollView {
                    Text(text)
                        .font(.system(size: 12.5, design: .monospaced))
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(14)
                }
            } else if let data = Data(base64Encoded: file.base64), let img = NSImage(data: data) {
                ScrollView {
                    Image(nsImage: img).resizable().scaledToFit().padding(16)
                }
            } else {
                Text("二进制文件（\(file.mediaType)）")
                    .foregroundStyle(NPTheme.subtle)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .frame(minWidth: 680, minHeight: 480)
    }
}

struct TasksInspectorView: View {
    @EnvironmentObject private var store: AppStore
    let workerId: String
    let sessionId: String
    let tasks: [BackgroundTaskModel]

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text("后台任务 (\(tasks.count))")
                    .font(.system(size: 12.5, weight: .semibold))
                Spacer()
            }
            .padding(10)
            .background(NPTheme.sideBg)

            Divider()

            if tasks.isEmpty {
                Text("当前没有后台子任务")
                    .font(.system(size: 12))
                    .foregroundStyle(NPTheme.subtle)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 8) {
                        ForEach(tasks) { t in
                            VStack(alignment: .leading, spacing: 4) {
                                HStack {
                                    StatusDotView(activity: t.isActive ? "running" : (t.state == "failed" ? "error" : "idle"))
                                    Text("\(t.agent) · \(t.state)")
                                        .font(.system(size: 11.5, weight: .semibold))
                                    Spacer()
                                    if t.isActive {
                                        Button("停止") {
                                            Task {
                                                try? await store.runtime.invokeVoid("stopTask", args: [
                                                    "workerId": workerId,
                                                    "sessionId": sessionId,
                                                    "taskId": t.id
                                                ])
                                            }
                                        }
                                        .controlSize(.mini)
                                    }
                                }
                                Text(t.goal)
                                    .font(.system(size: 12))
                                    .foregroundStyle(NPTheme.ink)
                                    .lineLimit(2)
                                if let tool = t.activity?.tool {
                                    Text("\(tool) \(t.activity?.toolArgs ?? "")")
                                        .font(.system(size: 11, design: .monospaced))
                                        .foregroundStyle(NPTheme.subtle)
                                        .lineLimit(1)
                                }
                                if let err = t.error {
                                    Text(err).font(.system(size: 11)).foregroundStyle(.red)
                                }
                            }
                            .padding(8)
                            .background(NPTheme.elevBg)
                            .clipShape(RoundedRectangle(cornerRadius: 8))
                            .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(NPTheme.line, lineWidth: 1))
                        }
                    }
                    .padding(10)
                }
            }
        }
        .frame(width: 320, height: 320)
    }
}
