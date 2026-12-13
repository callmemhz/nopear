import SwiftUI
import NoPearCoreMac

struct ProjectsView: View {
    @EnvironmentObject private var store: AppStore

    @State private var newName: String = ""
    @State private var newDesc: String = ""
    @State private var selectedProject: ProjectModel?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                HStack {
                    if !store.sidebarVisible {
                        Color.clear.frame(width: 68, height: 1)
                        Button { store.sidebarVisible = true } label: { Image(systemName: "sidebar.left") }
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

                    Text("项目")
                        .font(.system(size: 18, weight: .bold))
                    Spacer()
                }

                // Create Project
                HStack(spacing: 8) {
                    TextField("新项目名称（如 nopear）", text: $newName)
                        .textFieldStyle(.roundedBorder)
                        .frame(maxWidth: 220)
                    TextField("项目简介（可选）", text: $newDesc)
                        .textFieldStyle(.roundedBorder)
                    Button("新建项目") {
                        Task { await createProject() }
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(NPTheme.accent)
                    .disabled(newName.trimmingCharacters(in: .whitespaces).isEmpty)
                }
                .padding(14)
                .background(NPTheme.elevBg)
                .clipShape(RoundedRectangle(cornerRadius: 11))
                .overlay(RoundedRectangle(cornerRadius: 11).strokeBorder(NPTheme.line, lineWidth: 1))

                ForEach(store.projects) { proj in
                    VStack(alignment: .leading, spacing: 8) {
                        HStack {
                            Text(proj.name)
                                .font(.system(size: 15, weight: .semibold))
                            if proj.archived == true {
                                Text("已归档")
                                    .font(.system(size: 10.5))
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(NPTheme.activeBg)
                                    .clipShape(Capsule())
                            }
                            Spacer()
                            Button("新建会话") {
                                store.presentNewSession(projectId: proj.id)
                            }
                            .controlSize(.small)
                            Button("配置路径与项目记忆") {
                                selectedProject = proj
                            }
                            .controlSize(.small)
                            Button(proj.archived == true ? "取消归档" : "归档") {
                                Task {
                                    try? await store.runtime.invokeVoid("updateProject", args: [
                                        "id": proj.id,
                                        "patch": ["archived": !(proj.archived ?? false)]
                                    ])
                                }
                            }
                            .controlSize(.small)
                            Button(role: .destructive) {
                                Task {
                                    try? await store.runtime.invokeVoid("deleteProject", args: ["id": proj.id])
                                }
                            } label: {
                                Image(systemName: "trash")
                            }
                            .controlSize(.small)
                        }

                        if !proj.description.isEmpty {
                            Text(proj.description)
                                .font(.system(size: 12.5))
                                .foregroundStyle(NPTheme.subtle)
                        }

                        if !proj.paths.isEmpty {
                            VStack(alignment: .leading, spacing: 3) {
                                ForEach(proj.paths.sorted(by: { $0.key < $1.key }), id: \.key) { wid, path in
                                    Text("\(store.machineName(for: wid)) → \(path)")
                                        .font(.system(size: 11.5, design: .monospaced))
                                        .foregroundStyle(NPTheme.subtle)
                                }
                            }
                        }
                    }
                    .padding(14)
                    .background(NPTheme.elevBg)
                    .clipShape(RoundedRectangle(cornerRadius: 11))
                    .overlay(RoundedRectangle(cornerRadius: 11).strokeBorder(NPTheme.line, lineWidth: 1))
                }
            }
            .padding(24)
            .frame(maxWidth: 880, alignment: .leading)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(NPTheme.appBg)
        .sheet(item: $selectedProject) { proj in
            ProjectDetailSheet(project: proj)
        }
    }

    private func createProject() async {
        let name = newName.trimmingCharacters(in: .whitespaces)
        guard !name.isEmpty else { return }
        do {
            _ = try await store.runtime.invoke("createProject", args: [
                "name": name,
                "description": newDesc
            ]) as ProjectModel
            newName = ""
            newDesc = ""
        } catch {
            store.reportError(error)
        }
    }
}

private struct ProjectDetailSheet: View {
    @EnvironmentObject private var store: AppStore
    @Environment(\.dismiss) private var dismiss
    let project: ProjectModel

    @State private var paths: [String: String] = [:]
    @State private var memoryContent: String = ""
    @State private var saving = false

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("项目配置 · \(project.name)")
                .font(.system(size: 15, weight: .bold))

            Text("各台机器上的项目绝对路径")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(NPTheme.subtle)

