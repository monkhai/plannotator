import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { removeStubbedHtml, stubHookDistHtml } from "../../../tests/helpers/hook-dist-stub";
import { NO_BROWSER } from "../../../tests/helpers/no-browser";

const thread = "019abcde-1234-7000-8000-010203040506";
const entry = resolve(import.meta.dir, "index.ts");
let stubs: string[];
beforeAll(() => { stubs = stubHookDistHtml(); });
afterAll(() => { removeStubbedHtml(stubs); });

async function fixture(source = "vscode") {
  const dir = mkdtempSync(join(tmpdir(), "review-to-codex-"));
  const sessions = join(dir, "sessions", "2026", "12", "08");
  mkdirSync(sessions, { recursive: true });
  writeFileSync(join(sessions, `rollout-example-${thread}.jsonl`), JSON.stringify({
    type: "session_meta", payload: { id: thread, source, originator: "Codex Desktop" },
  }) + "\n");
  const queued = join(dir, "queued");
  const fail = join(dir, "fail");
  writeFileSync(join(dir, "codex"), [
    "#!/bin/sh",
    'if [ "$1" = "--version" ]; then echo "codex-cli 0.174.0"; exit 0; fi',
    '[ ! -f "$CODEX_QUEUE_FAIL" ] || exit 1',
    'printf "%s\\n" "$@" >> "$CODEX_QUEUE_OUTPUT"',
  ].join("\n") + "\n", { mode: 0o700 });
  const patch = join(dir, "example.patch");
  writeFileSync(patch, "diff --git a/example.js b/example.js\n--- a/example.js\n+++ b/example.js\n@@ -1 +1 @@\n-const x = 1;\n+const x = 2;\n");
  const launch = Bun.spawn([process.execPath, "run", entry, "review", "--send-to-codex", "--patch-file", patch], {
    cwd: dir,
    env: {
      ...process.env,
      PATH: dir + delimiter + process.env.PATH,
      CODEX_THREAD_ID: thread,
      CODEX_HOME: dir,
      CODEX_QUEUE_OUTPUT: queued,
      CODEX_QUEUE_FAIL: fail,
      PLANNOTATOR_DATA_DIR: join(dir, "data"),
      PLANNOTATOR_PORT: "0",
      PLANNOTATOR_REMOTE: "0",
      PLANNOTATOR_BROWSER: NO_BROWSER,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    launch.exited,
    new Response(launch.stdout).text(),
    new Response(launch.stderr).text(),
  ]);
  const url = stdout.match(/Plannotator session ready: (\S+)/)?.[1];
  const post = (path: string, body: unknown = {}) => fetch(new URL(path, url), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return {
    code, stdout, stderr, queued, fail, post,
    async cleanup() {
      if (url) await post("/api/exit").catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("the launcher exits before feedback and queues it once in the originating Codex thread", async () => {
  const review = await fixture();
  try {
    if (review.code !== 0) throw new Error(review.stderr);
    const feedback = { feedback: "example.js line 1: Why does x change?", annotations: [] };
    writeFileSync(review.fail, "");
    expect((await review.post("/api/feedback", feedback)).status).toBe(503);
    expect(existsSync(review.queued)).toBe(false);
    rmSync(review.fail);
    const outcomes = await Promise.all([review.post("/api/feedback", feedback), review.post("/api/feedback", feedback)]);
    expect(outcomes.map((result) => result.status).sort()).toEqual([200, 409]);
    const queue = readFileSync(review.queued, "utf8");
    expect(queue).toStartWith(`queue\n--thread=${thread}\n--message=`);
    expect(queue).toContain(feedback.feedback);
    expect(queue.match(/--message=/g)).toHaveLength(1);
  } finally {
    await review.cleanup();
  }
}, 25_000);

test("closing the review queues nothing", async () => {
  const review = await fixture();
  try {
    if (review.code !== 0) throw new Error(review.stderr);
    expect((await review.post("/api/exit")).status).toBe(200);
    expect(existsSync(review.queued)).toBe(false);
  } finally {
    await review.cleanup();
  }
}, 25_000);

test("one-shot Codex sessions cannot start a queued review", async () => {
  const review = await fixture("exec");
  try {
    expect(review.code).toBe(1);
    expect(review.stderr).toContain("interactive Codex session");
    expect(existsSync(review.queued)).toBe(false);
  } finally {
    await review.cleanup();
  }
}, 25_000);
