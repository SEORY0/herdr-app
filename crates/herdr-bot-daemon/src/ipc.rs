//! Local JSON control endpoint: one request line, one response line.
//!
//! Unix uses a domain socket. Windows prefers a named pipe and falls back to
//! localhost TCP with the chosen port written next to the bot home.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::io::{self, BufRead, BufReader, Write};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use crate::VERSION;
use crate::paths::BotHome;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Endpoint {
    Unix(PathBuf),
    #[cfg(windows)]
    NamedPipe(String),
    #[cfg(windows)]
    Localhost(u16),
}

impl Endpoint {
    pub fn for_home(home: &BotHome) -> Self {
        #[cfg(unix)]
        {
            Endpoint::Unix(home.socket_path())
        }
        #[cfg(windows)]
        {
            if let Some(port) = read_port_file(home) {
                Endpoint::Localhost(port)
            } else {
                Endpoint::NamedPipe(home.pipe_name())
            }
        }
    }

    pub fn display(&self) -> String {
        match self {
            Endpoint::Unix(path) => path.display().to_string(),
            #[cfg(windows)]
            Endpoint::NamedPipe(name) => name.clone(),
            #[cfg(windows)]
            Endpoint::Localhost(port) => format!("127.0.0.1:{port}"),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Request {
    pub op: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Response {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(flatten)]
    pub body: Value,
}

impl Response {
    fn ok(body: Value) -> Self {
        Self {
            ok: true,
            error: None,
            body,
        }
    }

    fn err(message: impl Into<String>) -> Self {
        Self {
            ok: false,
            error: Some(message.into()),
            body: json!({}),
        }
    }
}

pub fn handle_request(request: &Request, home: &BotHome, pid: u32) -> Response {
    match request.op.as_str() {
        "ping" => Response::ok(json!({ "pong": true })),
        "status" => Response::ok(json!({
            "version": VERSION,
            "pid": pid,
            "home": home.root(),
            "endpoint": Endpoint::for_home(home).display(),
        })),
        other => Response::err(format!("unknown op {other:?}")),
    }
}

pub fn parse_request(line: &str) -> Result<Request, String> {
    let value: Value =
        serde_json::from_str(line.trim()).map_err(|e| format!("bad request: {e}"))?;
    if let Some(op) = value.get("op").and_then(Value::as_str) {
        return Ok(Request { op: op.to_owned() });
    }
    if value.get("ping").is_some() {
        return Ok(Request { op: "ping".into() });
    }
    if value.get("status").is_some() {
        return Ok(Request {
            op: "status".into(),
        });
    }
    Err("bad request: expected {\"op\":\"ping\"} or {\"op\":\"status\"}".into())
}

pub fn serve(home: &BotHome, stop: Arc<AtomicBool>) -> io::Result<()> {
    home.ensure()?;
    #[cfg(unix)]
    {
        serve_unix(home, stop)
    }
    #[cfg(windows)]
    {
        serve_windows(home, stop)
    }
}

#[cfg(windows)]
fn read_port_file(home: &BotHome) -> Option<u16> {
    std::fs::read_to_string(home.port_path())
        .ok()
        .and_then(|text| text.trim().parse().ok())
}

pub fn call(home: &BotHome, request: &Request) -> io::Result<Response> {
    let line = serde_json::to_string(request)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    let reply = call_raw(home, &line)?;
    serde_json::from_str(&reply).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
}

fn call_raw(home: &BotHome, line: &str) -> io::Result<String> {
    #[cfg(unix)]
    {
        let mut stream = std::os::unix::net::UnixStream::connect(home.socket_path())?;
        stream.set_read_timeout(Some(Duration::from_secs(3)))?;
        stream.set_write_timeout(Some(Duration::from_secs(3)))?;
        writeln!(stream, "{line}")?;
        let mut reply = String::new();
        BufReader::new(stream).read_line(&mut reply)?;
        Ok(reply)
    }
    #[cfg(windows)]
    {
        call_windows(home, line)
    }
}

fn serve_connection<S: io::Read + Write>(stream: &mut S, home: &BotHome) {
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    if reader.read_line(&mut line).is_err() {
        return;
    }
    let response = match parse_request(&line) {
        Ok(request) => handle_request(&request, home, std::process::id()),
        Err(error) => Response::err(error),
    };
    let stream = reader.into_inner();
    let _ = writeln!(
        stream,
        "{}",
        serde_json::to_string(&response).unwrap_or_else(|_| "{\"ok\":false}".into())
    );
    let _ = stream.flush();
}

#[cfg(unix)]
fn serve_unix(home: &BotHome, stop: Arc<AtomicBool>) -> io::Result<()> {
    use std::os::unix::net::{UnixListener, UnixStream};

    let path = home.socket_path();
    if UnixStream::connect(&path).is_ok() {
        return Err(io::Error::new(
            io::ErrorKind::AddrInUse,
            format!("{} is already serving", path.display()),
        ));
    }
    let _ = std::fs::remove_file(&path);
    let listener = UnixListener::bind(&path)?;
    listener.set_nonblocking(true)?;
    eprintln!("herdr-botd {} serving {}", crate::VERSION, path.display());
    while !stop.load(Ordering::Relaxed) {
        match listener.accept() {
            Ok((mut stream, _)) => {
                // macOS accepted sockets inherit the listener's nonblocking flag.
                let _ = stream.set_nonblocking(false);
                let home = home.clone();
                std::thread::spawn(move || serve_connection(&mut stream, &home));
            }
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(50))
            }
            Err(e) => return Err(e),
        }
    }
    let _ = std::fs::remove_file(&path);
    Ok(())
}

#[cfg(windows)]
fn serve_windows(home: &BotHome, stop: Arc<AtomicBool>) -> io::Result<()> {
    if daemon_running(home) {
        return Err(io::Error::new(
            io::ErrorKind::AddrInUse,
            "herdr-botd is already serving this home",
        ));
    }
    let _ = std::fs::remove_file(home.port_path());
    let started = Arc::new(AtomicBool::new(false));
    match serve_named_pipe(home, stop.clone(), started.clone()) {
        Ok(()) => Ok(()),
        Err(pipe_error) if pipe_error.kind() == io::ErrorKind::AddrInUse => Err(pipe_error),
        Err(pipe_error) if started.load(Ordering::Relaxed) => Err(pipe_error),
        Err(pipe_error) => {
            eprintln!(
                "herdr-botd: named pipe unavailable ({pipe_error}); falling back to localhost"
            );
            serve_localhost(home, stop)
        }
    }
}

#[cfg(windows)]
fn daemon_running(home: &BotHome) -> bool {
    call(home, &Request { op: "ping".into() }).is_ok()
}

#[cfg(windows)]
fn serve_localhost(home: &BotHome, stop: Arc<AtomicBool>) -> io::Result<()> {
    let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
    listener.set_nonblocking(true)?;
    let port = listener.local_addr()?.port();
    std::fs::write(home.port_path(), format!("{port}\n"))?;
    eprintln!("herdr-botd {} serving 127.0.0.1:{port}", crate::VERSION);
    let result = loop {
        if stop.load(Ordering::Relaxed) {
            break Ok(());
        }
        match listener.accept() {
            Ok((mut stream, _)) => {
                let _ = stream.set_nonblocking(false);
                let home = home.clone();
                std::thread::spawn(move || serve_connection(&mut stream, &home));
            }
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(50))
            }
            Err(e) => break Err(e),
        }
    };
    let _ = std::fs::remove_file(home.port_path());
    result
}

