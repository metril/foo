//! The `[web]` section of the settings file, and who may reach the page.

use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::{Path, PathBuf};

use toml::{Table, Value};

/// What `foo web` is told to do.
#[derive(Clone, Debug)]
pub struct Config {
    pub listen: Vec<SocketAddr>,
    /// The origin browsers use, when it is not one of `listen`.
    pub url: Option<String>,
    /// Certificate and key files, in PEM.
    pub tls: Option<(PathBuf, PathBuf)>,
    /// Serve beyond this host without HTTPS.
    pub insecure: bool,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            listen: vec![(Ipv4Addr::LOCALHOST, 8940).into()],
            url: None,
            tls: None,
            insecure: false,
        }
    }
}

impl Config {
    /// The `[web]` section of `file`; no file or no section gives the defaults.
    pub fn load(file: &Path) -> Result<Config, String> {
        let text = match std::fs::read_to_string(file) {
            Ok(text) => text,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Self::default()),
            Err(e) => return Err(format!("{}: {e}", file.display())),
        };
        Self::parse(&text, file.parent().unwrap_or(Path::new("")))
            .map_err(|e| format!("{}: {e}", file.display()))
    }

    fn parse(text: &str, dir: &Path) -> Result<Config, String> {
        let mut config = Self::default();
        let mut file: Table = text.parse().map_err(|e| format!("{e}"))?;
        let web = match file.remove("web") {
            None => return Ok(config),
            Some(Value::Table(web)) => web,
            Some(_) => return Err("web is not a section".into()),
        };
        let (mut cert, mut key) = (None, None);
        for (name, value) in web {
            let string = |value: Value| match value {
                Value::String(s) => Ok(s),
                _ => Err(format!("{name} is not a string")),
            };
            // A relative path is from the settings file's directory.
            let path = |value| {
                let path = dir.join(string(value)?);
                std::path::absolute(path).map_err(|e| format!("{name}: {e}"))
            };
            match name.as_str() {
                "listen" => config.listen = addresses(value)?,
                "url" => config.url = Some(string(value)?),
                "cert" => cert = Some(path(value)?),
                "key" => key = Some(path(value)?),
                "insecure" => {
                    config.insecure = value.as_bool().ok_or("insecure is not true or false")?;
                }
                _ => return Err(format!("unknown key in [web]: {name}")),
            }
        }
        config.tls = match (cert, key) {
            (Some(cert), Some(key)) => Some((cert, key)),
            (None, None) => None,
            (Some(_), None) => return Err("cert is set without key".into()),
            (None, Some(_)) => return Err("key is set without cert".into()),
        };
        Ok(config)
    }

    /// Who may reach the page. An error says why these settings must not be
    /// served.
    pub fn access(&self) -> Result<Access, String> {
        let tls = self.tls.is_some();
        let url = self.url.as_deref().map(Origin::of_url).transpose()?;
        if let Some((origin, local)) = &url
            && !origin.https
            && !local
            && !self.insecure
        {
            return Err("url is http beyond this host; use https, or set insecure = true".into());
        }
        let protected = tls || url.as_ref().is_some_and(|(o, _)| o.https) || self.insecure;
        let mut origins = Vec::new();
        for addr in &self.listen {
            let ip = addr.ip().to_canonical();
            if !ip.is_loopback() && !protected {
                return Err(format!(
                    "{addr} is reachable from other hosts: set cert and key, an https url, \
                     or insecure = true"
                ));
            }
            if ip.is_unspecified() && url.is_none() {
                return Err(format!("{addr} needs url, to know which names to accept"));
            }
            // A wildcard address covers loopback too.
            if ip.is_loopback() || ip.is_unspecified() {
                for name in ["127.0.0.1", "localhost", "[::1]"] {
                    origins.push(Origin {
                        name: name.into(),
                        port: None,
                        https: tls,
                        login: true,
                    });
                }
            }
            // It is no name a browser would use, though.
            if ip.is_unspecified() {
                continue;
            }
            let name = match addr.ip() {
                IpAddr::V4(ip) => ip.to_string(),
                IpAddr::V6(ip) => format!("[{ip}]"),
            };
            origins.push(Origin {
                name,
                port: Some(addr.port()),
                https: tls,
                // A proxy may pass this name on, but a browser that goes
                // around the proxy must not send a password in the clear.
                login: tls || self.insecure || ip.is_loopback(),
            });
        }
        origins.extend(url.map(|(origin, _)| origin));
        Ok(Access { origins })
    }
}

fn addresses(value: Value) -> Result<Vec<SocketAddr>, String> {
    let list = match value {
        Value::Array(list) => list,
        one => vec![one],
    };
    if list.is_empty() {
        return Err("listen is empty".into());
    }
    list.iter()
        .map(|value| {
            let text = value.as_str().ok_or("listen is not an address")?;
            text.parse()
                .map_err(|_| format!("listen: {text} is not an IP address and port"))
        })
        .collect()
}

