// Deterministic (no-LLM) tests for the concurrent scheduler, using scripted
// MockLanguageModelV4 instances per agent. These supplement the live-LLM tests
// with exact interleavings that a real model can't be made to produce reliably.

import { describe, it } from "node:test";
import assert from "node:assert";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { MockLanguageModelV4 } from "ai/test";
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { z } from "zod";
import { createAgentTeam } from "../../src/index.js";
import type { Logger, ModelConfig, TeamMember, UsageInfo } from "../../src/types.js";

const quiet: Logger = process.env.DBG
  ? { error: (...a: any[]) => console.log("ERR", ...a), info: (m: string) => console.log(m), trace: () => {} }
  : { error: () => {}, info: () => {}, trace: () => {} };
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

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

type Call = { tool: string; args?: Record<string, unknown> };
let callSeq = 0;

/** A model whose response is computed from the full prompt text. */
function scripted(
  decide: (prompt: string, n: number, opts: LanguageModelV4CallOptions) => Call[] | Promise<Call[]>,
): ModelConfig & { languageModel: MockLanguageModelV4 } {
  let n = 0;
  return {
    languageModel: new MockLanguageModelV4({
      doGenerate: async (opts) => {
        const calls = await decide(JSON.stringify(opts.prompt), n++, opts);
        return {
          content: calls.map((c) => ({
            type: "tool-call" as const,
            toolCallId: `call-${++callSeq}`,
            toolName: c.tool,
            input: JSON.stringify(c.args ?? {}),
          })),
          finishReason: { unified: "tool-calls" as const, raw: undefined },
          usage: {
            inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 2, text: 2, reasoning: 0 },
          },
          warnings: [],
        };
      },
    }),
  };
}

const callsOf = (m: ModelConfig) => (m.languageModel as MockLanguageModelV4).doGenerateCalls.length;

/** Manager: assign one task per worker, wait, finish once all are complete. */
function fanOutManager(workers: string[], completed: () => number) {
  return scripted((p, n) => {
    if (n === 0) {
      return [
        ...workers.map((w) => ({
          tool: "assign_task",
          args: { assignee: w, title: `job ${w}`, brief: "do it" },
        })),
        { tool: "wait_for_task_completions" },
      ];
    }
    return completed() >= workers.length || p.includes("All tasks are complete")
      ? [{ tool: "task_complete", args: { summary: "all done" } }]
      : [{ tool: "wait_for_task_completions" }];
  });
}

function workTool(tracker: { inFlight: number; max: number }, ms = 30) {
  return {
    description: "do work",
    inputSchema: z.object({}),
    execute: async (_: unknown, opts?: { abortSignal?: AbortSignal }) => {
      tracker.inFlight++;
      tracker.max = Math.max(tracker.max, tracker.inFlight);
      try {
        await abortableSleep(ms, opts?.abortSignal);
      } finally {
        tracker.inFlight--;
      }
      return { ok: true };
    },
  };
}

function makeWorkers(ids: string[], tracker: { inFlight: number; max: number }) {
  return ids.map<TeamMember>((id) => ({
    id,
    role: "worker",
    tools: { work: workTool(tracker) } as any,
    modelConfig: scripted((_p, n) =>
      n === 0
        ? [{ tool: "work" }]
        : [{ tool: "task_complete", args: { summary: `${id} finished` } }],
    ),
  }));
}

async function fanOut(maxConcurrency: number) {
  const ids = ["W1", "W2", "W3"];
  const tracker = { inFlight: 0, max: 0 };
  let completed = 0;
  const workers = makeWorkers(ids, tracker);
  const manager = fanOutManager(ids, () => completed);
  const usageEvents: UsageInfo[] = [];
  const team = createAgentTeam({
    teamId: "t",
    goal: "g",
    logger: quiet,
    maxConcurrency,
    modelConfig: manager,
    manager: { id: "M", role: "manager" },
    team: workers,
    callbacks: {
      onTaskCompleted: () => void completed++,
      onUsage: (_id, info) => void usageEvents.push(info),
    },
  });
  const result = await team.run();
  const llmCalls = callsOf(manager) + workers.reduce((s, w) => s + callsOf(w.modelConfig!), 0);
  return { team, result, tracker, completed, llmCalls, usageEvents };
}

