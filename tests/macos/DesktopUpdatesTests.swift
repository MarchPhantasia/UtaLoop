import Foundation

@main
struct DesktopUpdatesTests {
    static func main() throws {
        let mirror = Data("""
            {"version":"0.10.0","downloads":{"arm64":"https://updates.example.com/UtaLoop-arm64.dmg"}}
            """.utf8)
        let newer = try DesktopUpdates.newerRelease(in: mirror, fromMirror: true, installed: "0.9.9", architecture: "arm64")
        precondition(newer?.version == "0.10.0")
        precondition(newer?.download.host == "updates.example.com")
        let same = try DesktopUpdates.newerRelease(in: mirror, fromMirror: true, installed: "0.10.0", architecture: "arm64")
        let older = try DesktopUpdates.newerRelease(in: mirror, fromMirror: true, installed: "0.11.0", architecture: "arm64")
        let wrongArchitecture = try DesktopUpdates.newerRelease(in: mirror, fromMirror: true, installed: "0.1.0", architecture: "x86_64")
        precondition(same == nil && older == nil && wrongArchitecture == nil)
        precondition(DesktopUpdates.httpsURL("http://updates.example.com/macos.json") == nil)
        precondition(DesktopUpdates.httpsURL("https://user:pass@updates.example.com/macos.json") == nil)

        let names = [
            "0.99.0-Setup-x64.exe",
            "0.98.0-macos-x86_64.dmg",
            "0.3.0-macos-arm64.dmg",
            "0.2.0-macos-arm64.dmg",
        ]
        func assets(_ names: [String], host: String = "github.com") -> [[String: String]] {
            names.map {
                let name = "UtaLoop-" + $0
                return ["name": name, "browser_download_url": "https://\(host)/MarchPhantasia/UtaLoop/releases/download/mac/\(name)"]
            }
        }
        let github = try JSONSerialization.data(withJSONObject: [
            ["draft": false, "prerelease": false, "assets": assets(names)],
            ["draft": false, "prerelease": true, "assets": assets(["0.97.0-macos-arm64.dmg"])],
            ["draft": true, "prerelease": false, "assets": assets(["0.96.0-macos-arm64.dmg"])],
            ["draft": false, "prerelease": false, "assets": assets(["0.95.0-macos-arm64.dmg"], host: "updates.example.com")],
        ])
        let macRelease = try DesktopUpdates.newerRelease(in: github, fromMirror: false, installed: "0.1.0", architecture: "arm64")
        precondition(macRelease?.version == "0.3.0")
        print("macOS update selection passed")
    }
}