/// `host[:port]` as the name to compare and the port. IPv6 is in brackets.
fn authority(text: &str) -> Option<(String, Option<u16>)> {
    let (name, port) = match text.strip_prefix('[') {
        Some(rest) => {
            let (ip, rest) = rest.split_once(']')?;
            let ip: Ipv6Addr = ip.parse().ok()?;
            let port = match rest {
                "" => None,
                _ => Some(rest.strip_prefix(':')?),
            };
            (format!("[{ip}]"), port)
        }
        None => {
            let (name, port) = match text.split_once(':') {
                Some((name, port)) => (name, Some(port)),
                None => (text, None),
            };
            let name = name.strip_suffix('.').unwrap_or(name);
            let valid = |b: u8| b.is_ascii_alphanumeric() || b"-._".contains(&b);
            if name.is_empty() || name.ends_with('.') || !name.bytes().all(valid) {
                return None;
            }
            (name.to_ascii_lowercase(), port)
        }
    };
    let port = match port {
        None => None,
        Some(p) if p.bytes().all(|b| b.is_ascii_digit()) => Some(p.parse().ok()?),
        Some(_) => return None,
    };
    Some((name, port))
}

/// `scheme://authority` as whether it is https, and the rest.
fn split_origin(origin: &str) -> Option<(bool, &str)> {
    let (scheme, rest) = origin.split_once("://")?;
    if scheme.eq_ignore_ascii_case("https") {
        Some((true, rest))
    } else {
        scheme.eq_ignore_ascii_case("http").then_some((false, rest))
    }
}

#[derive(Debug)]
struct Origin {
    name: String,
    /// `None` is any port.
    port: Option<u16>,
    https: bool,
    /// Whether a browser may log in from here, not only load the page.
    login: bool,
}

impl Origin {
    /// The origin `url` names, and whether it is this host.
    fn of_url(url: &str) -> Result<(Origin, bool), String> {
        let error = || format!("url must be an http or https origin, not {url}");
        let (https, rest) = split_origin(url).ok_or_else(error)?;
        let (name, port) = authority(rest.strip_suffix('/').unwrap_or(rest)).ok_or_else(error)?;
        let ip = name.trim_matches(['[', ']']).parse::<IpAddr>().ok();
        if ip.is_some_and(|ip| ip.is_unspecified()) {
            return Err(error());
        }
        let local = name == "localhost" || ip.is_some_and(|ip| ip.to_canonical().is_loopback());
        let origin = Origin {
            name,
            port: Some(port.unwrap_or(default_port(https))),
            https,
            login: true,
        };
        Ok((origin, local))
    }

    fn matches(&self, name: &str, port: Option<u16>) -> bool {
        self.name == name
            && self
                .port
                .is_none_or(|p| p == port.unwrap_or(default_port(self.https)))
    }
}

fn default_port(https: bool) -> u16 {
    if https { 443 } else { 80 }
}

/// The hosts and origins that are answered.
#[derive(Debug)]
pub struct Access {
    origins: Vec<Origin>,
}

impl Access {
    /// Whether a request's `Host` is one of ours.
    pub fn host_ok(&self, host: &str) -> bool {
        authority(host)
            .is_some_and(|(name, port)| self.origins.iter().any(|o| o.matches(&name, port)))
    }

    /// Whether a browser at `origin` may log in.
    pub fn origin_ok(&self, origin: &str) -> bool {
        split_origin(origin)
            .and_then(|(https, rest)| Some((https, authority(rest)?)))
            .is_some_and(|(https, (name, port))| {
                self.origins
                    .iter()
                    .any(|o| o.login && o.https == https && o.matches(&name, port))
            })
    }
}

