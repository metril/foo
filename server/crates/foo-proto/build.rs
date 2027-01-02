fn main() -> Result<(), Box<dyn std::error::Error>> {
    let root = "../../../proto";
    println!("cargo:rerun-if-changed={root}/foo.proto");
    prost_build::Config::new()
        // Written by hand in the library, so that a secret cannot reach a log.
        .skip_debug(["foo.v1.SendSecret"])
        .compile_fds(protox::compile(["foo.proto"], [root])?)?;
    Ok(())
}
