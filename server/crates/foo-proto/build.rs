fn main() -> Result<(), Box<dyn std::error::Error>> {
    let root = "../../../proto";
    println!("cargo:rerun-if-changed={root}/foo.proto");
    prost_build::compile_fds(protox::compile(["foo.proto"], [root])?)?;
    Ok(())
}
