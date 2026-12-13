import Foundation

/// Streaming HTTP + SSE client backed by native URLSessionDataDelegate.
/// Delivers status, incremental byte chunks, and completion directly to the JSC runtime queue.
final class StreamingFetchManager: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    struct Callbacks {
        let onResponse: @Sendable (Int, Int, String) -> Void
        let onChunk: @Sendable (Int, Data) -> Void
        let onEnd: @Sendable (Int, String?) -> Void
    }

    private let lock = NSLock()
    private var tasks: [Int: URLSessionDataTask] = [:]
    private var taskIdToReqId: [Int: Int] = [:]
    private var session: URLSession!
    private let callbacks: Callbacks
    private let delegateQueue: OperationQueue

    init(callbacks: Callbacks) {
        self.callbacks = callbacks
        self.delegateQueue = OperationQueue()
        self.delegateQueue.name = "com.nopear.fetch.delegate"
        self.delegateQueue.maxConcurrentOperationCount = 4
        super.init()

        let cfg = URLSessionConfiguration.default
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        cfg.urlCache = nil
        cfg.timeoutIntervalForRequest = 75
        cfg.timeoutIntervalForResource = 86_400 * 7 // allow long-lived SSE watch streams
        cfg.httpMaximumConnectionsPerHost = 24 // support many simultaneous split-pane SSE watches!
        self.session = URLSession(configuration: cfg, delegate: self, delegateQueue: delegateQueue)
    }

    /// Notice `httpMaximumConnectionsPerHost = 24`! By default URLSession limits HTTP/1.1 to 4–6 connections per host,
    /// which would block when watching 6+ split-pane SSE streams + 2 machine watches + /api/events simultaneously!
    /// Raising `httpMaximumConnectionsPerHost` to 24 ensures 10+ simultaneous split panes stream without queueing!

    func startRequest(
        reqId: Int,
        urlString: String,
        method: String,
        headers: [String: String],
        body: Data?
    ) {
        guard let url = URL(string: urlString) else {
            callbacks.onEnd(reqId, "Invalid URL: \(urlString)")
            return
        }
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.cachePolicy = .reloadIgnoringLocalCacheData
        for (k, v) in headers {
            req.setValue(v, forHTTPHeaderField: k)
        }
        // Prevent intermediate gzip buffering on SSE streams
        if headers.contains(where: { $0.key.caseInsensitiveCompare("accept") == .orderedSame && $0.value.contains("text/event-stream") }) {
            req.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        }
        req.httpBody = body

        let task = session.dataTask(with: req)
        lock.lock()
        tasks[reqId] = task
        taskIdToReqId[task.taskIdentifier] = reqId
        lock.unlock()
        task.resume()
    }

    func abortRequest(reqId: Int) {
        lock.lock()
        let task = tasks.removeValue(forKey: reqId)
        if let task {
            taskIdToReqId.removeValue(forKey: task.taskIdentifier)
        }
        lock.unlock()
        task?.cancel()
    }

    func invalidateAll() {
        lock.lock()
        tasks.removeAll()
        taskIdToReqId.removeAll()
        lock.unlock()
        session.invalidateAndCancel()
    }

    // MARK: - URLSessionDataDelegate

    func urlSession(
        _ session: URLSession,
        dataTask: URLSessionDataTask,
        didReceive response: URLResponse,
        completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
    ) {
        lock.lock()
        let reqId = taskIdToReqId[dataTask.taskIdentifier]
        lock.unlock()

        if let reqId {
            let http = response as? HTTPURLResponse
            let status = http?.statusCode ?? 200
            let statusText = HTTPURLResponse.localizedString(forStatusCode: status)
            callbacks.onResponse(reqId, status, statusText)
        }
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard !data.isEmpty else { return }
        lock.lock()
        let reqId = taskIdToReqId[dataTask.taskIdentifier]
        lock.unlock()

        if let reqId {
            callbacks.onChunk(reqId, data)
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        lock.lock()
        let reqId = taskIdToReqId.removeValue(forKey: task.taskIdentifier)
        if let reqId {
            tasks.removeValue(forKey: reqId)
        }
        lock.unlock()

        guard let reqId else { return }
        if let nsErr = error as? NSError, nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled {
            callbacks.onEnd(reqId, nil)
        } else {
            callbacks.onEnd(reqId, error?.localizedDescription)
        }
    }
}
