use crate::{
    ByteStream, CallOptions, Client, Error, Input, ListPage, Result,
    http::{ResponseMode, read},
    sandbox::follow,
    transfer::{AfterCancel, Destination, Upload, UploadOptions},
    wire::*,
};
use bytes::Bytes;
use futures::stream::BoxStream;
use serde::Serialize;

#[derive(Debug)]
pub struct Storage<'a>(&'a Client);
#[derive(Debug)]
pub struct Buckets<'a>(&'a Client);
#[derive(Debug)]
pub struct StorageKeys<'a>(&'a Client);
#[derive(Clone, Copy, Debug)]
pub struct Objects<'a>(&'a Client);

#[derive(Debug, Default)]
pub struct AuditOptions {
    pub limit: Option<u32>,
    pub call: CallOptions,
}

#[derive(Debug, Default)]
pub struct CreateBucketOptions {
    pub region: Option<String>,
    pub call: CallOptions,
}

#[derive(Debug, Default)]
pub struct DeleteBucketOptions {
    pub force: bool,
    pub call: CallOptions,
}

impl Client {
    pub fn storage(&self) -> Storage<'_> {
        Storage(self)
    }
}
impl<'a> Storage<'a> {
    pub fn buckets(&self) -> Buckets<'a> {
        Buckets(self.0)
    }
    pub fn objects(&self) -> Objects<'a> {
        Objects(self.0)
    }
    pub fn keys(&self) -> StorageKeys<'a> {
        StorageKeys(self.0)
    }
    pub async fn audit(&self, options: AuditOptions) -> Result<Vec<StorageAuditEventsItem>> {
        Ok(self
            .0
            .json::<StorageAudit>(
                "getStorageAudit",
                Input::default().query("limit", options.limit),
                options.call,
            )
            .await?
            .events)
    }
}

fn bucket(name: &str) -> Input {
    Input::default().path("name", name)
}
pub(crate) fn object(name: &str, key: &str) -> Input {
    bucket(name).path("objectKey", key)
}

impl Buckets<'_> {
    pub async fn list(&self, call: CallOptions) -> Result<Vec<Bucket>> {
        Ok(self
            .0
            .json::<BucketList>("listBuckets", Input::default(), call)
            .await?
            .buckets)
    }
    pub async fn create(&self, name: &str, options: CreateBucketOptions) -> Result<Bucket> {
        let body = CreateBucketRequest {
            name: name.into(),
            region: options.region.or_else(|| self.0.config.region.clone()),
        };
        self.0
            .json("createBucket", Input::default().json(body)?, options.call)
            .await
    }
    pub async fn get(&self, name: &str, call: CallOptions) -> Result<Bucket> {
        self.0.json("getBucket", bucket(name), call).await
    }
    pub async fn delete(
        &self,
        name: &str,
        options: DeleteBucketOptions,
    ) -> Result<DeleteBucketResponse> {
        let DeleteBucketOptions { force, call } = options;
        let call = call.bounded(Some(self.0.config.timeout));
        let mut total = 0_i64;
        loop {
            let input = bucket(name).query("force", force.then_some(true));
            let (status, body) = self
                .0
                .json_status("deleteBucket", input, call.clone())
                .await?;
            let invalid = || Error::bad("deleteBucket", status);
            let mut answer: DeleteBucketResponse =
                serde_json::from_value(body).map_err(|_| invalid())?;
            if !matches!(
                (status, answer.done, answer.deleted),
                (200, true, true) | (202, false, false)
            ) || !(0..=9_007_199_254_740_991).contains(&answer.objects_deleted)
                || (!force && !answer.done)
            {
                return Err(invalid());
            }
            total = total
                .checked_add(answer.objects_deleted)
                .ok_or_else(invalid)?;
            if answer.done {
                answer.objects_deleted = total;
                return Ok(answer);
            }
        }
    }
    pub async fn cors(&self, name: &str, call: CallOptions) -> Result<BucketCors> {
        self.0.json("getBucketCors", bucket(name), call).await
    }
    pub async fn set_cors(
        &self,
        name: &str,
        origins: Vec<String>,
        call: CallOptions,
    ) -> Result<BucketCors> {
        self.0
            .json(
                "setBucketCors",
                bucket(name).json(SetBucketCorsRequest { origins })?,
                call,
            )
            .await
    }
    pub async fn clear_cors(&self, name: &str, call: CallOptions) -> Result<BucketCors> {
        self.0.json("deleteBucketCors", bucket(name), call).await
    }
}

