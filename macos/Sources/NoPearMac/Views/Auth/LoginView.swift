import SwiftUI
import NoPearCoreMac

struct LoginView: View {
    @EnvironmentObject private var store: AppStore

    @State private var urlInput: String = ""
    @State private var config: SaasConfigModel?
    @State private var configError: String?
    @State private var loadingConfig = false
    @State private var email: String = ""
    @State private var busyAction: String?
    @State private var loginError: String?
    @State private var showManualToken = false
    @State private var manualCallbackOrToken = ""

    var body: some View {
        ZStack {
            NPTheme.appBg.ignoresSafeArea()

            VStack(spacing: 20) {
                // Header
                HStack(spacing: 12) {
                    ZStack {
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .fill(NPTheme.accent)
                            .frame(width: 44, height: 44)
                        Image(systemName: "rectangle.split.2x2.fill")
                            .font(.system(size: 20, weight: .semibold))
                            .foregroundStyle(.white)
                    }
                    VStack(alignment: .leading, spacing: 2) {
                        Text("NoPear for Mac")
                            .font(.system(size: 20, weight: .bold))
                            .foregroundStyle(NPTheme.ink)
                        Text("原生多分屏控制端 · 同屏指挥你的每一台机器")
                            .font(.system(size: 12.5))
                            .foregroundStyle(NPTheme.subtle)
                    }
                    Spacer()
                }

                // Card
                VStack(alignment: .leading, spacing: 14) {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("SaaS 服务器地址")
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(NPTheme.subtle)
                        HStack(spacing: 8) {
                            TextField("https://nopear.example.com 或 http://localhost:8790", text: $urlInput)
                                .textFieldStyle(.roundedBorder)
                                .onSubmit { Task { await probeServer(save: true) } }
                            Button {
                                Task { await probeServer(save: true) }
                            } label: {
                                if loadingConfig {
                                    ProgressView().controlSize(.small)
                                } else {
                                    Text("连接")
                                }
                            }
                            .disabled(loadingConfig || urlInput.trimmingCharacters(in: .whitespaces).isEmpty)
                        }
                    }

                    if let configError {
                        Label("无法连接服务器：\(configError)", systemImage: "exclamationmark.triangle.fill")
                            .font(.system(size: 12))
                            .foregroundStyle(.red)
                    } else if let config {
                        HStack(spacing: 6) {
                            Circle().fill(Color.green).frame(width: 7, height: 7)
                            Text("已连接 \(config.publicUrl)")
                                .font(.system(size: 11.5))
                                .foregroundStyle(NPTheme.subtle)
                        }
                    }

                    Divider().overlay(NPTheme.line)

                    if config?.googleEnabled != false {
                        Button {
                            Task { await loginWithGoogle() }
                        } label: {
                            HStack {
                                Spacer()
                                if busyAction == "google" {
                                    ProgressView().controlSize(.small)
                                }
                                Image(systemName: "globe")
                                Text("使用 Google 账号登录")
                                    .fontWeight(.medium)
                                Spacer()
                            }
                            .padding(.vertical, 6)
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(NPTheme.accent)
                        .disabled(busyAction != nil)
                    }

                    if config?.devLogin == true {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("开发模式登录 (SAAS_DEV_LOGIN=1)")
                                .font(.system(size: 11.5, weight: .medium))
                                .foregroundStyle(NPTheme.subtle)
                            HStack(spacing: 8) {
                                TextField("you@example.com", text: $email)
                                    .textFieldStyle(.roundedBorder)
                                    .onSubmit { Task { await loginWithDev() } }
                                Button("登录") {
                                    Task { await loginWithDev() }
                                }
                                .buttonStyle(.bordered)
                                .disabled(busyAction != nil || email.trimmingCharacters(in: .whitespaces).isEmpty)
                            }
                        }
                    }

                    DisclosureGroup(isExpanded: $showManualToken) {
                        VStack(alignment: .leading, spacing: 6) {
                            Text("如果浏览器未自动唤起 nopear:// 回调，可粘贴回调 URL 或 Bearer Token：")
                                .font(.system(size: 11))
                                .foregroundStyle(NPTheme.faint)
                            HStack(spacing: 8) {
                                TextField("nopear://auth#token=... 或直接粘贴 token", text: $manualCallbackOrToken)
                                    .textFieldStyle(.roundedBorder)
                                Button("完成登录") {
                                    Task { await completeManualToken() }
                                }
                                .disabled(manualCallbackOrToken.trimmingCharacters(in: .whitespaces).isEmpty || busyAction != nil)
                            }
                        }
                        .padding(.top, 6)
                    } label: {
                        Text("手动填入登录回调 / Token")
                            .font(.system(size: 11.5))
                            .foregroundStyle(NPTheme.subtle)
                    }

                    if let err = loginError ?? store.auth.error ?? store.localBannerError {
                        Text(err)
                            .font(.system(size: 12))
                            .foregroundStyle(.red)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .padding(20)
                .background(NPTheme.elevBg)
                .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .strokeBorder(NPTheme.line, lineWidth: 1)
                )
                .shadow(color: .black.opacity(0.05), radius: 12, y: 4)
            }
            .frame(width: 430)
            .padding(28)
        }
        .onAppear {
            urlInput = store.auth.saasUrl
            Task { await probeServer(save: false) }
        }
        .onChange(of: store.auth.saasUrl) { _, next in
            if urlInput.isEmpty { urlInput = next }
        }
    }

    private func normalizedUrl() -> String {
        var u = urlInput.trimmingCharacters(in: .whitespacesAndNewlines)
        while u.hasSuffix("/") { u.removeLast() }
        return u
    }

    private func probeServer(save: Bool) async {
        let u = normalizedUrl()
        guard u.hasPrefix("http://") || u.hasPrefix("https://") else {
            configError = "请输入以 http:// 或 https:// 开头的地址"
            return
        }
        loadingConfig = true
        configError = nil
        loginError = nil
        defer { loadingConfig = false }
        do {
            if save && u != store.auth.saasUrl {
                try await store.setSaasUrl(u)
            }
            config = try await store.fetchSaasConfig(url: u)
        } catch {
            config = nil
            configError = error.localizedDescription
        }
    }

    private func loginWithGoogle() async {
        busyAction = "google"
        loginError = nil
        defer { busyAction = nil }
        do {
            let u = normalizedUrl()
            if u != store.auth.saasUrl {
                try await store.setSaasUrl(u)
            }
            try await store.startGoogleLogin(url: u)
        } catch {
            loginError = error.localizedDescription
        }
    }

    private func loginWithDev() async {
        busyAction = "dev"
        loginError = nil
        defer { busyAction = nil }
        do {
            let u = normalizedUrl()
            if u != store.auth.saasUrl {
                try await store.setSaasUrl(u)
            }
            try await store.loginDev(email: email.trimmingCharacters(in: .whitespacesAndNewlines))
        } catch {
            loginError = error.localizedDescription
        }
    }

    private func completeManualToken() async {
        busyAction = "manual"
        loginError = nil
        defer { busyAction = nil }
        let raw = manualCallbackOrToken.trimmingCharacters(in: .whitespacesAndNewlines)
        let tok = AppStore.extractToken(from: raw) ?? raw
        do {
            let u = normalizedUrl()
            if !u.isEmpty && u != store.auth.saasUrl {
                try await store.setSaasUrl(u)
            }
            try await store.completeLogin(token: tok)
        } catch {
            loginError = error.localizedDescription
        }
    }
}
