import { spawn } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexCliQueues, isCodexThreadId, parseCodexCliVersion } from "@plannotator/core/inbox-types";
import { codexHome, createAgentEnvironment } from "@plannotator/server/inbox-agents";
import { codexCliCandidates, codexRolloutSays } from "@plannotator/server/inbox-codex-wake";
import { reviewLiveDecisionWords } from "@plannotator/shared/review-live";

export const CODEX_REVIEW_FLAG = "--send-to-codex";
export const CODEX_REVIEW_WORKER = "PLANNOTATOR_CODEX_REVIEW_WORKER";

export async function codexReviewDelivery(environment = createAgentEnvironment()) {
  const thread = environment.env.CODEX_THREAD_ID;
  if (!isCodexThreadId(thread) || environment.env.T3CODE_THREAD_ID) return null;
  const rollout = await codexRolloutSays(codexHome(environment), thread);
  if (!rollout?.keepsRunning || rollout.t3) return null;

  for (const cli of codexCliCandidates(environment)) {
    const version = await environment.run([cli, "--version"], { timeoutMs: 5_000 });
    if (version.exitCode !== 0 || !codexCliQueues(parseCodexCliVersion(version.stdout))) continue;

    let uncertain = false;
    return async (result: { approved: boolean; feedback: string }, target: string): Promise<string | null> => {
      const words = reviewLiveDecisionWords(result);
      if (!words) return null;
      if (uncertain) return "Codex may already have received this review. Check the originating conversation before sending it again.";
      const message = `Plannotator review feedback for ${target}:\n\n${words}`;
      // Use an argv value so review text cannot become options or shell input.
      const queued = await environment.run([cli, "queue", `--thread=${thread}`, `--message=${message}`], { timeoutMs: 8_000 });
      if (queued.exitCode === 0) return null;
      uncertain = queued.timedOut;
      return uncertain
        ? "Codex did not confirm receipt. Check the originating conversation before sending it again."
        : "Codex could not queue this feedback. Your annotations are still in the review.";
    };
  }
  return null;
}

export async function startCodexReview(command: string[], args: string[]): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "plannotator-codex-review-"));
  const ready = join(dir, "ready.jsonl");
  const logPath = join(dir, "startup.log");
  const log = openSync(logPath, "w", 0o600);
  try {
    const child = spawn(command[0]!, [...command.slice(1), ...args], {
      detached: true,
      stdio: ["ignore", "ignore", log],
      windowsHide: true,
      env: { ...process.env, [CODEX_REVIEW_WORKER]: "1", PLANNOTATOR_READY_FILE: ready },
    });
    child.unref();
    let failure: Error | undefined;
    child.once("error", (error) => { failure = error; });
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      try {
        // Ready-file publication precedes browser launch.
        const { url } = JSON.parse(readFileSync(ready, "utf8").split("\n")[0]!) as { url: string };
        return url;
      } catch {
        if (failure) throw failure;
        if (child.exitCode !== null || child.signalCode !== null) {
          throw new Error(readFileSync(logPath, "utf8").trim() || "The review process exited before it was ready.");
        }
        await Bun.sleep(100);
      }
    }
    child.kill();
    throw new Error("The review did not start within 90 seconds.");
  } finally {
    closeSync(log);
    rmSync(dir, { recursive: true, force: true });
  }
}
