import { finalizeEvent, generateSecretKey } from "nostr-tools";
import { describe, expect, it } from "vitest";

import { PublishFailedError } from "../contracts";
import { SimplePoolRuntime } from "./pool";

describe("SimplePoolRuntime.publish", () => {
  it("rejects when no relay can be reached", async () => {
    const runtime = new SimplePoolRuntime();
    const event = finalizeEvent(
      { kind: 1, created_at: 1, tags: [], content: "" },
      generateSecretKey(),
    );
    await expect(runtime.publish(["ws://127.0.0.1:1"], event, 2000)).rejects.toThrow(
      PublishFailedError,
    );
    runtime.dispose();
  });
});
