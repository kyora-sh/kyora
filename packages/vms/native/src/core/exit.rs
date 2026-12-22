/// ends the process at once
#[cfg(not(windows))]
pub fn exit(code: i32) -> ! {
    std::process::exit(code)
}

/// Ends the process at once. Nothing is flushed: whoever writes to stdout flushes it.
/// `std::process::exit` can hang here: Windows ends the other threads first, and one that was changing the heap
/// leaves it half changed for the libraries, which still use it on their way out.
#[cfg(windows)]
#[allow(unsafe_code)]
pub fn exit(code: i32) -> ! {
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, TerminateProcess};
    // SAFETY: the handle always stands for this process, and nothing of it runs after the call
    unsafe { TerminateProcess(GetCurrentProcess(), code.cast_unsigned()) };
    // it comes back only when another thread is ending the process already
    std::thread::sleep(std::time::Duration::from_secs(5));
    std::process::abort()
}

/// A Ctrl-C, a Ctrl-Break or a closed console that no command listens for ends the process by `exit` too, with the
/// code Windows gives it. A listener comes later than this one and is asked first.
#[cfg(windows)]
#[allow(unsafe_code)]
pub fn on_ctrl_c() {
    use windows_sys::Win32::Foundation::STATUS_CONTROL_C_EXIT;
    use windows_sys::Win32::System::Console::{
        CTRL_BREAK_EVENT, CTRL_C_EVENT, CTRL_CLOSE_EVENT, SetConsoleCtrlHandler,
    };
    unsafe extern "system" fn end(event: u32) -> windows_sys::core::BOOL {
        match event {
            CTRL_C_EVENT | CTRL_BREAK_EVENT | CTRL_CLOSE_EVENT => exit(STATUS_CONTROL_C_EXIT),
            // a service gets the log-off of any user, and may outlive it
            _ => 0,
        }
    }
    // SAFETY: the handler is a function of this program, there as long as the process is
    unsafe { SetConsoleCtrlHandler(Some(end), 1) };
}
