import AppKit
import ApplicationServices
import Foundation

struct Failure: Error { let message: String }
func attribute(_ node: AXUIElement, _ key: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(node, key as CFString, &value) == .success else { return nil }
    return value
}
func text(_ node: AXUIElement, _ key: String) -> String {
    guard let value = attribute(node, key) else { return "" }
    return value as? String ?? ""
}
func bool(_ node: AXUIElement, _ key: String) -> Bool {
    (attribute(node, key) as? NSNumber)?.boolValue ?? false
}
func nodes(_ root: AXUIElement) -> [AXUIElement] {
    var found: [AXUIElement] = [], queue: [(AXUIElement, Int)] = [(root, 0)]
    while !queue.isEmpty && found.count < 4000 {
        let (node, depth) = queue.removeFirst()
        if found.contains(where: { CFEqual($0, node) }) { continue }
        found.append(node)
        if depth < 25, let children = attribute(node, kAXChildrenAttribute) as? [AXUIElement] {
            queue.append(contentsOf: children.map { ($0, depth + 1) })
        }
    }
    return found
}
func describe(_ node: AXUIElement) -> [String: Any] {
    ["role": text(node, kAXRoleAttribute), "title": text(node, kAXTitleAttribute),
     "description": text(node, kAXDescriptionAttribute), "identifier": text(node, kAXIdentifierAttribute),
     "value": text(node, kAXValueAttribute), "enabled": bool(node, kAXEnabledAttribute)]
}
func run() throws -> [String: Any] {
    let data = FileHandle.standardInput.readDataToEndOfFile()
    guard let request = try JSONSerialization.jsonObject(with: data) as? [String: Any],
          let bundle = request["bundleId"] as? String,
          let action = request["action"] as? String else { throw Failure(message: "Invalid accessibility request") }
    guard AXIsProcessTrusted() else { throw Failure(message: "Accessibility permission required for the wrapper host") }
    guard let app = NSRunningApplication.runningApplications(withBundleIdentifier: bundle).first else {
        throw Failure(message: "Target app is not running; open it before using the wrapper")
    }
    let all = nodes(AXUIElementCreateApplication(app.processIdentifier))
    if action == "snapshot" { return ["nodes": all.map(describe)] }
    guard let selector = request["selector"] as? [String: Any] else { throw Failure(message: "Missing selector") }
    let attributes = ["role": kAXRoleAttribute, "title": kAXTitleAttribute,
                      "description": kAXDescriptionAttribute, "identifier": kAXIdentifierAttribute]
    let matches = all.filter { node in
        attributes.allSatisfy { key, attr in
            guard let expected = selector[key] as? String else { return true }
            return text(node, attr) == expected
        }
    }
    if action == "exists" { return ["exists": !matches.isEmpty, "enabled": matches.contains { bool($0, kAXEnabledAttribute) }] }
    let node: AXUIElement
    if let index = selector["index"] as? Int {
        guard matches.indices.contains(index) else { throw Failure(message: "Accessibility selector index is out of range") }
        node = matches[index]
    }
    else if matches.count == 1 { node = matches[0] }
    else { throw Failure(message: "Accessibility selector must match exactly one element (found \(matches.count))") }
    if action == "set" {
        guard let value = request["value"] as? String else { throw Failure(message: "Missing value") }
        guard AXUIElementSetAttributeValue(node, kAXValueAttribute as CFString, value as CFString) == .success else {
            throw Failure(message: "Element does not allow setting its value")
        }
    } else if action == "press" {
        guard AXUIElementPerformAction(node, kAXPressAction as CFString) == .success else {
            throw Failure(message: "Element does not support AXPress")
        }
    } else if action != "get" { throw Failure(message: "Unknown accessibility action") }
    return describe(node)
}
do {
    let data = try JSONSerialization.data(withJSONObject: run(), options: [.sortedKeys])
    FileHandle.standardOutput.write(data)
} catch {
    let message = (error as? Failure)?.message ?? "Accessibility operation failed"
    let data = try! JSONSerialization.data(withJSONObject: ["error": message])
    FileHandle.standardOutput.write(data)
    exit(1)
}
