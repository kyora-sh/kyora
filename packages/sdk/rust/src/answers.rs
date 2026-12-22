use serde::{Deserialize, Deserializer, de::DeserializeOwned};
use serde_json::Value;

/// What a server answers, read as the TypeScript client reads it: nothing is checked, and a field
/// that is missing, null or of another type is empty. A whole number may be written as 3.0.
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
    let mut value = Value::deserialize(deserializer)?;
    if let Some(number) = value.as_f64()
        && value.is_f64()
        && number.fract() == 0.0
        && number.abs() < 2f64.powi(53)
    {
        value = (number as i64).into();
    }
    Ok(serde_json::from_value(value).unwrap_or_default())
}
