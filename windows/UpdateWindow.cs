namespace UtaLoop.Desktop;

internal sealed class UpdateWindow : Form
{
    private readonly TextBox source = new() { Dock = DockStyle.Fill, AccessibleName = "HTTPS 更新源" };
    private readonly Label status = new() { Dock = DockStyle.Fill, Padding = new Padding(0, 8, 0, 0) };
    private readonly Button check = new() { Text = "检查更新", AutoSize = true };
    private readonly Button fast = new() { Text = "下载快速更新包", AutoSize = true, Visible = false };
    private readonly Button setup = new() { Text = "下载完整安装包", AutoSize = true, Visible = false };
    private readonly CancellationTokenSource closing = new();
    private readonly string version, preference;
    private DesktopUpdate? result;

    internal UpdateWindow(string version, string preference, Action<string> open)
    {
        this.version = version;
        this.preference = preference;
        Text = "检查 UtaLoop 更新";
        StartPosition = FormStartPosition.CenterParent;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        AutoScaleMode = AutoScaleMode.Dpi;
        ClientSize = new Size(550, 210);
        MinimizeBox = MaximizeBox = ShowInTaskbar = false;
        var close = new Button { Text = "关闭", AutoSize = true, DialogResult = DialogResult.Cancel };
        AcceptButton = check;
        CancelButton = close;

        var grid = new TableLayoutPanel { Dock = DockStyle.Fill, Padding = new Padding(16), ColumnCount = 1, RowCount = 5 };
        for (int i = 0; i < 3; i++) grid.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        grid.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
        grid.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        grid.Controls.Add(new Label { Text = $"当前 Windows 版本 {version}", AutoSize = true });
        grid.Controls.Add(new Label { Text = "HTTPS 更新源（留空使用 GitHub）", AutoSize = true, Margin = new Padding(3, 10, 3, 3) });
        grid.Controls.Add(source);
        grid.Controls.Add(status);
        var actions = new FlowLayoutPanel { Dock = DockStyle.Fill, AutoSize = true, FlowDirection = FlowDirection.RightToLeft };
        actions.Controls.AddRange(new Control[] { close, check, setup, fast });
        grid.Controls.Add(actions);
        Controls.Add(grid);

        source.Text = ReadOptionalFile(preference) ?? "";
        source.TextChanged += (_, _) => ResetResult();
        check.Click += async (_, _) => await CheckAsync();
        fast.Click += (_, _) => { if (result?.Update is { } url) open(url.AbsoluteUri); };
        setup.Click += (_, _) => { if (result is { } release) open(release.Setup.AbsoluteUri); };
    }

    private static string? ReadOptionalFile(string path)
    {
        try { return File.Exists(path) ? File.ReadAllText(path).Trim() : null; }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { return null; }
    }

    private void ResetResult()
    {
        result = null;
        fast.Visible = setup.Visible = false;
        status.Text = "";
    }

    private async Task CheckAsync()
    {
        if (!check.Enabled) return;
        ResetResult();
        Uri? mirror = null;
        var cancellation = closing.Token;
        try
        {
            mirror = DesktopUpdates.Source(source.Text);
            try { File.WriteAllText(preference, mirror?.AbsoluteUri ?? ""); }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                // The current check can still use the address entered for this session.
            }
            check.Enabled = source.Enabled = false;
            status.Text = "正在检查更新…";
            var runtime = ReadOptionalFile(Path.Combine(AppContext.BaseDirectory, DesktopUpdates.RuntimeMarker));
            var available = await DesktopUpdates.CheckAsync(version, runtime, mirror, cancellation);
            if (IsDisposed || cancellation.IsCancellationRequested) return;
            result = available;
            setup.Visible = available is not null;
            fast.Visible = available?.Update is not null;
            status.Text = available is null ? "当前没有可用的 Windows 更新。"
                : $"发现 Windows 版 {available.Version}。下载后可运行安装包覆盖安装。";
        }
        catch (Exception error)
        {
            if (IsDisposed || cancellation.IsCancellationRequested) return;
            status.Text = error is FormatException ? error.Message : mirror is null
                ? "无法完成 GitHub 更新检查。可填写可信的 HTTPS 更新源后重试。"
                : "无法读取更新清单。请检查 HTTPS 地址、网络和清单格式后重试。";
        }
        finally
        {
            if (!IsDisposed && !cancellation.IsCancellationRequested) check.Enabled = source.Enabled = true;
        }
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing && !closing.IsCancellationRequested)
        {
            closing.Cancel();
            closing.Dispose();
        }
        base.Dispose(disposing);
    }
}
