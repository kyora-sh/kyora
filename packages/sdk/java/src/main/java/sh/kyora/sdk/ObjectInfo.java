package sh.kyora.sdk;

import java.util.Optional;

/** An object's headers. */
public final class ObjectInfo {
    private final long size;
    private final Optional<String> etag;
    private final Optional<String> contentType;
    private final Optional<String> lastModified;

    ObjectInfo(long size, Optional<String> etag, Optional<String> contentType, Optional<String> lastModified) {
        this.size = size;
        this.etag = etag;
        this.contentType = contentType;
        this.lastModified = lastModified;
    }

    public long size() {
        return size;
    }

    public Optional<String> etag() {
        return etag;
    }

    public Optional<String> contentType() {
        return contentType;
    }

    public Optional<String> lastModified() {
        return lastModified;
    }

    @Override
    public String toString() {
        return "ObjectInfo{size=" + size + ", etag=" + etag.orElse("none") + ", contentType=" + contentType.orElse("none") + ", lastModified=" + lastModified.orElse("none") + "}";
    }
}
