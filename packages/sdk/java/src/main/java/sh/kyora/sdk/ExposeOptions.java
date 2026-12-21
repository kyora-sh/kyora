package sh.kyora.sdk;

/** Options of exposing a port. */
public final class ExposeOptions extends RequestOptions {
    static final ExposeOptions DEFAULT = builder().build();

    final String name;
    final Boolean isPublic;
    final Boolean trusted;

    private ExposeOptions(Builder builder) {
        super(builder);
        name = builder.name;
        isPublic = builder.isPublic;
        trusted = builder.trusted;
    }

    public static Builder builder() {
        return new Builder();
    }

    public static final class Builder extends RequestOptions.Builder<Builder> {
        private String name;
        private Boolean isPublic;
        private Boolean trusted;

        private Builder() {}

        /** the name in the URL; kyora picks one otherwise */
        public Builder name(String value) {
            name = value;
            return this;
        }

        /** true: the URL needs no login */
        public Builder isPublic(boolean value) {
            isPublic = value;
            return this;
        }

        /** the API's trusted flag */
        public Builder trusted(boolean value) {
            trusted = value;
            return this;
        }

        public ExposeOptions build() {
            return new ExposeOptions(this);
        }
    }
}
