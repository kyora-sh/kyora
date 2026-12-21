package sh.kyora.sdk;

import java.util.List;
import java.util.Optional;
import sh.kyora.sdk.model.ObjectList;

/** One page of a bucket's objects, and the prefixes kyora answered with them. */
public record ObjectPage(List<ObjectList.ObjectsItem> items, Optional<String> nextCursor, List<String> prefixes) {}
