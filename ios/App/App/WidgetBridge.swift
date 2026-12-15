import Capacitor
import WidgetKit

/// Hands the session to the Home and Lock Screen widget (WattsWiseWidget) and tells it to refresh.
/// app/utils/native.ts calls this on launch, on log in and log out, and when the solar setting changes.
@objc(WidgetBridgePlugin)
public class WidgetBridgePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "WidgetBridgePlugin"
    public let jsName = "WidgetBridge"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "setSession", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clear", returnType: CAPPluginReturnPromise),
    ]

    @objc func setSession(_ call: CAPPluginCall) {
        guard let token = call.getString("token"), !token.isEmpty, let apiBase = call.getString("apiBase"), apiBase.hasPrefix("https://") else {
            call.reject("A token and an https apiBase are required")
            return
        }
        let session = WidgetSession(token: token, apiBase: apiBase, solarCount: call.getString("solarCount") ?? "house")
        if WidgetSession.save(session) { WidgetCenter.shared.reloadAllTimelines() }
        call.resolve()
    }

    @objc func clear(_ call: CAPPluginCall) {
        if WidgetSession.clear() { WidgetCenter.shared.reloadAllTimelines() }
        call.resolve()
    }
}
