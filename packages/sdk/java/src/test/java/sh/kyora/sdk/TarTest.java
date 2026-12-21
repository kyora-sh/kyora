package sh.kyora.sdk;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

import java.io.IOException;
import java.util.Arrays;
import java.util.List;
import org.junit.jupiter.api.Test;

class TarTest {
    @Test
    void roundTrips() throws IOException {
        String deep = "d/".repeat(80) + "file.txt";
        List<TarEntry> entries = Tar.unpack(Tar.pack(List.of(FileInput.of("a/b.sh", "hi").withMode(0755), FileInput.of("a/\u00fcber.txt", new byte[513]), FileInput.of(deep, "deep"))));
        TarEntry script = entries.get(1);
        assertEquals("a/", entries.get(0).name());
        assertEquals(TarEntry.Type.DIR, entries.get(0).type());
        assertEquals("a/b.sh", script.name());
        assertEquals(0755, script.mode());
        assertEquals("hi", script.text());
        assertEquals("a/\u00fcber.txt", entries.get(2).name());
        assertArrayEquals(new byte[513], entries.get(2).data());
        assertEquals(deep, entries.get(entries.size() - 1).name());
        assertEquals(0644, entries.get(entries.size() - 1).mode());
    }

    @Test
    void cleansPaths() {
        assertEquals("a/b", Tar.relative("/./a//b/"));
        assertEquals("a/b", Tar.relative("a\\b"));
        assertThrows(IllegalArgumentException.class, () -> Tar.relative("a/../../b"));
        assertThrows(IllegalArgumentException.class, () -> Tar.relative("./"));
    }

    @Test
    void refusesBrokenArchives() {
        byte[] archive = Tar.pack(List.of(FileInput.of("a", "hi")));
        assertThrows(IOException.class, () -> Tar.unpack(new byte[0]));
        for (int length : new int[] {100, 512, 700, 1024}) assertThrows(IOException.class, () -> Tar.unpack(Arrays.copyOf(archive, length)));
        byte[] corrupt = archive.clone();
        corrupt[0] ^= 1;
        assertThrows(IOException.class, () -> Tar.unpack(corrupt));
    }
}
