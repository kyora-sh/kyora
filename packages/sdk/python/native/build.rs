/// the module carries the version of the Python package, not of this crate
fn main() {
    let file = "../pyproject.toml";
    let project = std::fs::read_to_string(file).expect("pyproject.toml is next to this crate");
    let version = project
        .lines()
        .find_map(|line| line.strip_prefix("version = \"")?.strip_suffix('"'))
        .expect("pyproject.toml has a version");
    println!("cargo::rerun-if-changed={file}");
    println!("cargo::rustc-env=KYORA_PYTHON_VERSION={version}");
}
