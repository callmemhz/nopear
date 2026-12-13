import Foundation

public protocol KVStoreBackend: Sendable {
    func get(_ key: String) -> String?
    func set(_ key: String, value: String)
    func remove(_ key: String)
}

/// In-memory KV backend for unit tests.
public final class MemoryKVBackend: KVStoreBackend, @unchecked Sendable {
    private let lock = NSLock()
    private var map: [String: String] = [:]

    public init(_ initial: [String: String] = [:]) {
        self.map = initial
    }

    public func get(_ key: String) -> String? {
        lock.lock()
        defer { lock.unlock() }
        return map[key]
    }

    public func set(_ key: String, value: String) {
        lock.lock()
        defer { lock.unlock() }
        map[key] = value
    }

    public func remove(_ key: String) {
        lock.lock()
        defer { lock.unlock() }
        map.removeValue(forKey: key)
    }
}

/// Atomic JSON-dictionary file KV store (0700 parent dir, optional 0600 file permissions for secrets).
public final class JsonFileKVBackend: KVStoreBackend, @unchecked Sendable {
    private let lock = NSLock()
    private let fileURL: URL
    private let restrictedPermissions: Bool
    private var cache: [String: String]?

    public init(fileURL: URL, restrictedPermissions: Bool = false) {
        self.fileURL = fileURL
        self.restrictedPermissions = restrictedPermissions
    }

    private func ensureLoadedLocked() -> [String: String] {
        if let cache { return cache }
        guard let data = try? Data(contentsOf: fileURL),
              let decoded = try? JSONDecoder().decode([String: String].self, from: data) else {
            cache = [:]
            return [:]
        }
        cache = decoded
        return decoded
    }

    private func persistLocked(_ dict: [String: String]) {
        let dir = fileURL.deletingLastPathComponent()
        try? FileManager.default.createDirectory(
            at: dir,
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700]
        )
        guard let data = try? JSONEncoder().encode(dict) else { return }
        try? data.write(to: fileURL, options: .atomic)
        if restrictedPermissions {
            try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: fileURL.path)
        }
    }

    public func get(_ key: String) -> String? {
        lock.lock()
        defer { lock.unlock() }
        return ensureLoadedLocked()[key]
    }

    public func set(_ key: String, value: String) {
        lock.lock()
        defer { lock.unlock() }
        var dict = ensureLoadedLocked()
        dict[key] = value
        cache = dict
        persistLocked(dict)
    }

    public func remove(_ key: String) {
        lock.lock()
        defer { lock.unlock() }
        var dict = ensureLoadedLocked()
        if dict.removeValue(forKey: key) != nil {
            cache = dict
            persistLocked(dict)
        }
    }
}

/// Directory-based one-file-per-key store for large timeline caches (`platform.bigStorage`).
public final class DirectoryKVBackend: KVStoreBackend, @unchecked Sendable {
    private let lock = NSLock()
    private let directoryURL: URL

    public init(directoryURL: URL) {
        self.directoryURL = directoryURL
    }

    private static func fnv1aHex(_ s: String) -> String {
        var h: UInt32 = 0x811c9dc5
        for b in s.utf8 {
            h ^= UInt32(b)
            h = h &* 0x01000193
        }
        return String(format: "%08x", h)
    }

    private func fileURL(for key: String) -> URL {
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "._-"))
        let encoded = key.addingPercentEncoding(withAllowedCharacters: allowed) ?? Self.fnv1aHex(key)
        let name: String
        if encoded.count <= 140 {
            name = encoded
        } else {
            let prefix = String(encoded.prefix(100))
            name = "\(prefix)~\(Self.fnv1aHex(key))\(Self.fnv1aHex(key + "#"))"
        }
        return directoryURL.appendingPathComponent(name, isDirectory: false)
    }

    public func get(_ key: String) -> String? {
        lock.lock()
        defer { lock.unlock() }
        let url = fileURL(for: key)
        guard let data = try? Data(contentsOf: url) else { return nil }
        return String(data: data, encoding: .utf8)
    }

    public func set(_ key: String, value: String) {
        lock.lock()
        defer { lock.unlock() }
        try? FileManager.default.createDirectory(
            at: directoryURL,
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700]
        )
        let url = fileURL(for: key)
        try? Data(value.utf8).write(to: url, options: .atomic)
    }

    public func remove(_ key: String) {
        lock.lock()
        defer { lock.unlock() }
        let url = fileURL(for: key)
        try? FileManager.default.removeItem(at: url)
    }
}

public struct EngineStorageSuite: Sendable {
    public let plain: KVStoreBackend
    public let secure: KVStoreBackend
    public let big: KVStoreBackend

    public init(plain: KVStoreBackend, secure: KVStoreBackend, big: KVStoreBackend) {
        self.plain = plain
        self.secure = secure
        self.big = big
    }

    public static func inMemory() -> EngineStorageSuite {
        EngineStorageSuite(
            plain: MemoryKVBackend(),
            secure: MemoryKVBackend(),
            big: MemoryKVBackend()
        )
    }

    public static func macOSDefault() -> EngineStorageSuite {
        let fm = FileManager.default
        let appSupport = (fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent("Library/Application Support"))
            .appendingPathComponent("NoPear", isDirectory: true)
        let caches = (fm.urls(for: .cachesDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent("Library/Caches"))
            .appendingPathComponent("NoPear/timelines", isDirectory: true)

        return EngineStorageSuite(
            plain: JsonFileKVBackend(fileURL: appSupport.appendingPathComponent("kv.json")),
            secure: JsonFileKVBackend(fileURL: appSupport.appendingPathComponent("credentials.json"), restrictedPermissions: true),
            big: DirectoryKVBackend(directoryURL: caches)
        )
    }
}
