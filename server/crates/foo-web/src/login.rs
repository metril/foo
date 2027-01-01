//! Who may log in: one-time codes, signed challenges and the password.
//!
//! Nothing here is printed or logged: codes, passwords, signatures and
//! challenges have no `Debug`.

use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use base64ct::{Base64UrlUnpadded, Encoding};
use ring::signature::{ECDSA_P256_SHA256_FIXED, UnparsedPublicKey};
use serde::Deserialize;
use tokio::sync::OwnedMutexGuard;

use crate::store::{Key, Store};
use crate::{b64, log, random};

const CODE_LIFE: Duration = Duration::from_secs(600);
const MAX_CODES: usize = 16;
/// Wrong passwords in a row before there is a wait.
const FREE_GUESSES: u32 = 5;
const MAX_WAIT: u64 = 60;

/// The codes in links that still work. In memory only.
#[derive(Default)]
pub struct Codes {
    /// Each with when it was made, oldest first.
    alive: Mutex<Vec<([u8; 16], Instant)>>,
}

impl Codes {
    /// A new code, which works once within 10 minutes of `now`.
    pub fn issue(&self, now: Instant) -> String {
        let code: [u8; 16] = random();
        let mut alive = self.alive.lock().unwrap_or_else(PoisonError::into_inner);
        alive.retain(|&(_, made)| now.saturating_duration_since(made) < CODE_LIFE);
        if alive.len() >= MAX_CODES {
            alive.remove(0);
        }
        alive.push((code, now));
        b64(&code)
    }

    /// Whether `code` works; it does not again.
    pub fn redeem(&self, code: &str, now: Instant) -> bool {
        let Some(code) = unb64::<16>(code) else {
            return false;
        };
        let mut alive = self.alive.lock().unwrap_or_else(PoisonError::into_inner);
        // Every byte of every code is compared, so time tells nothing.
        let mut found = None;
        for (i, (other, _)) in alive.iter().enumerate() {
            let differ = other.iter().zip(&code).fold(0, |d, (a, b)| d | (a ^ b));
            if std::hint::black_box(differ) == 0 {
                found = Some(i);
            }
        }
        found.is_some_and(|i| now.saturating_duration_since(alive.remove(i).1) < CODE_LIFE)
    }
}

/// Exactly `N` bytes from base64url without padding.
fn unb64<const N: usize>(text: &str) -> Option<[u8; N]> {
    let mut bytes = [0; N];
    let len = Base64UrlUnpadded::decode(text, &mut bytes).ok()?.len();
    (len == N).then_some(bytes)
}

/// What a page says to log in.
#[derive(Deserialize)]
#[serde(tag = "t", rename_all = "lowercase")]
pub(crate) enum Attempt {
    Key {
        key: String,
        sig: String,
    },
    Code {
        code: String,
        public_key: String,
        sig: String,
    },
    Password {
        password: String,
        public_key: String,
        sig: String,
    },
}

/// Why not.
#[derive(Debug, PartialEq)]
pub(crate) enum Refusal {
    Key,
    Code,
    Password,
    /// Too many wrong passwords: seconds until the next may be tried.
    Wait(u64),
}

/// What one login is checked against.
pub(crate) struct Visit {
    /// The request's `Origin`, already accepted.
    pub origin: String,
    pub challenge: String,
    /// The browser, for a person to read.
    pub label: String,
}

impl Visit {
    /// Whether `sig` is `public`'s signature of this visit to `host_id`.
    fn signed(&self, host_id: &str, public: &[u8; 65], sig: &str) -> bool {
        let text = format!(
            "foo-web-login-1\n{host_id}\n{}\n{}",
            self.origin, self.challenge
        );
        unb64::<64>(sig).is_some_and(|sig| {
            UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, public)
                .verify(text.as_bytes(), &sig)
                .is_ok()
        })
    }
}

/// Wrong passwords in a row, from anywhere.
#[derive(Default)]
struct Guesses {
    wrong: u32,
    until: Option<Instant>,
}

impl Guesses {
    /// Seconds, rounded up, until a password may be tried.
    fn wait(&self, now: Instant) -> Option<u64> {
        let left = self.until?.checked_duration_since(now)?;
        (!left.is_zero()).then(|| left.as_secs() + u64::from(left.subsec_nanos() > 0))
    }

    fn wrong(&mut self, now: Instant) {
        self.wrong = self.wrong.saturating_add(1);
        if let Some(doublings) = self.wrong.checked_sub(FREE_GUESSES) {
            let wait = (1 << doublings.min(6)).min(MAX_WAIT);
            self.until = Some(now + Duration::from_secs(wait));
        }
    }
}

pub(crate) struct Gate {
    pub store: Store,
    pub codes: Arc<Codes>,
    /// Locked while a password is checked, so that one is at a time.
    guesses: Arc<tokio::sync::Mutex<Guesses>>,
}

impl Gate {
    pub fn new(store: Store, codes: Arc<Codes>) -> Gate {
        Gate {
            store,
            codes,
            guesses: Default::default(),
        }
    }

