import AppKit
import SwiftUI
import NoPearCoreMac

enum NPTheme {
    private static func dynamic(light: UInt32, dark: UInt32, alpha: CGFloat = 1.0) -> Color {
        Color(nsColor: NSColor(name: nil) { appearance in
            let isDark = appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            let hex = isDark ? dark : light
            let r = CGFloat((hex >> 16) & 0xFF) / 255.0
            let g = CGFloat((hex >> 8) & 0xFF) / 255.0
            let b = CGFloat(hex & 0xFF) / 255.0
            return NSColor(srgbRed: r, green: g, blue: b, alpha: alpha)
        })
    }

    static let appBg = dynamic(light: 0xFAF9F5, dark: 0x262624)
    static let sideBg = dynamic(light: 0xF5F4EE, dark: 0x1F1E1D)
    static let elevBg = dynamic(light: 0xFFFFFF, dark: 0x30302E)
    static let bubbleBg = dynamic(light: 0xF0EEE6, dark: 0x1A1A18)
    static let codeBg = dynamic(light: 0xF0EEE6, dark: 0x1D1D1B)
    static let hoverBg = dynamic(light: 0xEFEDE6, dark: 0x31302D)
    static let activeBg = dynamic(light: 0xE8E6DD, dark: 0x393834)
    static let line = dynamic(light: 0xE7E5DC, dark: 0x3A3936)
    static let lineStrong = dynamic(light: 0xD6D3C8, dark: 0x4B4A45)
    static let ink = dynamic(light: 0x1F1E1D, dark: 0xF3F1EA)
    static let subtle = dynamic(light: 0x6B6A65, dark: 0xA8A59B)
    static let faint = dynamic(light: 0x9C9A92, dark: 0x78766F)
    static let accent = dynamic(light: 0xC6613F, dark: 0xD97757)
    static let accentSoft = dynamic(light: 0xC6613F, dark: 0xD97757, alpha: 0.14)
}

struct StatusDotView: View {
    let activity: String
    var size: CGFloat = 8

    var body: some View {
        switch activity {
        case "running":
            Circle()
                .fill(Color.green)
                .frame(width: size, height: size)
                .shadow(color: Color.green.opacity(0.45), radius: 2)
        case "background":
            Circle()
                .fill(Color.cyan)
                .frame(width: size, height: size)
        case "error":
            Circle()
                .fill(Color.red)
                .frame(width: size, height: size)
        default:
            Circle()
                .strokeBorder(NPTheme.lineStrong, lineWidth: 1.25)
                .frame(width: size, height: size)
        }
    }
}

enum NPFormatters {
    private static let isoFrac: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    private static let isoPlain: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        return f
    }()

    static func parseISO(_ iso: String?) -> Date? {
        guard let iso, !iso.isEmpty else { return nil }
        return isoFrac.date(from: iso) ?? isoPlain.date(from: iso)
    }

    static func relativeTime(_ iso: String?) -> String {
        guard let date = parseISO(iso) else { return "" }
        let diff = max(0, Date().timeIntervalSince(date))
        if diff < 45 { return "刚刚" }
        let mins = Int(diff / 60)
        if mins < 60 { return "\(mins)分" }
        let hours = mins / 60
        if hours < 24 { return "\(hours)小时" }
        let days = hours / 24
        if days < 30 { return "\(days)天" }
        let months = days / 30
        return "\(months)月"
    }

    static func formatBytes(_ bytes: Int) -> String {
        if bytes < 1024 { return "\(bytes) B" }
        let kb = Double(bytes) / 1024.0
        if kb < 1024 { return String(format: "%.1f KB", kb) }
        let mb = kb / 1024.0
        return String(format: "%.1f MB", mb)
    }
}
