package sh.kyora.sdk;

import java.io.IOException;
import java.io.InputStream;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import sh.kyora.sdk.model.CompleteUploadRequest;
import sh.kyora.sdk.model.CreateUploadRequest;
import sh.kyora.sdk.model.CreateUploadResponse;
import sh.kyora.sdk.model.PushFilesResponse;
import sh.kyora.sdk.model.UploadPartResponse;

/** Files in and out of sandboxes. */
public final class Files {
    static final Duration ABORT_TIMEOUT = Duration.ofSeconds(5);

    private final Transport transport;

    Files(Transport transport) {
        this.transport = transport;
    }

    public PushFilesResponse upload(String sandbox, List<FileInput> files) {
        return upload(sandbox, files, UploadOptions.DEFAULT);
    }

    /** Writes files into the sandbox, unpacked at dest. */
    public PushFilesResponse upload(String sandbox, List<FileInput> files, UploadOptions options) {
        return uploadTar(sandbox, Tar.pack(files), options);
    }

    public PushFilesResponse upload(String sandbox, Map<String, byte[]> files) {
        return upload(sandbox, files, UploadOptions.DEFAULT);
    }

    /** Writes files into the sandbox, by path. */
    public PushFilesResponse upload(String sandbox, Map<String, byte[]> files, UploadOptions options) {
        List<FileInput> list = new ArrayList<>();
        files.forEach((path, data) -> list.add(FileInput.of(path, data)));
        return upload(sandbox, list, options);
    }

    public PushFilesResponse uploadTar(String sandbox, byte[] archive) {
        return uploadTar(sandbox, archive, UploadOptions.DEFAULT);
    }

    /** Unpacks a tar, or with the content type application/zstd a tar.zst, at dest. Above 64 MiB it goes up in parts. */
    public PushFilesResponse uploadTar(String sandbox, byte[] archive, UploadOptions options) {
        return uploadTar(sandbox, Upload.of("uploadTar", Bound.of(options, null), archive), options);
    }

    /**
     * The same from a stream, read part by part. The options' bounds cover the whole upload. The
     * stream is left open, except that a timeout, deadline or interrupt in the middle of a read closes it.
     * All clients share four upload readers. Waiting for a reader counts toward the timeout.
     */
    public PushFilesResponse uploadTar(String sandbox, InputStream archive, UploadOptions options) {
        return uploadTar(sandbox, Upload.of("uploadTar", Bound.of(options, null), archive), options);
    }

    private PushFilesResponse uploadTar(String sandbox, Upload source, UploadOptions options) {
        Transport.Call call = Transport.Call.of(options).within(Defaults.TRANSFER_TIMEOUT, Bound.of(options, null));
        String contentType = options.contentType != null ? options.contentType : "application/x-tar";
        Transport.Slice whole = source.whole();
        if (whole != null) {
            return transport.json(Operation.PUSH_FILES, Transport.Parts.path("id", sandbox).query("dest", options.dest).with(whole).contentType(contentType), call, PushFilesResponse::fromMap);
        }
        CreateUploadRequest.Builder request = CreateUploadRequest.builder().contentType(contentType);
        if (options.dest != null && !options.dest.isEmpty()) request.dest(options.dest);
        record Opened(String id, int partSize) {}
        String[] upload = new String[1];
        try {
            Opened opened = transport.json(Operation.CREATE_UPLOAD, Transport.Parts.path("id", sandbox).with(request.build()), call, fields -> {
                CreateUploadResponse answer = CreateUploadResponse.fromMap(fields);
                if (answer.uploadId().isBlank()) throw new KyoraException("bad_response", 0, "missing upload id");
                upload[0] = answer.uploadId();
                return new Opened(answer.uploadId(), Upload.partSize(Operation.CREATE_UPLOAD, Math.min(answer.partSize(), answer.maxPartBytes())));
            });
            List<CompleteUploadRequest.PartsItem> parts = new ArrayList<>();
            for (int n = 1; ; n++) {
                Transport.Slice part = source.next(opened.partSize());
                if (part.length() == 0) break;
                long expected = n;
                String etag = transport.json(Operation.UPLOAD_PART, Transport.Parts.path("id", sandbox).and("upload", opened.id()).and("n", n).with(part), call, fields -> {
                    UploadPartResponse answer = UploadPartResponse.fromMap(fields);
                    return receipt(expected, answer.n(), answer.etag());
                });
                parts.add(CompleteUploadRequest.PartsItem.builder().n(n).etag(etag).build());
            }
            CompleteUploadRequest complete = CompleteUploadRequest.builder().parts(parts).build();
            return transport.json(Operation.COMPLETE_UPLOAD, Transport.Parts.path("id", sandbox).and("upload", opened.id()).with(complete), call, PushFilesResponse::fromMap);
        } catch (RuntimeException | Error error) {
            if (upload[0] != null) {
                Transport.Call cleanUp = new Transport.Call(ABORT_TIMEOUT, Bound.NONE, options.headers, RetryOptions.NONE);
                Background.cleanUp(() -> transport.json(Operation.ABORT_UPLOAD, Transport.Parts.path("id", sandbox).and("upload", upload[0]), cleanUp));
            }
            throw error;
        }
    }

    /** the etag of a part's receipt, which has to name the part that was sent */
    static String receipt(long expected, long number, String etag) {
        if (number != expected || etag.isBlank()) throw new KyoraException("bad_response", 0, "invalid part receipt");
        return etag;
    }

    public InputStream downloadTar(String sandbox, List<String> paths) {
        return downloadTar(sandbox, paths, CallOptions.DEFAULT);
    }

    /** The tar of the paths as it arrives. Close it. */
    public InputStream downloadTar(String sandbox, List<String> paths, CallOptions options) {
        return transport.stream(Operation.PULL_FILES, Transport.Parts.path("id", sandbox).query("path", paths), Transport.Call.of(options));
    }

    public List<TarEntry> download(String sandbox, List<String> paths) {
        return download(sandbox, paths, CallOptions.DEFAULT);
    }

    /** The entries of the paths, read whole into memory; for large trees use downloadTar. */
    public List<TarEntry> download(String sandbox, List<String> paths, CallOptions options) {
        return transport.request(Operation.PULL_FILES, Transport.Parts.path("id", sandbox).query("path", paths), Transport.Call.of(options), (answer, attempt) -> {
            byte[] archive = answer.bytes();
            try {
                return Tar.unpack(archive);
            } catch (IOException broken) {
                // fetched again: a cut off archive looks like this
                throw new KyoraException.Details("bad_response", answer.status(), Operation.PULL_FILES.id() + ": " + broken.getMessage()).operation(Operation.PULL_FILES.id()).retryable(true).build();
            }
        });
    }

    public byte[] read(String sandbox, String path) {
        return read(sandbox, path, CallOptions.DEFAULT);
    }

    /** One file's bytes. */
    public byte[] read(String sandbox, String path, CallOptions options) {
        for (TarEntry entry : download(sandbox, List.of(path), options)) if (entry.type() == TarEntry.Type.FILE) return entry.bytes;
        throw KyoraException.of(Operation.PULL_FILES, "not_found", 404, path + " is not a file");
    }
}
