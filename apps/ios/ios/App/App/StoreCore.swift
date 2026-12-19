import Foundation
import StoreKit

/// meerCAD Pro through the App Store (StoreKit 2), shared by the iPhone and iPad app (StorePlugin) and the
/// Mac App Store build (apps/desktop/native/store). Both are the same app record, so one purchase counts on
/// every device signed in with the same Apple ID.
///
/// Three products: a monthly and a yearly auto-renewing subscription in one subscription group, and a
/// one-time lifetime purchase (non-consumable). Every answer is a plain dictionary, ready for JSON.
enum StoreCore {
    static let monthly = "app.meercad.pro.monthly"
    static let yearly = "app.meercad.pro.yearly"
    static let lifetime = "app.meercad.pro.lifetime"
    static let all = [monthly, yearly, lifetime]

    private static var listening: Task<Void, Never>?

    /// Finishes transactions that arrive outside a purchase (renewals, Ask to Buy, a purchase on another
    /// device, refunds) and reports the products in force after each. Started once, early.
    static func listen(_ changed: @escaping ([String]) -> Void) {
        guard listening == nil else { return }

        listening = Task.detached {
            for await update in Transaction.updates {
                if case .verified(let transaction) = update { await transaction.finish() }
                changed(await active())
            }
        }
    }

    /// The products for sale, with their prices as the App Store shows them in the user's storefront.
    static func products() async throws -> [[String: Any]] {
        let found = try await Product.products(for: all)

        return all.compactMap { id in found.first { $0.id == id } }.map { product in
            var out: [String: Any] = [
                "id": product.id,
                "name": product.displayName,
                "price": product.displayPrice,
                "kind": product.id == lifetime ? "lifetime" : product.id == yearly ? "yearly" : "monthly",
            ]

            if let offer = product.subscription?.introductoryOffer, offer.paymentMode == .freeTrial {
                out["trialDays"] = days(offer.period)
            }

            return out
        }
    }

    private static func days(_ period: Product.SubscriptionPeriod) -> Int {
        switch period.unit {
        case .day: return period.value
        case .week: return period.value * 7
        case .month: return period.value * 30
        case .year: return period.value * 365
        @unknown default: return period.value
        }
    }

    /// The meerCAD Pro products in force now: a subscription not expired, the lifetime purchase, none refunded.
    static func active() async -> [String] {
        var ids: [String] = []

        for await entitlement in Transaction.currentEntitlements {
            guard case .verified(let transaction) = entitlement, all.contains(transaction.productID) else { continue }
            if transaction.revocationDate != nil { continue }
            if let end = transaction.expirationDate, end < Date() { continue }

            ids.append(transaction.productID)
        }

        return ids
    }

    /// Buys a product. "purchased", "cancelled" or "pending" (waits for a parent's approval or the bank).
    static func purchase(_ id: String) async throws -> [String: Any] {
        guard let product = try await Product.products(for: [id]).first else {
            throw StoreError.unknownProduct(id)
        }

        let result: String

        switch try await product.purchase() {
        case .success(let verification):
            guard case .verified(let transaction) = verification else { throw StoreError.unverified }
            await transaction.finish()
            result = "purchased"
        case .userCancelled:
            result = "cancelled"
        case .pending:
            result = "pending"
        @unknown default:
            result = "cancelled"
        }

        return ["result": result, "active": await active()]
    }

    /// "Restore purchases": asks the App Store for this Apple ID's purchases (it may ask to sign in).
    static func restore() async throws -> [String: Any] {
        try await AppStore.sync()

        return ["active": await active()]
    }

    enum StoreError: LocalizedError {
        case unknownProduct(String)
        case unverified

        var errorDescription: String? {
            switch self {
            case .unknownProduct(let id): return "The App Store does not offer \(id)."
            case .unverified: return "The App Store could not confirm the purchase."
            }
        }
    }
}
