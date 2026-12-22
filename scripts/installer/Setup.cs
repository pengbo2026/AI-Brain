using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Forms;

[assembly: AssemblyTitle("AI Brain 安装向导")]
[assembly: AssemblyProduct("AI Brain")]
[assembly: AssemblyVersion("0.1.0.0")]

internal static class Package
{
    [STAThread]
    private static int Main(string[] args)
    {
        // An explicit path allows packaging tests to inspect the exact payload without running Docker.
        if (args.Length != 0)
        {
            if (args.Length != 2 || args[0] != "--extract-to") return 2;
            try { Extract(args[1]); return 0; }
            catch (Exception) { return 1; }
        }
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new SetupForm());
        return 0;
    }

    internal static string Destination(string folder)
    {
        string path = folder.Trim();
        if (path.Length < 3 || path[1] != ':' || (path[2] != '\\' && path[2] != '/'))
            throw new ArgumentException("请选择本机磁盘上的文件夹。");
        if (path.IndexOfAny(new char[] { ',', '"', '\r', '\n' }) >= 0)
            throw new ArgumentException("请选择不含逗号和引号的文件夹，以便 Docker 挂载目录。");
        string target = Path.Combine(Path.GetFullPath(path), "AI-Brain");
        if (Directory.Exists(target) || File.Exists(target))
            throw new IOException("该位置已有 AI-Brain。已有安装可直接运行其中的「启动 AI Brain.bat」，新安装请选择其他目录。");
        return target;
    }

    internal static string Extract(string folder)
    {
        string target = Destination(folder);
        string parent = Path.GetDirectoryName(target);
        string stage = Path.Combine(parent, ".ai-brain-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(stage);
        try
        {
            const string prefix = "AI-Brain/";
            using (Stream resource = Assembly.GetExecutingAssembly().GetManifestResourceStream("AIBrain.zip"))
            using (ZipArchive archive = new ZipArchive(resource, ZipArchiveMode.Read, false, Encoding.UTF8))
            {
                foreach (ZipArchiveEntry entry in archive.Entries)
                {
                    string name = entry.FullName.Replace('\\', '/');
                    if (!name.StartsWith(prefix, StringComparison.Ordinal) || name.Contains(":") || name.Contains("../"))
                        throw new InvalidDataException("安装文件路径无效。");
                    if (name.EndsWith("/", StringComparison.Ordinal)) continue;
                    string output = Path.GetFullPath(Path.Combine(stage, name.Substring(prefix.Length)));
                    if (!output.StartsWith(stage + "\\", StringComparison.OrdinalIgnoreCase))
                        throw new InvalidDataException("安装文件路径超出目标目录。");
                    Directory.CreateDirectory(Path.GetDirectoryName(output));
                    using (Stream input = entry.Open())
                    using (FileStream file = new FileStream(output, FileMode.CreateNew, FileAccess.Write))
                        input.CopyTo(file);
                }
            }
            foreach (string file in new[] { @"app\launch.ps1", @"app\compose.yaml", @"app\server.mjs", "启动 AI Brain.bat" })
                if (!File.Exists(Path.Combine(stage, file))) throw new InvalidDataException("安装文件不完整，请重新下载。");
            // Both paths are direct children of the chosen folder. A competing install cannot be replaced.
            Directory.Move(stage, target);
            return target;
        }
        finally
        {
            if (Directory.Exists(stage) && Path.GetDirectoryName(Path.GetFullPath(stage)) == parent &&
                (File.GetAttributes(stage) & FileAttributes.ReparsePoint) == 0)
                Directory.Delete(stage, true);
        }
    }
}

internal sealed class SetupForm : Form
{
    private readonly Color green = Color.FromArgb(16, 85, 72);
    private readonly Color ink = Color.FromArgb(23, 53, 51);
    private readonly Color muted = Color.FromArgb(76, 97, 96);
    private readonly Panel choices = new Panel();
    private readonly TextBox folder = new TextBox();
    private readonly Label preview = new Label();
    private readonly CheckBox sync = new CheckBox();
    private readonly CheckBox getDocker = new CheckBox();
    private readonly CheckBox shortcut = new CheckBox();
    private readonly Label status = new Label();
    private readonly TextBox output = new TextBox();
    private readonly ProgressBar progress = new ProgressBar();
    private readonly Button action = new Button();
    private readonly Button back = new Button();
    private string installed;
    private bool busy;
    private bool complete;