/** Count sessions launched per agent via sessionCallbacksFactory. */
function sessionCounter() {
  const counts: Record<string, number> = {};
  return {
    counts,
    factory: (id: string) => {
      counts[id] = (counts[id] ?? 0) + 1;
      return {};
    },
  };
}

describe("concurrent scheduler (mock models)", () => {
  it("maxConcurrency=1 is serial", async () => {
    const { result, tracker, completed } = await fanOut(1);
    assert.equal(result.complete, true);
    assert.equal(completed, 3);
    assert.equal(tracker.max, 1);
  });

  it("maxConcurrency=4 runs all three workers at once", async () => {
    const { result, tracker } = await fanOut(4);
    assert.equal(result.complete, true);
    assert.equal(tracker.max, 3);
  });

  it("maxConcurrency=2 caps concurrent sessions", async () => {
    const { result, tracker } = await fanOut(2);
    assert.equal(result.complete, true);
    assert.ok(tracker.max <= 2, `max in flight ${tracker.max}`);
    assert.equal(tracker.max, 2);
  });

  it("aggregates usage per agent and per team", async () => {
    const { team, result, llmCalls, usageEvents } = await fanOut(3);
    const usage = team.getUsage();
    assert.equal(usage.total.llmCalls, llmCalls);
    assert.equal(usage.total.inputTokens, llmCalls * 10);
    assert.equal(usage.total.outputTokens, llmCalls * 2);
    assert.deepEqual(result.usage, usage.total, "first run: run usage == cumulative usage");
    assert.equal(usageEvents.length, llmCalls, "onUsage fires once per LLM call");
    for (const id of ["M", "W1", "W2", "W3"]) {
      assert.ok(usage.byAgent[id].llmCalls >= 1, `${id} has usage`);
      assert.deepEqual(team.state.agentStates.get(id)!.usage, usage.byAgent[id]);
    }
    // Workers: one `work` turn + one task_complete turn each.
    assert.equal(usage.byAgent.W1.turns, 2);
    assert.equal(team.state.agentStates.get("W1")!.totalTurns, 2);
  });

  it("reply that races ahead of the asker's suspension is not lost, and lands after the question", async () => {
    let completed = 0;
    let workerSawAnswer = false;
    const team = createAgentTeam({
      teamId: "t",
      goal: "g",
      logger: quiet,
      maxConcurrency: 4,
      modelConfig: scripted((p, n) => {
        if (n === 0)
          return [
            { tool: "assign_task", args: { assignee: "W1", title: "q", brief: "ask me" } },
            { tool: "wait_for_task_completions" },
          ];
        if (completed > 0) return [{ tool: "task_complete", args: { summary: "done" } }];
        if (p.includes("Question:"))
          // No inReplyTo: exercises auto-matching while W1 isn't blocked yet.
          return [
            { tool: "tell", args: { to: "W1", message: "the answer is 42" } },
            { tool: "wait_for_task_completions" },
          ];
        return [{ tool: "wait_for_task_completions" }];
      }),
      manager: { id: "M", role: "manager" },
      team: [
        {
          id: "W1",
          role: "worker",
          modelConfig: scripted((p, n) => {
            if (n === 0) return [{ tool: "ask", args: { question: "what is it?" } }];
            workerSawAnswer = p.includes("the answer is 42");
            return [{ tool: "task_complete", args: { summary: "ok" } }];
          }),
        },
      ],
      // Slow onToolCall holds W1's session open after `ask` executes, so the
      // manager replies before W1 reaches onSuspend.
      sessionCallbacksFactory: (id) => (id === "W1" ? { onToolCall: () => sleep(50) } : {}),
      callbacks: { onTaskCompleted: () => void completed++ },
    });
    const result = await team.run();
    assert.equal(result.complete, true);
    assert.equal(workerSawAnswer, true);
    assert.equal(team.state.agentStates.get("W1")!.status, "idle");

    const history = JSON.stringify(team.state.agentStates.get("W1")!.conversationHistory);
    const qIdx = history.indexOf("what is it?");
    const aIdx = history.indexOf("the answer is 42");
    assert.ok(qIdx >= 0 && aIdx > qIdx, `question (${qIdx}) must precede reply (${aIdx})`);
    assert.ok(team.state.messages.every((m) => m.status === "delivered"));
  });

  it("injects a message into a running agent without relaunching it", async () => {
    const tracker = { inFlight: 0, max: 0 };
    const sessions = sessionCounter();
    let sawMessageOnTurn = -1;
    let delivered: string[] = [];
    const team = createAgentTeam({
      teamId: "t",
      goal: "g",
      logger: quiet,
      maxConcurrency: 2,
      sessionCallbacksFactory: sessions.factory,
      modelConfig: scripted(async (p, n) => {
        if (n === 0) return [{ tool: "assign_task", args: { assignee: "W1", title: "long", brief: "work until told" } }];
        if (n === 1) {
          await sleep(40); // W1 is busy working by now
          return [{ tool: "tell", args: { to: "W1", message: "the secret word is PELICAN" } }, { tool: "wait_for_task_completions" }];
        }
        return p.includes("All tasks are complete") || p.includes("completed:")
          ? [{ tool: "task_complete", args: { summary: "done" } }]
          : [{ tool: "wait_for_task_completions" }];
      }),
      manager: { id: "M", role: "manager" },
      team: [
        {
          id: "W1",
          role: "worker",
          tools: { work: workTool(tracker, 25) } as any,
          modelConfig: scripted((p, n) => {
            if (p.includes("PELICAN")) {
              if (sawMessageOnTurn < 0) sawMessageOnTurn = n;
              return [{ tool: "task_complete", args: { summary: "got PELICAN" } }];
            }
            return n > 40 ? [{ tool: "task_complete", args: { summary: "gave up" } }] : [{ tool: "work" }];
          }),
        },
      ],
      callbacks: { onMessageDelivered: (m) => void delivered.push(m.id) },
    });
    const result = await team.run();
    assert.equal(result.complete, true);
    assert.equal(sessions.counts.W1, 1, "W1 received the message in its running session");
    assert.ok(sawMessageOnTurn > 0, "message arrived mid-session");
    const task = team.state.tasks[0];
    assert.equal(task.completionSummary, "got PELICAN");
    const tell = team.state.messages.find((m) => m.content.includes("PELICAN"))!;
    assert.equal(tell.status, "delivered");
    assert.ok(delivered.includes(tell.id), "onMessageDelivered fired for the injected message");
  });

  it("assign_task to a busy session is queued, not completed by that session's task_complete", async () => {
    const sessions = sessionCounter();
    const team = createAgentTeam({
      teamId: "t",
      goal: "g",
      logger: quiet,
      maxConcurrency: 2,
      sessionCallbacksFactory: sessions.factory,
      modelConfig: scripted(async (p, n) => {
        if (n === 0) return [{ tool: "tell", args: { to: "W1", message: "ping" } }];
        if (n === 1) {
          await sleep(30); // W1 is now running to answer "ping"
          return [
            { tool: "assign_task", args: { assignee: "W1", title: "real task", brief: "say DONE-REAL" } },
            { tool: "wait_for_task_completions" },
          ];
        }
        return p.includes("DONE-REAL") ? [{ tool: "task_complete", args: { summary: "ok" } }] : [{ tool: "wait_for_task_completions" }];
      }),
      manager: { id: "M", role: "manager" },
      team: [
        {
          id: "W1",
          role: "worker",
          modelConfig: scripted(async (p) => {
            if (p.includes("real task")) return [{ tool: "task_complete", args: { summary: "DONE-REAL" } }];
            await sleep(60); // still answering "ping" when the task is assigned
            return [{ tool: "task_complete", args: { summary: "pong" } }];
          }),
        },
      ],
    });
    const result = await team.run();
    assert.equal(result.complete, true);
    const task = team.state.tasks[0];
    assert.equal(task.status, "completed");
    assert.equal(task.completionSummary, "DONE-REAL");
    assert.equal(sessions.counts.W1, 2);
  });

  it("a persistently failing worker is parked; others finish", async () => {
    let completed = 0;
    let managerToldOfFailure = false;
    const tracker = { inFlight: 0, max: 0 };
    const [good] = makeWorkers(["Good"], tracker);
    const bad = scripted(() => {
      throw new Error("provider exploded");
    });
    const team = createAgentTeam({
      teamId: "t",
      goal: "g",
      logger: quiet,
      maxConcurrency: 3,
      maxConsecutiveFailures: 2,
      sessionOptions: { llmMaxRetries: 0 },
      modelConfig: scripted((p, n) => {
        if (n === 0)
          return [
            ...["Good", "Bad"].map((w) => ({ tool: "assign_task", args: { assignee: w, title: w, brief: "x" } })),
            { tool: "wait_for_task_completions" },
          ];
        if (p.includes("taken offline")) managerToldOfFailure = true;
        return completed >= 1 && managerToldOfFailure
          ? [{ tool: "task_complete", args: { summary: "partial" } }]
          : [{ tool: "wait_for_task_completions" }];
      }),
      manager: { id: "M", role: "manager" },
      team: [good, { id: "Bad", role: "worker", modelConfig: bad }],
      callbacks: { onTaskCompleted: () => void completed++ },
    });
    const result = await team.run();
    assert.equal(result.complete, true);
    assert.equal(completed, 1);
    assert.equal(managerToldOfFailure, true);
    assert.deepEqual(result.parkedAgents, ["Bad"]);
    // completionReason "error" counts directly: exactly maxConsecutiveFailures sessions, one call each.
    assert.equal(callsOf(bad), 2);
  });

  it("a manager that keeps failing ends the run", async () => {
    const manager = scripted(() => {
      throw new Error("bad request");
    });
    const team = createAgentTeam({
      teamId: "t",
      goal: "g",
      logger: quiet,
      maxConsecutiveFailures: 3,
      sessionOptions: { llmMaxRetries: 0 },
      modelConfig: manager,
      manager: { id: "M", role: "manager" },
      team: [],
    });
    const result = await team.run();
    assert.equal(result.complete, false);
    assert.deepEqual(result.parkedAgents, ["M"]);
    assert.equal(result.iterations, 3);
    // The error was not fed into the conversation as a user message.
    const history = JSON.stringify(team.state.agentStates.get("M")!.conversationHistory);
    assert.ok(!history.includes("bad request"));
  });

  it("callbacks never overlap even with concurrent agents", async () => {
    let active = 0;
    let maxActive = 0;
    let stateChanges = 0;
    const slow = async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await sleep(5);
      active--;
    };
    const ids = ["W1", "W2", "W3"];
    let completed = 0;
    const team = createAgentTeam({
      teamId: "t",
      goal: "g",
      logger: quiet,
      maxConcurrency: 4,
      modelConfig: fanOutManager(ids, () => completed),
      manager: { id: "M", role: "manager" },
      team: makeWorkers(ids, { inFlight: 0, max: 0 }),
      callbacks: {
        onTaskCreated: slow,
        onMessageSent: slow,
        onMessageDelivered: slow,
        onUsage: slow,
        onStateChange: async () => {
          stateChanges++;
          await slow();
        },
        onTaskCompleted: async () => {
          completed++;
          await slow();
        },
      },
    });
    const result = await team.run();
    assert.equal(result.complete, true);
    assert.equal(maxActive, 1);
    assert.ok(stateChanges > 0, "onStateChange fired");
  });

  it("stop() during concurrent work aborts in-flight work and run() returns", async () => {
    const ids = ["W1", "W2"];
    const tracker = { inFlight: 0, max: 0 };
    const workers = makeWorkers(ids, tracker).map((m) => ({
      ...m,
      tools: { work: workTool(tracker, 10_000) } as any, // would take 10s each
      modelConfig: scripted(() => [{ tool: "work" }]),
    }));
    const team = createAgentTeam({
      teamId: "t",
      goal: "g",
      logger: quiet,
      maxConcurrency: 3,
      modelConfig: fanOutManager(ids, () => 0),
      manager: { id: "M", role: "manager" },
      team: workers,
    });
    const started = Date.now();
    const runP = team.run();
    await sleep(80);
    assert.equal(tracker.inFlight, 2, "both workers are mid-tool");
    const st = await team.stop();
    const result = await runP;
    assert.ok(Date.now() - started < 5000, "stop did not wait for the 10s tools");
    assert.equal(result.complete, false);
    assert.equal(result.stopped, true);
    assert.equal(st.tasks.length, 2);
    assert.ok(st.tasks.every((t) => t.status === "active"));
    assert.equal(tracker.inFlight, 0, "tools saw the abort");
    const calls = workers.map((w) => callsOf(w.modelConfig!));
    await sleep(50);
    assert.deepEqual(workers.map((w) => callsOf(w.modelConfig!)), calls, "no LLM calls after stop");
    // stop() after the run has finished resolves immediately
    assert.equal(await team.stop(), st);
  });

  it("run() throws while a run is in progress; deliverMessageReply during a run wakes the manager", async () => {
    let replied = false;
    const tracker = { inFlight: 0, max: 0 };
    const team = createAgentTeam({
      teamId: "t",
      goal: "g",
      logger: quiet,
      maxConcurrency: 2,
      modelConfig: scripted((p, n) => {
        // Start a slow worker, then block on an external party while it works.
        if (n === 0)
          return [
            { tool: "assign_task", args: { assignee: "W1", title: "slow", brief: "work a while" } },
            { tool: "ask", args: { to: "BigBoss", question: "what colour?" } },
          ];
        if (p.includes("completed:")) return [{ tool: "task_complete", args: { summary: "colour is BLUE" } }];
        return [{ tool: "wait_for_task_completions" }];
      }),
      manager: { id: "M", role: "manager" },
      team: [
        {
          id: "W1",
          role: "worker",
          tools: { work: workTool(tracker, 40) } as any,
          modelConfig: scripted((_p, n) =>
            n < 4 ? [{ tool: "work" }] : [{ tool: "task_complete", args: { summary: "worked" } }],
          ),
        },
      ],
      callbacks: {
        onAgentBlocked: (agentId, messageId) => {
          if (agentId !== "M" || replied) return;
          replied = true;
          // Reply from outside, while run() is in progress (W1 still working).
          setTimeout(() => void team.deliverMessageReply(messageId, "BLUE"), 20);
        },
      },
    });
    const runP = team.run();
    await assert.rejects(() => team.run(), /already in progress/);
    const result = await runP;
    assert.equal(replied, true);
    assert.equal(result.complete, true, "completed within a single run()");
    assert.equal(team.state.tasks[0]?.status, "completed");
    const history = JSON.stringify(team.state.agentStates.get("M")!.conversationHistory);
    assert.ok(history.includes("BLUE"), "manager received the external reply");
  });

  it("deliverMessageReply from inside a callback does not deadlock", async () => {
    const team = createAgentTeam({
      teamId: "t",
      goal: "g",
      logger: quiet,
      modelConfig: scripted((p) =>
        p.includes("RED")
          ? [{ tool: "task_complete", args: { summary: "RED" } }]
          : [{ tool: "ask", args: { to: "BigBoss", question: "colour?" } }],
      ),
      manager: { id: "M", role: "manager" },
      team: [],
      callbacks: {
        // Awaited inside the callback: must resolve rather than wait on the
        // callback queue it is part of.
        onAgentBlocked: async (_id, messageId) => {
          await team.deliverMessageReply(messageId, "RED");
        },
      },
    });
    const result = await team.run();
    assert.equal(result.complete, true);
    assert.equal(team.state.goalSummary, "RED");
  });

  it("deliverMessageReply awaits its callbacks and reports unknown ids", async () => {
    const events: string[] = [];
    const team = createAgentTeam({
      teamId: "t",
      goal: "g",
      logger: quiet,
      modelConfig: scripted((p) =>
        p.includes("GREEN")
          ? [{ tool: "task_complete", args: { summary: "GREEN" } }]
          : [{ tool: "ask", args: { to: "BigBoss", question: "colour?" } }],
      ),
      manager: { id: "M", role: "manager" },
      team: [],
      callbacks: {
        onAgentUnblocked: async (id) => {
          await sleep(10);
          events.push(`unblocked:${id}`);
        },
        onMessageSent: async (m) => {
          await sleep(5);
          events.push(`sent:${m.from}`);
        },
      },
    });
    const r1 = await team.run();
    assert.equal(r1.complete, false);
    assert.equal(r1.blockedAgents[0].agentId, "M");
    assert.equal(await team.deliverMessageReply("M-9999", "nope"), false);
    assert.equal(await team.deliverMessageReply(r1.blockedAgents[0].messageId, "GREEN"), true);
    assert.ok(events.includes("unblocked:M"), "callbacks done when deliverMessageReply resolves");
    assert.ok(events.includes("sent:BigBoss"));
    const r2 = await team.run();
    assert.equal(r2.complete, true);
    assert.equal(team.state.goalSummary, "GREEN");
  });

  it("when the goal completes, still-running workers are stopped and their tasks stay active", async () => {
    const tracker = { inFlight: 0, max: 0 };
    let aborted = false;
    const team = createAgentTeam({
      teamId: "t",
      goal: "g",
      logger: quiet,
      maxConcurrency: 2,
      modelConfig: scripted(async (_p, n) => {
        if (n === 0) return [{ tool: "assign_task", args: { assignee: "W1", title: "slow", brief: "x" } }];
        await sleep(40);
        return [{ tool: "task_complete", args: { summary: "done without W1" } }];
      }),
      manager: { id: "M", role: "manager" },
      team: [
        {
          id: "W1",
          role: "worker",
          tools: {
            work: {
              description: "slow work",
              inputSchema: z.object({}),
              execute: async (_: unknown, opts: { abortSignal?: AbortSignal }) => {
                tracker.inFlight++;
                try {
                  await abortableSleep(10_000, opts.abortSignal);
                } catch (e) {
                  aborted = true;
                  throw e;
                } finally {
                  tracker.inFlight--;
                }
                return {};
              },
            },
          } as any,
          modelConfig: scripted(() => [{ tool: "work" }]),
        },
      ],
    });
    const result = await team.run();
    assert.equal(result.complete, true);
    assert.equal(aborted, true, "the worker's tool was aborted");
    assert.equal(tracker.inFlight, 0);
    assert.equal(team.state.tasks[0].status, "active");
  });

  it("maxAgentRuns bounds the number of sessions per run", async () => {
    const team = createAgentTeam({
      teamId: "t",
      goal: "g",
      logger: quiet,
      maxAgentRuns: 4,
      maxTurnsPerSession: 1,
      // Never completes: every session ends with max_turns and is relaunched.
      modelConfig: scripted(() => [{ tool: "check_team_status" }]),
      manager: { id: "M", role: "manager" },
      team: [],
    });
    const result = await team.run();
    assert.equal(result.complete, false);
    assert.equal(result.iterations, 4);
    assert.equal(team.state.agentStates.get("M")!.totalTurns, 4, "turnCount carried across sessions");
  });

  it("maxTotalTurnsPerAgent takes an agent offline at its lifetime cap", async () => {
    const team = createAgentTeam({
      teamId: "t",
      goal: "g",
      logger: quiet,
      maxTurnsPerSession: 2,
      maxTotalTurnsPerAgent: 5,
      modelConfig: scripted(() => [{ tool: "check_team_status" }]),
      manager: { id: "M", role: "manager" },
      team: [],
    });
    const result = await team.run();
    assert.equal(result.complete, false);
    assert.deepEqual(result.parkedAgents, ["M"]);
    assert.equal(team.state.agentStates.get("M")!.totalTurns, 5);
    assert.equal(result.iterations, 3); // 2 + 2 + 1 turns
  });

  // Regression guard in the spirit of agentic-loop's hung-tool fixture: a run whose
  // only pending work is a hung tool must be kept alive by the toolTimeout timer
  // (passed through sessionOptions) and finish, not exit with run() unsettled.
  // In-process tests can't catch this (other tests hold the event loop open).
  it("a hung tool with toolTimeout keeps the process alive and the run completes", () => {
    const fixture = fileURLToPath(new URL("../fixtures/hung-tool-team.ts", import.meta.url));
    const out = execFileSync(process.execPath, ["--import", "tsx", fixture], {
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.match(out, /RESULT:complete=true/);
  });
});
