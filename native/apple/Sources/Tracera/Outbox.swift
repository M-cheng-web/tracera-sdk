import CryptoKit
import Foundation
import SQLite3

private let traceraSQLiteTransient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

public struct TraceraOutboxItem: Codable, Sendable, Equatable {
    public let event: TraceraEvent
    public let context: TraceraEventContext
    public let capturedAt: Int64
    public let critical: Bool
    public var attempts: Int
    public var nextAttemptAt: Int64
    public let expiresAt: Int64
}

public final class TraceraOutbox: @unchecked Sendable {
    public static let maxEntries = 1_000
    public static let maxNormalBytes = 20 * 1_024 * 1_024
    public static let maxCriticalBytes = 64 * 1_024 * 1_024
    public static let maxAttempts = 10
    public static let normalRetentionMs: Int64 = 24 * 60 * 60 * 1_000
    public static let criticalRetentionMs: Int64 = 7 * 24 * 60 * 60 * 1_000
    public static let maxStoredItemBytes = 512 * 1_024

    private let directory: URL
    private let databaseURL: URL
    private let queue = DispatchQueue(label: "io.tracera.outbox.sqlite", qos: .utility)
    private let encoder: JSONEncoder
    private let decoder = JSONDecoder()
    private var db: OpaquePointer?
    private var lastSQLiteCode: Int32 = SQLITE_OK
    private var diagnosticCounts: [String: Int] = [:]

