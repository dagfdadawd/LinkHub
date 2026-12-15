param([switch]$Check)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
function Write-AssistantResponse($Value) {
    [Console]::Out.WriteLine(($Value | ConvertTo-Json -Compress -Depth 5))
}
try {
    $applications = @{
        wechat = @('Weixin','WeChat')
        feishu = @('Feishu','Lark')
        dingtalk = @('DingTalk','DingTalkApp','DingtalkLauncher')
    }
    $labels = @{ wechat = '微信'; feishu = '飞书'; dingtalk = '钉钉' }
    if (!$Check) {
        $raw = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadLine()))
        $inputData = ConvertFrom-Json -InputObject $raw
        if ($inputData.action -eq 'status') {
            $running = @(foreach ($app in $applications.Keys) {
                if (Get-Process -Name $applications[$app] -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq [Diagnostics.Process]::GetCurrentProcess().SessionId }) { $app }
            })
            Write-AssistantResponse @{ok=$true; running=$running}
            exit 0
        }
        if (!$applications.ContainsKey($inputData.platform) -or $inputData.action -notin @('name','capture','paste','search')) {
            throw 'invalid'
        }
    }
    Add-Type -AssemblyName System.Windows.Forms,System.Drawing
    Add-Type -ReferencedAssemblies 'System.Windows.Forms.dll','System.Drawing.dll','System.dll' -TypeDefinition @'
using System;
using System.Drawing;
using System.Windows.Forms;
using System.Runtime.InteropServices;
using System.Diagnostics;
using System.Threading;

