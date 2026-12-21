package sh.kyora.sdk;

/** Options of an upload into a sandbox. */
public final class UploadOptions extends RequestOptions {
    static final UploadOptions DEFAULT = builder().build();

    final String dest;
    final String contentType;

    private UploadOptions(Builder builder) {
        super(builder);
        dest = builder.dest;
        contentType = builder.contentType;
    }

    public static Builder builder() {
        return new Builder();
    }

    public static final class Builder extends RequestOptions.Builder<Builder> {
        private String dest;
        private String contentType;

        private Builder() {}

        /** where the archive unpacks, under /work (default /work) */
        public Builder dest(String value) {
            dest = value;
            return this;
        }

        /** of the archive: application/x-tar (the default) or application/zstd */
        public Builder contentType(String value) {
            contentType = value;
            return this;
        }

        public UploadOptions build() {
            return new UploadOptions(this);
        }
    }
}
