import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { silentLogger } from "./log.ts";
import { createNtfyNotifier } from "./notify.ts";

describe("ntfy notifier", () => {
  it("resolves without pushing when the topic file can't be read", async () => {
    // A folder where the topic file should be: reading it throws EISDIR.
    const topicFile = join(mkdtempSync(join(tmpdir(), "connectors-notify-")), "ntfy-topic");
    mkdirSync(topicFile);
    let fetched = false;
    const notify = createNtfyNotifier({
      topicFile,
      fetch: (async () => {
        fetched = true;
        return new Response(null);
      }) as typeof fetch,
      log: silentLogger,
    });
    await notify({ title: "Sam wants to run gmail__send_message", clickUrl: "https://example.com/approvals/ap_x" });
    assert.equal(fetched, false);
  });
});
