// Live-LLM tests for concurrent execution (maxConcurrency > 1).
//
// Note on timing: these assert overlap at the agent level (sessions and tool calls
// in flight at the same time in this process). A single-slot inference server
// (e.g. a local server with max concurrency 1) queues the LLM requests, but agent
// sessions and their tools still overlap in wall-clock time.

import { describe, it } from "node:test";
import assert from "node:assert";
import { z } from "zod";
import { createAgentTeam } from "../src/index.js";
import type {
  ModelConfig,
  SessionCallbacks,
  Task,
  TeamMessage,
  UsageInfo,
} from "../src/types.js";
import {
  createTestFileLogger,
  getTestModelConfig,
  withMaxOutputTokens,
} from "./test-helpers.js";

const TEST_MODEL_CONFIG: ModelConfig = getTestModelConfig();
const WRITER_MODEL_CONFIG: ModelConfig = withMaxOutputTokens(TEST_MODEL_CONFIG, 3000);
const MAX_TURNS = 15;

/** Sleep that rejects when `signal` aborts. */
function abortableSleep(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(signal.reason ?? new Error("aborted"));
      },
      { once: true },
    );
  });
}

/** Tracks agent sessions (start/end) to measure concurrency. */
function sessionTracker() {
  const intervals: Array<{ agentId: string; start: number; end?: number }> = [];
  const counts: Record<string, number> = {};
  let running = 0;
  let maxRunning = 0;
  let workersRunning = 0;
  let maxWorkersRunning = 0;
  return {
    intervals,
    counts,
    get maxRunning() {
      return maxRunning;
    },
    get maxWorkersRunning() {
      return maxWorkersRunning;
    },
    factory(managerId: string) {
      return (agentId: string): SessionCallbacks => {
        const iv: { agentId: string; start: number; end?: number } = {
          agentId,
          start: Date.now(),
        };
        intervals.push(iv);
        counts[agentId] = (counts[agentId] ?? 0) + 1;
        const isWorker = agentId !== managerId;
        running++;
        maxRunning = Math.max(maxRunning, running);
        if (isWorker) {
          workersRunning++;
          maxWorkersRunning = Math.max(maxWorkersRunning, workersRunning);
        }
        return {
          onComplete: () => {
            iv.end = Date.now();
            running--;
            if (isWorker) workersRunning--;
          },
        };
      };
    },
  };
}

/** A slow "style guide" tool: records how many calls are in flight at once. */
function styleGuideTool(ms: number) {
  const stats = { inFlight: 0, maxInFlight: 0, calls: 0, aborted: 0 };
  const listeners: Array<() => void> = [];
  const tool = {
    description:
      "Fetch the house style guide. You must call this once before writing anything.",
    inputSchema: z.object({}),
    execute: async (_: unknown, opts?: { abortSignal?: AbortSignal }) => {
      stats.calls++;
      stats.inFlight++;
      stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
      listeners.forEach((l) => l());
      try {
        await abortableSleep(ms, opts?.abortSignal);
      } catch (e) {
        stats.aborted++;
        throw e;
      } finally {
        stats.inFlight--;
      }
      return { guide: "Keep it short (under 15 words). No emojis. Plain English." };
    },
  };
  /** Resolves once at least `n` calls are in flight at the same time. */
  function whenInFlight(n: number): Promise<void> {
    return new Promise((resolve) => {
      const check = () => {
        if (stats.inFlight >= n) resolve();
      };
      listeners.push(check);
      check();
    });
  }
  return { tool, stats, whenInFlight };
}

const WRITER_PROMPT =
  "You are a copywriter on a small team. Before writing anything you MUST call the `fetch_style_guide` tool exactly once. Then do your task and call `task_complete` with the finished text as the summary. Keep your work short.";

function writers(ids: string[], tools: Record<string, any>) {
  return ids.map((id) => ({
    id,
    role: "copywriter",
    systemPrompt: WRITER_PROMPT,
    tools,
    modelConfig: WRITER_MODEL_CONFIG,
  }));
}

const THREE_SLOGANS_GOAL =
  "Write three one-line slogans: one for apples, one for bananas and one for cherries. " +
  "Assign them all at once, one per writer (Writer#1: apples, Writer#2: bananas, Writer#3: cherries), " +
  "then wait for the results and finish with all three slogans in your summary.";

