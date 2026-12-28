import AVFoundation
import Speech
import WebKit

@MainActor
final class VoiceBridge: NSObject, WKScriptMessageHandler {
    private let home: URL
    private var turn: VoiceTurn?

    init(home: URL) { self.home = home }

    func cancel() {
        turn?.cancel()
        turn = nil
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        let origin = message.frameInfo.securityOrigin
        guard message.frameInfo.isMainFrame, origin.protocol == home.scheme,
              origin.host == home.host, origin.port == home.port,
              let view = message.webView, let body = message.body as? [String: Any],
              let id = body["id"] as? Int, id > 0, let action = body["action"] as? String else { return }
        switch action {
        case "cancel" where turn?.id == id: cancel()
        case "stop" where turn?.id == id: turn?.stopListening()
        case "listen", "speak":
            cancel()
            guard let window = view.window, window.isVisible, !window.isMiniaturized, !NSApp.isHidden else { return }
            let next = VoiceTurn(id: id, view: view)
            turn = next
            if action == "listen" {
                Task { await next.listen() }
            } else {
                next.speak(body["text"] as? String ?? "")
            }
        default: break
        }
    }
}

// One object per operation. Clearing its view also invalidates late callbacks
// from permissions, the recognition task or a previous document.
@MainActor
private final class VoiceTurn: NSObject, AVSpeechSynthesizerDelegate {
    let id: Int
    private weak var view: WKWebView?
    private var engine: AVAudioEngine?
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var recognition: SFSpeechRecognitionTask?
    private var synthesizer: AVSpeechSynthesizer?

    init(id: Int, view: WKWebView) {
        self.id = id
        self.view = view
    }

    private func emit(_ type: String, text: String = "", code: String = "") {
        guard let view else { return }
        let detail: [String: Any] = ["id": id, "type": type, "text": text, "code": code]
        if type != "ready" && type != "partial" { cancel() }
        view.callAsyncJavaScript("window.dispatchEvent(new CustomEvent('dispatcher-voice', {detail}))",
                                 arguments: ["detail": detail], in: nil, in: .page, completionHandler: nil)
    }

    func cancel() {
        view = nil
        stopAudio()
        recognition?.cancel()
        recognition = nil
        synthesizer?.stopSpeaking(at: .immediate)
        synthesizer = nil
    }

    func listen() async {
        guard view != nil else { return }
        guard await AVCaptureDevice.requestAccess(for: .audio) else { return emit("error", code: "not-allowed") }
        guard view != nil else { return }
        guard AVCaptureDevice.default(for: .audio) != nil else { return emit("error", code: "audio-capture") }
        let authorized = await withCheckedContinuation { continuation in
            SFSpeechRecognizer.requestAuthorization { @Sendable status in
                continuation.resume(returning: status == .authorized)
            }
        }
        guard view != nil else { return }
        guard authorized else { return emit("error", code: "not-allowed") }
        guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "ru-RU")),
              recognizer.locale.language.languageCode == "ru" else {
            return emit("error", code: "language-unavailable")
        }
        guard recognizer.isAvailable else { return emit("error", code: "unavailable") }
        let engine = AVAudioEngine()
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.channelCount > 0, format.sampleRate > 0 else { return emit("error", code: "audio-capture") }
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.requiresOnDeviceRecognition = recognizer.supportsOnDeviceRecognition
        request.shouldReportPartialResults = true
        self.engine = engine
        self.request = request
        input.installTap(onBus: 0, bufferSize: 1024, format: format, block: Self.tap(request))
        do {
            try engine.start()
        } catch {
            return emit("error", code: "audio-capture")
        }
        recognition = recognizer.recognitionTask(with: request) { @Sendable [weak self] result, error in
            let text = result?.bestTranscription.formattedString ?? ""
            let final = result?.isFinal == true
            Task { @MainActor in
                guard let self, self.view != nil else { return }
                if final { self.emit(text.isEmpty ? "end" : "final", text: text) }
                else if let error { self.failed(error as NSError) }
                else if !text.isEmpty { self.emit("partial", text: text) }
            }
        }
        emit("ready")
    }

    // Audio taps run on an audio thread and must not inherit MainActor isolation.
    nonisolated private static func tap(_ request: SFSpeechAudioBufferRecognitionRequest) -> AVAudioNodeTapBlock {
        { buffer, _ in request.append(buffer) }
    }

    private func failed(_ error: NSError) {
        switch (error.domain, error.code) {
        case ("kAFAssistantErrorDomain", 1110): emit("end")
        case ("kAFAssistantErrorDomain", 1700): emit("error", code: "not-allowed")
        case ("kLSRErrorDomain", 102): emit("error", code: "language-unavailable")
        case ("kLSRErrorDomain", 201):
            emit("error", text: "Включите диктовку в системных настройках клавиатуры Mac.", code: "unavailable")
        case (NSURLErrorDomain, _): emit("error", code: "network")
        default: emit("error", code: "unavailable")
        }
    }

    private func stopAudio() {
        engine?.stop()
        engine?.inputNode.removeTap(onBus: 0)
        engine = nil
        request?.endAudio()
        request = nil
    }

    func stopListening() {
        guard synthesizer == nil else { return }
        guard let recognition else { return emit("end") }
        stopAudio()
        recognition.finish()
    }

    func speak(_ text: String) {
        guard !text.isEmpty, let voice = AVSpeechSynthesisVoice(language: "ru-RU") else {
            return emit("error", code: "synthesis-failed")
        }
        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = voice
        let synthesizer = AVSpeechSynthesizer()
        self.synthesizer = synthesizer
        synthesizer.delegate = self
        synthesizer.speak(utterance)
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        Task { @MainActor in emit("end") }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        Task { @MainActor in emit("error", code: "synthesis-failed") }
    }
}
