package sh.kyora.sdk;

/** What a custom domain serves: one of your public URL names or one of your public pages. */
public record DomainTarget(String label, String page) {
    public DomainTarget {
        if ((label == null) == (page == null)) throw new IllegalArgumentException("a domain serves exactly one of label and page");
    }

    public static DomainTarget label(String label) {
        return new DomainTarget(label, null);
    }

    public static DomainTarget page(String page) {
        return new DomainTarget(null, page);
    }
}
