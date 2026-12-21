package sh.kyora.sdk;

import java.util.Map;

/** Options of a listing. When iterating, the timeout bounds each page and the deadline all of them. */
public final class ListOptions extends WaitOptions {
    static final ListOptions DEFAULT = builder().build();

    final Map<String, String> labels;
    final Integer limit;
    final String cursor;

    private ListOptions(Builder builder) {
        super(builder);
        labels = builder.labels;
        limit = builder.limit;
        cursor = builder.cursor;
    }

    public static Builder builder() {
        return new Builder();
    }

    public static final class Builder extends WaitOptions.Builder<Builder> {
        private Map<String, String> labels;
        private Integer limit;
        private String cursor;

        private Builder() {}

        /** every pair must match */
        public Builder labels(Map<String, String> value) {
            labels = Checks.copy(value);
            return this;
        }

        /** the most rows a page holds, 1 to 1000 */
        public Builder limit(int value) {
            limit = value;
            return this;
        }

        /** the nextCursor of the previous page */
        public Builder cursor(String value) {
            cursor = value;
            return this;
        }

        public ListOptions build() {
            return new ListOptions(this);
        }
    }
}