    internal SetupForm()
    {
        Text = "AI Brain 安装向导";
        Icon = Icon.ExtractAssociatedIcon(Assembly.GetExecutingAssembly().Location);
        Font = new Font("Microsoft YaHei UI", 9.5f);
        AutoScaleDimensions = new SizeF(96F, 96F);
        AutoScaleMode = AutoScaleMode.Dpi;
        StartPosition = FormStartPosition.CenterScreen;
        FormBorderStyle = FormBorderStyle.FixedSingle;
        MaximizeBox = false;
        ClientSize = new Size(624, 478);
        BackColor = Color.White;
        ForeColor = ink;
        var header = new Panel { Bounds = new Rectangle(0, 0, 624, 102) };
        header.Paint += PaintHeader;
        Controls.Add(header);
        choices.Bounds = new Rectangle(32, 120, 560, 280);
        Controls.Add(choices);
        var label = new Label { Text = "选择安装位置", Font = new Font(Font.FontFamily, 13, FontStyle.Bold) };
        Add(choices, label, 0, 0, 480, 32);
        folder.Font = new Font(Font.FontFamily, 11);
        Add(choices, folder, 2, 39, 445, 32);
        var pick = new Button { Text = "浏览…" };
        StyleButton(pick, false);
        Add(choices, pick, 458, 36, 98, 34);
        Add(choices, preview, 0, 80, 555, 46);
        Add(choices, new Label { Text = "应用、数据库、资料和模型缓存放在这里。已有 Docker 的镜像继续使用原存储位置。", ForeColor = muted }, 0, 128, 553, 43);
        sync.Text = "只读接入本机 Codex 会话，自动采集最近 7 天和后续会话";
        sync.Checked = true;
        Add(choices, sync, 2, 174, 556, 27);
        getDocker.Text = "缺少 Docker Desktop 时，下载并打开官方安装向导";
        getDocker.Checked = true;
        Add(choices, getDocker, 2, 205, 556, 27);
        shortcut.Text = "创建桌面快捷方式";
        Add(choices, shortcut, 2, 236, 556, 27);
        pick.Click += delegate {
            using (var dialog = new FolderBrowserDialog())
            {
                dialog.Description = "选择一个文件夹，安装向导将在里面新建 AI-Brain 目录。";
                if (Directory.Exists(folder.Text)) dialog.SelectedPath = folder.Text;
                if (dialog.ShowDialog(this) == DialogResult.OK) folder.Text = dialog.SelectedPath;
            }
        };
        folder.TextChanged += delegate { ValidateChoice(); };
        status.Font = new Font(Font.FontFamily, 12, FontStyle.Bold);
        Add(this, status, 32, 122, 560, 40);
        Add(this, progress, 34, 164, 556, 6);
        output.Multiline = true;
        output.ScrollBars = ScrollBars.Vertical;
        output.ReadOnly = true;
        output.BackColor = Color.FromArgb(243, 247, 246);
        output.ForeColor = ink;
        output.BorderStyle = BorderStyle.None;
        output.Font = new Font("Microsoft YaHei UI", 9);
        Add(this, output, 34, 186, 556, 204);
        status.Visible = output.Visible = progress.Visible = false;
        Add(this, new Label { Text = "首次部署需要联网。模型密钥由你在应用内填写。", ForeColor = muted }, 32, 423, 335, 49);
        back.Text = "取消";
        StyleButton(back, false);
        back.Click += delegate {
            if (installed != null) Process.Start(new ProcessStartInfo(installed) { UseShellExecute = true });
            else Close();
        };
        Add(this, back, 370, 416, 100, 39);
        action.Text = "开始安装";
        StyleButton(action, true);
        action.Click += async delegate { await Install(); };
        Add(this, action, 480, 416, 112, 39);
        AcceptButton = action;
        FormClosing += delegate(object sender, FormClosingEventArgs e) {
            if (busy && e.CloseReason == CloseReason.UserClosing) { e.Cancel = true; WindowState = FormWindowState.Minimized; }
        };
        ValidateChoice();
    }

    private static void Add(Control parent, Control child, int x, int y, int width, int height)
    {
        child.SetBounds(x, y, width, height);
        parent.Controls.Add(child);
    }

    private void StyleButton(Button control, bool primary)
    {
        control.FlatStyle = FlatStyle.Flat;
        control.FlatAppearance.BorderColor = Color.FromArgb(199, 215, 209);
        control.FlatAppearance.BorderSize = primary ? 0 : 1;
        control.BackColor = primary ? green : Color.White;
        control.ForeColor = primary ? Color.White : green;
        control.Cursor = Cursors.Hand;
    }