#[cfg(windows)]
fn call_windows(home: &BotHome, line: &str) -> io::Result<String> {
    match call_named_pipe(&home.pipe_name(), line) {
        Ok(reply) => Ok(reply),
        Err(pipe_error) => {
            let Some(port) = read_port_file(home) else {
                return Err(pipe_error);
            };
            let mut stream = std::net::TcpStream::connect(("127.0.0.1", port))?;
            stream.set_read_timeout(Some(Duration::from_secs(3)))?;
            stream.set_write_timeout(Some(Duration::from_secs(3)))?;
            writeln!(stream, "{line}")?;
            let mut reply = String::new();
            BufReader::new(stream).read_line(&mut reply)?;
            Ok(reply)
        }
    }
}

#[cfg(windows)]
fn create_named_pipe_instance(
    name: &[u16],
    first: bool,
) -> io::Result<windows_sys::Win32::Foundation::HANDLE> {
    use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_DUPLEX,
    };
    use windows_sys::Win32::System::Pipes::{
        CreateNamedPipeW, PIPE_READMODE_BYTE, PIPE_TYPE_BYTE, PIPE_UNLIMITED_INSTANCES, PIPE_WAIT,
    };

    let mut open_mode = PIPE_ACCESS_DUPLEX;
    if first {
        open_mode |= FILE_FLAG_FIRST_PIPE_INSTANCE;
    }
    let handle = unsafe {
        CreateNamedPipeW(
            name.as_ptr(),
            open_mode,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
            PIPE_UNLIMITED_INSTANCES,
            4096,
            4096,
            0,
            std::ptr::null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        let err = io::Error::last_os_error();
        if first && matches!(err.raw_os_error(), Some(5 | 231)) {
            return Err(io::Error::new(
                io::ErrorKind::AddrInUse,
                "herdr-botd is already serving this home",
            ));
        }
        return Err(err);
    }
    Ok(handle)
}

