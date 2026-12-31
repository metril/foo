//! The Ghostty commit the server library is built from: clients with another
//! one get text instead of snapshots.

fn main() {
    let pin = "../../../vendor/ghostty/PIN";
    println!("cargo:rerun-if-changed={pin}");
    let text = std::fs::read_to_string(pin).expect("vendor/ghostty/PIN");
    let commit = text
        .lines()
        .find_map(|l| l.strip_prefix("commit="))
        .expect("commit in PIN");
    println!("cargo:rustc-env=FOO_GHOSTTY_COMMIT={commit}");
}
