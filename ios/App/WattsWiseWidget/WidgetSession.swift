import Foundation
import Security

/// What the widget needs to fetch today's savings on its own: the session token, the server and the device's
/// solar setting. The app writes it (App/WidgetBridge.swift), the widget reads it. One Keychain item in a
/// group both targets share (keychain-access-groups in both entitlements), readable after the first unlock
/// so the widget can refresh on a locked phone, and never synced to iCloud or restored on another phone.
struct WidgetSession: Codable, Equatable {
    var token: String
    var apiBase: String
    var solarCount: String

    private static let service = "app.wattswise.widget"
    private static let account = "session"

    /// "<team id>.app.wattswise.shared": the team prefix comes from Info.plist (AppIdentifierPrefix = $(AppIdentifierPrefix))
    private static var accessGroup: String? {
        guard let prefix = Bundle.main.object(forInfoDictionaryKey: "AppIdentifierPrefix") as? String, !prefix.isEmpty, !prefix.hasPrefix("$") else { return nil }
        return prefix + "app.wattswise.shared"
    }

    private static func query() -> [String: Any] {
        var q: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account]
        if let group = accessGroup { q[kSecAttrAccessGroup as String] = group }
        return q
    }

    static func load() -> WidgetSession? {
        var q = query()
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &item) == errSecSuccess, let data = item as? Data else { return nil }
        return try? JSONDecoder().decode(WidgetSession.self, from: data)
    }

    /// Writes only when something changed, so every app launch doesn't wake the widget for nothing. True when it did.
    @discardableResult
    static func save(_ session: WidgetSession) -> Bool {
        if load() == session { return false }
        guard let data = try? JSONEncoder().encode(session) else { return false }
        SecItemDelete(query() as CFDictionary)
        var q = query()
        q[kSecValueData as String] = data
        q[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        return SecItemAdd(q as CFDictionary, nil) == errSecSuccess
    }

    @discardableResult
    static func clear() -> Bool {
        SecItemDelete(query() as CFDictionary) == errSecSuccess
    }
}
