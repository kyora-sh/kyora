use crate::core::output::Error;

/// outside the async runtime: kyora-switch starts its own and picks its own exit codes
pub fn run(_args: Vec<String>) -> i32 {
    let error = Error::not_native("kyora switch");
    error.report();
    error.exit_code()
}