    public init(directory: URL) throws {
        self.directory = directory
        databaseURL = directory.appendingPathComponent("tracera-outbox.sqlite3", isDirectory: false)
        encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]

        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: directory.path)
        try Self.protectAndExcludeFromBackup(directory, isDirectory: true)

        try queue.sync {
            do {
                try openDatabaseLocked()
            } catch {
                closeDatabaseLocked()
                // A damaged database never heals; set it aside once so that later launches still report.
                guard [SQLITE_CORRUPT, SQLITE_NOTADB].contains(lastSQLiteCode & 0xff) else { throw error }
                quarantineDatabaseLocked()
                try openDatabaseLocked()
            }
        }
    }

    deinit {
        if let handle = db {
            sqlite3_close_v2(handle)
            db = nil
        }
    }

    public func close() {
        queue.sync { closeDatabaseLocked() }
    }

    /// Deletes every queued event, including a quarantined database.
    public func clear() throws {
        try queue.sync {
            for file in Self.databaseFiles(quarantineURL) { try? FileManager.default.removeItem(at: file) }
            guard db != nil else { return }
            try withTransactionLocked { try executeLocked("DELETE FROM outbox_items;") }
            // Deleted rows stay readable in the write-ahead log until it is truncated.
            try executeLocked("PRAGMA wal_checkpoint(TRUNCATE);")
        }
    }

    public func journalMode() -> String {
        queue.sync {
            guard let handle = db else { return "" }
            var stmt: OpaquePointer?
            guard sqlite3_prepare_v2(handle, "PRAGMA journal_mode;", -1, &stmt, nil) == SQLITE_OK else {
                return ""
            }
            defer { sqlite3_finalize(stmt) }
            guard sqlite3_step(stmt) == SQLITE_ROW, let cStr = sqlite3_column_text(stmt, 0) else {
                return ""
            }
            return String(cString: cStr).lowercased()
        }
    }

    @discardableResult
    public func enqueue(_ event: TraceraEvent, context: TraceraEventContext, critical: Bool, now: Int64 = TraceraClock.now) throws -> Bool {
        try queue.sync {
            let item = TraceraOutboxItem(
                event: event,
                context: context,
                capturedAt: now,
                critical: critical,
                attempts: 0,
                nextAttemptAt: now,
                expiresAt: now + (critical ? Self.criticalRetentionMs : Self.normalRetentionMs)
            )
            let payload = try encoder.encode(item)
            guard payload.count <= Self.maxStoredItemBytes else {
                throw TraceraProtocolError.invalid("outbox.itemBytes")
            }
            let checksum = Self.sha256(payload)
            try withTransactionLocked {
                try upsertRowLocked(item: item, payload: payload, checksum: checksum, backoffStep: 0)
                try enforceLimitsLocked(now: now)
            }
            return try rowExistsLocked(eventId: event.eventId)
        }
    }

    public func due(limit: Int = 200, now: Int64 = TraceraClock.now) throws -> [TraceraOutboxItem] {
        try queue.sync {
            try withTransactionLocked {
                try enforceLimitsLocked(now: now)
            }
            let capped = max(1, min(200, limit))
            return try fetchDueRowsLocked(limit: capped, now: now)
        }
    }

    public func acknowledge(eventIds: Set<String>) throws {
        guard !eventIds.isEmpty else { return }
        try queue.sync {
            try withTransactionLocked {
                for eventId in eventIds {
                    try deleteRowLocked(eventId: eventId)
                }
            }
        }
    }

    /// Defers delivery for transient errors (network/DNS/timeout, 429, 502/503/504,
    /// maintenance, 403 SUSPENDED) with exponential backoff WITHOUT incrementing
    /// the terminal deletion attempt counter. Items are retained until acknowledged
    /// or until their retention window (`expiresAt`) naturally elapses.
    /// Events that failed together become due together, and never before `retryAfterMs`.
    public func deferRetry(eventIds: Set<String>, now: Int64 = TraceraClock.now, jitter: Double? = nil, retryAfterMs: Int64 = 0) throws {
        guard !eventIds.isEmpty else { return }
        let boundedJitter = max(-0.2, min(0.2, jitter ?? Double.random(in: -0.2 ... 0.2)))
        try queue.sync {
            try withTransactionLocked {
                var rows: [(eventId: String, item: TraceraOutboxItem, backoffStep: Int)] = []
                for eventId in eventIds {
                    guard let row = try fetchSingleRowLocked(eventId: eventId) else { continue }
                    rows.append((eventId, row.item, row.backoffStep))
                }
                let nextStep = min((rows.map(\.backoffStep).max() ?? 0) + 1, 10)
                for row in rows {
                    let eventId = row.eventId
                    if row.item.expiresAt <= now {
                        recordDiagnostic("OUTBOX_TERMINAL_EXPIRED")
                        try deleteRowLocked(eventId: eventId)
                        continue
                    }
                    let exponent = min(max(0, nextStep - 1), 9)
                    let base = min(Int64(6 * 60 * 60 * 1_000), Int64(60_000) << exponent)
                    var updated = row.item
                    updated.nextAttemptAt = now + max(retryAfterMs, max(1_000, Int64(Double(base) * (1 + boundedJitter))))
                    let payload = try encoder.encode(updated)
                    try upsertRowLocked(item: updated, payload: payload, checksum: Self.sha256(payload), backoffStep: nextStep)
                }
            }
        }
    }

    /// Increments the terminal failure attempt counter (used ONLY for terminal schema
    /// rejections like HTTP 400/422 or unvalidatable local batches). Deletes the item
    /// once `maxAttempts` or `expiresAt` is reached.
    public func markFailed(eventIds: Set<String>, now: Int64 = TraceraClock.now, jitter: Double? = nil) throws {
        guard !eventIds.isEmpty else { return }
        let boundedJitter = max(-0.2, min(0.2, jitter ?? Double.random(in: -0.2 ... 0.2)))
        try queue.sync {
            try withTransactionLocked {
                for eventId in eventIds {
                    guard let row = try fetchSingleRowLocked(eventId: eventId) else { continue }
                    var updated = row.item
                    updated.attempts += 1
                    if updated.attempts >= Self.maxAttempts || updated.expiresAt <= now {
                        recordDiagnostic(updated.expiresAt <= now ? "OUTBOX_TERMINAL_EXPIRED" : "OUTBOX_TERMINAL_ATTEMPTS")
                        try deleteRowLocked(eventId: eventId)
                        continue
                    }
                    let exponent = min(updated.attempts - 1, 9)
                    let base = min(Int64(6 * 60 * 60 * 1_000), Int64(60_000) << exponent)
                    updated.nextAttemptAt = now + max(1_000, Int64(Double(base) * (1 + boundedJitter)))
                    let payload = try encoder.encode(updated)
                    try upsertRowLocked(item: updated, payload: payload, checksum: Self.sha256(payload), backoffStep: row.backoffStep)
                }
            }
        }
    }

    public func count(now: Int64 = TraceraClock.now) throws -> Int {
        try queue.sync {
            try withTransactionLocked {
                try enforceLimitsLocked(now: now)
            }
            let handle = try requireDatabaseLocked()
            var stmt: OpaquePointer?
            guard sqlite3_prepare_v2(handle, "SELECT COUNT(*) FROM outbox_items;", -1, &stmt, nil) == SQLITE_OK else {
                throw TraceraProtocolError.invalid("outbox.sqlite.count")
            }
            defer { sqlite3_finalize(stmt) }
            guard sqlite3_step(stmt) == SQLITE_ROW else { return 0 }
            return Int(sqlite3_column_int64(stmt, 0))
        }
    }

    public func diagnosticSnapshot() -> [String: Int] {
        queue.sync { diagnosticCounts }
    }

    // MARK: - SQLite Internals

    private var quarantineURL: URL { directory.appendingPathComponent("quarantine.sqlite3", isDirectory: false) }

    private static func databaseFiles(_ database: URL) -> [URL] {
        ["", "-wal", "-shm"].map { URL(fileURLWithPath: database.path + $0) }
    }

    private func closeDatabaseLocked() {
        if let handle = db {
            sqlite3_close_v2(handle)
            db = nil
        }
    }

    private func quarantineDatabaseLocked() {
        let manager = FileManager.default
        for (source, target) in zip(Self.databaseFiles(databaseURL), Self.databaseFiles(quarantineURL)) {
            try? manager.removeItem(at: target)
            guard manager.fileExists(atPath: source.path) else { continue }
            if (try? manager.moveItem(at: source, to: target)) == nil { try? manager.removeItem(at: source) }
        }
        recordDiagnostic("OUTBOX_QUARANTINED")
    }

    private func openDatabaseLocked() throws {
        var handle: OpaquePointer?
        let flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX
        let rc = sqlite3_open_v2(databaseURL.path, &handle, flags, nil)
        lastSQLiteCode = rc
        guard rc == SQLITE_OK, let opened = handle else {
            if let handle { sqlite3_close_v2(handle) }
            throw TraceraProtocolError.invalid("outbox.sqlite.open")
        }
        db = opened
        try executeLocked("PRAGMA journal_mode = WAL;")
        try executeLocked("PRAGMA synchronous = NORMAL;")
        try executeLocked("PRAGMA busy_timeout = 5000;")
        try executeLocked("PRAGMA temp_store = MEMORY;")
        try executeLocked("""
            CREATE TABLE IF NOT EXISTS outbox_items (
                event_id TEXT PRIMARY KEY NOT NULL,
                captured_at INTEGER NOT NULL,
                critical INTEGER NOT NULL,
                attempts INTEGER NOT NULL,
                backoff_step INTEGER NOT NULL DEFAULT 0,
                next_attempt_at INTEGER NOT NULL,
                expires_at INTEGER NOT NULL,
                byte_size INTEGER NOT NULL,
                checksum TEXT NOT NULL,
                payload BLOB NOT NULL
            );
            """)
        try executeLocked("""
            CREATE INDEX IF NOT EXISTS idx_outbox_due
            ON outbox_items (next_attempt_at, critical DESC, captured_at ASC, event_id ASC);
            """)
        try protectDatabaseFilesLocked()
    }

    private func protectDatabaseFilesLocked() throws {
        for fileURL in Self.databaseFiles(databaseURL) {
            if FileManager.default.fileExists(atPath: fileURL.path) {
                try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: fileURL.path)
                try? Self.protectAndExcludeFromBackup(fileURL, isDirectory: false)
            }
        }
    }

    private func requireDatabaseLocked() throws -> OpaquePointer {
        guard let handle = db else {
            throw TraceraProtocolError.invalid("outbox.sqlite.closed")
        }
        return handle
    }

    private func executeLocked(_ sql: String) throws {
        let handle = try requireDatabaseLocked()
        var errMsg: UnsafeMutablePointer<CChar>?
        let rc = sqlite3_exec(handle, sql, nil, nil, &errMsg)
        if let errMsg { sqlite3_free(errMsg) }
        lastSQLiteCode = rc
        guard rc == SQLITE_OK else {
            throw TraceraProtocolError.invalid("outbox.sqlite.exec")
        }
    }

    private func withTransactionLocked<T>(_ body: () throws -> T) throws -> T {
        try executeLocked("BEGIN IMMEDIATE;")
        do {
            let result = try body()
            try executeLocked("COMMIT;")
            return result
        } catch {
            try? executeLocked("ROLLBACK;")
            throw error
        }
    }

    private func upsertRowLocked(item: TraceraOutboxItem, payload: Data, checksum: String, backoffStep: Int) throws {
        let handle = try requireDatabaseLocked()
        let sql = """
            INSERT OR REPLACE INTO outbox_items (
                event_id, captured_at, critical, attempts, backoff_step,
                next_attempt_at, expires_at, byte_size, checksum, payload
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
            """
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(handle, sql, -1, &stmt, nil) == SQLITE_OK else {
            throw TraceraProtocolError.invalid("outbox.sqlite.prepare")
        }
        defer { sqlite3_finalize(stmt) }

        sqlite3_bind_text(stmt, 1, item.event.eventId, -1, traceraSQLiteTransient)
        sqlite3_bind_int64(stmt, 2, item.capturedAt)
        sqlite3_bind_int(stmt, 3, item.critical ? 1 : 0)
        sqlite3_bind_int(stmt, 4, Int32(item.attempts))
        sqlite3_bind_int(stmt, 5, Int32(backoffStep))
        sqlite3_bind_int64(stmt, 6, item.nextAttemptAt)
        sqlite3_bind_int64(stmt, 7, item.expiresAt)
        sqlite3_bind_int64(stmt, 8, Int64(payload.count))
        sqlite3_bind_text(stmt, 9, checksum, -1, traceraSQLiteTransient)
        payload.withUnsafeBytes { raw in
            _ = sqlite3_bind_blob(stmt, 10, raw.baseAddress, Int32(payload.count), traceraSQLiteTransient)
        }

        guard sqlite3_step(stmt) == SQLITE_DONE else {
            throw TraceraProtocolError.invalid("outbox.sqlite.upsert")
        }
    }

    private func deleteRowLocked(eventId: String) throws {
        let handle = try requireDatabaseLocked()
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(handle, "DELETE FROM outbox_items WHERE event_id = ?;", -1, &stmt, nil) == SQLITE_OK else {
            throw TraceraProtocolError.invalid("outbox.sqlite.delete")
        }
        defer { sqlite3_finalize(stmt) }
        sqlite3_bind_text(stmt, 1, eventId, -1, traceraSQLiteTransient)
        guard sqlite3_step(stmt) == SQLITE_DONE else {
            throw TraceraProtocolError.invalid("outbox.sqlite.delete")
        }
    }

    private func rowExistsLocked(eventId: String) throws -> Bool {
        let handle = try requireDatabaseLocked()
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(handle, "SELECT 1 FROM outbox_items WHERE event_id = ? LIMIT 1;", -1, &stmt, nil) == SQLITE_OK else {
            throw TraceraProtocolError.invalid("outbox.sqlite.exists")
        }
        defer { sqlite3_finalize(stmt) }
        sqlite3_bind_text(stmt, 1, eventId, -1, traceraSQLiteTransient)
        return sqlite3_step(stmt) == SQLITE_ROW
    }

    private func fetchSingleRowLocked(eventId: String) throws -> (item: TraceraOutboxItem, backoffStep: Int)? {
        let handle = try requireDatabaseLocked()
        let sql = "SELECT checksum, payload, backoff_step FROM outbox_items WHERE event_id = ? LIMIT 1;"
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(handle, sql, -1, &stmt, nil) == SQLITE_OK else {
            throw TraceraProtocolError.invalid("outbox.sqlite.select")
        }
        defer { sqlite3_finalize(stmt) }
        sqlite3_bind_text(stmt, 1, eventId, -1, traceraSQLiteTransient)
        guard sqlite3_step(stmt) == SQLITE_ROW else { return nil }
        guard let item = decodeRowOrDeleteLocked(stmt: stmt, eventId: eventId, checksumColumn: 0, payloadColumn: 1) else {
            return nil
        }
        let backoffStep = Int(sqlite3_column_int(stmt, 2))
        return (item, backoffStep)
    }

    private func fetchDueRowsLocked(limit: Int, now: Int64) throws -> [TraceraOutboxItem] {
        let handle = try requireDatabaseLocked()
        let sql = """
            SELECT event_id, checksum, payload
            FROM outbox_items
            WHERE next_attempt_at <= ?
            ORDER BY critical DESC, captured_at ASC, event_id ASC
            LIMIT ?;
            """
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(handle, sql, -1, &stmt, nil) == SQLITE_OK else {
            throw TraceraProtocolError.invalid("outbox.sqlite.due")
        }
        defer { sqlite3_finalize(stmt) }
        sqlite3_bind_int64(stmt, 1, now)
        sqlite3_bind_int(stmt, 2, Int32(limit))

        var results: [TraceraOutboxItem] = []
        var corruptIds: [String] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            guard let idPtr = sqlite3_column_text(stmt, 0) else { continue }
            let eventId = String(cString: idPtr)
            if let item = decodeRowLocked(stmt: stmt, checksumColumn: 1, payloadColumn: 2) {
                results.append(item)
            } else {
                corruptIds.append(eventId)
            }
        }
        if !corruptIds.isEmpty {
            try withTransactionLocked {
                for id in corruptIds {
                    recordDiagnostic("OUTBOX_CORRUPT")
                    try deleteRowLocked(eventId: id)
                }
            }
        }
        return results
    }

    private func decodeRowLocked(stmt: OpaquePointer?, checksumColumn: Int32, payloadColumn: Int32) -> TraceraOutboxItem? {
        guard let checksumPtr = sqlite3_column_text(stmt, checksumColumn) else { return nil }
        let expectedChecksum = String(cString: checksumPtr)
        let blobLength = Int(sqlite3_column_bytes(stmt, payloadColumn))
        guard blobLength > 0, blobLength <= Self.maxStoredItemBytes,
              let blobPtr = sqlite3_column_blob(stmt, payloadColumn) else {
            return nil
        }
        let data = Data(bytes: blobPtr, count: blobLength)
        guard Self.sha256(data) == expectedChecksum else { return nil }
        return try? decoder.decode(TraceraOutboxItem.self, from: data)
    }

    private func decodeRowOrDeleteLocked(stmt: OpaquePointer?, eventId: String, checksumColumn: Int32, payloadColumn: Int32) -> TraceraOutboxItem? {
        if let item = decodeRowLocked(stmt: stmt, checksumColumn: checksumColumn, payloadColumn: payloadColumn) {
            return item
        }
        recordDiagnostic("OUTBOX_CORRUPT")
        try? deleteRowLocked(eventId: eventId)
        return nil
    }

    private func enforceLimitsLocked(now: Int64) throws {
        let handle = try requireDatabaseLocked()

        // 1. Delete expired items
        var expiredStmt: OpaquePointer?
        if sqlite3_prepare_v2(handle, "SELECT event_id FROM outbox_items WHERE expires_at <= ?;", -1, &expiredStmt, nil) == SQLITE_OK {
            defer { sqlite3_finalize(expiredStmt) }
            sqlite3_bind_int64(expiredStmt, 1, now)
            var expiredIds: [String] = []
            while sqlite3_step(expiredStmt) == SQLITE_ROW {
                if let ptr = sqlite3_column_text(expiredStmt, 0) {
                    expiredIds.append(String(cString: ptr))
                }
            }
            for id in expiredIds {
                recordDiagnostic("OUTBOX_TERMINAL_EXPIRED")
                try deleteRowLocked(eventId: id)
            }
        }

        // 2. Delete items that reached terminal maxAttempts
        var attemptsStmt: OpaquePointer?
        if sqlite3_prepare_v2(handle, "SELECT event_id FROM outbox_items WHERE attempts >= ?;", -1, &attemptsStmt, nil) == SQLITE_OK {
            defer { sqlite3_finalize(attemptsStmt) }
            sqlite3_bind_int(attemptsStmt, 1, Int32(Self.maxAttempts))
            var exhaustedIds: [String] = []
            while sqlite3_step(attemptsStmt) == SQLITE_ROW {
                if let ptr = sqlite3_column_text(attemptsStmt, 0) {
                    exhaustedIds.append(String(cString: ptr))
                }
            }
            for id in exhaustedIds {
                recordDiagnostic("OUTBOX_TERMINAL_ATTEMPTS")
                try deleteRowLocked(eventId: id)
            }
        }

        // 3. Enforce entry count and byte budgets (evict oldest non-critical first)
        struct MetaRow {
            let eventId: String
            let critical: Bool
            let byteSize: Int
        }
        var metaStmt: OpaquePointer?
        guard sqlite3_prepare_v2(
            handle,
            "SELECT event_id, critical, byte_size FROM outbox_items ORDER BY critical ASC, captured_at ASC, event_id ASC;",
            -1,
            &metaStmt,
            nil
        ) == SQLITE_OK else {
            throw TraceraProtocolError.invalid("outbox.sqlite.limits")
        }
        defer { sqlite3_finalize(metaStmt) }

        var rows: [MetaRow] = []
        var normalBytes = 0
        var criticalBytes = 0
        while sqlite3_step(metaStmt) == SQLITE_ROW {
            guard let ptr = sqlite3_column_text(metaStmt, 0) else { continue }
            let critical = sqlite3_column_int(metaStmt, 1) != 0
            let size = Int(sqlite3_column_int64(metaStmt, 2))
            rows.append(MetaRow(eventId: String(cString: ptr), critical: critical, byteSize: size))
            if critical { criticalBytes += size } else { normalBytes += size }
        }

        var cursor = 0
        while (rows.count - cursor) > Self.maxEntries || normalBytes > Self.maxNormalBytes || criticalBytes > Self.maxCriticalBytes {
            guard cursor < rows.count else { break }
            let victim = rows[cursor]
            cursor += 1
            if victim.critical { criticalBytes -= victim.byteSize } else { normalBytes -= victim.byteSize }
            recordDiagnostic("OUTBOX_EVICTED")
            try deleteRowLocked(eventId: victim.eventId)
        }
    }

    private static func sha256(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    private func recordDiagnostic(_ code: String) {
        diagnosticCounts[code] = min(Int.max, (diagnosticCounts[code] ?? 0) + 1)
    }

    private static func protectAndExcludeFromBackup(_ input: URL, isDirectory: Bool) throws {
        var url = input
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try url.setResourceValues(values)
        #if os(iOS) || os(tvOS) || os(watchOS)
        _ = isDirectory
        try FileManager.default.setAttributes(
            [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
            ofItemAtPath: url.path
        )
        #else
        _ = isDirectory
        #endif
    }
}

public enum TraceraClock {
    public static var now: Int64 { Int64(Date().timeIntervalSince1970 * 1_000) }

    /// Unaffected by clock changes; stops while the device sleeps.
    static var uptime: Int64 { Int64(DispatchTime.now().uptimeNanoseconds / 1_000_000) }

    /// Unaffected by clock changes; keeps running while the device sleeps.
    static var elapsed: Int64 { Int64(clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW) / 1_000_000) }
}
