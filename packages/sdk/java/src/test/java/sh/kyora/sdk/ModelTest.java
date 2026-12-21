package sh.kyora.sdk;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import org.junit.jupiter.api.Test;
import sh.kyora.sdk.model.CreateImageRequest;
import sh.kyora.sdk.model.CreateSandboxRequest;
import sh.kyora.sdk.model.CreateSecretRequest;
import sh.kyora.sdk.model.CreateTokenResponse;
import sh.kyora.sdk.model.ExecRequest;
import sh.kyora.sdk.model.Sandbox;
import sh.kyora.sdk.model.SandboxStatus;
import sh.kyora.sdk.model.UpdateSecretGrantRequest;

class ModelTest {
    @Test
    void writesTheImageChunkSizeAsAnInteger() {
        CreateImageRequest image = CreateImageRequest.builder().name("a").sha256("0".repeat(64))
                .bytes(4194304).chunkSize(4194304).chunks(List.of()).build();
        assertEquals("4194304", new String(Json.write(image.toMap().get("chunkSize"))));
        assertEquals("4194304", new String(Json.write(image.chunkSize())));
    }

    @Test
    void keepsWhatItDoesNotKnow() {
        Sandbox sandbox = Sandbox.fromMap(Map.of("id", "sb_a", "status", "dreaming", "future", List.of(1)));
        assertEquals("dreaming", sandbox.status().value());
        assertEquals(SandboxStatus.of("dreaming"), sandbox.status());
        assertEquals(List.of(1L), sandbox.toMap().get("future"));
    }

    @Test
    void tellsNullFromAbsent() {
        UpdateSecretGrantRequest change = UpdateSecretGrantRequest.builder().expiresAt(null).build();
        assertTrue(change.has("expiresAt"));
        assertFalse(change.has("enabled"));
        assertEquals(Collections.singletonMap("expiresAt", null), change.toMap());
        assertEquals("{\"expiresAt\":null}", new String(Json.write(change)));
        assertThrows(NullPointerException.class, () -> CreateSandboxRequest.builder().name(null));
    }

    @Test
    void readsNestedModels() {
        CreateSandboxRequest spec = CreateSandboxRequest.builder().display(CreateSandboxRequest.Display.builder().width(800).height(600).build()).cpuLimit(1).build();
        assertEquals(800, spec.display().orElseThrow().width());
        assertEquals(Optional.of(1.0), spec.cpuLimit());
        assertEquals(spec, CreateSandboxRequest.fromMap(spec.toMap()));
    }

    @Test
    void reportsBrokenAndIncompleteModels() {
        assertThrows(IllegalStateException.class, () -> ExecRequest.builder().build());
        KyoraException missing = assertThrows(KyoraException.class, () -> Sandbox.fromMap(Map.of()).id());
        assertEquals("Sandbox.id is missing", missing.getMessage());
        assertEquals("bad_response", assertThrows(KyoraException.class, () -> Sandbox.fromMap(Map.of("id", 4)).id()).code());
    }

    @Test
    void cannotBeChanged() {
        Sandbox sandbox = Sandbox.fromMap(Map.of("labels", Map.of("a", "b")));
        assertThrows(UnsupportedOperationException.class, () -> sandbox.toMap().put("id", "x"));
        assertThrows(UnsupportedOperationException.class, () -> sandbox.labels().put("c", "d"));
    }

    @Test
    void sharesNoBytesWithTheCaller() {
        byte[] data = {1};
        FileInput file = FileInput.of("a", data);
        CallInput input = CallInput.builder().body(data).build();
        data[0] = 2;
        file.data()[0] = 3;
        assertEquals(1, file.data()[0]);
        assertEquals(1, ((byte[]) input.body)[0]);

        ExecCollector collector = new ExecCollector(10, null, null, ByteOffsets.START);
        ExecOutput output = new ExecOutput(ExecOutput.Stream.STDOUT, new byte[] {'a'});
        collector.add(output);
        output.data()[0] = 'b';
        ExecResult result = collector.result(Map.of("code", 0L));
        result.stdout()[0] = 'b';
        assertEquals("a", output.text());
        assertEquals("a", result.stdoutText());
    }

    @Test
    void aRawCallKeepsItsOwnValues() {
        List<String> labels = new ArrayList<>(List.of("a"));
        Map<String, Object> body = new HashMap<>(Map.of("labels", labels));
        CallInput input = CallInput.builder().query("label", labels).body(body).build();
        labels.add("b");
        body.clear();
        assertEquals(List.of("a"), input.query.get("label"));
        assertEquals(Map.of("labels", List.of("a")), input.body);
    }

    @Test
    void keepsSecretsOutOfToString() {
        assertFalse(CreateSecretRequest.builder().name("n").value("hunter2").hosts("example.com").build().toString().contains("hunter2"));
        assertFalse(CreateTokenResponse.fromMap(Map.of("token", "hunter2")).toString().contains("hunter2"));
        assertFalse(ExecRequest.builder().cmd("env").env(Map.of("KEY", "hunter2")).build().toString().contains("hunter2"));
    }
}
