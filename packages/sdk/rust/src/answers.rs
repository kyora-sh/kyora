use serde::{Deserialize, Deserializer, de::DeserializeOwned};
use serde_json::Value;

/// What a server answers, read as the TypeScript client reads it: nothing is checked, and a field
/// that is missing, null or of another type is empty.
macro_rules! answers {
    ($(
        $(#[$meta:meta])*
        pub struct $name:ident {
            $($(#[$field:meta])* pub $key:ident: $type:ty,)*
        }
    )+) => {$(
        $(#[$meta])*
        #[non_exhaustive]
        #[derive(Clone, Default, serde::Deserialize, serde::Serialize)]
        #[serde(rename_all = "camelCase", default)]
        pub struct $name {
            $(
                $(#[$field])*
                #[serde(deserialize_with = "crate::answers::loose")]
                pub $key: $type,
            )*
        }
    )+};
}

pub(crate) fn loose<'de, T, D>(deserializer: D) -> Result<T, D::Error>
where
    T: DeserializeOwned + Default,
    D: Deserializer<'de>,
{
    let value = Value::deserialize(deserializer)?;
    Ok(serde_json::from_value(value).unwrap_or_default())
}