public sealed class LinkHubAssist : Form {
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] static extern uint GetClipboardSequenceNumber();
    [DllImport("user32.dll")] static extern IntPtr GetClipboardOwner();
    // 不抢走聊天窗口的焦点。只有点击这个浮窗上的操作按钮才会复制或粘贴。
    protected override bool ShowWithoutActivation { get { return true; } }
    protected override CreateParams CreateParams {
        get { var p = base.CreateParams; p.ExStyle |= 0x08000000 | 0x00000080; return p; }
    }
    protected override void WndProc(ref Message m) {
        if (m.Msg == 0x0021) { m.Result = (IntPtr)3; return; }
        base.WndProc(ref m);
    }

    public bool Success = false;
    public string ResultText = "";
    public string Reason = "你已取消，本次操作未记录。";
    private readonly string[] allowed;
    private readonly string task;
    private readonly string text;
    private readonly Label info;
    private readonly Button act;
    private readonly System.Windows.Forms.Timer timer;
    private readonly DateTime end;
    private bool finished = false;
    static uint WindowPid(IntPtr h) {
        uint id = 0;
        if (h != IntPtr.Zero) GetWindowThreadProcessId(h, out id);
        return id;
    }
    public static bool AcceptName(string[] list, string name) {
        return !String.IsNullOrEmpty(name) && Array.Exists(list, v => String.Equals(v, name, StringComparison.OrdinalIgnoreCase));
    }
    bool IsTarget(IntPtr h) {
        try {
            uint id = WindowPid(h);
            if (id == 0 || h != GetForegroundWindow()) return false;
            using (var process = Process.GetProcessById((int)id)) return AcceptName(allowed, process.ProcessName);
        } catch { return false; }
    }
    private void ExecuteStep(object sender, EventArgs args) {
        if (finished) return;
        var h = GetForegroundWindow();
        if (!IsTarget(h)) { info.Text = "请先点击指定客户端，再点此处。"; return; }
        act.Enabled = false;
        try {
            if (task == "capture" || task == "name") {
                var before = GetClipboardSequenceNumber();
                if (!IsTarget(h)) throw new Exception();
                SendKeys.SendWait("^c");
                for (int i = 0; i < 25 && before == GetClipboardSequenceNumber(); i++) Thread.Sleep(32);
                if (before == GetClipboardSequenceNumber() || !IsTarget(h)) {
                    info.Text = "没有复制到新内容，请先选中文字。"; return;
                }
                var owner = GetClipboardOwner();
                if (owner != IntPtr.Zero && WindowPid(owner) != WindowPid(h)) {
                    uint app = WindowPid(owner);
                    if (app == 0) { info.Text = "无法核对复制来源，请重试。"; return; }
                    using (var proc = Process.GetProcessById((int)app)) {
                        if (!AcceptName(allowed, proc.ProcessName)) { info.Text = "复制来源变化，内容未读取。"; return; }
                    }
                }
                var serial = GetClipboardSequenceNumber();
                string selection = Clipboard.GetText(TextDataFormat.UnicodeText).Trim();
                if (serial != GetClipboardSequenceNumber() || !IsTarget(h)) throw new Exception();
                if (String.IsNullOrWhiteSpace(selection)) { info.Text = "请选择可复制的文本。"; return; }
                if (task == "name" && (selection.Length > 96 || selection.IndexOfAny(new[]{'\r','\n','\t'}) >= 0)) {
                    info.Text = "只选一行联系人或群名即可。"; return;
                }
                if (selection.Length > 8000) { info.Text = "选中的文字超过 8000 字，请缩小范围。"; return; }
                ResultText = selection;
            } else if (task == "paste" || task == "search") {
                if (String.IsNullOrWhiteSpace(text) || !IsTarget(h)) throw new Exception();
                Clipboard.SetText(text, TextDataFormat.UnicodeText);
                var serial = GetClipboardSequenceNumber();
                Thread.Sleep(60);
                if (!IsTarget(h) || serial != GetClipboardSequenceNumber() || Clipboard.GetText() != text) throw new Exception();
                SendKeys.SendWait("^v");
            } else { throw new Exception(); }
            finished = true; Success = true; Reason = ""; Close();
        } catch { info.Text = "操作中断，请检查焦点和剪贴板。"; }
        finally { if (!finished) act.Enabled = true; }
    }

    public LinkHubAssist(string[] list, string client, string command, string target, string draft) {
        task = command; allowed = list; text = task == "search" ? target : draft;
        Text = "LinkHub 桌面会话";
        TopMost = true; ShowInTaskbar = false; FormBorderStyle = FormBorderStyle.FixedToolWindow;
        StartPosition = FormStartPosition.Manual;
        AutoScaleMode = AutoScaleMode.Dpi;
        Font = new Font("Microsoft YaHei UI", 10);
        BackColor = Color.White; ForeColor = Color.FromArgb(25,43,62);
        ClientSize = new Size(420, 193);
        var w = Screen.FromPoint(Cursor.Position).WorkingArea;
        Location = new Point(Math.Max(w.Left, w.Right - Width - 18), w.Top + 50);
        var head = new Label { Left = 16, Top = 12, Height = 26, Width = 390,
            AutoEllipsis = true, Text = client + "  /  " + (task == "name" ? "联系人或群" : target),
            Font = new Font("Microsoft YaHei UI", 11, FontStyle.Bold) };
        var note = new Label { Left = 16, Top = 45, Height = 47, Width = 388 };
        note.Text = task == "name" ? "在通讯录或资料卡选中可复制的名称，然后点击下方按钮。" :
            task == "capture" ? "请打开上面指定的会话，选中需要收录的文字。只复制选中内容。" :
            task == "search" ? "请点击客户端的搜索框。下一步会粘贴上方名称，选人时请核对同名联系人。" :
            "请核对当前聊天对象，点击空白输入框。这里只粘贴草稿，发送请在客户端操作。";
        info = new Label { Left = 16, Top = 94, Height = 27, Width = 390, Text = "等待你确认。本次操作会替换剪贴板内容。", ForeColor = Color.FromArgb(60,91,125) };
        act = new Button { Left = 16, Top = 132, Width = 218, Height = 43,
            Text = task == "name" ? "读取选中名称" : task == "capture" ? "读取所选消息" : task == "search" ? "粘贴到搜索框" : "已核对，粘贴草稿",
            BackColor = Color.FromArgb(18,103,158), ForeColor = Color.White, FlatStyle = FlatStyle.Flat };
        act.FlatAppearance.BorderSize = 0;
        act.Click += ExecuteStep;
        var cancel = new Button { Left = 250, Top = 132, Width = 150, Height = 43, Text = "取消", FlatStyle = FlatStyle.Flat };
        cancel.Click += (s,e) => Close();
        Controls.AddRange(new Control[] { head, note, info, act, cancel });
        timer = new System.Windows.Forms.Timer { Interval = 500 };
        end = DateTime.UtcNow.AddSeconds(85);
        timer.Tick += (s,e) => {
            int remain = (int)Math.Ceiling((end - DateTime.UtcNow).TotalSeconds);
            cancel.Text = "取消 (" + remain + "s)";
            if (remain <= 0) { Reason = "桌面确认超时，已取消。"; Close(); }
        };
        FormClosed += (s,e) => timer.Dispose();
        timer.Start();
    }
}
'@
    if ($Check) {
        if (![LinkHubAssist]::AcceptName($applications.wechat, 'Weixin') -or [LinkHubAssist]::AcceptName($applications.wechat, 'chrome')) { throw 'invalid process filter' }
        Write-AssistantResponse @{ ok=$true; check='WinForms compilation and process allowlist' }
        exit 0
    }
    [Windows.Forms.Application]::EnableVisualStyles()
    $form = [LinkHubAssist]::new($applications[$inputData.platform], $labels[$inputData.platform], $inputData.action, $inputData.target, $inputData.text)
    [Windows.Forms.Application]::Run($form)
    Write-AssistantResponse @{ ok=$form.Success; text=$form.ResultText; message=$form.Reason }
} catch {
    if ($Check) { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
    Write-AssistantResponse @{ ok=$false; message='启动桌面助手失败，请确认可使用 Windows 桌面与 PowerShell。' }
}
