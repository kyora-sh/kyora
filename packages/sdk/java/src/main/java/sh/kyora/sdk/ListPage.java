package sh.kyora.sdk;

import java.util.List;
import java.util.Optional;

/** One page of a listing. */
public final class ListPage<T> {
    private final List<T> items;
    private final Optional<String> nextCursor;

    private ListPage(List<T> items, Optional<String> nextCursor) {
        this.items = items;
        this.nextCursor = nextCursor;
    }

    static <T> ListPage<T> of(List<T> items, Optional<String> next) {
        return new ListPage<>(items, next.filter(cursor -> !cursor.isEmpty()));
    }

    public List<T> items() {
        return items;
    }

    /** there while more rows follow; pass it as the cursor */
    public Optional<String> nextCursor() {
        return nextCursor;
    }

    @Override
    public String toString() {
        return "ListPage{items=" + items + ", nextCursor=" + nextCursor.orElse("none") + "}";
    }
}
