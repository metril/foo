//! The page, embedded by the build script.

pub struct Asset {
    /// As asked for, from `/`.
    pub path: &'static str,
    pub kind: &'static str,
    pub etag: &'static str,
    pub body: &'static [u8],
    pub br: Option<&'static [u8]>,
    pub gzip: Option<&'static [u8]>,
}

// `PAGE_VERSION` and `ASSETS`.
include!(concat!(env!("OUT_DIR"), "/assets.rs"));
