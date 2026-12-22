import Foundation

enum NativeFileStateError: LocalizedError {
    case publicationPending
    var errorDescription: String? { NSLocalizedString("Publication has not completed", bundle: AppLocalization.bundle, comment: "") }
}

struct NativeFileState {
    /// Marks the export receipts of this run, so a later run can tell the exports a killed run left.
    static let launch = UUID().uuidString
    static let openedFileExtensions: Set<String> = ["risum", "risup", "charx", "risunest", "risudat"]
    let staging: URL

    /// `retained` says whether the caller keeps the request ID beyond this run to read and acknowledge the receipt.
    static func pendingReceipt(folder: String, retained: Bool) -> [String: Any] {
        ["state": "pending", "folder": folder, "launch": launch, "retained": retained]
    }

    static func discardStagedFile(_ file: URL, staging: URL) throws {
        let folder = file.resolvingSymlinksInPath().deletingLastPathComponent()
        let root = staging.resolvingSymlinksInPath()
        guard UUID(uuidString: folder.lastPathComponent) != nil,
              folder.deletingLastPathComponent() == root || folder.deletingLastPathComponent() == root.appendingPathComponent("custody", isDirectory: true) else {
            throw CocoaError(.fileReadInvalidFileName)
        }
        try FileManager.default.removeItem(at: folder)
    }

    func receiptURL(_ id: String) throws -> URL {
        guard UUID(uuidString: id) != nil else { throw CocoaError(.fileReadInvalidFileName) }
        return staging.appendingPathComponent("receipts/\(id).json")
    }

    func acknowledge(_ id: String) throws {
        let receipt = try receiptURL(id)
        guard FileManager.default.fileExists(atPath: receipt.path) else { return }
        let value = try JSONSerialization.jsonObject(with: Data(contentsOf: receipt)) as? [String: Any]
        guard ["succeeded", "cancelled", "interrupted"].contains(value?["state"] as? String ?? "") else {
            throw NativeFileStateError.publicationPending
        }
        try FileManager.default.removeItem(at: receipt)
    }

    /// Removes the staged folders that nothing of this run still needs. A pending export of an earlier run loses
    /// its folder, and its receipt is marked interrupted, or removed when no caller kept its ID. A receipt that
    /// cannot be read keeps only itself.
    func sweep(staleBefore: Date, launch: String = NativeFileState.launch) {
        let manager = FileManager.default
        let receipts = staging.appendingPathComponent("receipts", isDirectory: true)
        var protected = Set<String>()
        if manager.fileExists(atPath: receipts.path) {
            guard let files = try? manager.contentsOfDirectory(at: receipts, includingPropertiesForKeys: nil) else { return }
            for receipt in files.sorted(by: { $0.lastPathComponent < $1.lastPathComponent }) {
                guard let data = try? Data(contentsOf: receipt),
                      var value = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                      value["state"] as? String == "pending",
                      let folder = value["folder"] as? String, UUID(uuidString: folder) != nil else { continue }
                if value["launch"] as? String == launch {
                    protected.insert(folder)
                    continue
                }
                // A receipt without the field may still be named by an intent the released app stored.
                if value["retained"] as? Bool == false {
                    try? manager.removeItem(at: receipt)
                } else {
                    value["state"] = "interrupted"
                    try? JSONSerialization.data(withJSONObject: value).write(to: receipt, options: .atomic)
                }
                try? manager.removeItem(at: staging.appendingPathComponent(folder, isDirectory: true))
            }
        }
        for folder in (try? manager.contentsOfDirectory(
            at: staging,
            includingPropertiesForKeys: [.contentModificationDateKey]
        )) ?? [] {
            let modified = try? folder.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate
            if UUID(uuidString: folder.lastPathComponent) != nil
                && !protected.contains(folder.lastPathComponent)
                && modified.map({ $0 < staleBefore }) == true {
                try? manager.removeItem(at: folder)
            }
        }
    }

    func complete(_ id: String, result: [String: Any]) throws {
        let receipt = try receiptURL(id)
        var terminal = result
        terminal["state"] = result["cancelled"] as? Bool == true ? "cancelled" : "succeeded"
        try JSONSerialization.data(withJSONObject: terminal).write(to: receipt, options: .atomic)
    }

    static func lifecycleScript(_ event: String, id: String) -> String? {
        guard let data = try? JSONSerialization.data(withJSONObject: ["event": event, "id": id]),
              let detail = String(data: data, encoding: .utf8) else { return nil }
        return "window.dispatchEvent(new CustomEvent('risunest-ios-lifecycle',{detail:\(detail)}))"
    }

    /// Stages a file another app opened in RisuNest, or returns nil for a type RisuNest does not open.
    /// Its Inbox copy is removed in every case, also when staging fails.
    static func stageOpenedFile<T>(_ source: URL, inbox: URL?, stage: (URL) throws -> T) throws -> T? {
        defer { if let inbox = inbox { try? removeStagedInboxSource(source, inbox: inbox) } }
        guard openedFileExtensions.contains(source.pathExtension.lowercased()) else { return nil }
        return try stage(source)
    }

    static func removeStagedInboxSource(_ source: URL, inbox: URL) throws {
        let owned = inbox.resolvingSymlinksInPath().standardizedFileURL
        let resolved = source.resolvingSymlinksInPath().standardizedFileURL
        guard source.isFileURL, resolved.deletingLastPathComponent() == owned else { return }
        let values = try source.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
        guard values.isRegularFile == true, values.isSymbolicLink != true else { return }
        try FileManager.default.removeItem(at: source)
    }
}