#[non_exhaustive]
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ObjectInfo {
    pub size: u64,
    pub etag: Option<String>,
    pub content_type: Option<String>,
    pub last_modified: Option<String>,
}
#[derive(Clone, Debug, Default)]
pub struct ObjectListOptions {
    pub prefix: Option<String>,
    pub limit: Option<u32>,
    pub cursor: Option<String>,
    pub call: CallOptions,
}
#[non_exhaustive]
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ObjectPage {
    pub items: Vec<ObjectListObjectsItem>,
    pub next_cursor: Option<String>,
    pub prefixes: Vec<String>,
}

impl<'a> Objects<'a> {
    pub async fn list(&self, name: &str, options: ObjectListOptions) -> Result<ObjectPage> {
        let input = bucket(name)
            .query("prefix", options.prefix)
            .query("limit", options.limit)
            .query("cursor", options.cursor);
        let page: ObjectList = self.0.json("listObjects", input, options.call).await?;
        Ok(ObjectPage {
            items: page.objects,
            next_cursor: page.cursor.filter(|s| !s.is_empty()),
            prefixes: page.prefixes,
        })
    }
    pub fn iterate(
        self,
        name: &'a str,
        mut options: ObjectListOptions,
    ) -> BoxStream<'a, Result<ObjectListObjectsItem>> {
        follow("listObjects", options.cursor.take(), move |cursor| {
            let page = ObjectListOptions {
                cursor,
                ..options.clone()
            };
            async move {
                let page = self.list(name, page).await?;
                Ok(ListPage {
                    items: page.items,
                    next_cursor: page.next_cursor,
                })
            }
        })
    }
    pub async fn get(&self, name: &str, key: &str, call: CallOptions) -> Result<Bytes> {
        self.0
            .request(
                "getObject",
                object(name, key),
                &call.bounded(crate::STREAM_TIMEOUT),
                ResponseMode::Standard,
                |r, _| read("getObject", r),
            )
            .await
    }
    pub async fn get_stream(&self, name: &str, key: &str, call: CallOptions) -> Result<ByteStream> {
        Ok(self.0.stream("getObject", object(name, key), call).await?.2)
    }
    pub async fn head(&self, name: &str, key: &str, call: CallOptions) -> Result<ObjectInfo> {
        let call = call.bounded(Some(self.0.config.timeout));
        self.0
            .request(
                "headObject",
                object(name, key),
                &call,
                ResponseMode::Accept404,
                |r, _| async move {
                    let status = r.status().as_u16();
                    if status == 404 {
                        return Err(Error::new(
                            "headObject",
                            "not_found",
                            404,
                            "object does not exist",
                        ));
                    }
                    let header = |name: &str| {
                        r.headers()
                            .get(name)
                            .and_then(|v| v.to_str().ok())
                            .map(str::to_owned)
                    };
                    let size = header("content-length")
                        .map(|v| v.parse())
                        .transpose()
                        .map_err(|_| Error::bad("headObject", status))?
                        .unwrap_or_default();
                    Ok(ObjectInfo {
                        size,
                        etag: header("etag"),
                        content_type: header("content-type"),
                        last_modified: header("last-modified"),
                    })
                },
            )
            .await
    }
    pub async fn put(
        &self,
        name: &str,
        key: &str,
        data: impl Into<Upload>,
        options: UploadOptions,
    ) -> Result<PutObjectResponse> {
        if options.dest.is_some() {
            return Err(Error::caller("object uploads take a key instead of dest"));
        }
        Destination::Object(name, key)
            .upload(self.0, data.into(), options, AfterCancel::Wait)
            .await
    }
    pub async fn delete(&self, name: &str, key: &str, call: CallOptions) -> Result<()> {
        self.0.void("deleteObject", object(name, key), call).await
    }
    pub async fn presign(
        &self,
        name: &str,
        request: PresignRequest,
        call: CallOptions,
    ) -> Result<PresignResponse> {
        self.0
            .json("presignObject", bucket(name).json(request)?, call)
            .await
    }
}
impl StorageKeys<'_> {
    pub async fn list(&self, call: CallOptions) -> Result<Vec<StorageKey>> {
        Ok(self
            .0
            .json::<StorageKeyList>("listStorageKeys", Input::default(), call)
            .await?
            .keys)
    }
    pub async fn create(
        &self,
        request: CreateStorageKeyRequest,
        call: CallOptions,
    ) -> Result<CreateStorageKeyResponse> {
        self.0
            .json("createStorageKey", Input::default().json(request)?, call)
            .await
    }
    pub async fn revoke(&self, id: &str, call: CallOptions) -> Result<RevokeStorageKeyResponse> {
        self.0.json("deleteStorageKey", Input::id(id), call).await
    }
}
