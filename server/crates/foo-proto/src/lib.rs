//! Wire protocol, versions 1 to 3.

mod frame;

pub use frame::*;

/// Messages generated from `proto/foo.proto`.
pub mod pb {
    include!(concat!(env!("OUT_DIR"), "/foo.v1.rs"));

    impl std::fmt::Debug for SendSecret {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            write!(f, "SendSecret {{ pane: {}, .. }}", self.pane)
        }
    }
}
