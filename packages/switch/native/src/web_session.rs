use crate::env;
use crate::error::{Error, Result};
use crate::fsx::{PRIVATE_FILE, read_text, remove_file, write_atomic};
use crate::json::{self, Object, Value};
use crate::keychain;
use crate::store::{check_name, root};
use crate::types::ProviderId;
use reqwest::Url;
use std::fs;
use std::io::ErrorKind;
use std::path::PathBuf;

/// a site whose browser session a provider can use where its CLI login is not accepted
pub struct Site {
    /// https only: a session's cookies are matched against it and go nowhere else
    pub origin: &'static str,
    /// the cookies a session is only good with
    pub session_cookies: &'static [&'static str],
}

pub struct Session {
    cookies: Vec<Object>,
    /// the browser's user agent, sent along so requests look like the browser that logged in
    user_agent: Option<String>,
}

fn belongs(domain: &str, host: &str) -> bool {
    let bare = domain.trim_start_matches('.').to_lowercase();
    host == bare || (domain.starts_with('.') && host.ends_with(&format!(".{bare}")))
}

impl Session {
    fn parse(stored: &str) -> Option<Self> {
        let session = json::parse_object(stored)?;
        let named = |cookie: &&Object| {
            let fields = ["name", "value", "domain", "path"];
            fields
                .iter()
                .all(|field| cookie.get(*field).is_some_and(Value::is_string))
        };
        let cookies = session.get("cookies")?.as_array()?;
        let user_agent = session.get("userAgent").and_then(Value::as_str);
        Some(Self {
            cookies: cookies
                .iter()
                .filter_map(Value::as_object)
                .filter(named)
                .cloned()
                .collect(),
            user_agent: user_agent.map(str::to_owned),
        })
    }

    /// the cookies the browser would send to a path of the site, by name and value
    fn sent(&self, site: &Site, path: &str) -> Vec<(&str, &str)> {
        let Ok(url) = Url::parse(site.origin).and_then(|origin| origin.join(path)) else {
            return Vec::new();
        };
        let host = url.host_str().unwrap_or_default();
        let sent = self.cookies.iter().filter_map(|cookie| {
            let field = |key: &str| cookie.get(key).and_then(Value::as_str);
            let within = field("path")?;
            let below = format!("{}/", within.strip_suffix('/').unwrap_or(within));
            let live = cookie.get("expires").is_none_or(|expires| {
                expires
                    .as_f64()
                    .is_some_and(|expires| expires * 1000.0 > env::now())
            });
            let sent = belongs(field("domain")?, host)
                && (url.path() == within || url.path().starts_with(&below))
                && live;
            sent.then_some((field("name")?, field("value")?))
        });
        sent.collect()
    }

    /// whether it sends every session cookie, unexpired, to a path
    pub fn live(&self, site: &Site, path: &str) -> bool {
        let sent = self.sent(site, path);
        let has = |name: &&str| sent.iter().any(|(sent, _)| sent == name);
        !sent.is_empty() && site.session_cookies.iter().all(has)
    }

    /// the headers a request to a path carries
    pub fn headers(&self, site: &Site, path: &str) -> Vec<(&'static str, String)> {
        let sent = self.sent(site, path);
        let cookies: Vec<String> = sent
            .iter()
            .map(|(name, value)| format!("{name}={value}"))
            .collect();
        let mut headers = vec![("cookie", cookies.join("; "))];
        let agent = self.user_agent.clone().filter(|agent| !agent.is_empty());
        headers.extend(agent.map(|agent| ("user-agent", agent)));
        headers
    }
}

fn service(provider: ProviderId, slot: &str) -> Result<String> {
    Ok(format!(
        "kyora-switch.{}-web.{}",
        provider.name(),
        check_name(slot)?
    ))
}

/// outside the slot's directory on purpose: that is rewritten whole on every save and sync, and `kyora session`
/// uploads its files
fn file(provider: ProviderId, slot: &str) -> Result<PathBuf> {
    let name = format!(
        "web-sessions/{}/{}.json",
        provider.name(),
        check_name(slot)?
    );
    Ok(env::join(root(), &name))
}

