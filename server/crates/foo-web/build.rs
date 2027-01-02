//! Embeds the built page: `$FOO_WEB_DIST`, else `build/web/dist`. A release
//! build without one fails, unless `FOO_WEB_PLACEHOLDER=1` asks for the line
//! that a debug build embeds.

use std::fmt::Write;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::{Path, PathBuf};
use std::{env, fs};

const PLACEHOLDER: &str = "<!doctype html><title>Foo</title>The page was not built.\n";

fn main() {
    println!("cargo:rerun-if-env-changed=FOO_WEB_DIST");
    println!("cargo:rerun-if-env-changed=FOO_WEB_PLACEHOLDER");
    // A relative path is from the repository's root.
    let manifest = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").unwrap());
    let root = manifest.ancestors().nth(3).unwrap();
    let dist = root.join(
        env::var_os("FOO_WEB_DIST")
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| "build/web/dist".into()),
    );
    // Cargo scans the whole directory, and keeps rerunning while it is missing.
    println!("cargo:rerun-if-changed={}", dist.display());

    let (version, assets) = if dist.join("index.html").is_file() {
        let version = fs::read_to_string(dist.join("version"))
            .unwrap_or_else(|e| panic!("{}: {e}", dist.join("version").display()));
        let mut files = Vec::new();
        walk(&dist, &mut files);
        files.sort();
        let assets: String = files.iter().map(|file| asset(&dist, file)).collect();
        (version.trim().to_string(), assets)
    } else {
        assert!(
            env::var("PROFILE").unwrap() != "release"
                || env::var_os("FOO_WEB_PLACEHOLDER").is_some_and(|v| v == "1"),
            "no web page in {}: build it first, or set FOO_WEB_DIST to one",
            dist.display()
        );
        let page = entry(
            "/index.html",
            PLACEHOLDER.as_bytes(),
            &format!("b{PLACEHOLDER:?}"),
            "None",
            "None",
        );
        ("dev".to_string(), page)
    };

    let code = format!(
        "pub const PAGE_VERSION: &str = {version:?};\n\
         pub static ASSETS: &[Asset] = &[\n{assets}];\n"
    );
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    fs::write(out.join("assets.rs"), code).unwrap();
}

fn walk(dir: &Path, files: &mut Vec<PathBuf>) {
    for found in fs::read_dir(dir).unwrap() {
        let path = found.unwrap().path();
        if path.is_dir() {
            walk(&path, files);
        } else {
            files.push(path);
        }
    }
}

/// `file` with `suffix` added to its name.
fn beside(file: &Path, suffix: &str) -> PathBuf {
    let mut name = file.as_os_str().to_owned();
    name.push(suffix);
    name.into()
}

fn include(file: &Path) -> String {
    let path = std::path::absolute(file).unwrap();
    format!("include_bytes!({:?})", path.to_str().unwrap())
}

/// The table entry for `file`; nothing for a compressed copy or the version.
fn asset(dist: &Path, file: &Path) -> String {
    let name = file.strip_prefix(dist).unwrap().to_str().unwrap();
    let extension = file.extension().and_then(|e| e.to_str()).unwrap_or("");
    if matches!(extension, "br" | "gz") || name == "version" {
        return String::new();
    }
    let copy = |suffix| {
        let copy = beside(file, suffix);
        match copy.is_file() {
            true => format!("Some({})", include(&copy)),
            false => "None".to_string(),
        }
    };
    entry(
        &format!("/{name}"),
        &fs::read(file).unwrap(),
        &include(file),
        &copy(".br"),
        &copy(".gz"),
    )
}

fn entry(path: &str, content: &[u8], body: &str, br: &str, gzip: &str) -> String {
    let kind = match path.rsplit_once('.').map_or("", |(_, e)| e) {
        "html" => "text/html; charset=utf-8",
        "js" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json",
        "webmanifest" => "application/manifest+json",
        "txt" => "text/plain; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "wasm" => "application/wasm",
        _ => "application/octet-stream",
    };
    let mut hasher = DefaultHasher::new();
    content.hash(&mut hasher);
    // Weak: the compressed copies share it.
    let etag = format!("W/\"{:016x}\"", hasher.finish());
    let mut out = String::new();
    writeln!(
        out,
        "Asset {{ path: {path:?}, kind: {kind:?}, etag: {etag:?}, body: {body}, br: {br}, gzip: {gzip} }},"
    )
    .unwrap();
    out
}
