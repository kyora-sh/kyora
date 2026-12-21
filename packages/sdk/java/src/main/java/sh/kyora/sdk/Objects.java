package sh.kyora.sdk;

import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import sh.kyora.sdk.model.CompleteMultipartObjectRequest;
import sh.kyora.sdk.model.MultipartStartResponse;
import sh.kyora.sdk.model.ObjectList;
import sh.kyora.sdk.model.PresignRequest;
import sh.kyora.sdk.model.PresignResponse;
import sh.kyora.sdk.model.PutObjectResponse;
import sh.kyora.sdk.model.PutPartResponse;

/** Objects in buckets. */
public final class Objects {
    private final Transport transport;

    Objects(Transport transport) {
        this.transport = transport;
    }

    private static Transport.Parts at(String bucket, String key) {
        return Transport.Parts.path("name", bucket).and("objectKey", key);
    }

    public ObjectPage list(String bucket) {
        return list(bucket, ObjectListOptions.DEFAULT);
    }

    /** One page of the bucket's objects. */
    public ObjectPage list(String bucket, ObjectListOptions options) {
        return list(bucket, options, options.cursor);
    }

    private ObjectPage list(String bucket, ObjectListOptions options, String cursor) {
        Transport.Parts parts = Transport.Parts.path("name", bucket).query("prefix", options.prefix).query("cursor", cursor).query("limit", options.limit);
        return transport.json(Operation.LIST_OBJECTS, parts, Transport.Call.of(options), fields -> {
            ObjectList answer = ObjectList.fromMap(fields);
            return new ObjectPage(ListPage.of(answer.objects(), answer.cursor()), answer.has("prefixes") ? answer.prefixes() : List.of());
        });
    }

    public Paged<ObjectList.ObjectsItem> iterate(String bucket) {
        return iterate(bucket, ObjectListOptions.DEFAULT);
    }

    /** Every object under the prefix, page by page, from the cursor on. */
    public Paged<ObjectList.ObjectsItem> iterate(String bucket, ObjectListOptions options) {
        return new Paged<>(Operation.LIST_OBJECTS, options.cursor, Bound.at(options.deadline), cursor -> list(bucket, options, cursor).page());
    }

    public byte[] get(String bucket, String key) {
        return get(bucket, key, CallOptions.DEFAULT);
    }

    /** The object's bytes, read whole into memory; for large objects use getStream. */
    public byte[] get(String bucket, String key, CallOptions options) {
        return transport.request(Operation.GET_OBJECT, at(bucket, key), Transport.Call.of(options), (answer, attempt) -> answer.bytes());
    }

    public InputStream getStream(String bucket, String key) {
        return getStream(bucket, key, CallOptions.DEFAULT);
    }

    /** The object as it arrives. Close it. */
    public InputStream getStream(String bucket, String key, CallOptions options) {
        return transport.stream(Operation.GET_OBJECT, at(bucket, key), Transport.Call.of(options));
    }

    public ObjectInfo head(String bucket, String key) {
        return head(bucket, key, CallOptions.DEFAULT);
    }

    /** The object's size, etag, type and last change; a missing one is a not_found error. */
    public ObjectInfo head(String bucket, String key, CallOptions options) {
        Transport.Parts parts = at(bucket, key);
        parts.acceptMissing = true;
        return transport.request(Operation.HEAD_OBJECT, parts, Transport.Call.of(options), (answer, attempt) -> {
            if (answer.status() == 404) throw KyoraException.of(Operation.HEAD_OBJECT, "not_found", 404, bucket + "/" + key + " does not exist");
            String length = answer.header("content-length");
            if (length != null && !length.matches("[0-9]{1,18}")) throw KyoraException.of(Operation.HEAD_OBJECT, "bad_response", answer.status(), "the answer has no readable length");
            return new ObjectInfo(length == null ? 0 : Long.parseLong(length), Optional.ofNullable(answer.header("etag")), Optional.ofNullable(answer.header("content-type")), Optional.ofNullable(answer.header("last-modified")));
        });
    }

    public PutObjectResponse put(String bucket, String key, byte[] data) {
        return put(bucket, key, data, PutOptions.DEFAULT);
    }

    /** Stores the bytes at the key. Above 64 MiB they go up in parts. */
    public PutObjectResponse put(String bucket, String key, byte[] data, PutOptions options) {
        return put(bucket, key, Upload.of("putObject", Bound.of(options, null), data), options);
    }

