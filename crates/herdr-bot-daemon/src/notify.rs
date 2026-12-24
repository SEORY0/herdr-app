//! Notifications of the operating system, for when no window of the app shows
//! the bots. Title and text are arguments or environment variables, never part
//! of a script: they come from agents.

use std::io;
use std::process::Command;
use std::time::Duration;

use crate::process;

/// Shows one. Fails when this machine has nothing to show it with.
pub fn show(title: &str, text: &str) -> io::Result<()> {
    let out = process::run(&mut command(title, text), Duration::from_secs(10))?;
    match out.success {
        true => Ok(()),
        false => Err(io::Error::other(out.stderr.trim().to_owned())),
    }
}

#[cfg(target_os = "macos")]
fn command(title: &str, text: &str) -> Command {
    let mut command = Command::new("osascript");
    for line in ["on run argv", "display notification (item 2 of argv) with title (item 1 of argv)", "end run"] {
        command.args(["-e", line]);
    }
    command.args(["--", title, text]);
    command
}

#[cfg(windows)]
fn command(title: &str, text: &str) -> Command {
    // Windows shows toasts only of apps it knows; PowerShell is one.
    let script = "$null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]; \
        $xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent('ToastText02'); \
        $lines = $xml.GetElementsByTagName('text'); \
        $null = $lines.Item(0).AppendChild($xml.CreateTextNode($env:HERDR_TITLE)); \
        $null = $lines.Item(1).AppendChild($xml.CreateTextNode($env:HERDR_TEXT)); \
        $app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'; \
        [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show([Windows.UI.Notifications.ToastNotification]::new($xml))";
    let mut command = Command::new("powershell.exe");
    command.args(["-NoProfile", "-NonInteractive", "-Command", script]).env("HERDR_TITLE", title).env("HERDR_TEXT", text);
    command
}

#[cfg(not(any(target_os = "macos", windows)))]
fn command(title: &str, text: &str) -> Command {
    let mut command = Command::new("notify-send");
    command.args(["--app-name=Nightherd", "--", title, &escaped(text)]);
    command
}

/// Desktops on Linux may read the text as markup.
#[cfg(not(any(target_os = "macos", windows)))]
fn escaped(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}
