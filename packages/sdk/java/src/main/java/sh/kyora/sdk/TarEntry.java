package sh.kyora.sdk;

import java.nio.charset.StandardCharsets;

/** An entry of a downloaded archive. */
public final class TarEntry {
    public enum Type { FILE, DIR, SYMLINK, HARDLINK, OTHER }

    private final String name;
    private final Type type;
    private final int mode;
    private final long size;
    private final long mtime;
    private final String linkname;
    final byte[] bytes;

    TarEntry(String name, Type type, int mode, long size, long mtime, String linkname, byte[] bytes) {
        this.name = name;
        this.type = type;
        this.mode = mode;
        this.size = size;
        this.mtime = mtime;
        this.linkname = linkname;
        this.bytes = bytes;
    }

    /** as the archive has it */
    public String name() {
        return name;
    }

    public Type type() {
        return type;
    }

    public int mode() {
        return mode;
    }

    public long size() {
        return size;
    }

    /** in seconds since 1970 */
    public long mtime() {
        return mtime;
    }

    /** what a link points at, else empty */
    public String linkname() {
        return linkname;
    }

    /** a copy of a regular file's bytes, else empty */
    public byte[] data() {
        return bytes.clone();
    }

    public String text() {
        return new String(bytes, StandardCharsets.UTF_8);
    }

    @Override
    public String toString() {
        return "TarEntry{name=" + name + ", type=" + type + ", size=" + size + "}";
    }
}
