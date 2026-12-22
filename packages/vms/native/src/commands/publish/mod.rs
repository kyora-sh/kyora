mod deploys;
mod files;
mod pages;
mod support;

pub use deploys::{Unlinked, cut_off, linked_project, listed, main as deploys};
pub use files::{content_type, is_private};
pub use pages::{Pages, Publish, check_name};
pub use support::main as support;

use crate::core::output::Result;

/// `kyora publish …` is `kyora pages publish …`
pub async fn pages(group: &str, args: &[String]) -> Result<i32> {
    match group {
        "publish" => pages::main(&[&["publish".to_owned()], args].concat()).await,
        _ => pages::main(args).await,
    }
}

/// letters, digits, `_` and `-`: an id or a name that is safe in a path
pub fn is_word(text: &str) -> bool {
    let fits = |byte: u8| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-');
    !text.is_empty() && text.bytes().all(fits)
}
