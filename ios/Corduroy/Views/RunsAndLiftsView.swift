import SwiftUI
import WebKit

/// "Runs and lifts": the resort's own status page, opened in the app like any visit to it. Once
/// the page has loaded and the rider is looking at it, the app reads the run and lift lists on it
/// and shares them with the group (once per visit, and again after Refresh).
struct RunsAndLiftsView: View {
    let target: StatusPage.Target
    let share: (ResortStatusIn) async -> Bool
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @StateObject private var page = StatusPageModel()

    var body: some View {
        NavigationStack {
            WebViewHost(webView: page.webView)
                .ignoresSafeArea(edges: .bottom)
                .overlay(alignment: .top) {
                    if page.loading {
                        ProgressView(value: max(0.05, page.progress))
                            .progressViewStyle(.linear)
                    }
                }
                .overlay {
                    if page.failed { failed }
                }
                .overlay(alignment: .bottom) {
                    if page.sharedNote { sharedNote }
                }
                .animation(.easeInOut(duration: 0.25), value: page.sharedNote)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .principal) {
                        VStack(spacing: 0) {
                            Text("Runs and lifts").font(.headline)
                            Text(target.resort.name).font(.caption).foregroundStyle(.secondary)
                        }
                        .accessibilityElement(children: .combine)
                    }
                    ToolbarItem(placement: .navigationBarLeading) {
                        Button {
                            page.refresh()
                        } label: {
                            Image(systemName: "arrow.clockwise")
                        }
                        .accessibilityIdentifier("refresh-status")
                        .accessibilityLabel("Refresh")
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Done") { dismiss() }
                            .accessibilityIdentifier("done")
                    }
                }
        }
        .onAppear {
            page.open(target, share: share)
            page.setViewing(scenePhase == .active)
        }
        .onDisappear { page.setViewing(false) }
        .onChange(of: scenePhase) { phase in page.setViewing(phase == .active) }
    }

    private var failed: some View {
        VStack(spacing: 14) {
            Text("The page didn't open.")
                .hesh(17, .bold)
                .foregroundStyle(Hesh.text)
            Text("Check your signal and try again.")
                .hesh(15)
                .foregroundStyle(Hesh.muted)
            Button("Try again") { page.refresh() }
                .buttonStyle(HeshButtonStyle(kind: .primary))
                .frame(maxWidth: 220)
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Hesh.page)
    }

    private var sharedNote: some View {
        Label("Shared with the group", systemImage: "checkmark")
            .hesh(13.5, .semibold)
            .foregroundStyle(.white)
            .padding(.horizontal, 14)
            .padding(.vertical, 9)
            .background(Capsule().fill(Hesh.text).shadow(color: .black.opacity(0.25), radius: 10, y: 6))
            .padding(.bottom, 18)
            .transition(.opacity)
            .allowsHitTesting(false)  // the page's own buttons underneath still work
            .accessibilityIdentifier("status-shared")
    }
}

/// Owns the web view for one visit and decides when to read the page.
@MainActor
final class StatusPageModel: NSObject, ObservableObject {
    @Published private(set) var loading = false
    @Published private(set) var progress = 0.0
    @Published private(set) var failed = false
    @Published private(set) var sharedNote = false

    /// The ordinary web view setup: the system's own browser identity and the app's lasting website
    /// data, so the visit looks like any other.
    let webView: WKWebView = {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        let view = WKWebView(frame: .zero, configuration: config)
        view.allowsBackForwardNavigationGestures = true
        return view
    }()

    private var target: StatusPage.Target?
    private var share: ((ResortStatusIn) async -> Bool)?
    /// The load we started (opening the screen, Refresh), until its page has committed.
    private var started: WKNavigation?
    /// Where that load landed after any redirects: the status page as the site serves it.
    private var landed: URL?
    /// This visit still owes the group a share (set on open and on Refresh, cleared once shared).
    private var due = false
    /// The status page has finished loading and has not been read yet.
    private var ready = false
    private var loadedAt: Int64 = 0
    private var viewing = false
    private var reading = false
    private var watchers: [NSKeyValueObservation] = []
    private var noteTask: Task<Void, Never>?

