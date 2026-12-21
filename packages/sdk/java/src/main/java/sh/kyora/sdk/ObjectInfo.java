package sh.kyora.sdk;

import java.util.Optional;

/** An object's headers. */
public record ObjectInfo(long size, Optional<String> etag, Optional<String> contentType, Optional<String> lastModified) {}
