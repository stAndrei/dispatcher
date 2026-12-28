import AppKit
import Sparkle
import UniformTypeIdentifiers
import WebKit

@MainActor
final class Dispatcher: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate {
    private let window = NSWindow(
        contentRect: NSRect(x: 0, y: 0, width: 1320, height: 850),
        styleMask: [.titled, .closable, .miniaturizable, .resizable],
        backing: .buffered, defer: false)
    private let view = WKWebView()
    private lazy var updates = SPUStandardUpdaterController(
        startingUpdater: true, updaterDelegate: nil, userDriverDelegate: nil)
    private var server: DispatcherServer?
    private var voice: VoiceBridge?
    private var checkingExit = false
    private let calendarLink = "standrei-dispatcher://calendar"
    private var pendingCalendar = false
    private var pageReady = false

    func application(_ application: NSApplication, open urls: [URL]) {
        guard urls.contains(where: { $0.absoluteString == calendarLink }) else { return }
        openCalendar()
    }

    @objc private func openCalendar() {
        guard pageReady else {
            pendingCalendar = true
            return
        }
        pendingCalendar = false
        if window.isMiniaturized { window.deminiaturize(nil) }
        window.makeKeyAndOrderFront(nil)
        // Use the existing route and leave any modal, including onboarding, intact.
        view.evaluateJavaScript("""
            if (!document.querySelector('dialog[open]') && location.hash.split('/')[0] !== '#calendar') {
                location.hash = 'calendar'
            }
            """)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        pageReady = true
        if pendingCalendar { openCalendar() }
    }

    @objc private func saveCalendarLink() {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = "Календарь Диспетчера.inetloc"
        if let type = UTType(filenameExtension: "inetloc") { panel.allowedContentTypes = [type] }
        panel.beginSheetModal(for: window) { result in
            guard result == .OK, let url = panel.url else { return }
            do {
                let data = try PropertyListSerialization.data(
                    fromPropertyList: ["URL": self.calendarLink], format: .xml, options: 0)
                try data.write(to: url, options: .atomic)
            } catch {
                NSAlert(error: error).beginSheetModal(for: self.window)
            }
        }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        installMenu()
        window.title = "Dispatcher"
        window.delegate = self
        window.isReleasedWhenClosed = false
        window.minSize = NSSize(width: 540, height: 480)
        window.center()
        window.setFrameAutosaveName("Dispatcher")
        window.contentView = view
        view.navigationDelegate = self
        view.uiDelegate = self
        window.makeKeyAndOrderFront(nil)
        Task { await connect() }
    }

    private func connect() async {
        do {
            let process = try DispatcherServer()
            server = process
            try await process.waitUntilReady()
            let voice = VoiceBridge(home: process.home)
            self.voice = voice
            view.configuration.userContentController.add(voice, name: "dispatcherVoice")
            view.load(URLRequest(url: process.home, cachePolicy: .reloadIgnoringLocalCacheData))
        } catch {
            server?.cancelStartup()
            let alert = NSAlert()
            alert.messageText = "Не удалось запустить Dispatcher"
            alert.informativeText = "Проверьте, что журнал не занят и доступен для записи.\n\(error.localizedDescription)"
            alert.addButton(withTitle: "Повторить")
            alert.addButton(withTitle: "Выйти")
            if alert.runModal() == .alertFirstButtonReturn {
                Task { await connect() }
            } else {
                NSApp.terminate(nil)
            }
        }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        if window.isMiniaturized { window.deminiaturize(nil) }
        window.makeKeyAndOrderFront(nil)
        return false
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        NSApp.terminate(nil)
        return false
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if checkingExit { return .terminateLater }
        checkingExit = true
        Task {
            let allowed = await prepareExit()
            checkingExit = false
            sender.reply(toApplicationShouldTerminate: allowed)
        }
        return .terminateLater
    }

    private func stayOpen(_ message: String) -> Bool {
        let alert = NSAlert()
        alert.messageText = "Dispatcher продолжает работу"
        alert.informativeText = message
        alert.addButton(withTitle: "Вернуться")
        alert.runModal()
        return false
    }

