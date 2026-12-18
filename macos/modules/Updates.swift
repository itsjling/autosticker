import Foundation
import Sparkle

private final class UpdateDelegate: NSObject, SPUUpdaterDelegate {
    private let feedOverride: String?

    init(feedOverride: String?) {
        self.feedOverride = feedOverride
        super.init()
    }

    func feedURLString(for updater: SPUUpdater) -> String? {
        feedOverride
    }
}

// One per process: each window's session creates its own ExactModule.
private final class UpdateHost {
    static let shared = UpdateHost()

    private let delegate: UpdateDelegate
    private let controller: SPUStandardUpdaterController
    private var started: Bool

    private init() {
        let isDev = (Bundle.main.bundleIdentifier ?? "").hasSuffix(".dev")
        let envFeed = ProcessInfo.processInfo.environment["AUTOSTICKER_UPDATE_FEED_URL"]?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let feedOverride = (isDev && envFeed?.isEmpty == false) ? envFeed : nil
        delegate = UpdateDelegate(feedOverride: feedOverride)
        // Production starts Sparkle on launch for automatic checks; dev builds wait for a
        // manual check (or an explicit AUTOSTICKER_UPDATE_FEED_URL) so tests stay deterministic.
        let autoStart = !isDev || feedOverride != nil
        controller = SPUStandardUpdaterController(
            startingUpdater: autoStart,
            updaterDelegate: delegate,
            userDriverDelegate: nil
        )
        started = autoStart
    }

    func prepare() {}

    func checkForUpdates() {
        if !started {
            started = true
            controller.startUpdater()
        }
        controller.checkForUpdates(nil)
    }
}

final class Updates: ExactModule {
    override func call(_ request: [String: Any]) -> [String: Any] {
        let host = UpdateHost.shared
        host.prepare()
        // Sparkle's window opens after this call returns, not inside it.
        if request["check"] as? Bool == true {
            DispatchQueue.main.async { host.checkForUpdates() }
        }
        return ["available": true]
    }
}

let exactModule: ExactModule.Type = Updates.self
