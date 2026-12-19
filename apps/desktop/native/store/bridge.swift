import Foundation

/// The Mac App Store build's side of meerCAD Pro: StoreCore (shared with the iPhone and iPad app) behind
/// two C functions that store.mm hands to Node. Answers are JSON text; `done` may be called on any thread.
///
///   meercad_store_call(method, arg, ctx, done)   products | entitlements | purchase (arg: product id) | restore
///   meercad_store_listen(ctx, done)              the products in force whenever they change on their own

public typealias StoreDone = @convention(c) (UnsafeMutableRawPointer?, UnsafePointer<CChar>?, UnsafePointer<CChar>?) -> Void

private func json(_ value: [String: Any]) -> String {
    guard let data = try? JSONSerialization.data(withJSONObject: value) else { return "{}" }

    return String(decoding: data, as: UTF8.self)
}

@_cdecl("meercad_store_call")
public func meercadStoreCall(
    _ method: UnsafePointer<CChar>,
    _ arg: UnsafePointer<CChar>?,
    _ ctx: UnsafeMutableRawPointer?,
    _ done: StoreDone
) {
    let name = String(cString: method)
    let value = arg.map { String(cString: $0) }
    let context = UInt(bitPattern: ctx)

    Task.detached {
        let ctx = UnsafeMutableRawPointer(bitPattern: context)

        do {
            let out: [String: Any]

            switch name {
            case "products": out = ["products": try await StoreCore.products()]
            case "entitlements": out = ["active": await StoreCore.active()]
            case "purchase": out = try await StoreCore.purchase(value ?? "")
            case "restore": out = try await StoreCore.restore()
            default: throw NSError(domain: "meerCAD", code: 1, userInfo: [NSLocalizedDescriptionKey: "unknown \(name)"])
            }

            json(out).withCString { done(ctx, $0, nil) }
        } catch {
            error.localizedDescription.withCString { done(ctx, nil, $0) }
        }
    }
}

@_cdecl("meercad_store_listen")
public func meercadStoreListen(_ ctx: UnsafeMutableRawPointer?, _ done: StoreDone) {
    let context = UInt(bitPattern: ctx)

    StoreCore.listen { active in
        json(["active": active]).withCString { done(UnsafeMutableRawPointer(bitPattern: context), $0, nil) }
    }
}
