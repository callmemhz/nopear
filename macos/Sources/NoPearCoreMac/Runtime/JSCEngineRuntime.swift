import Foundation
import JavaScriptCore
import Security

public struct BridgeInvokeError: LocalizedError, Sendable {
    public let code: String
    public let message: String
    public let status: Int?

    public var errorDescription: String? { message }
}

/// Thread-safe JavaScriptCore host executing `@nopear/core` on a dedicated serial queue.
public final class JSCEngineRuntime: @unchecked Sendable {
    public typealias EventHandler = @Sendable (_ kind: String, _ payloadData: Data) -> Void

    private let queue = DispatchQueue(label: "com.nopear.macos.jsc", qos: .userInitiated)
    private let storage: EngineStorageSuite
    private let onEvent: EventHandler

    // Owned strictly on `queue`
    private var vm: JSVirtualMachine?
    private var ctx: JSContext?
    private var timers: [Int: DispatchSourceTimer] = [:]
    private var nextCallId: Int = 1
    private var pendingCalls: [Int: CheckedContinuation<Data, Error>] = [:]
    private var fetchManager: StreamingFetchManager!

    public init(
        storage: EngineStorageSuite = .macOSDefault(),
        onEvent: @escaping EventHandler
    ) throws {
        self.storage = storage
        self.onEvent = onEvent

        let scriptSource = try Self.loadBundledScript()

        try queue.sync {
            let virtualMachine = JSVirtualMachine()
            guard let context = JSContext(virtualMachine: virtualMachine) else {
                throw BridgeInvokeError(code: "jsc_init_failed", message: "Failed to allocate JSContext", status: nil)
            }
            self.vm = virtualMachine
            self.ctx = context

            context.name = "NoPearCore (@nopear/core)"
            var initException: String?
            context.exceptionHandler = { _, exception in
                let msg = exception?.toString() ?? "Unknown JSC exception"
                initException = msg
                NSLog("[NoPearJSC Exception] %@", msg)
            }

            self.fetchManager = StreamingFetchManager(callbacks: .init(
                onResponse: { [weak self] reqId, status, statusText in
                    self?.queue.async {
                        guard let fn = self?.ctx?.objectForKeyedSubscript("__jscFetchOnResponse") else { return }
                        _ = fn.call(withArguments: [reqId, status, statusText])
                    }
                },
                onChunk: { [weak self] reqId, data in
                    let b64 = data.base64EncodedString()
                    self?.queue.async {
                        guard let fn = self?.ctx?.objectForKeyedSubscript("__jscFetchOnChunk") else { return }
                        _ = fn.call(withArguments: [reqId, b64])
                    }
                },
                onEnd: { [weak self] reqId, errMsg in
                    self?.queue.async {
                        guard let self, let context = self.ctx,
                              let fn = context.objectForKeyedSubscript("__jscFetchOnEnd") else { return }
                        let arg: Any = errMsg ?? NSNull()
                        _ = fn.call(withArguments: [reqId, arg])
                    }
                }
            ))

            self.installHostFunctions(into: context)
            _ = context.evaluateScript(scriptSource)
            if let initException {
                throw BridgeInvokeError(code: "jsc_eval_failed", message: initException, status: nil)
            }
        }
    }

    deinit {
        fetchManager?.invalidateAll()
    }

    private static func loadBundledScript() throws -> String {
        let candidates: [URL?] = [
            Bundle.main.url(forResource: "nopear-core-jsc", withExtension: "js"),
            Bundle.module.url(forResource: "nopear-core-jsc", withExtension: "js")
        ]
        for candidate in candidates {
            if let url = candidate, let text = try? String(contentsOf: url, encoding: .utf8) {
                return text
            }
        }
        throw BridgeInvokeError(
            code: "missing_bundle",
            message: "Could not locate nopear-core-jsc.js in app bundle resources",
            status: nil
        )
    }

