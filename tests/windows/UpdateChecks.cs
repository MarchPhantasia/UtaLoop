using System.Runtime.Serialization;
using System.Text;
using UtaLoop.Desktop;

const string repository = "MarchPhantasia/UtaLoop";
var runtimeId = new string('a', 64);
var tag = "utaloop-v0.2.1";
var releaseFolder = $"https://github.com/{repository}/releases/download/{tag}/";
var manifest = $$"""
    {"version":"0.2.1","setup":"UtaLoop-0.2.1-Setup-x64.exe","update":"UtaLoop-0.2.1-Update-x64.exe","runtimeId":"{{runtimeId}}"}
    """;
var releases = $$"""
    [
      {"tag_name":"utaloop-v9.0.0","prerelease":true,"assets":[]},
      {"tag_name":"utaloop-v8.0.0","assets":[{"name":"UtaLoop-8.0.0-macos-arm64.dmg"}]},
      {"tag_name":"utaloop-v7.0.0","assets":[{"name":"UtaLoop-7.0.0-Setup-x64.exe","browser_download_url":"https://example.test/wrong.exe"}]},
      {"tag_name":"{{tag}}","assets":[
        {"name":"UtaLoop-0.2.1-Setup-x64.exe","browser_download_url":"{{releaseFolder}}UtaLoop-0.2.1-Setup-x64.exe"},
        {"name":"UtaLoop-0.2.1-Update-x64.exe","browser_download_url":"{{releaseFolder}}UtaLoop-0.2.1-Update-x64.exe"},
        {"name":"windows-update.json","browser_download_url":"{{releaseFolder}}windows-update.json"}
      ]}
    ]
    """;

var requests = new List<Uri>();
Task<byte[]> Read(Uri url, CancellationToken _)
{
    requests.Add(url);
    return Task.FromResult(Encoding.UTF8.GetBytes(url.Host == "api.github.com" ? releases : manifest));
}
void Check(bool success, string operation)
{
    if (!success) throw new Exception("Windows update check failed: " + operation);
}

var official = await DesktopUpdates.CheckAsync("0.1.11", runtimeId, null, CancellationToken.None, Read);
Check(official?.Version.ToString() == "0.2.1" && official.Update?.AbsoluteUri == releaseFolder + "UtaLoop-0.2.1-Update-x64.exe",
    "stable Windows asset selection with a compatible runtime");
Check(requests.Count == 2, "official metadata request");
var full = await DesktopUpdates.CheckAsync("0.1.11", new string('b', 64), null, CancellationToken.None, Read);
Check(full is { Update: null } && full.Setup.AbsoluteUri == releaseFolder + "UtaLoop-0.2.1-Setup-x64.exe", "full package fallback");
Check(await DesktopUpdates.CheckAsync("0.2.1", runtimeId, null, CancellationToken.None, Read) is null, "current version");
Check(await DesktopUpdates.CheckAsync("0.2.2", runtimeId, null, CancellationToken.None, Read) is null, "no downgrade");

requests.Clear();
var mirror = DesktopUpdates.Source("https://updates.example.test/utaloop/windows-update.json");
var mirrored = await DesktopUpdates.CheckAsync("0.1.11", runtimeId, mirror, CancellationToken.None, Read);
Check(requests.Count == 1 && requests[0] == mirror
    && mirrored?.Update?.AbsoluteUri == "https://updates.example.test/utaloop/UtaLoop-0.2.1-Update-x64.exe",
    "mirror check without GitHub");

try
{
    DesktopUpdates.Source("http://updates.example.test/windows-update.json");
    throw new Exception("Accepted an insecure update source.");
}
catch (FormatException) { }
try
{
    await DesktopUpdates.CheckAsync("0.1.11", runtimeId, mirror, CancellationToken.None, (_, _) =>
        Task.FromResult(Encoding.UTF8.GetBytes(manifest.Replace("UtaLoop-0.2.1-Setup-x64.exe", "https://other.example.test/setup.exe"))));
    throw new Exception("Accepted an installer on a different origin.");
}
catch (SerializationException) { }
Console.WriteLine("Windows update source and package selection passed.");

if (args.Contains("--live"))
{
    var live = await DesktopUpdates.CheckAsync("0.1.0", null, null, CancellationToken.None);
    Check(live?.Setup.Host == "github.com", "the real GitHub Windows release endpoint");
    Console.WriteLine("GitHub currently advertises Windows " + live!.Version);
}
