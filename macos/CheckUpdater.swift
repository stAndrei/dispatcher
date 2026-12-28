// Exercise Sparkle's own configuration validation against the signed .app.
// This executable is a build check only. No run loop, UI or update request.
import AppKit
import Sparkle

@main
struct CheckUpdater {
    @MainActor
    static func main() throws {
        guard let bundle = Bundle(path: CommandLine.arguments[1]) else {
            throw CocoaError(.fileReadCorruptFile)
        }
        let driver = SPUStandardUserDriver(hostBundle: bundle, delegate: nil)
        let updater = SPUUpdater(hostBundle: bundle, applicationBundle: bundle,
                                 userDriver: driver, delegate: nil)
        do {
            try updater.start()
        } catch {
            FileHandle.standardError.write(Data("Sparkle: \(error.localizedDescription)\n".utf8))
            exit(1)
        }
        guard updater.canCheckForUpdates, updater.feedURL?.scheme == "https",
              bundle.object(forInfoDictionaryKey:"SURequireSignedFeed") as? Bool == true,
              bundle.object(forInfoDictionaryKey:"SUVerifyUpdateBeforeExtraction") as? Bool == true,
              bundle.object(forInfoDictionaryKey:"SURequireFeedBundleIdentifier") as? Bool == true,
              let name = bundle.object(forInfoDictionaryKey:"CFBundleIconFile") as? String,
              let icon = bundle.url(forResource:name, withExtension:nil),
              let image = NSImage(contentsOf:icon),
              image.representations.contains(where: { $0.pixelsWide == 1024 && $0.pixelsHigh == 1024 }) else {
            throw CocoaError(.fileReadCorruptFile)
        }
        print("Sparkle started, update checks enabled, signature settings and app icon verified.")
    }
}