    private func installHostFunctions(into context: JSContext) {
        let logBlock: @convention(block) (String, String) -> Void = { level, message in
            if level == "error" || level == "warn" {
                NSLog("[NoPearCore %@] %@", level.uppercased(), message)
            }
        }
        context.setObject(logBlock, forKeyedSubscript: "__swiftLog" as NSString)

        let scheduleTimerBlock: @convention(block) (Int, Double) -> Void = { [weak self] id, ms in
            guard let self else { return }
            let timer = DispatchSource.makeTimerSource(queue: self.queue)
            let delayMs = max(0, Int(ms.rounded()))
            timer.schedule(deadline: .now() + .milliseconds(delayMs))
            timer.setEventHandler { [weak self] in
                guard let self else { return }
                self.timers.removeValue(forKey: id)?.cancel()
                guard let fn = self.ctx?.objectForKeyedSubscript("__jscFireTimer") else { return }
                _ = fn.call(withArguments: [id])
            }
            self.timers[id]?.cancel()
            self.timers[id] = timer
            timer.resume()
        }
        context.setObject(scheduleTimerBlock, forKeyedSubscript: "__swiftScheduleTimer" as NSString)

        let cancelTimerBlock: @convention(block) (Int) -> Void = { [weak self] id in
            self?.timers.removeValue(forKey: id)?.cancel()
        }
        context.setObject(cancelTimerBlock, forKeyedSubscript: "__swiftCancelTimer" as NSString)

        let randomBase64Block: @convention(block) (Int) -> String = { count in
            guard count > 0 else { return "" }
            var bytes = Data(count: count)
            let status = bytes.withUnsafeMutableBytes { rawBuf -> OSStatus in
                guard let base = rawBuf.baseAddress else { return errSecParam }
                return SecRandomCopyBytes(kSecRandomDefault, count, base)
            }
            if status != errSecSuccess {
                for i in 0..<count {
                    bytes[i] = UInt8.random(in: 0...255)
                }
            }
            return bytes.base64EncodedString()
        }
        context.setObject(randomBase64Block, forKeyedSubscript: "__swiftRandomBase64" as NSString)

        let storageSuite = self.storage
        let storageGetBlock: @convention(block) (String, String) -> Any = { store, key in
            let backend: KVStoreBackend
            switch store {
            case "secure": backend = storageSuite.secure
            case "big": backend = storageSuite.big
            default: backend = storageSuite.plain
            }
            return backend.get(key) ?? NSNull()
        }
        context.setObject(storageGetBlock, forKeyedSubscript: "__swiftStorageGet" as NSString)

        let storageSetBlock: @convention(block) (String, String, String) -> Void = { store, key, value in
            switch store {
            case "secure": storageSuite.secure.set(key, value: value)
            case "big": storageSuite.big.set(key, value: value)
            default: storageSuite.plain.set(key, value: value)
            }
        }
        context.setObject(storageSetBlock, forKeyedSubscript: "__swiftStorageSet" as NSString)

        let storageRemoveBlock: @convention(block) (String, String) -> Void = { store, key in
            switch store {
            case "secure": storageSuite.secure.remove(key)
            case "big": storageSuite.big.remove(key)
            default: storageSuite.plain.remove(key)
            }
        }
        context.setObject(storageRemoveBlock, forKeyedSubscript: "__swiftStorageRemove" as NSString)

        let fetchStartBlock: @convention(block) (Int, String, String, String, String, String) -> Void = {
            [weak self] reqId, url, method, headersJson, bodyKind, bodyPayload in
            guard let self else { return }
            var headers: [String: String] = [:]
            if let data = headersJson.data(using: .utf8),
               let parsed = try? JSONDecoder().decode([String: String].self, from: data) {
                headers = parsed
            }
            let bodyData: Data?
            switch bodyKind {
            case "text":
                bodyData = bodyPayload.data(using: .utf8)
            case "base64":
                bodyData = Data(base64Encoded: bodyPayload)
            default:
                bodyData = nil
            }
            self.fetchManager.startRequest(
                reqId: reqId,
                urlString: url,
                method: method,
                headers: headers,
                body: bodyData
            )
        }
        context.setObject(fetchStartBlock, forKeyedSubscript: "__swiftFetchStart" as NSString)

        let fetchAbortBlock: @convention(block) (Int) -> Void = { [weak self] reqId in
            self?.fetchManager.abortRequest(reqId: reqId)
        }
        context.setObject(fetchAbortBlock, forKeyedSubscript: "__swiftFetchAbort" as NSString)

        let eventCallback = self.onEvent
        let emitEventBlock: @convention(block) (String, String) -> Void = { kind, payloadJson in
            guard let data = payloadJson.data(using: .utf8) else { return }
            eventCallback(kind, data)
        }
        context.setObject(emitEventBlock, forKeyedSubscript: "__swiftEmitEvent" as NSString)

        let resolveCallBlock: @convention(block) (Int, Bool, String) -> Void = { [weak self] callId, ok, payloadJson in
            guard let self, let cont = self.pendingCalls.removeValue(forKey: callId) else { return }
            let data = Data(payloadJson.utf8)
            if ok {
                cont.resume(returning: data)
            } else {
                struct ErrBody: Decodable {
                    var message: String?
                    var code: String?
                    var status: Int?
                }
                let parsed = try? JSONDecoder().decode(ErrBody.self, from: data)
                cont.resume(throwing: BridgeInvokeError(
                    code: parsed?.code ?? "bridge_error",
                    message: parsed?.message ?? payloadJson,
                    status: parsed?.status
                ))
            }
        }
        context.setObject(resolveCallBlock, forKeyedSubscript: "__swiftResolveCall" as NSString)
    }

    // MARK: - Public Async RPC Interface

    public func invokeRaw(_ method: String, args: [String: Any] = [:]) async throws -> Data {
        let argsData = try JSONSerialization.data(withJSONObject: args, options: [])
        let argsJson = String(data: argsData, encoding: .utf8) ?? "{}"

        return try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Data, Error>) in
            queue.async {
                guard let context = self.ctx,
                      let invokeFn = context.objectForKeyedSubscript("__jscInvoke"),
                      !invokeFn.isUndefined else {
                    continuation.resume(throwing: BridgeInvokeError(
                        code: "bridge_unavailable",
                        message: "__jscInvoke not found in JSContext",
                        status: nil
                    ))
                    return
                }
                let callId = self.nextCallId
                self.nextCallId += 1
                self.pendingCalls[callId] = continuation
                _ = invokeFn.call(withArguments: [callId, method, argsJson])
            }
        }
    }

    public func invoke<T: Decodable>(_ method: String, args: [String: Any] = [:], as type: T.Type = T.self) async throws -> T {
        let data = try await invokeRaw(method, args: args)
        return try JSONDecoder().decode(T.self, from: data)
    }

    public func invokeVoid(_ method: String, args: [String: Any] = [:]) async throws {
        _ = try await invokeRaw(method, args: args)
    }
}
