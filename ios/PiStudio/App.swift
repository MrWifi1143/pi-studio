// Pi Studio for iPhone: a thin shell around the app's interface (the same renderer/ as Android, PC and web).
// The interface ships inside the app (ui/, from scripts/bundle-ui.sh), so it opens instantly; it talks to your
// Pi Studio server or straight to the AI. The native side provides what a web page can't: see WebViewController.
import UIKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    var window: UIWindow?
    private let main = WebViewController()

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        window = UIWindow(frame: UIScreen.main.bounds)
        window?.rootViewController = main
        window?.makeKeyAndVisible()
        if let url = launchOptions?[.url] as? URL { main.handleLink(url) }
        ApprovalWatcher.shared.restart() // background approval notifications, if they're turned on
        return true
    }

    func applicationDidEnterBackground(_ application: UIApplication) { ApprovalWatcher.shared.appDidEnterBackground() }
    func applicationWillEnterForeground(_ application: UIApplication) { ApprovalWatcher.shared.appWillEnterForeground() }

    // Pairing links (pistudio://pair?…) — e.g. from scanning a pairing QR code with the Camera app.
    func application(_ app: UIApplication, open url: URL, options: [UIApplication.OpenURLOptionsKey: Any] = [:]) -> Bool {
        main.handleLink(url)
        return true
    }
}
