import Foundation

enum DesktopUpdates {
    static let installedVersion = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
    static let officialSource = URL(string: "https://api.github.com/repos/MarchPhantasia/UtaLoop/releases?per_page=100")!
    static let sourcePreference = "UtaLoopUpdateSource"

    #if arch(arm64)
    static let architecture = "arm64"
    #else
    static let architecture = "x86_64"
    #endif

    struct Release: Equatable {
        let version: String
        let download: URL
    }

    private struct MirrorManifest: Decodable {
        let version: String
        let downloads: [String: String]
    }

    private struct GitHubRelease: Decodable {
        struct Asset: Decodable {
            let name: String
            let browser_download_url: String
        }

        let draft: Bool
        let prerelease: Bool
        let assets: [Asset]
    }

    static func httpsURL(_ text: String) -> URL? {
        guard let url = URL(string: text), url.scheme?.lowercased() == "https",
              let host = url.host, !host.isEmpty, url.user == nil, url.password == nil,
              url.fragment == nil else { return nil }
        return url
    }

    private static func components(_ version: String) throws -> [Int] {
        guard version.range(of: #"\A[0-9]{1,3}\.[0-9]{1,2}\.[0-9]{1,2}\z"#,
                            options: .regularExpression) != nil else {
            throw DesktopError("无法识别版本号：" + version)
        }
        return version.split(separator: ".").compactMap { Int($0) }
    }

    static func newerRelease(in data: Data, fromMirror: Bool, installed: String,
                             architecture: String) throws -> Release? {
        let current = try components(installed)
        if fromMirror {
            let manifest = try JSONDecoder().decode(MirrorManifest.self, from: data)
            let available = try components(manifest.version)
            guard let address = manifest.downloads[architecture] else { return nil }
            guard let url = httpsURL(address) else { throw DesktopError("更新清单中的下载地址须使用 HTTPS。") }
            return current.lexicographicallyPrecedes(available) ? Release(version: manifest.version, download: url) : nil
        }

        let releases = try JSONDecoder().decode([GitHubRelease].self, from: data)
        let suffix = "-macos-\(architecture).dmg"
        let prefix = "UtaLoop-"
        var best: Release?
        var bestVersion = current
        for release in releases where !release.draft && !release.prerelease {
            for asset in release.assets where asset.name.hasPrefix(prefix) && asset.name.hasSuffix(suffix) {
                let version = String(asset.name.dropFirst(prefix.count).dropLast(suffix.count))
                guard let candidate = try? components(version), bestVersion.lexicographicallyPrecedes(candidate),
                      let url = httpsURL(asset.browser_download_url), url.host == "github.com",
                      url.path.hasPrefix("/MarchPhantasia/UtaLoop/releases/download/"),
                      url.lastPathComponent == asset.name else { continue }
                bestVersion = candidate
                best = Release(version: version, download: url)
            }
        }
        return best
    }

    static func check(mirror: URL?) async throws -> Release? {
        guard let installedVersion else { throw DesktopError("无法读取当前应用版本。") }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 10
        configuration.timeoutIntervalForResource = 15
        configuration.urlCache = nil
        let session = URLSession(configuration: configuration)
        defer { session.finishTasksAndInvalidate() }
        var request = URLRequest(url: mirror ?? officialSource)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse, http.url?.scheme == "https" else {
            throw DesktopError("更新源未返回有效的 HTTPS 响应。")
        }
        guard http.statusCode == 200 else {
            throw DesktopError("更新源返回 HTTP \(http.statusCode)。")
        }
        guard data.count <= 2_000_000 else { throw DesktopError("更新清单过大。") }
        return try newerRelease(in: data, fromMirror: mirror != nil, installed: installedVersion,
                                architecture: architecture)
    }
}
