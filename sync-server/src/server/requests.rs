use std::{collections::BTreeMap, fmt, marker::PhantomData};

use reconcile_text::NumberOrText;
use serde::{
    Deserialize, Deserializer, Serialize,
    de::{Error, MapAccess, Visitor},
};

use crate::{
    app_state::database::models::{DocumentId, VaultUpdateId},
    ids::{CanonicalUuid, deserialize_uuid},
};

#[derive(Debug, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct PutFileContent {
    #[serde(deserialize_with = "deserialize_uuid")]
    pub request_id: uuid::Uuid,
    #[cfg_attr(test, ts(as = "Option<f64>"))]
    pub parent_version_id: Option<VaultUpdateId>,
    pub content: PushContent,
}

#[derive(Debug, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(tag = "type", content = "value")]
#[serde(deny_unknown_fields)]
pub enum PushContent {
    Snapshot(String),
    Diff(#[cfg_attr(test, ts(type = "Array<number | string>"))] Vec<NumberOrText>),
}

#[derive(Debug, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct PushFileManifest {
    #[serde(deserialize_with = "deserialize_uuid")]
    pub request_id: uuid::Uuid,

    #[cfg_attr(test, ts(as = "f64"))]
    pub parent_file_manifest_id: VaultUpdateId,

    #[serde(deserialize_with = "deserialize_document_map")]
    #[cfg_attr(test, ts(type = "Record<string, string | null>"))]
    pub changes: BTreeMap<DocumentId, Option<String>>,

    #[serde(
        default,
        skip_serializing_if = "BTreeMap::is_empty",
        deserialize_with = "deserialize_directory_changes"
    )]
    #[cfg_attr(test, ts(optional, as = "Option<BTreeMap<String, bool>>"))]
    pub directory_changes: BTreeMap<String, bool>,
}

fn deserialize_document_map<'de, D: Deserializer<'de>>(
    d: D,
) -> Result<BTreeMap<DocumentId, Option<String>>, D::Error> {
    deserialize_unique_map::<_, CanonicalUuid, _, _>(d, "Duplicate document ID")
}

fn deserialize_directory_changes<'de, D: Deserializer<'de>>(
    d: D,
) -> Result<BTreeMap<String, bool>, D::Error> {
    deserialize_unique_map::<_, String, _, _>(d, "Duplicate directory path")
}

// A normal JSON map decoder silently overwrites duplicate keys.
fn deserialize_unique_map<'de, D, K, I, V>(
    d: D,
    duplicate: &'static str,
) -> Result<BTreeMap<I, V>, D::Error>
where
    D: Deserializer<'de>,
    K: Deserialize<'de> + Into<I>,
    I: Ord,
    V: Deserialize<'de>,
{
    struct UniqueMap<K, I, V>(&'static str, PhantomData<(K, I, V)>);
    impl<'de, K: Deserialize<'de> + Into<I>, I: Ord, V: Deserialize<'de>> Visitor<'de>
        for UniqueMap<K, I, V>
    {
        type Value = BTreeMap<I, V>;

        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("a map with unique keys")
        }

        fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<Self::Value, M::Error> {
            let mut entries = BTreeMap::new();
            while let Some((key, value)) = map.next_entry::<K, V>()? {
                if entries.insert(key.into(), value).is_some() {
                    return Err(M::Error::custom(self.0));
                }
            }
            Ok(entries)
        }
    }
    d.deserialize_map(UniqueMap::<K, I, V>(duplicate, PhantomData))
}

#[cfg(test)]
mod tests {
    use super::{PushContent, PushFileManifest};

    #[test]
    fn content_values_must_match_their_tags() {
        for invalid in [
            r#"{"type":"Snapshot","value":[]}"#,
            r#"{"value":"text","type":"Diff"}"#,
            r#"{"type":"Diff","value":[true]}"#,
            r#"{"type":"Delete","value":""}"#,
            r#"{"value":[],"value":[],"type":"Diff"}"#,
        ] {
            assert!(serde_json::from_str::<PushContent>(invalid).is_err());
        }
    }

    fn deserialize_manifest(changes: &str) -> serde_json::Result<PushFileManifest> {
        serde_json::from_str(&format!(
            r#"{{
                "requestId": "00000000-0000-0000-0000-000000000001",
                "parentFileManifestId": 0,
                "changes": {changes}
            }}"#
        ))
    }

    #[test]
    fn deserializes_file_additions_and_removals() {
        let push = deserialize_manifest(
            r#"{
                "00000000-0000-0000-0000-000000000001": "Notes/Café.md",
                "00000000-0000-0000-0000-000000000002": null
            }"#,
        )
        .unwrap();
        assert_eq!(
            push.changes
                .values()
                .map(Option::as_deref)
                .collect::<Vec<_>>(),
            [Some("Notes/Café.md"), None]
        );
    }

    #[test]
    fn manifest_request_requires_changes_and_unique_keys() {
        for fields in [
            r#""entries": {}"#,
            r#""entries": {}, "changes": {}"#,
            r#""changes": {}, "changes": {}"#,
            r#""directoryChanges": {}"#,
            r#""changes": {"00000000-0000-0000-0000-00000000000a": null, "00000000-0000-0000-0000-00000000000a": "a.md"}"#,
            r#""changes": {"00000000-0000-0000-0000-00000000000A": null}"#,
            r#""changes": {}, "directoryChanges": {"a": true, "a": false}"#,
        ] {
            let payload = format!(
                r#"{{"requestId":"00000000-0000-0000-0000-000000000001","parentFileManifestId":0,{fields}}}"#
            );
            assert!(
                serde_json::from_str::<PushFileManifest>(&payload).is_err(),
                "accepted {payload}"
            );
        }
    }

    #[test]
    fn deserialization_requires_unique_lowercase_hyphenated_document_ids() {
        let id = "00000000-0000-0000-0000-000000000abc";
        let duplicate = format!(r#"{{"{id}": "a.md", "{id}": "b.md"}}"#);
        let error = deserialize_manifest(&duplicate).unwrap_err();
        assert!(
            error.to_string().contains("Duplicate document ID"),
            "{error}"
        );

        for alias in [
            id.to_uppercase(),
            id.replace('-', ""),
            format!("{{{id}}}"),
            format!("urn:uuid:{id}"),
        ] {
            let error = deserialize_manifest(&format!(r#"{{"{alias}": "a.md"}}"#)).unwrap_err();
            assert!(
                error.to_string().contains("lowercase hyphenated UUID"),
                "{error}"
            );
        }
    }
}