#[cfg(windows)]
fn serve_named_pipe_client(mut file: std::fs::File, home: &BotHome) {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::FlushFileBuffers;
    use windows_sys::Win32::System::Pipes::DisconnectNamedPipe;

    serve_connection(&mut file, home);
    let handle = file.as_raw_handle();
    // Wait until the client has read the reply; otherwise Windows reports
    // ERROR_PIPE_NOT_CONNECTED (233) on the next request.
    unsafe {
        FlushFileBuffers(handle as _);
        DisconnectNamedPipe(handle as _);
    }
    drop(file);
}

#[cfg(windows)]
fn serve_named_pipe(
    home: &BotHome,
    stop: Arc<AtomicBool>,
    started: Arc<AtomicBool>,
) -> io::Result<()> {
    use std::os::windows::io::FromRawHandle;
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Pipes::{ConnectNamedPipe, DisconnectNamedPipe};

    let name = wide(&home.pipe_name());
    wake_pipe_on_stop(home.pipe_name(), stop.clone());
    let mut handle = create_named_pipe_instance(&name, true)?;
    started.store(true, Ordering::Relaxed);
    eprintln!("herdr-botd {} serving {}", crate::VERSION, home.pipe_name());
    loop {
        if stop.load(Ordering::Relaxed) {
            unsafe { CloseHandle(handle) };
            return Ok(());
        }
        let connected = unsafe { ConnectNamedPipe(handle, std::ptr::null_mut()) };
        if connected == 0 {
            let err = io::Error::last_os_error();
            match err.raw_os_error() {
                // ERROR_PIPE_CONNECTED: a client arrived between create and connect.
                Some(535) => {}
                // ERROR_NO_DATA: a client connected and closed before ConnectNamedPipe.
                Some(232) => {
                    unsafe { DisconnectNamedPipe(handle) };
                    continue;
                }
                _ => {
                    unsafe { CloseHandle(handle) };
                    if stop.load(Ordering::Relaxed) {
                        return Ok(());
                    }
                    return Err(err);
                }
            }
        }
        if stop.load(Ordering::Relaxed) {
            unsafe { CloseHandle(handle) };
            return Ok(());
        }
        // Create the next listener while this connected instance is still open,
        // so a fast worker cannot drop the last pipe name.
        let next = match create_named_pipe_instance(&name, false) {
            Ok(next) => next,
            Err(err) => {
                let file = unsafe { std::fs::File::from_raw_handle(handle as _) };
                serve_named_pipe_client(file, home);
                return Err(err);
            }
        };
        let home = home.clone();
        let file = unsafe { std::fs::File::from_raw_handle(handle as _) };
        std::thread::spawn(move || serve_named_pipe_client(file, &home));
        handle = next;
    }
}