    override init() {
        super.init()
        webView.navigationDelegate = self
        webView.uiDelegate = self
        watchers = [
            webView.observe(\.estimatedProgress) { [weak self] view, _ in
                let p = view.estimatedProgress
                Task { @MainActor in self?.progress = p }
            },
            webView.observe(\.isLoading) { [weak self] view, _ in
                let busy = view.isLoading
                Task { @MainActor in self?.loading = busy }
            },
        ]
    }

    func open(_ target: StatusPage.Target, share: @escaping (ResortStatusIn) async -> Bool) {
        guard self.target == nil else { return }
        self.target = target
        self.share = share
        load()
    }

    /// Loads the status page again (from wherever the rider has wandered on the site) and shares
    /// it again once it is up.
    func refresh() {
        load()
    }

    func setViewing(_ on: Bool) {
        viewing = on
        readIfDue()
    }

    private func load() {
        guard let target else { return }
        failed = false
        ready = false
        due = true
        landed = nil
        started = webView.load(URLRequest(url: target.url))
    }

    /// The status page itself: where our load landed, or the address we opened.
    private func isStatusPage(_ url: URL?) -> Bool {
        guard let url, let target else { return false }
        if let landed, Self.samePage(landed, url) { return true }
        return Self.samePage(target.url, url)
    }

    static func samePage(_ a: URL, _ b: URL) -> Bool {
        func trimmed(_ p: String) -> String { p.count > 1 && p.hasSuffix("/") ? String(p.dropLast()) : p }
        return a.host?.lowercased() == b.host?.lowercased()
            && trimmed(a.path).lowercased() == trimmed(b.path).lowercased()
    }

    private func readIfDue() {
        guard due, ready, viewing, !reading, let target else { return }
        reading = true
        Task { await read(target, attempt: 1) }
    }

    private func read(_ target: StatusPage.Target, attempt: Int) async {
        let json = await evaluate(TerrainStatusFeed.script)
        let status = TerrainStatusFeed.read(json: json, sourceURL: target.url.absoluteString, loadedAt: loadedAt,
                                            timeZone: TimeZone(identifier: target.resort.timezone))
        guard let status else {
            // The page may still be filling in its lists: look twice more, then leave it.
            if attempt < 3 && ready && viewing {
                try? await Task.sleep(nanoseconds: 1_500_000_000)
                if ready && viewing && due { return await read(target, attempt: attempt + 1) }
            }
            ready = false
            reading = false
            return
        }
        ready = false
        if await share?(status) == true {
            due = false
            showNote()
        }
        reading = false
    }

    private func evaluate(_ script: String) async -> String {
        await withCheckedContinuation { done in
            webView.evaluateJavaScript(script) { result, _ in
                done.resume(returning: result as? String ?? "")
            }
        }
    }

    private func showNote() {
        noteTask?.cancel()
        sharedNote = true
        noteTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 4_000_000_000)
            guard !Task.isCancelled else { return }
            self?.sharedNote = false
        }
    }
}

extension StatusPageModel: WKNavigationDelegate, WKUIDelegate {
    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        guard let started, navigation === started else { return }
        landed = webView.url
        self.started = nil
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        failed = false
        guard due, isStatusPage(webView.url) else { return }
        ready = true
        loadedAt = Int64((Date().timeIntervalSince1970 * 1000).rounded())
        readIfDue()
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        loadFailed(navigation, error)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        loadFailed(navigation, error)
    }

    private func loadFailed(_ navigation: WKNavigation?, _ error: Error) {
        // Only our own load counts; a load that was replaced by another one is not a failure.
        guard let started, navigation === started, (error as NSError).code != NSURLErrorCancelled else { return }
        self.started = nil
        failed = true
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        webView.reload()
    }

    /// Links that open a new window open here instead.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if navigationAction.targetFrame == nil { webView.load(navigationAction.request) }
        return nil
    }
}

/// Shows a web view owned by someone else.
struct WebViewHost: UIViewRepresentable {
    let webView: WKWebView

    func makeUIView(context: Context) -> WKWebView { webView }
    func updateUIView(_ uiView: WKWebView, context: Context) {}
}