    private void PaintHeader(object sender, PaintEventArgs e)
    {
        var panel = (Panel)sender;
        var g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        using (var wash = new LinearGradientBrush(panel.ClientRectangle, ink, green, 5f))
            g.FillRectangle(wash, panel.ClientRectangle);
        float scale = panel.Width / 624f;
        using (var title = new Font(Font.FontFamily, 21, FontStyle.Bold))
            g.DrawString("AI Brain", title, Brushes.White, 29 * scale, 15 * scale);
        using (var gold = new SolidBrush(Color.FromArgb(247, 216, 151)))
        {
            g.DrawString("本地工作台   /   Windows x64", Font, gold, 33 * scale, 61 * scale);
            g.ScaleTransform(scale, panel.Height / 102f);
            using (var line = new Pen(gold, 1.45f))
            {
                for (int i = 0; i < 3; i++)
                {
                    int y = 23 + 14 * i, span = 14 + 6 * i;
                    g.DrawLines(line, new[] { new Point(543 - span, y + 21), new Point(543, y), new Point(543 + span, y + 21) });
                }
                g.DrawLine(line, 543, 65, 543, 80);
            }
            for (int i = 0; i < 20; i++) g.FillEllipse(gold, 416 + i * 29 % 194, 9 + i * 43 % 85, 2, 2);
            g.FillEllipse(gold, 540, 13, 6, 6);
        }
    }

    private void ValidateChoice()
    {
        action.Enabled = false;
        preview.ForeColor = muted;
        if (String.IsNullOrWhiteSpace(folder.Text)) { preview.Text = "请浏览或输入文件夹路径，安装向导将在其中新建 AI-Brain 目录。"; return; }
        try
        {
            preview.Text = "将安装到  " + Package.Destination(folder.Text);
            preview.ForeColor = green;
            action.Enabled = true;
        }
        catch (Exception ex) { preview.Text = ex.Message; preview.ForeColor = Color.Firebrick; }
    }

    private void Log(string line)
    {
        if (String.IsNullOrWhiteSpace(line)) return;
        BeginInvoke((Action)delegate {
            if (line.StartsWith("[AI Brain] ", StringComparison.Ordinal)) status.Text = line.Substring(11);
            if (output.TextLength > 18000) output.Text = output.Text.Substring(output.TextLength - 10000);
            output.AppendText(line + Environment.NewLine);
        });
    }

    private int Deploy(string options)
    {
        var start = new ProcessStartInfo {
            FileName = Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe"),
            WorkingDirectory = installed,
            Arguments = @"-NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File .\app\launch.ps1 -FromSetup" + options,
            CreateNoWindow = true, UseShellExecute = false,
            RedirectStandardOutput = true, RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8
        };
        using (var proc = new Process { StartInfo = start })
        {
            proc.OutputDataReceived += delegate(object sender, DataReceivedEventArgs e) { Log(e.Data); };
            proc.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs e) { Log(e.Data); };
            proc.Start();
            proc.BeginOutputReadLine();
            proc.BeginErrorReadLine();
            proc.WaitForExit();
            return proc.ExitCode;
        }
    }

    private async Task Install()
    {
        if (complete) { Close(); return; }
        if (busy) return;
        busy = true;
        string selected = folder.Text;
        string options = (sync.Checked ? "" : " -SkipCodex") + (getDocker.Checked ? " -InstallDocker" : "") +
                         (shortcut.Checked ? " -Shortcut" : "");
        choices.Visible = false;
        status.Visible = progress.Visible = output.Visible = true;
        status.Text = "正在部署 AI Brain";
        progress.Style = ProgressBarStyle.Marquee;
        action.Enabled = back.Enabled = false;
        action.Text = "安装中…";
        try
        {
            if (installed == null) installed = await Task.Run(() => Package.Extract(selected));
            output.AppendText("安装目录  " + installed + Environment.NewLine);
            int result = await Task.Run(() => Deploy(options));
            if (result != 0) throw new InvalidOperationException("处理上方提示后可以重试。重启电脑后，请使用安装目录中的「启动 AI Brain.bat」。");
            complete = true;
            status.Text = "AI Brain 已就绪";
            output.AppendText("请在网页左下角「设置」中添加自己的模型和 API Key。" + Environment.NewLine);
        }
        catch (Exception ex)
        {
            if (installed == null)
            {
                choices.Visible = true;
                status.Visible = progress.Visible = output.Visible = false;
                MessageBox.Show(this, ex.Message, "请选择其他位置", MessageBoxButtons.OK, MessageBoxIcon.Information);
            }
            else
            {
                status.Text = "部署暂停";
                output.AppendText(ex.Message + Environment.NewLine);
            }
        }
        finally
        {
            busy = false;
            progress.Style = ProgressBarStyle.Continuous;
            progress.Value = complete ? 100 : 0;
            back.Text = installed == null ? "取消" : "打开目录";
            action.Text = complete ? "完成" : installed == null ? "开始安装" : "继续部署";
            action.Enabled = back.Enabled = true;
            if (installed == null) ValidateChoice();
        }
    }
}