            ForEach(store.machines) { m in
                HStack {
                    Text(m.displayName)
                        .font(.system(size: 12.5))
                        .frame(width: 140, alignment: .leading)
                    TextField("/Users/.../src/\(project.name)", text: Binding(
                        get: { paths[m.workerId] ?? "" },
                        set: { paths[m.workerId] = $0 }
                    ))
                    .textFieldStyle(.roundedBorder)
                    .font(.system(size: 12, design: .monospaced))
                }
            }

            Divider()

            Text("项目级共享记忆（自动注入所有带此项目标签的会话）")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(NPTheme.subtle)

            TextEditor(text: $memoryContent)
                .font(.system(size: 12.5, design: .monospaced))
                .frame(minHeight: 180)
                .padding(4)
                .background(NPTheme.elevBg)
                .clipShape(RoundedRectangle(cornerRadius: 8))
                .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(NPTheme.line, lineWidth: 1))

            HStack {
                Button("取消") { dismiss() }.keyboardShortcut(.cancelAction)
                Spacer()
                Button("保存配置") {
                    Task {
                        saving = true
                        defer { saving = false }
                        let cleaned = paths.filter { !$0.value.trimmingCharacters(in: .whitespaces).isEmpty }
                        do {
                            try await store.runtime.invokeVoid("updateProject", args: [
                                "id": project.id,
                                "patch": ["paths": cleaned]
                            ])
                            try await store.runtime.invokeVoid("saveMemory", args: [
                                "scope": "project",
                                "projectId": project.id,
                                "content": memoryContent
                            ])
                            dismiss()
                        } catch {
                            store.reportError(error)
                        }
                    }
                }
                .buttonStyle(.borderedProminent)
                .tint(NPTheme.accent)
                .disabled(saving)
            }
        }
        .padding(20)
        .frame(width: 600)
        .task {
            paths = project.paths
            if let doc: MemoryDocModel = try? await store.runtime.invoke("loadMemory", args: [
                "scope": "project",
                "projectId": project.id
            ]) {
                memoryContent = doc.content
            }
        }
    }
}

struct GlobalMemoryView: View {
    @EnvironmentObject private var store: AppStore

    @State private var content: String = ""
    @State private var updatedAt: String = ""
    @State private var loading = true
    @State private var saving = false
    @State private var savedToast = false

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                if !store.sidebarVisible {
                    Color.clear.frame(width: 68, height: 1)
                    Button { store.sidebarVisible = true } label: { Image(systemName: "sidebar.left") }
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

                VStack(alignment: .leading, spacing: 2) {
                    Text("全局共享记忆")
                        .font(.system(size: 18, weight: .bold))
                    Text("这里的偏好与规范会自动同步注入到你所有机器的编码会话中，Agent 也可调用 memory_update 更新它。")
                        .font(.system(size: 12))
                        .foregroundStyle(NPTheme.subtle)
                }
                Spacer()
                if savedToast {
                    Text("已保存")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(.green)
                }
                Button("保存全局记忆") {
                    Task { await save() }
                }
                .buttonStyle(.borderedProminent)
                .tint(NPTheme.accent)
                .disabled(loading || saving)
            }

            if loading {
                ProgressView("加载共享记忆…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                TextEditor(text: $content)
                    .font(.system(size: 13, design: .monospaced))
                    .padding(8)
                    .background(NPTheme.elevBg)
                    .clipShape(RoundedRectangle(cornerRadius: 10))
                    .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(NPTheme.line, lineWidth: 1))
            }

            HStack {
                Text("\(content.utf8.count) / 65536 字节")
                    .font(.system(size: 11.5, design: .monospaced))
                    .foregroundStyle(NPTheme.faint)
                Spacer()
                if !updatedAt.isEmpty {
                    Text("上次更新：\(NPFormatters.relativeTime(updatedAt))")
                        .font(.system(size: 11.5))
                        .foregroundStyle(NPTheme.faint)
                }
            }
        }
        .padding(24)
        .background(NPTheme.appBg)
        .task {
            defer { loading = false }
            if let doc: MemoryDocModel = try? await store.runtime.invoke("loadMemory", args: [
                "scope": "global"
            ]) {
                content = doc.content
                updatedAt = doc.updatedAt
            }
        }
    }

    private func save() async {
        saving = true
        defer { saving = false }
        do {
            let doc: MemoryDocModel = try await store.runtime.invoke("saveMemory", args: [
                "scope": "global",
                "content": content
            ])
            updatedAt = doc.updatedAt
            savedToast = true
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.8) { savedToast = false }
        } catch {
            store.reportError(error)
        }
    }
}