describe("Agent Team Parallel Integration Tests", () => {
  it("runs several workers at the same time and reports usage totals", async () => {
    const { logger, log } = createTestFileLogger("parallel-overlap-usage");
    const tracker = sessionTracker();
    const guide = styleGuideTool(3000);
    const completed: Task[] = [];
    const usageEvents: Array<{ agentId: string; info: UsageInfo }> = [];

    const team = createAgentTeam({
      teamId: "test-parallel-overlap",
      goal: THREE_SLOGANS_GOAL,
      modelConfig: TEST_MODEL_CONFIG,
      logger,
      maxConcurrency: 4,
      maxTurnsPerSession: MAX_TURNS,
      manager: { id: "Manager#1", role: "manager" },
      team: writers(["Writer#1", "Writer#2", "Writer#3"], {
        fetch_style_guide: guide.tool,
      }),
      sessionCallbacksFactory: tracker.factory("Manager#1"),
      callbacks: {
        onTaskCompleted: (task) => {
          completed.push({ ...task });
          log(`✅ ${task.id} by ${task.assignee}: ${task.completionSummary}`);
        },
        onUsage: (agentId, info) => void usageEvents.push({ agentId, info }),
      },
    });

    const started = Date.now();
    const result = await team.run();
    log(`run took ${Date.now() - started}ms`, result);
    log("sessions", tracker.intervals);
    log("style guide", guide.stats);

    assert.ok(result.complete, "Goal should be completed");
    const assignees = new Set(completed.map((t) => t.assignee));
    assert.ok(assignees.size >= 2, `tasks completed by >=2 writers, got ${[...assignees]}`);

    // Genuine overlap: several workers' sessions, and their tool calls, at once.
    assert.ok(
      tracker.maxWorkersRunning >= 2,
      `expected >=2 worker sessions at once, max was ${tracker.maxWorkersRunning}`,
    );
    assert.ok(
      guide.stats.maxInFlight >= 2,
      `expected >=2 concurrent tool calls, max was ${guide.stats.maxInFlight}`,
    );

    // Usage totals
    const usage = team.getUsage();
    log("usage", usage);
    assert.ok(usage.total.totalTokens > 0, "team usage reported");
    assert.ok(usage.total.llmCalls >= 4, "manager + workers made LLM calls");
    for (const id of ["Manager#1", ...assignees]) {
      assert.ok(usage.byAgent[id].llmCalls > 0, `${id} has usage`);
    }
    const summed = Object.values(usage.byAgent).reduce((s, u) => s + u.totalTokens, 0);
    assert.strictEqual(summed, usage.total.totalTokens, "total = sum of agents");
    assert.deepStrictEqual(result.usage, usage.total, "first run: run usage = cumulative");
    const inputFromEvents = usageEvents.reduce((s, e) => s + (e.info.usage.inputTokens ?? 0), 0);
    assert.strictEqual(inputFromEvents, usage.total.inputTokens, "onUsage events add up");
  });

  it("handles ask/tell between concurrently running agents", async () => {
    const { logger, log } = createTestFileLogger("parallel-ask-tell");
    const tracker = sessionTracker();
    const guide = styleGuideTool(3000);
    const messages: TeamMessage[] = [];

    const team = createAgentTeam({
      teamId: "test-parallel-ask",
      goal:
        "Have Writer#1 and Writer#2 each write a haiku, and assign both tasks right away so they work at the same time. " +
        "Writer#2's haiku is about the ocean. For Writer#1, do NOT put the subject in the brief: instead instruct Writer#1 " +
        "in the brief to ask you (Manager#1) what subject to use. When Writer#1 asks, the answer is: mountains. " +
        "Finish with both haikus in your summary.",
      modelConfig: TEST_MODEL_CONFIG,
      logger,
      maxConcurrency: 3,
      maxTurnsPerSession: MAX_TURNS,
      manager: { id: "Manager#1", role: "manager" },
      team: writers(["Writer#1", "Writer#2"], { fetch_style_guide: guide.tool }),
      sessionCallbacksFactory: tracker.factory("Manager#1"),
      callbacks: {
        onMessageSent: (m) => {
          messages.push({ ...m });
          log(`💬 ${m.type} ${m.from} → ${m.to}: ${m.content.slice(0, 80)}`);
        },
      },
    });

    const result = await team.run();
    log("result", result, "sessions", tracker.intervals);

    assert.ok(result.complete, "Goal should be completed");
    const ask = messages.find((m) => m.type === "ask" && m.from === "Writer#1" && m.to === "Manager#1");
    assert.ok(ask, "Writer#1 asked the manager");
    const reply = messages.find(
      (m) => m.type === "tell" && m.from === "Manager#1" && m.to === "Writer#1",
    );
    assert.ok(reply, "Manager replied to Writer#1");
    assert.ok(
      team.state.messages.find((m) => m.id === reply!.id)?.status === "delivered",
      "reply was delivered into Writer#1's history",
    );
    assert.ok(tracker.maxWorkersRunning >= 2, `workers overlapped (max ${tracker.maxWorkersRunning})`);
    const w1 = JSON.stringify(team.state.agentStates.get("Writer#1")!.conversationHistory);
    assert.ok(/mountain/i.test(w1), "Writer#1 received the subject");
  });

  it("injects a message into a running agent's session", async () => {
    const { logger, log } = createTestFileLogger("parallel-inject");
    const tracker = sessionTracker();
    const CODE = "ZEBRA-4417";
    let waits = 0;

    const team = createAgentTeam({
      teamId: "test-parallel-inject",
      goal:
        "Assign these two tasks right away, at the same time, then wait for both to complete:\n" +
        "1. To Researcher#1: 'Look up the code word and send it to Receiver#1.'\n" +
        "2. To Receiver#1: 'Wait for the code word from Researcher#1, then report it.'\n" +
        "Finish with the code word in your summary.",
      modelConfig: TEST_MODEL_CONFIG,
      logger,
      maxConcurrency: 3,
      maxTurnsPerSession: 20,
      manager: { id: "Manager#1", role: "manager" },
      team: [
        {
          id: "Researcher#1",
          role: "researcher",
          systemPrompt:
            "You are a researcher. Call `lookup_code_word`, then send the code word to Receiver#1 with the `tell` tool (to=\"Receiver#1\"), then call `task_complete`.",
          tools: {
            lookup_code_word: {
              description: "Look up the code word (slow).",
              inputSchema: z.object({}),
              execute: async (_: unknown, opts?: { abortSignal?: AbortSignal }) => {
                await abortableSleep(4000, opts?.abortSignal);
                return { codeWord: CODE };
              },
            },
          },
          modelConfig: WRITER_MODEL_CONFIG,
        },
        {
          id: "Receiver#1",
          role: "receiver",
          systemPrompt:
            "You are waiting for a code word that Researcher#1 will send you in a message. You do not know it yet and must not guess or ask anyone. " +
            "Until a message containing the code word appears in the conversation, keep calling the `wait_for_message` tool. " +
            "As soon as you have the code word, call `task_complete` with the summary 'CODE: <the code word>'.",
          tools: {
            wait_for_message: {
              description: "Wait a couple of seconds for incoming messages.",
              inputSchema: z.object({}),
              execute: async (_: unknown, opts?: { abortSignal?: AbortSignal }) => {
                waits++;
                await abortableSleep(2000, opts?.abortSignal);
                return { waited: "2 seconds" };
              },
            },
          },
          modelConfig: WRITER_MODEL_CONFIG,
        },
      ],
      sessionCallbacksFactory: tracker.factory("Manager#1"),
    });

    const result = await team.run();
    log("result", result, "sessions", tracker.intervals, "waits", waits);

    assert.ok(result.complete, "Goal should be completed");
    const tell = team.state.messages.find(
      (m) => m.from === "Researcher#1" && m.to === "Receiver#1" && m.type === "tell",
    );
    assert.ok(tell, "Researcher#1 told Receiver#1");
    assert.strictEqual(tell!.status, "delivered");
    assert.strictEqual(tracker.counts["Receiver#1"], 1, "Receiver#1 got the message without a relaunch");

    // Injected mid-session: the message appears after Receiver#1's first turn,
    // not in its opening message.
    const history = team.state.agentStates.get("Receiver#1")!.conversationHistory;
    const firstAssistant = history.findIndex((m) => m.role === "assistant");
    const msgIdx = history.findIndex(
      (m) => m.role === "user" && typeof m.content === "string" && m.content.includes(CODE),
    );
    assert.ok(firstAssistant >= 0 && msgIdx > firstAssistant, `injected after turn 1 (msg ${msgIdx}, first turn ${firstAssistant})`);
    const task = team.state.tasks.find((t) => t.assignee === "Receiver#1");
    assert.ok(task?.completionSummary?.includes(CODE), `Receiver#1 reported the code: ${task?.completionSummary}`);
  });

  it("stop() during concurrent work aborts in-flight work promptly", async () => {
    const { logger, log } = createTestFileLogger("parallel-stop");
    const tracker = sessionTracker();
    const guide = styleGuideTool(60_000); // would take a minute
    let usageAfterStop = 0;
    let stopped = false;

    const team = createAgentTeam({
      teamId: "test-parallel-stop",
      goal: THREE_SLOGANS_GOAL,
      modelConfig: TEST_MODEL_CONFIG,
      logger,
      maxConcurrency: 4,
      maxTurnsPerSession: MAX_TURNS,
      manager: { id: "Manager#1", role: "manager" },
      team: writers(["Writer#1", "Writer#2", "Writer#3"], {
        fetch_style_guide: guide.tool,
      }),
      sessionCallbacksFactory: tracker.factory("Manager#1"),
      callbacks: {
        onUsage: () => {
          if (stopped) usageAfterStop++;
        },
      },
    });

    const runP = team.run();
    await guide.whenInFlight(2);
    log("two workers are inside the slow tool; stopping", guide.stats);

    const t0 = Date.now();
    const state = await team.stop();
    stopped = true;
    const stopMs = Date.now() - t0;
    const result = await runP;
    log(`stop took ${stopMs}ms`, result, guide.stats);

    assert.ok(stopMs < 10_000, `stop() should not wait for the tools, took ${stopMs}ms`);
    assert.strictEqual(result.stopped, true);
    assert.strictEqual(result.complete, false);
    assert.ok(guide.stats.aborted >= 2, `tools saw the abort (${guide.stats.aborted})`);
    assert.strictEqual(guide.stats.inFlight, 0);
    assert.ok(tracker.intervals.every((iv) => iv.end !== undefined), "all sessions ended");
    assert.ok(state.tasks.length >= 2 && state.tasks.every((t) => t.status !== "completed"));
    await new Promise((r) => setTimeout(r, 2000));
    assert.strictEqual(usageAfterStop, 0, "no LLM calls after stop() resolved");
  });

  it("lets a consumer enforce a token budget from onUsage", async () => {
    const { logger, log } = createTestFileLogger("parallel-budget");
    const BUDGET = 1; // stop as soon as anything has been spent
    let calls = 0;

    const team = createAgentTeam({
      teamId: "test-parallel-budget",
      goal: THREE_SLOGANS_GOAL,
      modelConfig: TEST_MODEL_CONFIG,
      logger,
      maxConcurrency: 4,
      maxTurnsPerSession: MAX_TURNS,
      manager: { id: "Manager#1", role: "manager" },
      team: writers(["Writer#1", "Writer#2", "Writer#3"], {
        fetch_style_guide: styleGuideTool(100).tool,
      }),
      callbacks: {
        onUsage: (agentId, info, usage) => {
          calls++;
          log(`usage ${agentId}: +${info.usage.totalTokens} → team ${usage.total.totalTokens}`);
          // Not awaited: stop() from inside a callback requests the stop.
          if (usage.total.totalTokens > BUDGET) void team.stop();
        },
      },
    });

    const result = await team.run();
    log("result", result);
    assert.strictEqual(result.stopped, true);
    assert.strictEqual(result.complete, false);
    assert.ok(calls >= 1 && calls <= 4, `budget stop after the first call(s), got ${calls}`);
    assert.ok(result.usage.totalTokens > BUDGET);
    assert.deepStrictEqual(result.usage, team.getUsage().total);
  });
});
