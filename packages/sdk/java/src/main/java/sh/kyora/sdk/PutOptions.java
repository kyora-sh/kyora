package sh.kyora.sdk;

/** Options of storing an object. */
public final class PutOptions extends RequestOptions {
    static final PutOptions DEFAULT = builder().build();

    final String contentType;

    private PutOptions(Builder builder) {
        super(builder);
        contentType = builder.contentType;
    }

    public static Builder builder() {
        return new Builder();
    }

    public static final class Builder extends RequestOptions.Builder<Builder> {
        private String contentType;

        private Builder() {}

        /** stored with the object and answered on reads */
        public Builder contentType(String value) {
            contentType = value;
            return this;
        }

        public PutOptions build() {
            return new PutOptions(this);
        }
    }
}
