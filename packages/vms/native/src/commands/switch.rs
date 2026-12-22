/// outside the async runtime: kyora-switch starts its own and picks its own exit codes
pub fn run(args: Vec<String>) -> i32 {
    kyora_switch::run(args, "kyora switch")
}
