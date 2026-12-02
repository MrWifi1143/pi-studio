import UIKit
import AVFoundation
import UserNotifications

/// Approval notifications while the app is in the background — the iPhone version of Android's NotifyService.
/// Long-polls the server's /api/notify (the same protocol), shows Claude Code approvals with Allow / Deny and
/// "finished" notices, and clears an approval answered elsewhere. iOS suspends background apps, so while this is
/// on the app keeps itself running by quietly playing silence (the usual trick for sideloaded apps; costs a little
/// battery). If you swipe the app away, it stops until you open it again.
final class ApprovalWatcher: NSObject {
    static let shared = ApprovalWatcher()
    private let defaults = UserDefaults.standard
    private var task: Task<Void, Never>?
    private var player: AVAudioPlayer?

    var isOn: Bool { defaults.bool(forKey: "push_on") && !(defaults.string(forKey: "push_token") ?? "").isEmpty }

    /// From the interface (window.PiStudioApp.setPushConfig): the server's addresses, this device's token, on/off.
    func configure(urls: [String], token: String, on: Bool) {
        defaults.set(urls, forKey: "push_urls")
        defaults.set(token, forKey: "push_token")
        defaults.set(on, forKey: "push_on")
        restart()
    }

    func restart() {
        task?.cancel()
        task = nil
        guard isOn else { stopKeepAlive(); return }
        registerCategories()
        task = Task.detached(priority: .utility) { [weak self] in await self?.loop() }
    }

    // MARK: Long-poll

    private func loop() async {
        var since: Int64 = -1
        var boot = ""
        var index = 0
        while !Task.isCancelled {
            let urls = defaults.stringArray(forKey: "push_urls") ?? []
            let token = defaults.string(forKey: "push_token") ?? ""
            if urls.isEmpty || token.isEmpty { try? await Task.sleep(nanoseconds: 15_000_000_000); continue }
            let base = urls[index % urls.count]
            guard var comps = URLComponents(string: base + "/api/notify") else { index += 1; continue }
            comps.queryItems = [URLQueryItem(name: "since", value: String(since)), URLQueryItem(name: "boot", value: boot)]
            guard let url = comps.url else { index += 1; continue }
            var req = URLRequest(url: url)
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            req.timeoutInterval = 70
            do {
                let (data, resp) = try await URLSession.shared.data(for: req)
                let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
                if code == 401 { try? await Task.sleep(nanoseconds: 60_000_000_000); continue }
                guard code == 200, let j = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw URLError(.badServerResponse) }
                boot = j["boot"] as? String ?? ""
                if let c = j["cursor"] as? NSNumber { since = c.int64Value }
                for e in (j["events"] as? [[String: Any]]) ?? [] { await handle(e, base: base, token: token) }
            } catch {
                if Task.isCancelled { break }
                index += 1 // try the server's other address (home network ↔ Tailscale)
                try? await Task.sleep(nanoseconds: 8_000_000_000)
            }
        }
    }

    @MainActor private func handle(_ e: [String: Any], base: String, token: String) {
        let center = UNUserNotificationCenter.current()
        let type = e["type"] as? String ?? ""
        let rid = e["requestId"] as? String ?? ""
        let id = rid.isEmpty ? UUID().uuidString : "approval-\(rid)"
        if type == "resolved" {
            center.getDeliveredNotifications { list in
                let was = list.contains { $0.request.identifier == id }
                center.removeDeliveredNotifications(withIdentifiers: [id])
                if was { DispatchQueue.main.async { self.bumpBadge(-1) } }
            }
            return
        }
        if UIApplication.shared.applicationState == .active { return } // the app shows its own banner while open
        let c = UNMutableNotificationContent()
        c.title = e["title"] as? String ?? "Pi Studio"
        c.body = e["body"] as? String ?? ""
        c.sound = .default
        if type == "approval" {
            c.subtitle = [e["node"] as? String, e["folder"] as? String].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
            if (e["question"] as? Bool) != true {
                c.categoryIdentifier = "approval"
                c.userInfo = ["key": e["key"] as? String ?? "", "requestId": rid, "base": base, "token": token]
            }
        } else if type == "done" {
            c.subtitle = e["node"] as? String ?? ""
        } else { return }
        center.add(UNNotificationRequest(identifier: id, content: c, trigger: nil))
        if type == "approval" { bumpBadge(1) } // the icon shows how many approvals are waiting
    }

    func bumpBadge(_ by: Int) /* always called on the main thread */ { UIApplication.shared.applicationIconBadgeNumber = max(0, UIApplication.shared.applicationIconBadgeNumber + by) }
    func clearBadge() { DispatchQueue.main.async { UIApplication.shared.applicationIconBadgeNumber = 0 } }

    private func registerCategories() {
        let deny = UNNotificationAction(identifier: "deny", title: "Deny", options: [.destructive])
        let allow = UNNotificationAction(identifier: "allow", title: "Allow", options: [])
        UNUserNotificationCenter.current().setNotificationCategories([UNNotificationCategory(identifier: "approval", actions: [deny, allow], intentIdentifiers: [], options: [])])
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in }
    }

    /// Allow / Deny tapped on a notification.
    func answer(_ info: [AnyHashable: Any], decision: String, done: @escaping () -> Void) {
        guard let base = info["base"] as? String, let token = info["token"] as? String, let url = URL(string: base + "/api/approve") else { return done() }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 15
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: ["key": info["key"] ?? "", "requestId": info["requestId"] ?? "", "decision": decision])
        URLSession.shared.dataTask(with: req) { _, _, _ in
            DispatchQueue.main.async { self.bumpBadge(-1) }
            done()
        }.resume()
    }

    // MARK: Staying alive in the background (silence on a loop, mixed with other audio so nothing is interrupted)

    func appDidEnterBackground() { if isOn { startKeepAlive() } }
    func appWillEnterForeground() { stopKeepAlive() }

    private func startKeepAlive() {
        guard player == nil else { return }
        do {
            try AVAudioSession.sharedInstance().setCategory(.playback, options: [.mixWithOthers])
            try AVAudioSession.sharedInstance().setActive(true)
            let p = try AVAudioPlayer(data: Self.silence())
            p.numberOfLoops = -1
            p.volume = 0
            p.play()
            player = p
        } catch { player = nil }
    }

    private func stopKeepAlive() {
        guard let p = player else { return }
        p.stop()
        player = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    /// One second of silent 8 kHz mono WAV.
    private static func silence() -> Data {
        let rate = 8000, samples = 8000
        var d = Data()
        func u32(_ v: UInt32) { var x = v.littleEndian; d.append(Data(bytes: &x, count: 4)) }
        func u16(_ v: UInt16) { var x = v.littleEndian; d.append(Data(bytes: &x, count: 2)) }
        d.append(Data("RIFF".utf8)); u32(UInt32(36 + samples * 2)); d.append(Data("WAVE".utf8))
        d.append(Data("fmt ".utf8)); u32(16); u16(1); u16(1); u32(UInt32(rate)); u32(UInt32(rate * 2)); u16(2); u16(16)
        d.append(Data("data".utf8)); u32(UInt32(samples * 2)); d.append(Data(count: samples * 2))
        return d
    }
}
