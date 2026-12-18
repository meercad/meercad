import UIKit
import WebKit
#if compiler(>=6.4)
import SwiftUI
#endif

/// iPhone Duo: tells the page where the fold of the inner display is while the device is partly open
/// (held like a book, or standing like a small laptop), so centred dialogs can keep off it
/// (apps/web/src/lib/fold.ts). Flat, closed and on every other device there is no active fold, and the
/// page hears `null`.
///
/// iOS reports the fold as a reserved region of kind `.division`; SwiftUI's `GeometryProxy` gives it
/// (iOS 27.1). A transparent SwiftUI view that never takes a touch lies exactly over the web view and
/// reads it. Its frame is in the web view's points, which are the page's CSS pixels (the page never
/// zooms, see `AppViewController`).
///
/// The region API exists only in the iOS 27.1 SDK (Xcode 27.1, Swift 6.4); built with an older Xcode
/// this does nothing, and the app runs as before. The deployment target stays iOS 18.
enum FoldBridge {
    private static var last: CGRect?
    private static var loading: NSKeyValueObservation?

    static func install(on webView: WKWebView, in container: UIView) {
        #if compiler(>=6.4)
        if #available(iOS 27.1, *) {
            let probe = UIHostingController(rootView: FoldProbe { [weak webView] rect in
                last = rect
                webView.map { send(rect, to: $0) }
            })
            // A page that loads again (the app's own reload after a crash of the web content) starts
            // without a fold: give it the last one when it has loaded.
            loading = webView.observe(\.isLoading, options: [.new]) { webView, change in
                if change.newValue == false { send(last, to: webView) }
            }
            probe.view.backgroundColor = .clear
            probe.view.isUserInteractionEnabled = false
            probe.view.isAccessibilityElement = false
            probe.view.accessibilityElementsHidden = true
            probe.view.translatesAutoresizingMaskIntoConstraints = false
            container.addSubview(probe.view)
            NSLayoutConstraint.activate([
                probe.view.leadingAnchor.constraint(equalTo: webView.leadingAnchor),
                probe.view.trailingAnchor.constraint(equalTo: webView.trailingAnchor),
                probe.view.topAnchor.constraint(equalTo: webView.topAnchor),
                probe.view.bottomAnchor.constraint(equalTo: webView.bottomAnchor),
            ])
            // Safe areas belong to the page; the probe measures the whole web view.
            probe.safeAreaRegions = []
        }
        #endif
    }

    /// The page keeps the last report on `window`, for when it loads after it (lib/fold.ts).
    static func send(_ rect: CGRect?, to webView: WKWebView) {
        let value = rect.map {
            "{x:\(Double($0.minX)),y:\(Double($0.minY)),width:\(Double($0.width)),height:\(Double($0.height))}"
        } ?? "null"
        let js = "window.meercadFold = \(value); window.meercadSetFold && window.meercadSetFold(\(value));"
        webView.evaluateJavaScript(js, completionHandler: nil)
    }
}

#if compiler(>=6.4)
/// Reads the active fold from the geometry and reports each change (the frame is in this view's
/// space, which is the web view's).
@available(iOS 27.1, *)
private struct FoldProbe: View {
    let report: (CGRect?) -> Void

    var body: some View {
        GeometryReader { proxy in
            // Only active regions: the fold is one only while the device is partly open. Fixed to the
            // hardware: the page lays out left to right whatever the language.
            let fold = proxy.reservedRegions(kind: .division, options: [], layoutDirectionBehavior: .fixed).first?.frame
            Color.clear
                .onChange(of: fold, initial: true) { _, rect in report(rect) }
        }
        .ignoresSafeArea()
        .allowsHitTesting(false)
    }
}
#endif
