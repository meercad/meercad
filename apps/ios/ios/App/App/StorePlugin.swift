import Capacitor
import Foundation
import StoreKit
import UIKit

/// The App Store side of the app: where the installed app came from (TestFlight and Xcode installs carry
/// a sandbox receipt, App Store downloads a production one) and meerCAD Pro (see StoreCore): the products
/// with their prices, buying, restoring, the products in force, and the App Store's own page to manage
/// or cancel a subscription. Changes that arrive on their own (a renewal, a purchase on another device,
/// a refund) come as the "entitlements" event.
@objc(StorePlugin)
public class StorePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "StorePlugin"
    public let jsName = "Store"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "environment", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "products", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "entitlements", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "purchase", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "restore", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "manage", returnType: CAPPluginReturnPromise),
    ]

    public override func load() {
        StoreCore.listen { [weak self] active in
            self?.notifyListeners("entitlements", data: ["active": active])
        }
    }

    @objc func environment(_ call: CAPPluginCall) {
        let sandbox = Bundle.main.appStoreReceiptURL?.lastPathComponent == "sandboxReceipt"
        call.resolve(["environment": sandbox ? "sandbox" : "production"])
    }

    @objc func products(_ call: CAPPluginCall) {
        run(call) { ["products": try await StoreCore.products()] }
    }

    @objc func entitlements(_ call: CAPPluginCall) {
        run(call) { ["active": await StoreCore.active()] }
    }

    @objc func purchase(_ call: CAPPluginCall) {
        guard let id = call.getString("id") else { return call.reject("no product") }

        run(call) { try await StoreCore.purchase(id) }
    }

    @objc func restore(_ call: CAPPluginCall) {
        run(call) { try await StoreCore.restore() }
    }

    /// The App Store's sheet for the user's subscriptions (change the plan, cancel).
    @objc func manage(_ call: CAPPluginCall) {
        run(call) {
            let scene = await MainActor.run { self.bridge?.viewController?.view.window?.windowScene }

            if let scene {
                try await AppStore.showManageSubscriptions(in: scene)
            } else if let url = URL(string: "https://apps.apple.com/account/subscriptions") {
                _ = await MainActor.run { UIApplication.shared.open(url) }
            }

            return [:]
        }
    }

    private func run(_ call: CAPPluginCall, _ body: @escaping () async throws -> [String: Any]) {
        Task {
            do {
                call.resolve(try await body())
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }
}