#[cfg(windows)]
fn call_named_pipe(name: &str, line: &str) -> io::Result<String> {
    let start = std::time::Instant::now();
    loop {
        match call_named_pipe_once(name, line) {
            Ok(reply) => return Ok(reply),
            Err(error)
                if start.elapsed() < Duration::from_secs(3)
                    && matches!(error.raw_os_error(), Some(231 | 233)) =>
            {
                // 231: pipe busy, 233: server disconnected before the reply was read.
                // A missing pipe still fails immediately so fallback and status stay fast.
                if error.raw_os_error() == Some(231) {
                    wait_named_pipe(name, 200);
                } else {
                    std::thread::sleep(Duration::from_millis(20));
                }
            }
            Err(error) => return Err(error),
        }
    }
}

#[cfg(windows)]
fn call_named_pipe_once(name: &str, line: &str) -> io::Result<String> {
    let mut file = match std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(name)
    {
        Ok(file) => file,
        Err(error) if error.raw_os_error() == Some(231) => {
            wait_named_pipe(name, 3000);
            std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(name)?
        }
        Err(error) => return Err(error),
    };
    writeln!(file, "{line}")?;
    file.flush()?;
    let mut reply = String::new();
    BufReader::new(file).read_line(&mut reply)?;
    Ok(reply)
}

#[cfg(windows)]
fn wait_named_pipe(name: &str, timeout_ms: u32) {
    use windows_sys::Win32::System::Pipes::WaitNamedPipeW;
    let wide = wide(name);
    unsafe {
        WaitNamedPipeW(wide.as_ptr(), timeout_ms);
    }
}

#[cfg(windows)]
fn wake_pipe_on_stop(name: String, stop: Arc<AtomicBool>) {
    std::thread::spawn(move || {
        while !stop.load(Ordering::Relaxed) {
            std::thread::sleep(Duration::from_millis(50));
        }
        let _ = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(name);
    });
}

#[cfg(windows)]
fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicBool;
    use std::thread;
    use std::time::Instant;

    #[test]
    fn parse_request_accepts_op_and_shorthand() {
        assert_eq!(parse_request(r#"{"op":"ping"}"#).unwrap().op, "ping");
        assert_eq!(parse_request(r#"{"ping":true}"#).unwrap().op, "ping");
        assert_eq!(parse_request(r#"{"status":true}"#).unwrap().op, "status");
        assert!(parse_request("not-json").is_err());
    }

    #[test]
    fn ping_and_status_round_trip_over_ipc() {
        let tmp = tempfile::tempdir().unwrap();
        let home = BotHome::from_vars(Some(tmp.path().to_path_buf()), None, None, None).unwrap();
        home.ensure().unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let server_home = home.clone();
        let server_stop = stop.clone();
        let server = thread::spawn(move || serve(&server_home, server_stop));

        let start = Instant::now();
        let ping = loop {
            match call(&home, &Request { op: "ping".into() }) {
                Ok(response) => break response,
                Err(_) if start.elapsed() < Duration::from_secs(3) => {
                    thread::sleep(Duration::from_millis(20))
                }
                Err(e) => panic!("daemon did not answer ping: {e}"),
            }
        };
        assert!(ping.ok);
        assert_eq!(ping.body["pong"], true);

        let start = Instant::now();
        let status = loop {
            match call(
                &home,
                &Request {
                    op: "status".into(),
                },
            ) {
                Ok(response) => break response,
                Err(_) if start.elapsed() < Duration::from_secs(3) => {
                    thread::sleep(Duration::from_millis(20))
                }
                Err(e) => panic!("daemon did not answer status: {e}"),
            }
        };
        assert!(status.ok);
        assert_eq!(status.body["version"], VERSION);
        assert_eq!(status.body["home"], home.root().to_string_lossy().as_ref());

        stop.store(true, Ordering::Relaxed);
        let finished = thread::spawn(move || server.join().unwrap());
        let start = Instant::now();
        while !finished.is_finished() {
            if start.elapsed() > Duration::from_secs(3) {
                panic!("daemon did not stop after the stop flag");
            }
            thread::sleep(Duration::from_millis(20));
        }
        finished.join().unwrap().unwrap();
    }
}
