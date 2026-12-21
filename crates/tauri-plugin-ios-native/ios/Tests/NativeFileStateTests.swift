import Foundation
import XCTest
@testable import tauri_plugin_ios_native

final class NativeFileStateTests: XCTestCase {
    private var root: URL!
    override func setUpWithError() throws {
        root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root.appendingPathComponent("receipts"), withIntermediateDirectories: true)
    }
    override func tearDownWithError() throws { try FileManager.default.removeItem(at: root) }

    func testTerminalAcknowledgement() throws {
        let state = NativeFileState(staging: root)
        for cancelled in [false, true] {
            let id = UUID().uuidString
            try state.complete(id, result: ["cancelled": cancelled])
            XCTAssertTrue(FileManager.default.fileExists(atPath: try state.receiptURL(id).path))
            try state.acknowledge(id)
            XCTAssertFalse(FileManager.default.fileExists(atPath: try state.receiptURL(id).path))
        }
    }
    func testPendingAndInvalidIdentifiersStayProtected() throws {
        let state = NativeFileState(staging: root)
        let id = UUID().uuidString
        let receipt = try state.receiptURL(id)
        let pending = Data("{\"state\":\"pending\"}".utf8)
        try pending.write(to: receipt)
        XCTAssertThrowsError(try state.acknowledge(id))
        XCTAssertThrowsError(try state.acknowledge("../outside"))
        let receipts = root.appendingPathComponent("receipts")
        let saved = root.appendingPathComponent("saved-receipts")
        try FileManager.default.moveItem(at: receipts, to: saved)
        try Data([1]).write(to: receipts)
        XCTAssertThrowsError(try state.complete(id, result: ["cancelled": false]))
        try FileManager.default.removeItem(at: receipts)
        try FileManager.default.moveItem(at: saved, to: receipts)
        XCTAssertEqual(try Data(contentsOf: receipt), pending)
    }
    func testSweepInterruptsExportsOfEarlierLaunchesAndPassesOverAnUnreadableReceipt() throws {
        let state = NativeFileState(staging: root)
        let manager = FileManager.default
        func folder(old: Bool) throws -> String {
            let name = UUID().uuidString
            let url = root.appendingPathComponent(name, isDirectory: true)
            try manager.createDirectory(at: url, withIntermediateDirectories: true)
            try Data([1]).write(to: url.appendingPathComponent("backup.risunest"))
            if old { try manager.setAttributes([.modificationDate: Date(timeIntervalSince1970: 0)], ofItemAtPath: url.path) }
            return name
        }
        func receipt(_ value: [String: Any]) throws -> String {
            let id = UUID().uuidString
            try JSONSerialization.data(withJSONObject: value).write(to: try state.receiptURL(id))
            return id
        }
        let current = try folder(old: true)
        let earlier = try folder(old: false)
        let legacy = try folder(old: false)
        // Old enough to go, and named by no receipt.
        _ = try folder(old: true)
        let recent = try folder(old: false)
        let currentId = try receipt(NativeFileState.pendingReceipt(folder: current, retained: false))
        let earlierId = try receipt(["state": "pending", "folder": earlier, "launch": "earlier", "retained": true])
        // A receipt the released app wrote has no launch.
        let legacyId = try receipt(["state": "pending", "folder": legacy])
        // Sorted before the others, so an unreadable receipt that stopped the sweep would leave them all.
        let unreadable = root.appendingPathComponent("receipts/00000000-0000-4000-8000-000000000000.json")
        try Data("{".utf8).write(to: unreadable)

        state.sweep(staleBefore: Date().addingTimeInterval(-60))

        let left = Set(try manager.contentsOfDirectory(atPath: root.path))
        XCTAssertEqual(left, [current, recent, "receipts"])
        XCTAssertTrue(manager.fileExists(atPath: unreadable.path))
        for id in [earlierId, legacyId] {
            let value = try JSONSerialization.jsonObject(with: Data(contentsOf: try state.receiptURL(id))) as? [String: Any]
            XCTAssertEqual(value?["state"] as? String, "interrupted")
            try state.acknowledge(id)
            XCTAssertFalse(manager.fileExists(atPath: try state.receiptURL(id).path))
        }

        // At the next launch, the export of a caller that kept no ID leaves with its receipt.
        state.sweep(staleBefore: Date().addingTimeInterval(-60), launch: "next")
        XCTAssertFalse(manager.fileExists(atPath: try state.receiptURL(currentId).path))
        XCTAssertEqual(Set(try manager.contentsOfDirectory(atPath: root.path)), [recent, "receipts"])
    }
    func testAnOpenedFileLeavesTheInboxWhenStagedRefusedOrFailed() throws {
        let inbox = root.appendingPathComponent("Inbox", isDirectory: true)
        try FileManager.default.createDirectory(at: inbox, withIntermediateDirectories: true)
        let staged = inbox.appendingPathComponent("staged.charx")
        let failed = inbox.appendingPathComponent("failed.risup")
        let refused = inbox.appendingPathComponent("refused.txt")
        for file in [staged, failed, refused] { try Data([1]).write(to: file) }
        XCTAssertEqual(try NativeFileState.stageOpenedFile(staged, inbox: inbox) { _ in "copy" }, "copy")
        XCTAssertThrowsError(try NativeFileState.stageOpenedFile(failed, inbox: inbox) { _ -> String in throw CocoaError(.fileReadUnknown) })
        XCTAssertNil(try NativeFileState.stageOpenedFile(refused, inbox: inbox) { _ -> String in XCTFail("refused type staged"); return "" })
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: inbox.path), [])
    }
    func testLifecycleEventCarriesEscapedDetachedValues() throws {
        let script = try XCTUnwrap(NativeFileState.lifecycleScript("expired", id: "quote'\""))
        XCTAssertTrue(script.hasPrefix("window.dispatchEvent(new CustomEvent('risunest-ios-lifecycle',{detail:"))
        XCTAssertTrue(script.contains("\\\""))
    }
    func testOnlyDirectOwnedInboxFilesAreRemoved() throws {
        let inbox = root.appendingPathComponent("Inbox", isDirectory: true)
        try FileManager.default.createDirectory(at: inbox, withIntermediateDirectories: true)
        let owned = inbox.appendingPathComponent("synthetic.charx")
        let external = root.appendingPathComponent("external.charx")
        let link = inbox.appendingPathComponent("link.charx")
        try Data([1]).write(to: owned)
        try Data([2]).write(to: external)
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: external)
        try NativeFileState.removeStagedInboxSource(external, inbox: inbox)
        try NativeFileState.removeStagedInboxSource(link, inbox: inbox)
        XCTAssertTrue(FileManager.default.fileExists(atPath: external.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: link.path))
        try NativeFileState.removeStagedInboxSource(owned, inbox: inbox)
        XCTAssertFalse(FileManager.default.fileExists(atPath: owned.path))
    }
    func testDiscardAcceptsLegacyAndCustodyCopiesButRefusesOtherNestedFolders() throws {
        for parent in [root!, root.appendingPathComponent("custody")] {
            let folder = parent.appendingPathComponent(UUID().uuidString)
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            let source = folder.appendingPathComponent("source.risudat")
            try Data([1]).write(to: source)
            try NativeFileState.discardStagedFile(source, staging: root)
            XCTAssertFalse(FileManager.default.fileExists(atPath: folder.path))
        }
        for parent in [root.appendingPathComponent("unrelated"), root.appendingPathComponent("custody/nested")] {
            let folder = parent.appendingPathComponent(UUID().uuidString)
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            let source = folder.appendingPathComponent("source.risudat")
            try Data([2]).write(to: source)
            XCTAssertThrowsError(try NativeFileState.discardStagedFile(source, staging: root))
            XCTAssertEqual(try Data(contentsOf: source), Data([2]))
        }
    }
}
