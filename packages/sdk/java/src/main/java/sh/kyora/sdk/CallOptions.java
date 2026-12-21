package sh.kyora.sdk;

/** Options every call takes. */
public final class CallOptions extends RequestOptions {
    static final CallOptions DEFAULT = builder().build();

    private CallOptions(Builder builder) {
        super(builder);
    }

    public static Builder builder() {
        return new Builder();
    }

    public static final class Builder extends RequestOptions.Builder<Builder> {
        private Builder() {}

        public CallOptions build() {
            return new CallOptions(this);
        }
    }
}
