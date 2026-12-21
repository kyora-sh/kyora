package sh.kyora.sdk;

import java.util.List;
import java.util.Optional;
import sh.kyora.sdk.model.ObjectList;

/** One page of a bucket's objects, and the prefixes kyora answered with them. */
public final class ObjectPage {
    private final ListPage<ObjectList.ObjectsItem> page;
    private final List<String> prefixes;

    ObjectPage(ListPage<ObjectList.ObjectsItem> page, List<String> prefixes) {
        this.page = page;
        this.prefixes = prefixes;
    }

    public List<ObjectList.ObjectsItem> items() {
        return page.items();
    }

    /** there while more objects follow; pass it as the cursor */
    public Optional<String> nextCursor() {
        return page.nextCursor();
    }

    public List<String> prefixes() {
        return prefixes;
    }

    ListPage<ObjectList.ObjectsItem> page() {
        return page;
    }

    @Override
    public String toString() {
        return "ObjectPage{page=" + page + ", prefixes=" + prefixes + "}";
    }
}
