package sh.kyora.sdk;

import java.io.InputStream;
import java.net.http.HttpHeaders;

/** The answer of a raw call: decoded JSON for operations that answer JSON or nothing, else a body to read and close. */
public final class RawResponse implements AutoCloseable {
    private final int status;
    private final HttpHeaders headers;
    private final Object json;
    private final InputStream body;

    RawResponse(int status, HttpHeaders headers, Object json, InputStream body) {
        this.status = status;
        this.headers = headers;
        this.json = json;
        this.body = body;
    }

    public int status() {
        return status;
    }

    public HttpHeaders headers() {
        return headers;
    }

    /** strings, longs, doubles, booleans, lists and maps; null when there is none */
    public Object json() {
        return json;
    }

    /** the bytes of a HEAD, binary or NDJSON operation; empty for others */
    public InputStream body() {
        return body;
    }

    @Override
    public void close() {
        if (body instanceof BodyStream open) open.close();
    }
}
