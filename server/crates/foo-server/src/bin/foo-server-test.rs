//! `foo-server-test hold|screen|run`: the server and its helpers, for tests.

use std::process::ExitCode;

fn main() -> ExitCode {
    match std::env::args().nth(1).as_deref() {
        Some("hold") => foo_hold::run(),
        Some("screen") => foo_screen::run(),
        Some("run") => match foo_server::Config::from_env() {
            Ok(config) => foo_server::serve(config, |ready| match ready {
                Ok(()) => println!("ready"),
                Err(e) => println!("error: {e}"),
            }),
            Err(e) => {
                println!("error: {e}");
                ExitCode::FAILURE
            }
        },
        _ => ExitCode::from(2),
    }
}
