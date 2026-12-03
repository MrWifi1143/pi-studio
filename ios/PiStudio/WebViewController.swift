import UIKit
import ObjectiveC
import WebKit
import UserNotifications
import Speech
import AVFoundation

/// Hosts the interface and gives it `window.PiStudioApp` — the same native bridge the Android app provides
/// (server address, links, downloads, notifications, dictation, status-bar colour, screenshots, pairing links).
final class WebViewController: UIViewController, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate, UNUserNotificationCenterDelegate, UIScrollViewDelegate {
    private var web: WKWebView!
    private let defaults = UserDefaults.standard
    private var pendingLinks: [URL] = []
    private var bottom: NSLayoutConstraint!

    // Dictation
    private let audio = AVAudioEngine()
    private let recognizer = SFSpeechRecognizer()
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?
    private var listening = false
    private var heard = ""
    private var lastLevel = Date.distantPast

    override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }

    override func viewDidLoad() {
        super.viewDidLoad()
        let bg = UIColor(hex: "#08101b") ?? .black
        view.backgroundColor = bg

        let content = WKUserContentController()
        content.add(self, name: "pi")
        content.addUserScript(WKUserScript(source: bridgeScript(), injectionTime: .atDocumentStart, forMainFrameOnly: true))
        let cfg = WKWebViewConfiguration()
        cfg.userContentController = content
        cfg.allowsInlineMediaPlayback = true
        // The interface is a local file that talks to your server over the network.
        cfg.preferences.setValue(true, forKey: "allowFileAccessFromFileURLs")
        cfg.setValue(true, forKey: "allowUniversalAccessFromFileURLs")

        web = WKWebView(frame: .zero, configuration: cfg)
        web.isOpaque = false
        web.backgroundColor = bg
        web.scrollView.backgroundColor = bg
        web.scrollView.contentInsetAdjustmentBehavior = .never
        // An app, not a web page: no pinch zoom, no zoom when a text box is tapped, no sideways panning.
        web.scrollView.delegate = self
        web.scrollView.minimumZoomScale = 1
        web.scrollView.maximumZoomScale = 1
        web.scrollView.bouncesZoom = false
        web.scrollView.alwaysBounceHorizontal = false
        web.scrollView.showsHorizontalScrollIndicator = false
        web.scrollView.bounces = false          // the page itself never scrolls (its panels do), so no rubber-band
        web.allowsLinkPreview = false
        hideKeyboardAccessoryBar()
        web.navigationDelegate = self
        web.uiDelegate = self
        if #available(iOS 16.4, *) { web.isInspectable = true } // Safari → Develop, for debugging
        web.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(web)
        NSLayoutConstraint.activate([
            // Inside the safe area on every edge: the notch is at the top in portrait and on a side in landscape.
            web.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor),
            web.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor),
            web.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
        ])
        bottom = web.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor)
        bottom.isActive = true
        // Like Android and Claude's app: the page shrinks above the keyboard instead of being pushed up under it.
        NotificationCenter.default.addObserver(self, selector: #selector(keyboardChanged(_:)), name: UIResponder.keyboardWillChangeFrameNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(keyboardChanged(_:)), name: UIResponder.keyboardWillHideNotification, object: nil)
        if let dir = Bundle.main.url(forResource: "ui", withExtension: nil) {
            web.loadFileURL(dir.appendingPathComponent("index.html"), allowingReadAccessTo: dir)
        }
        UNUserNotificationCenter.current().delegate = self
    }

    // MARK: - The bridge the interface calls (window.PiStudioApp)

    private func bridgeScript() -> String {
        let server = jsString(defaults.string(forKey: "server") ?? "")
        let version = jsString(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0")
        let watching = ApprovalWatcher.shared.isOn ? "true" : "false"
        return """
        (function () {
          if (window.PiStudioApp) return;
          const post = (m) => window.webkit.messageHandlers.pi.postMessage(m);
          let server = \(server);
          let watching = \(watching);
          const waits = {}; let n = 0;
          window.__piResolve = (id, v) => { const f = waits[id]; delete waits[id]; if (f) f(v); };
          window.PiStudioApp = {
            platform: () => "ios",
            appVersion: () => \(version),
            // Background approval notifications (see ApprovalWatcher.swift); same calls as the Android app.
            setPushConfig: (urlsJson, token, on) => { watching = !!(on && token); post({ op: "push", urls: String(urlsJson || "[]"), token: String(token || ""), on: !!on }); },
            isWatching: () => watching,
            // Install links for TrollStore / AltStore / SideStore (updates).
            openApp: (u) => post({ op: "openApp", url: String(u) }),
            haptic: (kind) => post({ op: "haptic", kind: String(kind || "light") }),
            getServer: () => server || "",
            saveServer: (u) => { server = u || ""; post({ op: "saveServer", url: server }); },
            openExternal: (u) => post({ op: "open", url: String(u) }),
            download: (u) => post({ op: "download", url: String(u) }),
            notify: (t, b) => post({ op: "notify", title: String(t || ""), body: String(b || "") }),
            setBarColor: (c) => post({ op: "bar", color: String(c) }),
            screenshot: () => new Promise((res) => { const id = ++n; waits[id] = res; post({ op: "screenshot", id }); setTimeout(() => window.__piResolve(id, null), 8000); }),
            startVoice: () => post({ op: "voice", action: "start" }),
            stopVoice: () => post({ op: "voice", action: "stop" }),
            cancelVoice: () => post({ op: "voice", action: "cancel" }),
          };
        })();
        """
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let m = message.body as? [String: Any], let op = m["op"] as? String else { return }
        switch op {
        case "push":
            let urls = (try? JSONSerialization.jsonObject(with: Data((m["urls"] as? String ?? "[]").utf8))) as? [String] ?? []
            ApprovalWatcher.shared.configure(urls: urls, token: m["token"] as? String ?? "", on: m["on"] as? Bool ?? false)
        case "haptic":
            switch m["kind"] as? String {
            case "success": UINotificationFeedbackGenerator().notificationOccurred(.success)
            case "warning": UINotificationFeedbackGenerator().notificationOccurred(.warning)
            default: UIImpactFeedbackGenerator(style: .light).impactOccurred()
            }
        case "openApp":
            if let s = m["url"] as? String, let u = URL(string: s), ["apple-magnifier", "altstore", "sidestore"].contains(u.scheme ?? "") { UIApplication.shared.open(u) }
        case "saveServer":
            defaults.set(m["url"] as? String ?? "", forKey: "server")
        case "open":
            if let s = m["url"] as? String, let u = URL(string: s), ["http", "https"].contains(u.scheme ?? "") { UIApplication.shared.open(u) }
        case "download":
            if let s = m["url"] as? String, let u = URL(string: s) { download(u) }
        case "notify":
            notify(title: m["title"] as? String ?? "", body: m["body"] as? String ?? "")
        case "bar":
            if let c = UIColor(hex: m["color"] as? String ?? "") { view.backgroundColor = c; web.backgroundColor = c; web.scrollView.backgroundColor = c }
        case "screenshot":
            let id = m["id"] as? Int ?? 0
            web.takeSnapshot(with: nil) { [weak self] image, _ in
                let data = image?.jpegData(compressionQuality: 0.7)?.base64EncodedString()
                self?.js("window.__piResolve(\(id), \(data.map { "\"\($0)\"" } ?? "null"))")
            }
        case "voice":
            switch m["action"] as? String {
            case "start": startVoice()
            case "stop": finishVoice()
            default: stopVoice()
            }
        default: break
        }
    }

    // MARK: - Home-screen shortcuts (long-press the app icon)

    func runShortcut(_ type: String) {
        let action = type.components(separatedBy: ".").last ?? type
        func send(tries: Int) {
            guard isViewLoaded, web != nil else { if tries < 40 { DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { send(tries: tries + 1) } }; return }
            web.evaluateJavaScript("typeof window.__piShortcut === 'function' && !!window.S") { ready, _ in
                if (ready as? Bool) == true { self.js("window.__piShortcut(\(self.jsString(action)))") }
                else if tries < 40 { DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { send(tries: tries + 1) } }
            }
        }
        send(tries: 0)
    }

    // MARK: - Pairing links

    func handleLink(_ url: URL) {
        guard url.scheme == "pistudio" else { return }
        pendingLinks.append(url)
        deliverLinks(tries: 0)
    }

    private func deliverLinks(tries: Int) {
        guard isViewLoaded, web != nil else {
            if tries < 40 { DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { self.deliverLinks(tries: tries + 1) } }
            return
        }
        web.evaluateJavaScript("typeof window.__piDeepLink === 'function'") { [weak self] ready, _ in
            guard let self else { return }
            if (ready as? Bool) == true {
                for link in self.pendingLinks { self.js("window.__piDeepLink(\(self.jsString(link.absoluteString)))") }
                self.pendingLinks.removeAll()
            } else if tries < 40 {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { self.deliverLinks(tries: tries + 1) }
            }
        }
    }

    // MARK: - Downloads: fetched by the app, then the share sheet ("Save to Files", AirDrop, open in another app…)

    private func download(_ url: URL) {
        if url.scheme == "data" { return shareDataURL(url.absoluteString) }
        let name = url.lastPathComponent.isEmpty ? "download" : url.lastPathComponent
        URLSession.shared.downloadTask(with: url) { [weak self] tmp, response, error in
            guard let self else { return }
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            guard let tmp, error == nil, status == 200 else {
                self.event("download-failed", "\(name): \(error?.localizedDescription ?? "server said \(status)")")
                return
            }
            let dest = FileManager.default.temporaryDirectory.appendingPathComponent(name)
            try? FileManager.default.removeItem(at: dest)
            do { try FileManager.default.moveItem(at: tmp, to: dest) } catch { self.event("download-failed", "\(name): \(error.localizedDescription)"); return }
            DispatchQueue.main.async {
                let share = UIActivityViewController(activityItems: [dest], applicationActivities: nil)
                share.popoverPresentationController?.sourceView = self.view
                share.popoverPresentationController?.sourceRect = CGRect(x: self.view.bounds.midX, y: self.view.bounds.maxY - 80, width: 1, height: 1)
                self.present(share, animated: true)
                self.event("download-ready", name)
            }
        }.resume()
    }

    /// A picture that lives inside the page (data: URL, e.g. a chat image): the share sheet offers Save Image.
    private func shareDataURL(_ s: String) {
        guard let comma = s.firstIndex(of: ",") else { return }
        let head = String(s[s.index(s.startIndex, offsetBy: 5)..<comma])
        let body = String(s[s.index(after: comma)...])
        let mime = head.components(separatedBy: ";").first ?? ""
        guard let data = head.contains(";base64") ? Data(base64Encoded: body, options: .ignoreUnknownCharacters) : body.removingPercentEncoding?.data(using: .utf8) else { return }
        let item: Any
        if mime.hasPrefix("image/"), let img = UIImage(data: data) { item = img }
        else {
            let ext = mime.components(separatedBy: "/").last ?? "bin"
            let f = FileManager.default.temporaryDirectory.appendingPathComponent("Pi Studio.\(ext)")
            try? data.write(to: f)
            item = f
        }
        let share = UIActivityViewController(activityItems: [item], applicationActivities: nil)
        share.popoverPresentationController?.sourceView = view
        share.popoverPresentationController?.sourceRect = CGRect(x: view.bounds.midX, y: view.bounds.maxY - 80, width: 1, height: 1)
        present(share, animated: true)
    }

    // MARK: - Notifications (while the app is open; iOS doesn't let sideloaded apps keep checking in the background)

    private func notify(title: String, body: String) {
        let center = UNUserNotificationCenter.current()
        center.requestAuthorization(options: [.alert, .sound, .badge]) { granted, _ in
            guard granted else { return }
            let c = UNMutableNotificationContent()
            c.title = title
            c.body = body
            c.sound = .default
            center.add(UNNotificationRequest(identifier: UUID().uuidString, content: c, trigger: nil))
        }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .sound])
    }

    // Allow / Deny on an approval notification (works without opening the app).
    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
        let action = response.actionIdentifier
        if action == "allow" || action == "deny" {
            ApprovalWatcher.shared.answer(response.notification.request.content.userInfo, decision: action) { DispatchQueue.main.async { completionHandler() } }
        } else {
            completionHandler()
        }
    }

    // MARK: - Dictation (Apple's speech recognizer), reported like Android's: ready / level / partial / final / error

    private func startVoice() {
        SFSpeechRecognizer.requestAuthorization { status in
            DispatchQueue.main.async {
                guard status == .authorized else { self.voice("error", "denied"); return }
                AVAudioSession.sharedInstance().requestRecordPermission { ok in
                    DispatchQueue.main.async { ok ? self.beginListening() : self.voice("error", "denied") }
                }
            }
        }
    }

    private func beginListening() {
        stopVoice()
        guard let recognizer, recognizer.isAvailable else { voice("error", "Dictation isn't available right now."); return }
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.record, mode: .measurement, options: .duckOthers)
            try session.setActive(true, options: .notifyOthersOnDeactivation)
        } catch { voice("error", error.localizedDescription); return }
        let req = SFSpeechAudioBufferRecognitionRequest()
        req.shouldReportPartialResults = true
        request = req
        heard = ""
        let input = audio.inputNode
        input.removeTap(onBus: 0)
        input.installTap(onBus: 0, bufferSize: 1024, format: input.outputFormat(forBus: 0)) { [weak self] buffer, _ in
            guard let self else { return }
            self.request?.append(buffer)
            guard Date().timeIntervalSince(self.lastLevel) > 0.12, let ch = buffer.floatChannelData?[0] else { return }
            self.lastLevel = Date()
            let n = Int(buffer.frameLength)
            var sum: Float = 0
            for i in 0..<n { sum += ch[i] * ch[i] }
            let db = 20 * log10(max(sqrt(sum / Float(max(n, 1))), 1e-6))
            let level = (db + 50) / 5 // about -50…0 dB → 0…10, the range Android reports
            DispatchQueue.main.async { self.voice("level", String(format: "%.1f", level)) }
        }
        audio.prepare()
        do { try audio.start() } catch { voice("error", error.localizedDescription); return }
        listening = true
        voice("ready", "")
        task = recognizer.recognitionTask(with: req) { [weak self] result, error in
            DispatchQueue.main.async {
                guard let self, self.listening else { return }
                if let result {
                    self.heard = result.bestTranscription.formattedString
                    if result.isFinal { self.finishVoice() } else { self.voice("partial", self.heard) }
                } else if error != nil {
                    self.finishVoice()
                }
            }
        }
    }

    /// Stop listening and hand over what was heard.
    private func finishVoice() {
        guard listening else { return }
        let text = heard
        stopVoice()
        voice("final", text)
    }

    /// Stop listening without a result.
    private func stopVoice() {
        listening = false
        if audio.isRunning { audio.stop() }
        audio.inputNode.removeTap(onBus: 0)
        request?.endAudio()
        task?.cancel()
        task = nil
        request = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    // MARK: - Pages other than the interface open in Safari

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { return decisionHandler(.allow) }
        if ["file", "about", "blob", "data"].contains(url.scheme ?? "") { return decisionHandler(.allow) }
        if url.scheme == "pistudio" { handleLink(url); return decisionHandler(.cancel) }
        UIApplication.shared.open(url)
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url { UIApplication.shared.open(url) }
        return nil
    }

    // MARK: - No zooming or sideways panning

    func scrollViewDidScroll(_ scrollView: UIScrollView) { if scrollView.contentOffset != .zero { scrollView.contentOffset = .zero } }

    @objc private func keyboardChanged(_ n: Notification) {
        let end = (n.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue)?.cgRectValue ?? .zero
        let hiding = n.name == UIResponder.keyboardWillHideNotification
        let overlap = hiding ? 0 : max(0, view.bounds.maxY - view.convert(end, from: nil).minY - view.safeAreaInsets.bottom)
        let duration = n.userInfo?[UIResponder.keyboardAnimationDurationUserInfoKey] as? Double ?? 0.25
        bottom.constant = -overlap
        UIView.animate(withDuration: duration) { self.view.layoutIfNeeded() }
    }

    /// The "^ v Done" bar WebKit puts above the keyboard: native apps don't have it.
    private func hideKeyboardAccessoryBar() {
        guard let content = web.scrollView.subviews.first(where: { String(describing: type(of: $0)).hasPrefix("WKContent") }) else { return }
        let base: AnyClass = type(of: content)
        let name = "\(NSStringFromClass(base))_NoAccessoryBar"
        var cls: AnyClass? = NSClassFromString(name)
        if cls == nil, let made = objc_allocateClassPair(base, name, 0) {
            let block: @convention(block) (AnyObject) -> UIView? = { _ in nil }
            if let m = class_getInstanceMethod(UIView.self, #selector(getter: UIResponder.inputAccessoryView)) {
                class_addMethod(made, #selector(getter: UIResponder.inputAccessoryView), imp_implementationWithBlock(block), method_getTypeEncoding(m))
            }
            objc_registerClassPair(made)
            cls = made
        }
        if let cls { object_setClass(content, cls) }
    }

    // MARK: - Helpers

    private func js(_ code: String) { DispatchQueue.main.async { self.web.evaluateJavaScript(code, completionHandler: nil) } }
    private func event(_ name: String, _ text: String) { js("window.__appEvent && window.__appEvent(\(jsString(name)), \(jsString(text)))") }
    private func voice(_ type: String, _ text: String) { js("window.__voice && window.__voice(\(jsString(type)), \(jsString(text)))") }
    private func jsString(_ s: String) -> String {
        let data = (try? JSONSerialization.data(withJSONObject: [s])) ?? Data("[\"\"]".utf8)
        let arr = String(decoding: data, as: UTF8.self)
        return String(arr.dropFirst().dropLast()) // ["…"] → "…"
    }
}

extension UIColor {
    convenience init?(hex: String) {
        var s = hex.trimmingCharacters(in: .whitespaces)
        if s.hasPrefix("#") { s.removeFirst() }
        guard s.count == 6, let v = UInt32(s, radix: 16) else { return nil }
        self.init(red: CGFloat((v >> 16) & 255) / 255, green: CGFloat((v >> 8) & 255) / 255, blue: CGFloat(v & 255) / 255, alpha: 1)
    }
}
