package sh.kyora.sdk;

/** Options of the token calls. */
public final class ScopeOptions extends RequestOptions {
    static final ScopeOptions DEFAULT = builder().build();

    final String org;

    private ScopeOptions(Builder builder) {
        super(builder);
        org = builder.org;
    }

    public static Builder builder() {
        return new Builder();
    }

    public static final class Builder extends RequestOptions.Builder<Builder> {
        private String org;

        private Builder() {}

        /** an organization's tokens instead of your own */
        public Builder org(String value) {
            if (value != null && value.isEmpty()) throw new IllegalArgumentException("org must not be empty");
            org = value;
            return this;
        }

        public ScopeOptions build() {
            return new ScopeOptions(this);
        }
    }
}