    /// The key that is now logged in.
    pub async fn admit(self: &Arc<Self>, attempt: Attempt, visit: Visit) -> Result<Key, Refusal> {
        let guesses = match attempt {
            Attempt::Password { .. } => Some(self.guesses.clone().lock_owned().await),
            _ => None,
        };
        let gate = self.clone();
        // The store waits for its lock and the disk, and a password is slow to
        // check. What has begun is finished, and counted, even if the page has
        // gone by then.
        tokio::task::spawn_blocking(move || gate.decide(attempt, &visit, guesses))
            .await
            .expect("a login check panicked")
    }

    fn decide(
        &self,
        attempt: Attempt,
        visit: &Visit,
        guesses: Option<OwnedMutexGuard<Guesses>>,
    ) -> Result<Key, Refusal> {
        let host_id = self.store.host_id();
        match attempt {
            Attempt::Key { key, sig } => {
                let known = self.store.keys().into_iter().find(|k| k.id == key);
                known
                    .and_then(|k| unb64::<65>(&k.public))
                    .filter(|public| visit.signed(host_id, public, &sig))
                    .and_then(|_| self.store.use_key(&key, &visit.origin))
                    .ok_or(Refusal::Key)
            }
            Attempt::Code {
                code,
                public_key,
                sig,
            } => {
                // The signature first: a malformed request burns no code.
                let public = unb64::<65>(&public_key)
                    .filter(|public| visit.signed(host_id, public, &sig))
                    .ok_or(Refusal::Code)?;
                if !self.codes.redeem(&code, Instant::now()) {
                    return Err(Refusal::Code);
                }
                self.add(&public, visit).ok_or(Refusal::Code)
            }
            Attempt::Password {
                password,
                public_key,
                sig,
            } => {
                let public = unb64::<65>(&public_key)
                    .filter(|public| visit.signed(host_id, public, &sig))
                    .ok_or(Refusal::Password)?;
                let mut guesses = guesses.expect("the guesses are locked for a password");
                if let Some(wait) = guesses.wait(Instant::now()) {
                    return Err(Refusal::Wait(wait));
                }
                if !self.store.check_password(&password) {
                    guesses.wrong(Instant::now());
                    return Err(Refusal::Password);
                }
                *guesses = Guesses::default();
                self.add(&public, visit).ok_or(Refusal::Password)
            }
        }
    }

    /// Keeps the key of a login that was right.
    fn add(&self, public: &[u8; 65], visit: &Visit) -> Option<Key> {
        let added = self.store.add_key(public, &visit.origin, &visit.label);
        // The page is told it was refused: this says otherwise.
        added
            .map_err(|e| log(format_args!("refused a right login, key not saved: {e}")))
            .ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_code_lasts_ten_minutes_and_16_are_kept() {
        let codes = Codes::default();
        let start = Instant::now();
        let after = |seconds| start + Duration::from_secs(seconds);
        let code = codes.issue(start);
        assert_eq!(code.len(), 22);
        assert!(codes.redeem(&code, after(599)));
        assert!(!codes.redeem(&code, after(599)));
        let code = codes.issue(start);
        assert!(!codes.redeem(&code, after(600)));
        let many: Vec<String> = (0..17).map(|_| codes.issue(start)).collect();
        assert!(!codes.redeem(&many[0], start));
        for code in &many[1..] {
            assert!(codes.redeem(code, start));
        }
        for junk in ["", "x", "AAAAAAAAAAAAAAAAAAAAAA", &format!("{code}AAAA")] {
            assert!(!codes.redeem(junk, start), "{junk}");
        }
    }

    #[test]
    fn the_wait_doubles_to_a_minute() {
        let mut guesses = Guesses::default();
        let now = Instant::now();
        for _ in 0..4 {
            guesses.wrong(now);
            assert_eq!(guesses.wait(now), None);
        }
        for wait in [1, 2, 4, 8, 16, 32, 60, 60] {
            guesses.wrong(now);
            assert_eq!(guesses.wait(now), Some(wait));
            let almost = now + Duration::from_millis(wait * 1000 - 1);
            assert_eq!(guesses.wait(almost), Some(1));
            assert_eq!(guesses.wait(now + Duration::from_secs(wait)), None);
        }
        guesses.wrong = u32::MAX;
        guesses.wrong(now);
        assert_eq!(guesses.wait(now), Some(60));
    }

    /// Made with WebCrypto, as a browser does: a P-256 key pair, and
    /// `subtle.sign({name: "ECDSA", hash: "SHA-256"}, …)`.
    #[test]
    fn a_browser_signature_verifies() {
        let public = "BEryPHFZivZuEIiD2Jzryzqrgen2G_kJAttBooIADvR5b7f-9DoBbdEtGAks8g9qPNs005srWqxrClBdFFGcoHc";
        let sig = "2HjVpjz60qBzZvTnfSnz_YpPWlep-2vP9vOPfArf_2HF7nsea_gH402rBeQrIUeXK21l3fErDVudYeEcwpthCw";
        let visit = Visit {
            origin: "http://localhost:8940".into(),
            challenge: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8".into(),
            label: String::new(),
        };
        let public = unb64::<65>(public).unwrap();
        let host_id = "000102030405060708090a0b0c0d0e0f";
        assert!(visit.signed(host_id, &public, sig));
        assert!(!visit.signed(&host_id.replace('f', "e"), &public, sig));
        let id = crate::store::key_id(&public);
        assert_eq!(id, "c6b49cdd18834237894e8abd77ef7a34");
    }
}