    /** Stores the text at the key, as UTF-8. */
    public PutObjectResponse put(String bucket, String key, String text, PutOptions options) {
        return put(bucket, key, text.getBytes(StandardCharsets.UTF_8), options);
    }

    /**
     * Stores a stream at the key, read part by part. The options' bounds cover the whole upload. The
     * stream is left open, except that a timeout, deadline or interrupt in the middle of a read closes it.
     * All clients share four upload readers. Waiting for a reader counts toward the timeout.
     */
    public PutObjectResponse put(String bucket, String key, InputStream data, PutOptions options) {
        return put(bucket, key, Upload.of("putObject", Bound.of(options, null), data), options);
    }

    private PutObjectResponse put(String bucket, String key, Upload source, PutOptions options) {
        Transport.Call call = Transport.Call.of(options).within(Defaults.TRANSFER_TIMEOUT, Bound.of(options, null));
        Transport.Slice whole = source.whole();
        if (whole != null) return transport.json(Operation.PUT_OBJECT, at(bucket, key).with(whole).contentType(options.contentType), call, PutObjectResponse::fromMap);
        record Opened(String id, int partSize, long maxParts) {}
        String[] upload = new String[1];
        try {
            Map<String, String> headers = new java.util.TreeMap<>(String.CASE_INSENSITIVE_ORDER);
            headers.putAll(call.headers());
            if (options.contentType != null) headers.put("content-type", options.contentType);
            Transport.Call opening = new Transport.Call(call.timeout(), call.deadline(), headers, call.retry());
            Opened opened = transport.json(Operation.MULTIPART_OBJECT, at(bucket, key).query("uploads", ""), opening, fields -> {
                MultipartStartResponse answer = MultipartStartResponse.fromMap(fields);
                if (answer.uploadId().isBlank()) throw new KyoraException("bad_response", 0, "missing upload id");
                upload[0] = answer.uploadId();
                if (answer.maxParts() < 1) throw new KyoraException("bad_response", 0, "invalid upload limits");
                return new Opened(answer.uploadId(), Upload.partSize(Operation.MULTIPART_OBJECT, Math.min(Upload.SINGLE_BYTES, answer.maxPartBytes())), answer.maxParts());
            });
            List<CompleteMultipartObjectRequest.PartsItem> parts = new ArrayList<>();
            for (int number = 1; ; number++) {
                Transport.Slice part = source.next(opened.partSize());
                if (part.length() == 0) break;
                if (number > opened.maxParts()) throw KyoraException.invalidRequest(Operation.PUT_OBJECT, "more than " + opened.maxParts() + " parts of " + opened.partSize() + " bytes");
                long expected = number;
                String etag = transport.json(Operation.PUT_OBJECT, at(bucket, key).query("uploadId", opened.id()).query("partNumber", number).with(part), call, fields -> {
                    PutPartResponse answer = PutPartResponse.fromMap(fields);
                    return Files.receipt(expected, answer.partNumber(), answer.etag());
                });
                parts.add(CompleteMultipartObjectRequest.PartsItem.builder().partNumber(number).etag(etag).build());
            }
            CompleteMultipartObjectRequest complete = CompleteMultipartObjectRequest.builder().parts(parts).build();
            return transport.json(Operation.MULTIPART_OBJECT, at(bucket, key).query("uploadId", opened.id()).with(complete), call, PutObjectResponse::fromMap);
        } catch (RuntimeException | Error error) {
            if (upload[0] != null) {
                Transport.Call cleanUp = new Transport.Call(Files.ABORT_TIMEOUT, Bound.NONE, options.headers, RetryOptions.NONE);
                Background.cleanUp(() -> transport.json(Operation.DELETE_OBJECT, at(bucket, key).query("uploadId", upload[0]), cleanUp));
            }
            throw error;
        }
    }

    public void delete(String bucket, String key) {
        delete(bucket, key, CallOptions.DEFAULT);
    }

    /** Deletes an object; one that is not there is no error. */
    public void delete(String bucket, String key, CallOptions options) {
        transport.json(Operation.DELETE_OBJECT, at(bucket, key), Transport.Call.of(options));
    }

    public PresignResponse presign(String bucket, PresignRequest request) {
        return presign(bucket, request, CallOptions.DEFAULT);
    }

    /** A URL that GETs or PUTs one object without a token, until it expires. */
    public PresignResponse presign(String bucket, PresignRequest request, CallOptions options) {
        return transport.json(Operation.PRESIGN_OBJECT, Transport.Parts.path("name", bucket).with(request), Transport.Call.of(options), PresignResponse::fromMap);
    }
}
