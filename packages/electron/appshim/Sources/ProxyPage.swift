import Cocoa
import WebKit

/// An app from a self-hosted server behind an access proxy: how the shim gets the
/// proxy's cookie, keeps it in memory, and stops when told. The decisions are
/// Codecast's (installedApps/macHost.js); the words come from it; the pure parts are
/// ProxyCookies.swift. See that file for why the cookie, and never the token.
///
/// What the shim does:
///  - Its web views use a data store that writes nothing to disk, so the cookie is
///    never in a file. What the page keeps (localStorage, IndexedDB, its own cookies)
///    is gone when the app quits, like a private window: apps from codecast.sh keep
///    the store they have.
///  - At start it asks Codecast for the cookie and loads the page only once it holds it.
///  - When the page or one of its files is refused (the cookie expired) it tells
///    Codecast, which answers with a fresh cookie once, and after that with the
///    message. The shim never asks twice for one refusal and never on a timer.
///  - When Codecast says the app may not open (its headers were removed, its server
///    forgotten) it deletes the cookie, blanks the page and shows the words.
extension AppDelegate {
    /// One store for the window and the tray, in memory only.
    static let proxyDataStore = WKWebsiteDataStore.nonPersistent()

    /// Sets a web view up for the proxy: the in-memory store, and the watcher of refused files.
    func configureProxy(_ conf: WKWebViewConfiguration) {
        conf.websiteDataStore = Self.proxyDataStore
        let world = WKContentWorld.world(name: ProxyWatch.worldName)
        conf.userContentController.addUserScript(
            WKUserScript(source: ProxyWatch.script, injectionTime: .atDocumentStart, forMainFrameOnly: true, in: world))
        conf.userContentController.add(proxyWatchHandler, contentWorld: world, name: ProxyWatch.handlerName)
    }

    /// Asks Codecast for the cookie (`retry`: after a refusal), then loads the page.
    func startProxyPage(retry: Bool = false, refused status: Int = 0, kind: String = "page") {
        guard config.proxyCookie, proxy.beginAsk() else { return }
        let data: [String: Any] = retry ? ["status": status, "kind": kind] : [:]
        engine.hostCall(retry ? "proxy-retry" : "proxy-cookies", data: data) { [weak self] reply in
            guard let self else { return }
            self.proxy.endAsk()
            switch ProxyCookies.reply(from: reply, pageHost: self.config.pageUrl.host ?? "") {
            case .cookies(let cookies): self.proxyInstall(cookies)
            case .stop(let notice): self.proxyStop(notice)
            case .locked, .unavailable: break
            }
        }
    }

    /// The cookies into the store (replacing the old ones), then the page.
    func proxyInstall(_ cookies: [HTTPCookie]) {
        let store = Self.proxyDataStore.httpCookieStore
        for old in proxy.install(cookies) { store.delete(old, completionHandler: nil) }
        shimLog("proxy: \(ProxyCookies.summary(cookies))")
        pageState = nil
        // The page loads once every cookie is in the store.
        let group = DispatchGroup()
        for cookie in cookies {
            group.enter()
            store.setCookie(cookie) { group.leave() }
        }
        group.notify(queue: .main) { [weak self] in MainActor.assumeIsolated { self?.proxyLoadPage() } }
    }

    func proxyLoadPage() {
        refreshCover()
        webView.load(URLRequest(url: config.url(surface: "window")))
        trayWebView?.load(URLRequest(url: config.url(surface: "tray")))
    }

    /// Deletes the cookie and blanks the page, so nothing of the app runs on a pass it no longer holds.
    func proxyDrop(stopping: Bool) {
        let store = Self.proxyDataStore.httpCookieStore
        for cookie in proxy.drop(stopping: stopping) { store.delete(cookie, completionHandler: nil) }
        pageRetry?.invalidate()
        pageRetry = nil
        let blank = URLRequest(url: URL(string: "about:blank")!)
        webView.stopLoading()
        webView.load(blank)
        trayWebView?.stopLoading()
        trayWebView?.load(blank)
        trayPanel?.dismiss("access")
    }

    /// Codecast's words on the cover; the cookie is gone and the page is blank.
    func proxyStop(_ notice: ProxyNotice) {
        shimLog("proxy: stopped (\(notice.state))")
        proxyDrop(stopping: true)
        pageState = .proxy(notice)
        refreshCover()
    }

    /// `host-access`: the headers or the server changed. A stop drops the cookie; an ok after
    /// a stop asks for a new one.
    func proxyAccess(_ data: Any) {
        if let notice = ProxyCookies.notice(fromEvent: data) {
            proxyStop(notice)
        } else if proxy.stopped {
            // The words stay up until the new cookie is in (proxyInstall takes them down).
            startProxyPage()
        }
    }

    /// The page or a file was refused. Codecast is told once, and only while the cookie is in use.
    func proxyRefused(kind: String, status: Int) {
        guard config.proxyCookie, proxy.shouldReportRefusal else { return }
        shimLog("proxy: \(kind) refused (\(status))")
        startProxyPage(retry: true, refused: status, kind: kind)
    }

    /// The document's answer: a 401 or 403 from the page host is the proxy's refusal (or
    /// Codecast's own locked page, which the host tells apart).
    func proxyResponse(_ response: WKNavigationResponse, in view: WKWebView) {
        guard config.proxyCookie, response.isForMainFrame, view === webView, let http = response.response as? HTTPURLResponse,
              http.url?.host?.lowercased() == config.pageUrl.host?.lowercased(),
              ProxyCookies.isRefusal(status: http.statusCode) else { return }
        proxyRefused(kind: "page", status: http.statusCode)
    }

    /// The proxy answering the page's request with a redirect to its sign-in page: the shim neither
    /// opens that page nor follows it; it counts as a refusal. A link the person clicked is not one,
    /// and neither is a page that finished loading and then sent itself elsewhere.
    func proxySignIn(_ action: WKNavigationAction) -> Bool {
        guard config.proxyCookie, let url = action.request.url, action.targetFrame?.isMainFrame ?? true,
              ProxyCookies.isSignInRedirect(toOtherHost: !config.allows(url), byLink: action.navigationType == .linkActivated,
                                            loading: webView.isLoading)
        else { return false }
        if ["http", "https"].contains(url.scheme?.lowercased() ?? "") { proxyRefused(kind: "page", status: 302) }
        return true
    }

    /// The Try Again / Access Headers control of a proxy cover.
    func proxyCoverAction(_ notice: ProxyNotice) {
        if notice.headers { engine.hostCall("access-headers") } else { startProxyPage() }
    }
}

/// Receives the watcher's post from the page's own content world.
@MainActor
final class ProxyWatchHandler: NSObject, WKScriptMessageHandler {
    var onRefused: (@MainActor (Int) -> Void)?

    func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, let status = (message.body as? NSNumber)?.intValue,
              ProxyCookies.isRefusal(status: status) else { return }
        onRefused?(status)
    }
}
