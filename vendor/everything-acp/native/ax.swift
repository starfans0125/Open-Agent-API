import AppKit
import ApplicationServices
import Foundation

func attribute(_ node: AXUIElement, _ key: String) throws -> CFTypeRef? {
    var value: CFTypeRef?
    let error = AXUIElementCopyAttributeValue(node, key as CFString, &value)
    return try optionalAttribute(error, value, key: key)
}
func text(_ node: AXUIElement, _ key: String) throws -> String {
    try attribute(node, key) as? String ?? ""
}
func enabled(_ node: AXUIElement) throws -> Bool {
    (try attribute(node, kAXEnabledAttribute) as? NSNumber)?.boolValue ?? false
}
func children(_ node: AXUIElement) throws -> [AXUIElement] {
    guard let value = try attribute(node, kAXChildrenAttribute) else { return [] }
    guard let children = value as? [AXUIElement] else { throw Failure(message: "Invalid accessibility children") }
    return children
}
func describe(_ node: AXUIElement) throws -> [String: Any] {
    try ["role": text(node, kAXRoleAttribute), "title": text(node, kAXTitleAttribute),
         "description": text(node, kAXDescriptionAttribute), "identifier": text(node, kAXIdentifierAttribute),
         "value": text(node, kAXValueAttribute), "enabled": enabled(node)]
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
    let tree = try observeTree(AXUIElementCreateApplication(app.processIdentifier), children: children)
    if action == "snapshot" { return try ["nodes": tree.nodes.map(describe), "complete": tree.complete] }
    guard tree.complete else { throw Failure(message: "Accessibility tree exceeds the selector search limits") }
    guard let selector = request["selector"] as? [String: Any] else { throw Failure(message: "Missing selector") }
    let attributes = [("role", kAXRoleAttribute), ("title", kAXTitleAttribute),
                      ("description", kAXDescriptionAttribute), ("identifier", kAXIdentifierAttribute)]
    let matches = try tree.nodes.filter { node in
        try attributes.allSatisfy { key, attr in
            guard let expected = selector[key] as? String else { return true }
            return try text(node, attr) == expected
        }
    }
    let match = try selectMatch(matches, index: selector["index"] as? Int)
    if action == "exists" { return try ["exists": match != nil, "enabled": match.map(enabled) ?? false] }
    guard let node = match else { throw Failure(message: "No accessibility element matches the selected index or attributes") }
    if action == "set" {
        guard let value = request["value"] as? String else { throw Failure(message: "Missing value") }
        guard AXUIElementSetAttributeValue(node, kAXValueAttribute as CFString, value as CFString) == .success else {
            throw Failure(message: "Element does not allow setting its value")
        }
    } else if action == "press" {
        guard AXUIElementPerformAction(node, kAXPressAction as CFString) == .success else {
            throw Failure(message: "Element does not support AXPress")
        }
    } else if action == "get" {
        return try ["value": text(node, kAXValueAttribute), "title": text(node, kAXTitleAttribute)]
    } else { throw Failure(message: "Unknown accessibility action") }
    // A press can remove its own control; do not read it again after the action.
    return [:]
}
@main struct Helper {
    static func main() {
        do {
            let data = try JSONSerialization.data(withJSONObject: run(), options: [.sortedKeys])
            FileHandle.standardOutput.write(data)
        } catch {
            let message = (error as? Failure)?.message ?? "Accessibility operation failed"
            let data = try! JSONSerialization.data(withJSONObject: ["error": message])
            FileHandle.standardOutput.write(data)
            exit(1)
        }
    }
}