fn read_item(provider: ProviderId, slot: &str) -> Result<Option<String>> {
    if !keychain::supported() {
        return Ok(None);
    }
    keychain::read(&service(provider, slot)?, &keychain::account())
}

/// keeps a session in the keychain where there is one, else, or when it is too long for the keychain, in a file only
/// its owner can read
fn store(provider: ProviderId, slot: &str, session: &str) -> Result<()> {
    let (service, account) = (service(provider, slot)?, keychain::account());
    let file = file(provider, slot)?;
    if keychain::supported() && keychain::fits(session, &service, &account) {
        keychain::write(session, &service, &account)?;
        return remove_file(&file);
    }
    write_atomic(&file, &format!("{session}\n"), Some(PRIVATE_FILE))?;
    if keychain::supported() {
        keychain::delete(&service, &account)?;
    }
    Ok(())
}

pub fn read(provider: ProviderId, slot: &str) -> Result<Option<Session>> {
    let stored = match read_item(provider, slot)? {
        Some(item) => Some(item),
        None => read_text(&file(provider, slot)?)?,
    };
    Ok(stored.as_deref().and_then(Session::parse))
}

/// whether there was one to delete
pub fn delete(provider: ProviderId, slot: &str) -> Result<bool> {
    let mut had = false;
    if read_item(provider, slot)?.is_some() {
        keychain::delete(&service(provider, slot)?, &keychain::account())?;
        had = true;
    }
    let file = file(provider, slot)?;
    if file.exists() {
        remove_file(&file)?;
        had = true;
    }
    Ok(had)
}

/// moves a slot's session along with a rename; whatever was stored under the new name is dropped
pub fn rename(provider: ProviderId, from: &str, to: &str) -> Result<()> {
    delete(provider, to)?;
    if let Some(item) = read_item(provider, from)? {
        store(provider, to, &item)?;
        return delete(provider, from).map(|_| ());
    }
    let (from, to) = (file(provider, from)?, file(provider, to)?);
    match fs::rename(&from, &to) {
        Err(error) if error.kind() != ErrorKind::NotFound => Err(Error::rename(&error, &from, &to)),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SITE: Site = Site {
        origin: "https://dev.example.com",
        session_cookies: &["sess"],
    };

    fn session(cookies: &Value) -> Session {
        Session::parse(&json::compact(&json::json!({ "cookies": cookies }))).unwrap()
    }

    #[test]
    fn sends_what_the_browser_would() {
        let cookie = |name: &str, domain: &str, path: &str, expires: Option<f64>| {
            let mut cookie =
                json::json!({ "name": name, "value": "v", "domain": domain, "path": path });
            if let Some(expires) = expires {
                cookie["expires"] = expires.into();
            }
            cookie
        };
        let later = env::now() / 1000.0 + 60.0;
        let cookies = [
            cookie("sess", ".example.com", "/", Some(later)),
            cookie("own", "dev.example.com", "/api", None),
            cookie("parent", "example.com", "/", None),
            cookie("other", ".ample.com", "/", None),
            cookie("elsewhere", "dev.example.com", "/apis", None),
            cookie("old", "dev.example.com", "/", Some(1.0)),
        ];
        let session = session(&cookies.as_slice().into());
        assert_eq!(
            session.headers(&SITE, "/api/me"),
            [("cookie", "sess=v; own=v".into())]
        );
        assert!(session.live(&SITE, "/"));
    }

    #[test]
    fn a_session_without_its_cookie_is_not_live() {
        for cookies in [
            json::json!([]),
            json::json!([{ "name": "x", "value": "", "domain": "dev.example.com", "path": "/" }]),
        ] {
            assert!(!session(&cookies).live(&SITE, "/"));
        }
        assert!(Session::parse("{}").is_none());
    }
}
