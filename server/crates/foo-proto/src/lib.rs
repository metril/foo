//! Wire protocol, version 1.

mod frame;

pub use frame::*;

/// Messages generated from `proto/foo.proto`.
pub mod pb {
    include!(concat!(env!("OUT_DIR"), "/foo.v1.rs"));
}