/// `$FOO_CONFIG_DIR`, else `$XDG_CONFIG_HOME/foo`, else `~/.config/foo`.
pub fn config_dir() -> io::Result<PathBuf> {
    let var = |name| std::env::var_os(name).filter(|v| !v.is_empty());
    if let Some(dir) = var("FOO_CONFIG_DIR") {
        return std::path::absolute(dir);
    }
    if let Some(dir) = var("XDG_CONFIG_HOME") {
        return std::path::absolute(Path::new(&dir).join("foo"));
    }
    let home = var("HOME").ok_or_else(|| io::Error::other("HOME is not set"))?;
    Ok(Path::new(&home).join(".config/foo"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(listen: &str, url: &str, tls: bool, insecure: bool) -> Config {
        Config {
            listen: listen.split(' ').map(|a| a.parse().unwrap()).collect(),
            url: (!url.is_empty()).then(|| url.into()),
            tls: tls.then(|| ("c.pem".into(), "k.pem".into())),
            insecure,
        }
    }

    #[test]
    fn what_may_be_listened_on() {
        const LAN: &str = "192.168.1.5:8940";
        const BOX: &str = "https://box.example";
        let table: &[(&str, &str, bool, bool, bool)] = &[
            // listen, url, tls, insecure, starts
            ("127.0.0.1:8940", "", false, false, true),
            ("127.0.0.2:8940", "", false, false, true),
            ("[::1]:8940", "", false, false, true),
            ("127.0.0.1:8940 [::1]:8940", "", true, false, true),
            (LAN, "", false, false, false),
            ("127.0.0.1:8940 192.168.1.5:8940", "", false, false, false),
            (LAN, "", true, false, true),
            (LAN, BOX, false, false, true),
            (LAN, "", false, true, true),
            ("0.0.0.0:8940", "", false, false, false),
            ("0.0.0.0:8940", "", true, false, false),
            ("0.0.0.0:8940", "", false, true, false),
            ("[::]:8940", "", true, true, false),
            ("0.0.0.0:8940", BOX, false, false, true),
            ("[::]:8940", BOX, true, false, true),
            ("127.0.0.1:8940", BOX, false, false, true),
            (
                "127.0.0.1:8940",
                "https://box.example:8443/",
                false,
                false,
                true,
            ),
            (
                "127.0.0.1:8940",
                "http://localhost:3000",
                false,
                false,
                true,
            ),
            ("127.0.0.1:8940", "http://[::1]:3000", false, false, true),
            ("127.0.0.1:8940", "http://box.example", false, false, false),
            ("127.0.0.1:8940", "http://box.example", true, false, false),
            ("127.0.0.1:8940", "http://box.example", false, true, true),
            (LAN, "http://box.example", false, false, false),
        ];
        for &(listen, url, tls, insecure, starts) in table {
            let got = config(listen, url, tls, insecure).access();
            assert_eq!(
                got.is_ok(),
                starts,
                "{listen} {url:?} tls={tls} insecure={insecure}: {got:?}"
            );
        }
    }

    #[test]
    fn url_is_an_origin_and_nothing_more() {
        for url in [
            "box.example",
            "ftp://box.example",
            "https://",
            "https://box.example/foo",
            "https://box.example//",
            "https://box.example?a=1",
            "https://box.example#a",
            "https://me@box.example",
            "https://*.example",
            "https://*",
            "https://0.0.0.0",
            "https://box.example:",
            "https://box.example:70000",
            "https://::1",
        ] {
            let got = config("127.0.0.1:8940", url, false, true).access();
            assert!(got.is_err_and(|e| e.contains("url")), "{url}");
        }
    }

    #[test]
    fn which_hosts_and_origins_are_accepted() {
        let local = config("127.0.0.1:8940", "", false, false).access().unwrap();
        for host in [
            "127.0.0.1",
            "127.0.0.1:8940",
            "localhost:9999",
            "LocalHost.:8940",
            "[::1]:1",
            "[0:0::1]:8940",
        ] {
            assert!(local.host_ok(host), "{host}");
            assert!(local.origin_ok(&format!("http://{host}")), "{host}");
            assert!(!local.origin_ok(&format!("https://{host}")), "{host}");
        }
        for host in [
            "",
            "evil.example",
            "127.0.0.1.evil.example",
            "localhost..",
            "localhost:",
            "localhost:x",
            "localhost:+1",
            "localhost@evil.example",
            "::1",
            "127.0.0.2:8940",
        ] {
            assert!(!local.host_ok(host), "{host}");
        }
        for origin in ["null", "*", "localhost", "http://localhost/", "http://*"] {
            assert!(!local.origin_ok(origin), "{origin}");
        }

        let tls = config(
            "127.0.0.1:8940 192.168.1.5:443 [fd00::5]:8940",
            "",
            true,
            false,
        )
        .access()
        .unwrap();
        assert!(tls.origin_ok("https://localhost:8940"));
        assert!(!tls.origin_ok("http://localhost:8940"));
        assert!(tls.origin_ok("https://192.168.1.5"));
        assert!(tls.origin_ok("https://192.168.1.5:443"));
        assert!(tls.origin_ok("https://[FD00::5]:8940"));
        assert!(!tls.host_ok("192.168.1.5:8940"));
        assert!(!tls.host_ok("[fd00::5]"));
        assert!(!tls.host_ok("192.168.1.6"));

        // No loopback listener, so no loopback names.
        let lan = config("192.168.1.5:80", "", false, true).access().unwrap();
        assert!(lan.origin_ok("http://192.168.1.5"));
        assert!(!lan.host_ok("localhost"));
        assert!(!lan.host_ok("127.0.0.1"));

        let proxied = config("127.0.0.1:8940", "https://Box.Example./", false, false)
            .access()
            .unwrap();
        assert!(proxied.host_ok("box.example"));
        assert!(proxied.host_ok("box.example:443"));
        assert!(!proxied.host_ok("box.example:8940"));
        assert!(proxied.origin_ok("https://box.example"));
        assert!(!proxied.origin_ok("http://box.example"));
        assert!(proxied.origin_ok("http://localhost:8940"));

        let port = config("0.0.0.0:8940", "https://box.example:8443", true, false)
            .access()
            .unwrap();
        assert!(port.origin_ok("https://box.example:8443"));
        assert!(!port.host_ok("box.example"));
        assert!(!port.host_ok("0.0.0.0:8940"));
    }

    #[test]
    fn a_wildcard_listener_covers_loopback() {
        for listen in ["0.0.0.0:8940", "[::]:8940"] {
            for (tls, scheme, other) in [(false, "http", "https"), (true, "https", "http")] {
                let access = config(listen, "https://box.example", tls, false)
                    .access()
                    .unwrap();
                for host in ["127.0.0.1:8940", "localhost:9999", "[::1]:1"] {
                    assert!(access.host_ok(host), "{listen} {host}");
                    assert!(
                        access.origin_ok(&format!("{scheme}://{host}")),
                        "{listen} {host}"
                    );
                    assert!(
                        !access.origin_ok(&format!("{other}://{host}")),
                        "{listen} {host}"
                    );
                }
                for host in ["0.0.0.0:8940", "[::]:8940"] {
                    assert!(!access.host_ok(host), "{listen} {host}");
                    assert!(
                        !access.origin_ok(&format!("{scheme}://{host}")),
                        "{listen} {host}"
                    );
                }
            }
        }
    }

    #[test]
    fn a_plain_address_is_no_origin_to_log_in_from() {
        // Allowed to listen only because a proxy holds the certificate, so a
        // browser that goes around the proxy must not send a password.
        let access = config("192.168.1.5:8940", "https://box.example", false, false)
            .access()
            .unwrap();
        assert!(access.host_ok("192.168.1.5:8940"));
        assert!(!access.origin_ok("http://192.168.1.5:8940"));
        assert!(access.origin_ok("https://box.example"));
    }

    fn load(name: &str, text: &str) -> Result<Config, String> {
        let dir = std::env::temp_dir().join(format!("foo-web-{}-{name}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("config.toml");
        std::fs::write(&file, text).unwrap();
        let got = Config::load(&file);
        std::fs::remove_dir_all(&dir).unwrap();
        got
    }

    #[test]
    fn a_missing_file_or_section_gives_the_defaults() {
        let missing = Config::load(Path::new("/nonexistent/config.toml")).unwrap();
        let other = load("other", "[server]\nanything = 1\n").unwrap();
        for config in [missing, other, load("empty", "").unwrap()] {
            assert_eq!(config.listen, ["127.0.0.1:8940".parse().unwrap()]);
            assert!(config.url.is_none() && config.tls.is_none() && !config.insecure);
        }
    }

    #[test]
    fn the_web_section_is_read() {
        let one = load("one", "[web]\nlisten = \"[::1]:1\"\ninsecure = true\n").unwrap();
        assert_eq!(one.listen, ["[::1]:1".parse().unwrap()]);
        assert!(one.insecure);
        let all = load(
            "all",
            "[web]\nlisten = [\"127.0.0.1:1\", \"10.0.0.1:2\"]\nurl = \"https://box.example\"\n\
             cert = \"/etc/c.pem\"\nkey = \"k.pem\"\n",
        )
        .unwrap();
        assert_eq!(all.listen.len(), 2);
        assert_eq!(all.url.as_deref(), Some("https://box.example"));
        let (cert, key) = all.tls.unwrap();
        assert_eq!(cert, Path::new("/etc/c.pem"));
        // Relative to the settings file.
        assert!(key.is_absolute() && key.ends_with("k.pem"), "{key:?}");
    }

    #[test]
    fn mistakes_are_named() {
        for (text, named) in [
            ("[web]\ninsecur = true\n", "insecur"),
            ("[web]\ncert = \"c\"\n", "key"),
            ("[web]\nkey = \"k\"\n", "cert"),
            ("[web]\nlisten = 8940\n", "listen"),
            ("[web]\nlisten = []\n", "listen"),
            ("[web]\nlisten = [1]\n", "listen"),
            ("[web]\nlisten = \"localhost:8940\"\n", "localhost:8940"),
            ("[web]\ninsecure = \"yes\"\n", "insecure"),
            ("[web]\nurl = 1\n", "url"),
            ("web = 1\n", "web"),
            ("[web\n", "config.toml"),
        ] {
            let got = load("mistake", text).unwrap_err();
            assert!(got.contains(named), "{text:?}: {got}");
        }
    }
}
