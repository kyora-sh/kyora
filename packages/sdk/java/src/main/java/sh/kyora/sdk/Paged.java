package sh.kyora.sdk;

import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.NoSuchElementException;
import java.util.Set;
import java.util.function.Function;
import java.util.stream.Stream;
import java.util.stream.StreamSupport;

/** Every row of a listing, fetched page by page while it is read. Each iterator starts over. */
public final class Paged<T> implements Iterable<T> {
    private final Operation operation;
    private final String start;
    private final Bound deadline;
    private final Function<String, ListPage<T>> fetch;

    Paged(Operation operation, String start, Bound deadline, Function<String, ListPage<T>> fetch) {
        this.operation = operation;
        this.start = start;
        this.deadline = deadline;
        this.fetch = fetch;
    }

    @Override
    public Iterator<T> iterator() {
        return new Iterator<>() {
            private final Set<String> seen = new HashSet<>();
            private Iterator<T> rows = List.<T>of().iterator();
            private String cursor = start;
            private boolean more = true;

            @Override
            public boolean hasNext() {
                while (!rows.hasNext() && more) {
                    // a cursor that comes back would loop, or pass a part off as the whole
                    if (cursor != null && !seen.add(cursor)) throw KyoraException.of(operation, "bad_response", 0, "the server answered the same next_cursor twice");
                    ListPage<T> page = fetch.apply(cursor);
                    rows = page.items().iterator();
                    more = page.nextCursor().isPresent();
                    cursor = page.nextCursor().orElse(null);
                }
                if (!rows.hasNext()) return false;
                if (deadline.expired()) throw KyoraException.timeout(operation.id());
                return true;
            }

            @Override
            public T next() {
                if (!hasNext()) throw new NoSuchElementException();
                return rows.next();
            }
        };
    }

    public Stream<T> stream() {
        return StreamSupport.stream(spliterator(), false);
    }
}
