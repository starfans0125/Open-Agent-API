import ApplicationServices

struct Failure: Error { let message: String }

// Missing optional attributes are normal. A busy, inaccessible or vanished app
// is not evidence that an attribute (or a subtree) is absent.
func optionalAttribute(_ error: AXError, _ value: CFTypeRef?, key: String) throws -> CFTypeRef? {
    switch error {
    case .success:
        guard let value else { throw Failure(message: "Accessibility attribute read returned no value for \(key)") }
        return value
    case .attributeUnsupported, .noValue: return nil
    default: throw Failure(message: "Could not read accessibility attribute \(key) (AX error \(error.rawValue))")
    }
}

func observeTree<Node: Hashable>(_ root: Node, limit: Int = 4000, depthLimit: Int = 25,
                                 children: (Node) throws -> [Node]) rethrows -> (nodes: [Node], complete: Bool) {
    var queue = [(root, 0)], seen: Set<Node> = [root], cursor = 0, complete = true
    while cursor < queue.count {
        let (node, depth) = queue[cursor]
        cursor += 1
        for child in try children(node) where !seen.contains(child) {
            guard depth < depthLimit && queue.count < limit else { complete = false; break }
            seen.insert(child)
            queue.append((child, depth + 1))
        }
    }
    return (queue.map { $0.0 }, complete)
}

func selectMatch<Node>(_ matches: [Node], index: Int?) throws -> Node? {
    if let index { return matches.indices.contains(index) ? matches[index] : nil }
    guard matches.count <= 1 else {
        throw Failure(message: "Accessibility selector matches multiple elements; narrow it or specify an index")
    }
    return matches.first
}
