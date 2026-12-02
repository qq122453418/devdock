using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

namespace DevDock.Launcher
{
    internal static class Program
    {
        private const string AppVersion = "__VERSION__";
        private const string PayloadHash = "__PAYLOAD_HASH__";
        private const string AppFileName = "DevDock.exe";

        [STAThread]
        private static int Main(string[] args)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            bool background = false;
            foreach (string arg in args)
            {
                if (string.Equals(arg, "--background", StringComparison.OrdinalIgnoreCase)) background = true;
            }

            string launcherPath = Process.GetCurrentProcess().MainModule.FileName;
            string launcherDir = Path.GetDirectoryName(launcherPath);
            string cacheRoot = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "DevDock",
                "launcher");
            string cacheDir = Path.Combine(cacheRoot, "app-" + AppVersion + "-" + PayloadHash.Substring(0, 12));
            string appExe = Path.Combine(cacheDir, AppFileName);
            string readyMarker = Path.Combine(cacheDir, ".ready");

            using (var mutex = new Mutex(false, "DevDockLauncher_" + PayloadHash.Substring(0, 12)))
            {
                bool ownsMutex = false;
                try
                {
                    try
                    {
                        ownsMutex = mutex.WaitOne(TimeSpan.FromMinutes(10));
                    }
                    catch (AbandonedMutexException)
                    {
                        ownsMutex = true;
                    }

                    if (!ownsMutex)
                    {
                        ShowError(background, "启动 DevDock 超时：另一个启动器正在解压运行文件。");
                        return 1;
                    }

                    if (File.Exists(appExe) && File.Exists(readyMarker))
                    {
                        try
                        {
                            StartApp(appExe, cacheDir, launcherPath, launcherDir, args);
                            return 0;
                        }
                        catch (Exception error)
                        {
                            ShowError(background, "启动 DevDock 失败：\n" + error.Message);
                            return 1;
                        }
                    }

                    if (background)
                    {
                        try
                        {
                            Extract(cacheDir, null);
                            StartApp(appExe, cacheDir, launcherPath, launcherDir, args);
                            return 0;
                        }
                        catch (Exception error)
                        {
                            WriteErrorLog(error);
                            return 1;
                        }
                    }

                    return RunWithSplash(args, cacheDir, appExe, launcherPath, launcherDir);
                }
                finally
                {
                    if (ownsMutex)
                    {
                        try
                        {
                            mutex.ReleaseMutex();
                        }
                        catch
                        {
                            // 已释放或进程退出时忽略
                        }
                    }
                }
            }
        }

        private static int RunWithSplash(
            string[] args,
            string cacheDir,
            string appExe,
            string launcherPath,
            string launcherDir)
        {
            int exitCode = 0;
            using (var form = new SplashForm())
            {
                form.Shown += delegate
                {
                    ThreadPool.QueueUserWorkItem(delegate
                    {
                        try
                        {
                            Extract(cacheDir, form.ReportProgress);
                            form.Invoke((MethodInvoker)delegate
                            {
                                try
                                {
                                    StartApp(appExe, cacheDir, launcherPath, launcherDir, args);
                                }
                                catch (Exception error)
                                {
                                    exitCode = 1;
                                    MessageBox.Show(
                                        form,
                                        "启动 DevDock 失败：\n" + error.Message,
                                        "DevDock",
                                        MessageBoxButtons.OK,
                                        MessageBoxIcon.Error);
                                }
                                form.AllowClose();
                                form.Close();
                            });
                        }
                        catch (Exception error)
                        {
                            WriteErrorLog(error);
                            form.Invoke((MethodInvoker)delegate
                            {
                                exitCode = 1;
                                MessageBox.Show(
                                    form,
                                    "解压运行文件失败：\n" + error.Message,
                                    "DevDock",
                                    MessageBoxButtons.OK,
                                    MessageBoxIcon.Error);
                                form.AllowClose();
                                form.Close();
                            });
                        }
                    });
                };
                Application.Run(form);
            }
            return exitCode;
        }

        private static void Extract(string cacheDir, Action<int> report)
        {
            string tempRoot = Path.Combine(
                Path.GetTempPath(),
                "DevDockLauncher",
                Guid.NewGuid().ToString("N"));
            string packageDir = Path.Combine(tempRoot, "package");
            string extractDir = Path.Combine(tempRoot, "app");
            try
            {
                Directory.CreateDirectory(packageDir);
                Directory.CreateDirectory(extractDir);
                string sevenZip = Path.Combine(packageDir, "7za.exe");
                string payload = Path.Combine(packageDir, "app.7z");
                WriteResource("DevDock.Launcher.7za.exe", sevenZip);
                WriteResource("DevDock.Launcher.app.7z", payload);
                Run7za(sevenZip, payload, extractDir, report);
                File.WriteAllText(
                    Path.Combine(extractDir, ".ready"),
                    AppVersion + "\n" + PayloadHash + "\n",
                    Encoding.UTF8);

                string parent = Path.GetDirectoryName(cacheDir);
                Directory.CreateDirectory(parent);
                if (Directory.Exists(cacheDir)) Directory.Delete(cacheDir, true);
                Directory.Move(extractDir, cacheDir);
                CleanupOldCaches(parent, cacheDir);
            }
            finally
            {
                TryDeleteDirectory(tempRoot);
            }
        }

        private static void Run7za(string sevenZip, string payload, string outputDir, Action<int> report)
        {
            var startInfo = new ProcessStartInfo();
            startInfo.FileName = sevenZip;
            startInfo.Arguments = "-y -bsp1 -bso1 -bse2 x \"" + payload + "\" -o\"" + outputDir + "\"";
            startInfo.UseShellExecute = false;
            startInfo.CreateNoWindow = true;
            startInfo.RedirectStandardOutput = true;
            startInfo.RedirectStandardError = true;

            var errorText = new StringBuilder();
            using (var process = new Process())
            {
                process.StartInfo = startInfo;
                process.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs eventArgs)
                {
                    if (eventArgs.Data != null) errorText.AppendLine(eventArgs.Data);
                };
                process.Start();
                process.BeginErrorReadLine();

                var buffer = new char[1];
                var line = new StringBuilder();
                while (true)
                {
                    int read = process.StandardOutput.Read(buffer, 0, 1);
                    if (read <= 0) break;
                    char value = buffer[0];
                    if (value == '\r' || value == '\n')
                    {
                        ReportProgress(line.ToString(), report);
                        line.Length = 0;
                    }
                    else
                    {
                        line.Append(value);
                    }
                }
                ReportProgress(line.ToString(), report);
                process.WaitForExit();
                if (process.ExitCode != 0)
                {
                    throw new Exception(
                        "7za 解压失败（退出码 " + process.ExitCode + "）：" + errorText.ToString().Trim());
                }
            }
        }

        private static void ReportProgress(string line, Action<int> report)
        {
            if (report == null || string.IsNullOrEmpty(line)) return;
            Match match = Regex.Match(line, @"(\d{1,3})%");
            if (!match.Success) return;
            int value;
            if (!int.TryParse(match.Groups[1].Value, out value)) return;
            if (value < 0) value = 0;
            if (value > 100) value = 100;
            report(value);
        }

        private static void WriteResource(string name, string path)
        {
            using (Stream stream = Assembly.GetExecutingAssembly().GetManifestResourceStream(name))
            {
                if (stream == null) throw new Exception("缺少内置资源：" + name);
                using (var file = new FileStream(path, FileMode.Create, FileAccess.Write, FileShare.None))
                {
                    stream.CopyTo(file);
                }
            }
        }

        private static void StartApp(
            string appExe,
            string cacheDir,
            string launcherPath,
            string launcherDir,
            string[] args)
        {
            if (!File.Exists(appExe)) throw new Exception("运行文件不完整：" + appExe);

            var startInfo = new ProcessStartInfo();
            startInfo.FileName = appExe;
            startInfo.WorkingDirectory = cacheDir;
            startInfo.UseShellExecute = false;
            startInfo.Arguments = JoinArguments(args);
            startInfo.EnvironmentVariables["PORTABLE_EXECUTABLE_DIR"] = launcherDir;
            startInfo.EnvironmentVariables["PORTABLE_EXECUTABLE_FILE"] = launcherPath;
            startInfo.EnvironmentVariables["PORTABLE_EXECUTABLE_APP_FILENAME"] = AppFileName;
            Process.Start(startInfo);
        }

        private static string JoinArguments(string[] args)
        {
            var result = new StringBuilder();
            foreach (string arg in args)
            {
                if (result.Length > 0) result.Append(' ');
                result.Append(QuoteArgument(arg));
            }
            return result.ToString();
        }

        private static string QuoteArgument(string value)
        {
            if (value.Length == 0) return "\"\"";
            if (value.IndexOfAny(new char[] { ' ', '\t', '"' }) < 0) return value;

            var result = new StringBuilder("\"");
            int backslashes = 0;
            foreach (char ch in value)
            {
                if (ch == '\\')
                {
                    backslashes++;
                }
                else if (ch == '"')
                {
                    result.Append('\\', backslashes * 2 + 1);
                    result.Append('"');
                    backslashes = 0;
                }
                else
                {
                    result.Append('\\', backslashes);
                    backslashes = 0;
                    result.Append(ch);
                }
            }
            result.Append('\\', backslashes * 2);
            result.Append('"');
            return result.ToString();
        }

        private static void CleanupOldCaches(string root, string current)
        {
            try
            {
                foreach (string dir in Directory.GetDirectories(root, "app-*"))
                {
                    if (string.Equals(dir, current, StringComparison.OrdinalIgnoreCase)) continue;
                    if (Directory.GetLastWriteTimeUtc(dir) > DateTime.UtcNow.AddDays(-14)) continue;
                    TryDeleteDirectory(dir);
                }
            }
            catch
            {
                // 清理失败不影响本次启动
            }
        }

        private static void TryDeleteDirectory(string path)
        {
            try
            {
                if (Directory.Exists(path)) Directory.Delete(path, true);
            }
            catch
            {
                // 文件被占用时下次再清理
            }
        }

        private static void ShowError(bool background, string message)
        {
            if (background) return;
            MessageBox.Show(message, "DevDock", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }

        private static void WriteErrorLog(Exception error)
        {
            try
            {
                File.WriteAllText(
                    Path.Combine(Path.GetTempPath(), "DevDock-launcher-error.log"),
                    error.ToString(),
                    Encoding.UTF8);
            }
            catch
            {
                // 日志失败时忽略
            }
        }
    }

    internal sealed class SplashForm : Form
    {
        private Image splash;
        private int percent;
        private bool allowClose;

        public SplashForm()
        {
            Text = "DevDock";
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.CenterScreen;
            ClientSize = new Size(520, 300);
            BackColor = Color.FromArgb(16, 19, 24);
            ShowInTaskbar = false;
            TopMost = true;
            AutoScaleMode = AutoScaleMode.None;
            DoubleBuffered = true;
            SetStyle(
                ControlStyles.OptimizedDoubleBuffer |
                ControlStyles.AllPaintingInWmPaint |
                ControlStyles.UserPaint,
                true);

            using (Stream stream = Assembly.GetExecutingAssembly()
                .GetManifestResourceStream("DevDock.Launcher.splash.bmp"))
            {
                if (stream != null) splash = Image.FromStream(stream);
            }
        }

        public void ReportProgress(int value)
        {
            if (IsDisposed) return;
            if (InvokeRequired)
            {
                try
                {
                    BeginInvoke((MethodInvoker)delegate { ReportProgress(value); });
                }
                catch
                {
                    // 窗口关闭过程中忽略进度更新
                }
                return;
            }
            if (value < 0) value = 0;
            if (value > 100) value = 100;
            percent = value;
            Invalidate();
        }

        public void AllowClose()
        {
            allowClose = true;
        }

        protected override void WndProc(ref Message message)
        {
            // 解压过程中禁止 Alt+F4 / 关闭，避免进程提前退出留下半成品
            const int WM_CLOSE = 0x0010;
            if (message.Msg == WM_CLOSE && !allowClose) return;
            base.WndProc(ref message);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            if (splash != null)
            {
                e.Graphics.DrawImage(splash, 0, 0, ClientSize.Width, ClientSize.Height);
            }
            else
            {
                using (var brush = new SolidBrush(BackColor)) e.Graphics.FillRectangle(brush, ClientRectangle);
            }

            using (var track = new SolidBrush(Color.FromArgb(38, 45, 54)))
            {
                e.Graphics.FillRectangle(track, 174, 184, 300, 3);
            }
            int width = (int)(300 * percent / 100.0);
            if (width > 0)
            {
                using (var accent = new SolidBrush(Color.FromArgb(87, 240, 171)))
                {
                    e.Graphics.FillRectangle(accent, 174, 184, width, 3);
                }
            }
            using (var font = new Font("Microsoft YaHei UI", 12, FontStyle.Regular, GraphicsUnit.Pixel))
            using (var brush = new SolidBrush(Color.FromArgb(87, 240, 171)))
            {
                e.Graphics.DrawString(percent + "%", font, brush, 480, 176);
            }
            base.OnPaint(e);
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing && splash != null)
            {
                splash.Dispose();
                splash = null;
            }
            base.Dispose(disposing);
        }
    }
}
