//! A second launch signals the owner of the local journal. Only that process
//! knows its URL and can open it. There is no desktop control endpoint on HTTP.
use std::{
    hash::{DefaultHasher, Hash, Hasher},
    net::{Ipv4Addr, SocketAddrV4},
    path::Path,
};

#[cfg(windows)]
pub(crate) use native::{attach, forward};

fn event_name(dir: &Path, action: &str) -> String {
    let mut key = DefaultHasher::new();
    dir.hash(&mut key);
    format!(r"Local\Dispatcher.{:016x}.{action}", key.finish())
}

fn loopback(host: &str) -> Option<String> {
    let addr = host.parse::<SocketAddrV4>().ok()?;
    (*addr.ip() == Ipv4Addr::LOCALHOST && addr.port() != 0)
        .then(|| format!("http://127.0.0.1:{}/", addr.port()))
}

#[cfg(windows)]
mod native {
    use super::{event_name, loopback};
    use crate::App;
    use std::{
        env,
        ffi::c_void,
        fs::{File, TryLockError},
        io,
        path::Path,
        ptr,
        sync::atomic::{AtomicBool, Ordering},
        thread,
        time::Duration,
    };
    use tokio::time::{Instant, interval, sleep, timeout};

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateEventW(attrs: *const c_void, manual: i32, initial: i32, name: *const u16)
        -> isize;
        fn OpenEventW(access: u32, inherit: i32, name: *const u16) -> isize;
        fn SetEvent(handle: isize) -> i32;
        fn WaitForSingleObject(handle: isize, millis: u32) -> u32;
        fn CloseHandle(handle: isize) -> i32;
        fn SetConsoleCtrlHandler(callback: extern "system" fn(u32) -> i32, add: i32) -> i32;
    }

    #[link(name = "user32")]
    unsafe extern "system" {
        fn MessageBoxW(window: *mut c_void, text: *const u16, title: *const u16, flags: u32)
        -> i32;
    }

    #[link(name = "shell32")]
    unsafe extern "system" {
        fn ShellExecuteW(
            window: *mut c_void,
            verb: *const u16,
            file: *const u16,
            params: *const u16,
            dir: *const u16,
            show: i32,
        ) -> isize;
    }

    #[link(name = "ole32")]
    unsafe extern "system" {
        fn CoInitializeEx(reserved: *mut c_void, flags: u32) -> i32;
        fn CoUninitialize();
    }

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain([0]).collect()
    }

    fn message(text: &str, flags: u32) -> i32 {
        // SAFETY: The strings remain alive and NUL-terminated during the call.
        unsafe {
            MessageBoxW(
                ptr::null_mut(),
                wide(text).as_ptr(),
                wide("Диспетчер").as_ptr(),
                flags,
            )
        }
    }

    struct Event(isize);
    impl Event {
        fn create(name: &str) -> io::Result<Self> {
            // SAFETY: Private, non-inheritable auto-reset event with the user's
            // default ACL. Never adopt an object created by another process.
            let name = wide(name);
            let handle = unsafe { CreateEventW(ptr::null(), 0, 0, name.as_ptr()) };
            let error = io::Error::last_os_error();
            if handle == 0 {
                return Err(error);
            }
            let event = Self(handle);
            if error.raw_os_error() == Some(183) {
                return Err(error);
            }
            Ok(event)
        }

        fn signal(name: &str) -> io::Result<()> {
            // SAFETY: EVENT_MODIFY_STATE only. No handles or secrets are sent.
            let name = wide(name);
            let handle = unsafe { OpenEventW(2, 0, name.as_ptr()) };
            if handle == 0 {
                return Err(io::Error::last_os_error());
            }
            let event = Self(handle);
            if unsafe { SetEvent(event.0) } == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        }

        fn received(&self) -> bool {
            // SAFETY: The owning Event keeps its handle open. Zero timeout.
            unsafe { WaitForSingleObject(self.0, 0) == 0 }
        }
    }

    impl Drop for Event {
        fn drop(&mut self) {
            // SAFETY: Each successful open or creation transfers exactly one handle.
            unsafe {
                CloseHandle(self.0);
            }
        }
    }

    static CTRL_C: AtomicBool = AtomicBool::new(false);

    extern "system" fn interrupt(code: u32) -> i32 {
        if matches!(code, 0 | 1) {
            CTRL_C.store(true, Ordering::Release);
            1
        } else {
            0
        }
    }

    fn locked(file: &File) -> io::Result<bool> {
        match file.try_lock() {
            Ok(()) => {
                file.unlock()?;
                Ok(false)
            }
            Err(TryLockError::WouldBlock) => Ok(true),
            Err(TryLockError::Error(error)) => Err(error),
        }
    }

    const ABSENT: &str = "Нет работающего Диспетчера для этого журнала.";
    const BUSY: &str =
        "Диспетчер ещё работает. Дождитесь завершения активных поручений и повторите остановку.";

    async fn notify(dir: &Path, stop: bool, explicit: bool) -> io::Result<bool> {
        let absent = || {
            if explicit {
                Err(io::Error::other(ABSENT))
            } else {
                Ok(false)
            }
        };
        let file = match File::open(dir.join("dispatcher.lock")) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return absent(),
            Err(error) => return Err(error),
        };
        if !locked(&file)? {
            return absent();
        }
        let name = event_name(dir, if stop { "stop" } else { "open" });
        // The first process may still be opening SQLite. Never retry a signal
        // after delivery. A running older release might not have an event.
        let until = Instant::now() + Duration::from_secs(2);
        loop {
            match Event::signal(&name) {
                Ok(()) => break,
                Err(error) if error.kind() == io::ErrorKind::NotFound && Instant::now() < until => {
                    sleep(Duration::from_millis(100)).await;
                }
                Err(_) => {
                    return Err(io::Error::other(
                        "Не удалось связаться с Диспетчером. Проверьте его консоль.",
                    ));
                }
            }
        }
        if stop {
            let until = Instant::now() + Duration::from_secs(5);
            while locked(&file)? {
                if Instant::now() >= until {
                    return Err(io::Error::other(BUSY));
                }
                sleep(Duration::from_millis(100)).await;
            }
            println!("Диспетчер остановлен.");
        }
        Ok(true)
    }

    pub(crate) async fn forward(dir: &Path) -> io::Result<bool> {
        let arg = env::args_os().nth(1);
        let switch = arg.as_ref().and_then(|a| a.to_str());
        let confirm = switch == Some("--stop-ui");
        let stop = confirm || switch == Some("--stop");
        let explicit = stop || switch == Some("--reopen");
        if !explicit && (arg.is_some() || env::var_os("DISPATCHER_DATA").is_some()) {
            return Ok(false);
        }
        if confirm
            && message(
                "Сохраните изменения в браузере. Остановить Диспетчер?",
                0x121,
            ) != 1
        {
            return Ok(true);
        }
        let result = notify(dir, stop, explicit).await;
        if confirm && let Err(error) = &result {
            message(&error.to_string(), 0x30);
        }
        result
    }

    fn open(host: &str) {
        if env::var_os("DISPATCHER_DATA").is_some()
            || env::args_os().any(|arg| arg == "--no-browser")
        {
            return;
        }
        let Some(url) = loopback(host) else { return };
        let worker = thread::Builder::new().spawn(move || {
            let file = wide(&url);
            // SAFETY: Fresh COM thread and a NUL-terminated loopback URL.
            let opened = unsafe {
                if CoInitializeEx(ptr::null_mut(), 2) < 0 {
                    false
                } else {
                    let result = ShellExecuteW(
                        ptr::null_mut(),
                        ptr::null(),
                        file.as_ptr(),
                        ptr::null(),
                        ptr::null(),
                        1,
                    );
                    CoUninitialize();
                    result > 32
                }
            };
            if !opened {
                eprintln!("Откройте в браузере {url}");
            }
        });
        if worker.is_err() {
            eprintln!("Откройте адрес из консоли в браузере.");
        }
    }

    pub(crate) fn attach(app: App) -> io::Result<impl Future<Output = ()> + 'static> {
        let stop = Event::create(&event_name(&app.dir, "stop"))?;
        let reopen = Event::create(&event_name(&app.dir, "open"))?;
        // SAFETY: The callback and its atomic flag have process lifetime.
        // A detached console can still use the dedicated stop shortcut.
        if unsafe { SetConsoleCtrlHandler(interrupt, 1) } == 0 {
            eprintln!("Для остановки используйте ярлык «Остановить Диспетчер».");
        }
        Ok(async move {
            open(&app.host);
            let mut tick = interval(Duration::from_millis(250));
            loop {
                tick.tick().await;
                if reopen.received() {
                    open(&app.host);
                }
                let interrupt = CTRL_C.swap(false, Ordering::AcqRel);
                if stop.received() || interrupt {
                    let idle = timeout(Duration::from_secs(1), async {
                        let _live = app.live.lock().await;
                        let _demo = app.demo.lock().await;
                        app.chats.close_if_idle()
                    })
                    .await;
                    if idle == Ok(true) {
                        return;
                    }
                    eprintln!("{BUSY}");
                }
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn events_are_journal_scoped_and_contain_no_path() {
        let path = Path::new("first-journal");
        let name = event_name(path, "stop");
        assert_ne!(name, event_name(path, "open"));
        assert_ne!(name, event_name(Path::new("other-journal"), "stop"));
        assert!(!name.contains("first-journal"));
    }

    #[test]
    fn opens_only_bound_local_ipv4() {
        assert_eq!(
            loopback("127.0.0.1:8877").as_deref(),
            Some("http://127.0.0.1:8877/")
        );
        for invalid in [
            "127.0.0.1:0",
            "127.0.0.1:8877/path",
            "localhost:8877",
            "[::1]:8877",
        ] {
            assert!(loopback(invalid).is_none());
        }
    }

    #[test]
    fn active_reservations_protect_both_journals() {
        let chats = Arc::new(crate::chat::Registry::default());
        let task = crate::Task::default();
        let live = chats.reserve("live", &task).unwrap();
        let demo = chats.reserve("demo", &task).unwrap();
        assert!(!chats.close_if_idle());
        drop(live);
        assert!(!chats.close_if_idle());
        assert!(!chats.closing());
        drop(demo);
        assert!(chats.close_if_idle());
        assert!(chats.reserve("live", &task).is_err());
    }
}
