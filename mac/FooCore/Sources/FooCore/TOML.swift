/// The part of TOML the config file needs: tables, dotted and quoted keys,
/// strings, numbers, booleans, arrays and inline tables. Multi-line strings,
/// dates and arrays of tables are refused.
struct TOML {
    enum Value: Equatable {
        case string(String)
        case integer(Int)
        case float(Double)
        case boolean(Bool)
        case array([Value])
        /// A `[header]` or inline table; its keys follow as their own entries.
        case table
    }

    struct Entry {
        var path: [String]
        var value: Value
        var line: Int
    }

    private static let maxDepth = 32

    private let scalars: [Unicode.Scalar]
    private var index = 0
    private var line = 1
    private var entries: [Entry] = []
    private var defined: Set<[String]> = []

    static func parse(_ text: String) throws -> [Entry] {
        var parser = TOML(scalars: Array(text.unicodeScalars))
        try parser.document()
        return parser.entries
    }

    private var current: Unicode.Scalar? { index < scalars.count ? scalars[index] : nil }

    private func error(_ message: String) -> ConfigError {
        ConfigError(line: line, message: message)
    }

    private mutating func advance() {
        if scalars[index] == "\n" { line += 1 }
        index += 1
    }

    private mutating func eat(_ scalar: Unicode.Scalar) -> Bool {
        guard current == scalar else { return false }
        advance()
        return true
    }

    /// Skips blanks and comments, and line ends when `lines` is true.
    private mutating func skip(lines: Bool = false) {
        while let c = current {
            if c == " " || c == "\t" || c == "\r" || (lines && c == "\n") {
                advance()
            } else if c == "#" {
                while let next = current, next != "\n" { advance() }
            } else {
                return
            }
        }
    }

    private mutating func document() throws {
        var table: [String] = []
        while true {
            skip(lines: true)
            guard let c = current else { return }
            if c == "[" {
                advance()
                if current == "[" { throw error("arrays of tables are not supported") }
                table = try key()
                if !eat("]") { throw error("expected ]") }
                try define(table, .table, line)
            } else {
                try pair(in: table, depth: 0)
            }
            skip()
            if current != nil, current != "\n" { throw error("expected the end of the line") }
        }
    }

    private mutating func define(_ path: [String], _ value: Value, _ at: Int) throws {
        if !defined.insert(path).inserted { throw error("\(path.joined(separator: ".")) is defined twice") }
        entries.append(Entry(path: path, value: value, line: at))
    }

    private mutating func pair(in table: [String], depth: Int) throws {
        let at = line
        let path = table + (try key())
        if !eat("=") { throw error("expected =") }
        skip()
        if current == "{" {
            try define(path, .table, at)
            try inlineTable(path, depth: depth + 1)
        } else {
            let value = try value(depth: depth + 1)
            try define(path, value, at)
        }
    }

    /// A dotted key, with the blanks around it.
    private mutating func key() throws -> [String] {
        var parts: [String] = []
        repeat {
            skip()
            if current == "\"" || current == "'" {
                parts.append(try string())
            } else {
                let word = word()
                if word.isEmpty || word.contains(where: { $0 == "+" || $0 == ":" }) { throw error("expected a key") }
                parts.append(contentsOf: word.split(separator: ".", omittingEmptySubsequences: true).map(String.init))
                if word.hasSuffix(".") {
                    skip()
                    parts.append(try string())
                }
            }
            if parts.count > Self.maxDepth { throw error("key is too long") }
            skip()
        } while eat(".")
        return parts
    }

    private mutating func word() -> String {
        var word = String.UnicodeScalarView()
        while let c = current {
            switch c {
            case "a"..."z", "A"..."Z", "0"..."9", "_", "-", "+", ".", ":":
                word.append(c)
                advance()
            default:
                return String(word)
            }
        }
        return String(word)
    }

    private mutating func value(depth: Int) throws -> Value {
        if depth > Self.maxDepth { throw error("nested too deeply") }
        switch current {
        case "\"", "'":
            return .string(try string())
        case "[":
            advance()
            var items: [Value] = []
            while true {
                skip(lines: true)
                if eat("]") { return .array(items) }
                if current == "{" {
                    throw error("tables inside arrays are not supported")
                }
                items.append(try value(depth: depth + 1))
                skip(lines: true)
                if !eat(",") && current != "]" { throw error("expected , or ]") }
            }
        default:
            let word = word()
            if word == "true" { return .boolean(true) }
            if word == "false" { return .boolean(false) }
            let digits = word.filter { $0 != "_" }
            if let number = Int(digits) { return .integer(number) }
            if let number = Double(digits), digits.first != "." { return .float(number) }
            throw error(word.isEmpty ? "expected a value" : "\"\(word)\" is not a value; strings need quotes")
        }
    }

    private mutating func inlineTable(_ path: [String], depth: Int) throws {
        if depth > Self.maxDepth { throw error("nested too deeply") }
        advance()
        skip()
        if eat("}") { return }
        repeat {
            try pair(in: path, depth: depth)
            skip()
        } while eat(",")
        if !eat("}") { throw error("expected }") }
    }

    private mutating func string() throws -> String {
        guard let quote = current, quote == "\"" || quote == "'" else { throw error("expected a key") }
        advance()
        var result = String.UnicodeScalarView()
        while let c = current, c != "\n" {
            advance()
            if c == quote {
                if result.isEmpty, current == quote { throw error("multi-line strings are not supported") }
                return String(result)
            }
            guard c == "\\", quote == "\"" else {
                result.append(c)
                continue
            }
            let escape = current
            if escape != nil, escape != "\n" { advance() }
            switch escape {
            case "\"": result.append("\"")
            case "\\": result.append("\\")
            case "n": result.append("\n")
            case "t": result.append("\t")
            case "r": result.append("\r")
            case "u", "U":
                var code: UInt32 = 0
                for _ in 0..<(escape == "u" ? 4 : 8) {
                    guard let digit = current.flatMap({ Character($0).hexDigitValue }) else {
                        throw error("bad \\u escape")
                    }
                    code = code &* 16 &+ UInt32(digit)
                    advance()
                }
                guard let scalar = Unicode.Scalar(code) else { throw error("bad \\u escape") }
                result.append(scalar)
            default: throw error("unsupported escape")
            }
        }
        throw error("unterminated string")
    }
}
