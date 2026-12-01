// Opt-in test on a disposable GitHub-hosted Mac. All profiles are fresh.
import AppKit
import Darwin
import Foundation

func check(_ result: Bool, _ message: String) throws {
    if !result { throw NSError(domain: message, code: 1) }
}
func until(_ seconds: Double, _ predicate: () -> Bool) -> Bool {
    let deadline = Date().addingTimeInterval(seconds)
    while Date() < deadline {
        if predicate() { return true }
        RunLoop.current.run(until: Date().addingTimeInterval(0.05))
    }
    return predicate()
}
let environment = ProcessInfo.processInfo.environment
try check(environment["RUNNER_ENVIRONMENT"] == "github-hosted" &&
          environment["GITHUB_EVENT_NAME"] == "workflow_dispatch", "disposable Mac required")
let chromeID = "com.google.Chrome"
let bundle = URL(fileURLWithPath: "/Applications/Google Chrome.app")
let chrome = bundle.appendingPathComponent("Contents/MacOS/Google Chrome")
let manager = FileManager.default
let temp = manager.temporaryDirectory.appendingPathComponent(UUID().uuidString)
func directory(_ url: URL) throws {
    try manager.createDirectory(at: url, withIntermediateDirectories: false,
                                attributes: [.posixPermissions: 0o700])
}
try directory(temp)
defer { try? manager.removeItem(at: temp) }
try check(NSRunningApplication.runningApplications(withBundleIdentifier: chromeID).isEmpty,
          "runner already has Chrome open")
let profile = temp.appendingPathComponent("agent-browser-profile-guarded")
let regular = temp.appendingPathComponent("regular-profile")
try directory(profile)
try directory(regular)
try Data(#"{"headed":false,"profile":null}"#.utf8).write(to: temp.appendingPathComponent("policy.json"))
let permit = open(temp.appendingPathComponent("owner").path, O_CREAT | O_EXCL | O_RDWR, 0o600)
try check(permit >= 0 && flock(permit, LOCK_EX | LOCK_NB) == 0, "permit unavailable")
defer { close(permit) }
let lock = open(temp.appendingPathComponent("guard").path, O_CREAT | O_EXCL | O_RDWR, 0o600)
try check(lock >= 0, "guard unavailable")
close(lock)
let proxy = Process()
proxy.executableURL = URL(fileURLWithPath: CommandLine.arguments[1])
proxy.arguments = ["--private-slingring-launch-proxy", chrome.path, "--headless=new",
                   "--no-first-run", "--no-default-browser-check", "--remote-debugging-port=0",
                   "--user-data-dir=\(profile.path)", "about:blank"]
proxy.environment = environment.merging(["SLINGRING_HELPER_GENERATION": temp.path]) { _, rhs in rhs }
proxy.standardError = FileHandle.nullDevice
try proxy.run()
try check(until(30) { manager.fileExists(atPath: profile.appendingPathComponent("DevToolsActivePort").path) },
          "guarded Chrome did not start")
let pid = try String(contentsOf: temp.appendingPathComponent("browser"), encoding: .utf8)
try check(flock(permit, LOCK_UN) == 0 && until(10) { !proxy.isRunning }, "guard did not finish")
try check(proxy.terminationStatus == 0 && !manager.fileExists(atPath: temp.appendingPathComponent("pending").path),
          "cleanup not proven")
try check(Int32(pid).map { kill($0, 0) == -1 && errno == ESRCH } == true, "browser survived")
let settings = NSWorkspace.OpenConfiguration()
settings.arguments = ["--no-first-run", "--no-default-browser-check", "--user-data-dir=\(regular.path)", "about:blank"]
settings.activates = true
settings.addsToRecentItems = false
settings.createsNewApplicationInstance = false
var app: NSRunningApplication?
var failed = false
NSWorkspace.shared.openApplication(at: bundle, configuration: settings) { result, error in
    app = result
    failed = error != nil
}
try check(until(30) { app != nil || failed } && !failed && app?.bundleIdentifier == chromeID, "Launch Services failed")
guard let app else { fatalError("missing Chrome application") }
defer { _ = app.terminate() }
try check(until(20) {
    guard app.isFinishedLaunching && !app.isTerminated,
          let rows = CGWindowListCopyWindowInfo(.optionOnScreenOnly, kCGNullWindowID) as? [[String: Any]] else { return false }
    return rows.contains { $0[kCGWindowOwnerPID as String] as? Int32 == app.processIdentifier &&
                           $0[kCGWindowLayer as String] as? Int == 0 }
}, "Chrome did not open a normal window")
print("Verified headless exit and a regular Chrome window opened through Launch Services")
