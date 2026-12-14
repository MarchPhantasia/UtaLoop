using System.Net.Http;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using System.Text.RegularExpressions;

namespace UtaLoop.Desktop;

internal static class DesktopUpdates
{
    internal const string ManifestName = "windows-update.json";
    internal const string RuntimeMarker = "utaloop-desktop-runtime.txt";
    private const string Repository = "MarchPhantasia/UtaLoop";
    private const string TagPrefix = "utaloop-v";
    private static readonly Uri Releases = new($"https://api.github.com/repos/{Repository}/releases?per_page=30");
    private static readonly HttpClient Client = CreateClient();

    private static HttpClient CreateClient()
    {
        var client = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false })
        {
            Timeout = TimeSpan.FromSeconds(12),
            MaxResponseContentBufferSize = 2 * 1024 * 1024,
        };
        client.DefaultRequestHeaders.UserAgent.ParseAdd("UtaLoop-Windows");
        client.DefaultRequestHeaders.Accept.ParseAdd("application/json");
        return client;
    }

    private static bool IsHttps(Uri uri) => uri.IsAbsoluteUri && uri.Scheme == Uri.UriSchemeHttps
        && uri.UserInfo.Length == 0 && uri.Fragment.Length == 0;

    internal static Uri? Source(string value)
    {
        if (string.IsNullOrWhiteSpace(value)) return null;
        if (Uri.TryCreate(value.Trim(), UriKind.Absolute, out var url) && IsHttps(url)) return url;
        throw new FormatException("请输入完整的 HTTPS 更新清单地址。");
    }

    private static bool SameOrigin(Uri left, Uri right) =>
        left.GetLeftPart(UriPartial.Authority) == right.GetLeftPart(UriPartial.Authority);

    private static async Task<byte[]> ReadAsync(Uri url, CancellationToken cancellationToken)
    {
        var original = url;
        for (int redirects = 0; redirects <= 3; redirects++)
        {
            using var response = await Client.GetAsync(url, cancellationToken).ConfigureAwait(false);
            if ((int)response.StatusCode is >= 300 and < 400 && response.Headers.Location is { } location
                && Uri.TryCreate(url, location, out var next) && IsHttps(next)
                && (SameOrigin(original, next) || (original.Host == "github.com"
                    && next.Host == "release-assets.githubusercontent.com" && next.IsDefaultPort)))
            {
                url = next;
                continue;
            }
            response.EnsureSuccessStatusCode();
            return await response.Content.ReadAsByteArrayAsync().ConfigureAwait(false);
        }
        throw new HttpRequestException("更新服务重定向次数过多。");
    }

    private static T Decode<T>(byte[] bytes)
    {
        using var stream = new MemoryStream(bytes, writable: false);
        return new DataContractJsonSerializer(typeof(T)).ReadObject(stream) is T value
            ? value : throw new SerializationException("更新数据格式无效。");
    }

    private static Version? VersionOf(string? text) =>
        Version.TryParse(text, out var version) && version.Build is >= 0 and <= 65535
            && version.Major <= 65535 && version.Minor <= 65535 && version.Revision == -1
            && version.ToString(3) == text ? version : null;

    private static bool MatchesRuntime(string? marker, string? installed) =>
        marker is { Length: 64 } && Regex.IsMatch(marker, @"\A[0-9a-f]{64}\z")
            && string.Equals(marker, installed, StringComparison.Ordinal);

    private static Uri? GitHubAsset(GitHubRelease release, string name)
    {
        var asset = release.Assets?.FirstOrDefault(candidate => candidate.Name == name);
        return Uri.TryCreate(asset?.Download, UriKind.Absolute, out var url) && IsHttps(url)
            && url.Host == "github.com" && url.IsDefaultPort
            && url.AbsolutePath == $"/{Repository}/releases/download/{release.Tag}/{name}" ? url : null;
    }

    private static Uri? Installer(Uri source, string? path)
    {
        return !string.IsNullOrWhiteSpace(path) && Uri.TryCreate(source, path, out var url)
            && IsHttps(url) && SameOrigin(source, url) && url.AbsolutePath.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)
            ? url : null;
    }

    internal static async Task<DesktopUpdate?> CheckAsync(string version, string? runtimeId, Uri? source,
        CancellationToken cancellationToken, Func<Uri, CancellationToken, Task<byte[]>>? read = null)
    {
        var current = VersionOf(version) ?? throw new FormatException("无法读取当前 Windows 应用版本。");
        read ??= ReadAsync;
        if (source is not null)
        {
            var manifest = Decode<Manifest>(await read(source, cancellationToken).ConfigureAwait(false));
            var available = VersionOf(manifest.Version) ?? throw new SerializationException("更新清单版本无效。");
            var setup = Installer(source, manifest.Setup) ?? throw new SerializationException("完整安装包地址无效。");
            var fast = MatchesRuntime(manifest.RuntimeId, runtimeId) ? Installer(source, manifest.Update) : null;
            return available > current ? new DesktopUpdate(available, setup, fast) : null;
        }

        var releases = Decode<GitHubRelease[]>(await read(Releases, cancellationToken).ConfigureAwait(false));
        var newest = releases.Where(release => !release.Draft && !release.Prerelease)
            .Where(release => release.Tag?.StartsWith(TagPrefix, StringComparison.Ordinal) == true)
            .Select(release => new { Release = release, Version = VersionOf(release.Tag!.Substring(TagPrefix.Length)) })
            .Where(item => item.Version is not null && item.Version > current)
            .OrderByDescending(item => item.Version)
            .Select(item => new { item.Release, Version = item.Version!,
                Setup = GitHubAsset(item.Release, $"UtaLoop-{item.Version}-Setup-x64.exe") })
            .FirstOrDefault(item => item.Setup is not null);
        if (newest is null) return null;

        Uri? update = null;
        if (GitHubAsset(newest.Release, ManifestName) is { } metadata && runtimeId is { Length: 64 })
        {
            try
            {
                var manifest = Decode<Manifest>(await read(metadata, cancellationToken).ConfigureAwait(false));
                if (manifest.Version == newest.Version.ToString(3) && MatchesRuntime(manifest.RuntimeId, runtimeId))
                    update = GitHubAsset(newest.Release, $"UtaLoop-{newest.Version}-Update-x64.exe");
            }
            catch (Exception error) when (!cancellationToken.IsCancellationRequested &&
                error is HttpRequestException or SerializationException or TaskCanceledException)
            {
                // A full installer is usable even if its optional fast-update metadata is unavailable.
            }
        }
        return new DesktopUpdate(newest.Version, newest.Setup!, update);
    }

    [DataContract]
    private sealed class GitHubRelease
    {
        [DataMember(Name = "tag_name")] public string? Tag { get; set; }
        [DataMember(Name = "draft")] public bool Draft { get; set; }
        [DataMember(Name = "prerelease")] public bool Prerelease { get; set; }
        [DataMember(Name = "assets")] public Asset[]? Assets { get; set; }
    }

    [DataContract]
    private sealed class Asset
    {
        [DataMember(Name = "name")] public string? Name { get; set; }
        [DataMember(Name = "browser_download_url")] public string? Download { get; set; }
    }

    [DataContract]
    private sealed class Manifest
    {
        [DataMember(Name = "version")] public string? Version { get; set; }
        [DataMember(Name = "setup")] public string? Setup { get; set; }
        [DataMember(Name = "update")] public string? Update { get; set; }
        [DataMember(Name = "runtimeId")] public string? RuntimeId { get; set; }
    }
}

internal sealed class DesktopUpdate(Version version, Uri setup, Uri? update)
{
    internal Version Version { get; } = version;
    internal Uri Setup { get; } = setup;
    internal Uri? Update { get; } = update;
}
