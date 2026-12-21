package sh.kyora.sdk;

/** Options of an object listing. When iterating, the timeout bounds each page and the deadline all of them. */
public final class ObjectListOptions extends RequestOptions {
    static final ObjectListOptions DEFAULT = builder().build();

    final String prefix;
    final Integer limit;
    final String cursor;

    private ObjectListOptions(Builder builder) {
        super(builder);
        prefix = builder.prefix;
        limit = builder.limit;
        cursor = builder.cursor;
    }

    public static Builder builder() {
        return new Builder();
    }

    public static final class Builder extends RequestOptions.Builder<Builder> {
        private String prefix;
        private Integer limit;
        private String cursor;

        private Builder() {}

        /** only keys that start with it */
        public Builder prefix(String value) {
            prefix = value;
            return this;
        }

        /** the most objects a page holds */
        public Builder limit(int value) {
            limit = value;
            return this;
        }

        /** the nextCursor of the previous page */
        public Builder cursor(String value) {
            cursor = value;
            return this;
        }

        public ObjectListOptions build() {
            return new ObjectListOptions(this);
        }
    }
}