    private func prepareExit() async -> Bool {
        if view.url != nil {
            let state = try? await view.evaluateJavaScript("window.dispatcherExitState?.()") as? String
            if state == "busy" { return stayOpen("Дождитесь завершения операции и снова закройте окно.") }
            if state == "unsaved" {
                let alert = NSAlert()
                alert.messageText = "Выйти без сохранения изменений?"
                alert.informativeText = "Несохранённые правки будут потеряны."
                alert.addButton(withTitle: "Вернуться")
                alert.addButton(withTitle: "Выйти без сохранения")
                guard alert.runModal() == .alertSecondButtonReturn else { return false }
            }
        }
        do {
            if let message = try await server?.shutdown() { return stayOpen(message) }
            return true
        } catch {
            return stayOpen("Не удалось подтвердить остановку сервера. Повторите выход.")
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        voice?.cancel()
        server?.cancelStartup()
    }

    private func hideVoice() {
        voice?.cancel()
        view.evaluateJavaScript("window.dispatchEvent(new Event('dispatcher-voice-hide'))")
    }

    func applicationDidHide(_ notification: Notification) { hideVoice() }
    func windowWillMiniaturize(_ notification: Notification) { hideVoice() }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { voice?.cancel() }
    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        pageReady = false
        voice?.cancel()
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url, let home = server?.home else { return decisionHandler(.cancel) }
        if url.scheme == home.scheme, url.host == home.host, url.port == home.port {
            return decisionHandler(.allow)
        }
        decisionHandler(.cancel)
        if action.navigationType == .linkActivated,
           url.scheme == "https" || (url.scheme == "codex" && url.host == "threads") {
            NSWorkspace.shared.open(url)
        }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "Продолжить")
        alert.addButton(withTitle: "Отмена")
        alert.beginSheetModal(for: window) { completionHandler($0 == .alertFirstButtonReturn) }
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping @MainActor ([URL]?) -> Void) {
        guard frame.isMainFrame, let url = frame.request.url, let home = server?.home,
              url.scheme == home.scheme, url.host == home.host, url.port == home.port else {
            completionHandler(nil)
            return
        }
        let picker = NSOpenPanel()
        picker.title = "Выберите журнал предыдущей версии"
        picker.message = "Выберите указанный в мастере файл JSON. Запись начнётся только после подтверждения импорта."
        picker.allowedContentTypes = [.json]
        picker.canChooseDirectories = false
        picker.allowsMultipleSelection = false
        picker.beginSheetModal(for: window) { response in
            completionHandler(response == .OK ? picker.urls : nil)
        }
    }

    private func installMenu() {
        let bar = NSMenu()
        func menu(_ title: String) -> NSMenu {
            let menu = NSMenu(title: title)
            bar.addItem(withTitle: title, action: nil, keyEquivalent: "").submenu = menu
            return menu
        }
        let app = menu("Dispatcher")
        app.addItem(withTitle: "О Dispatcher", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        app.addItem(withTitle: "Проверить обновления…",
                    action: #selector(SPUStandardUpdaterController.checkForUpdates(_:)),
                    keyEquivalent: "").target = updates
        app.addItem(.separator())
        app.addItem(withTitle: "Скрыть", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        app.addItem(withTitle: "Завершить Dispatcher", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let edit = menu("Правка")
        edit.addItem(withTitle: "Отменить", action: Selector(("undo:")), keyEquivalent: "z")
        edit.addItem(withTitle: "Повторить", action: Selector(("redo:")), keyEquivalent: "Z")
        edit.addItem(.separator())
        edit.addItem(withTitle: "Вырезать", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "Копировать", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "Вставить", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "Выбрать всё", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        let windows = menu("Окно")
        let calendar = windows.addItem(withTitle: "Открыть календарь", action: #selector(openCalendar), keyEquivalent: "k")
        calendar.keyEquivalentModifierMask = [.command, .shift]
        calendar.target = self
        windows.addItem(withTitle: "Сохранить ярлык календаря…", action: #selector(saveCalendarLink), keyEquivalent: "").target = self
        windows.addItem(.separator())
        windows.addItem(withTitle: "Свернуть", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windows.addItem(withTitle: "Закрыть", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        NSApp.windowsMenu = windows
        NSApp.mainMenu = bar
    }
}

let app = NSApplication.shared
let dispatcher = Dispatcher()
app.setActivationPolicy(.regular)
app.delegate = dispatcher
app.run()
