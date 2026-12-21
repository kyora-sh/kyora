package sh.kyora.sdk;

import java.util.List;
import java.util.Optional;

/** One page of a listing. nextCursor is there while more rows follow; pass it as the cursor. */
public record ListPage<T>(List<T> items, Optional<String> nextCursor) {
    static <T> ListPage<T> of(List<T> items, Optional<String> next) {
        return new ListPage<>(items, next.filter(cursor -> !cursor.isEmpty()));
    }
}
