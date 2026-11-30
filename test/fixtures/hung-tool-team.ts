// Run in a child process by test/unit/scheduler.mock.test.ts. A worker calls a tool
// that never settles and holds no handles; the only thing keeping the event loop
// alive is agentic-loop's toolTimeout timer (configured via sessionOptions). If any
// timer on that path were unref'd, Node would exit with run() still pending and
// RESULT would never be printed.
import { MockLanguageModelV4 } from "ai/test";
import { z } from "zod";
import { createAgentTeam } from "../../src/index.js";

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};
function model(decide: (prompt: string, n: number) => [string, object]) {
  let n = 0;
  return new MockLanguageModelV4({
    doGenerate: async (opts) => {
      const [toolName, input] = decide(JSON.stringify(opts.prompt), n++);
      return {
        content: [{ type: "tool-call", toolCallId: `c${Math.random()}`, toolName, input: JSON.stringify(input) }],
        finishReason: { unified: "tool-calls", raw: "tool_calls" },
        usage,
        warnings: [],
      } as any;
    },
  });
}

const quiet = { error: () => {}, info: () => {}, trace: () => {} };
const team = createAgentTeam({
  teamId: "hung",
  goal: "g",
  logger: quiet,
  maxConcurrency: 2,
  sessionOptions: { toolTimeout: 100 },
  modelConfig: {
    languageModel: model((p, n) =>
      n === 0
        ? ["assign_task", { assignee: "W1", title: "t", brief: "b" }]
        : p.includes("completed:")
          ? ["task_complete", { summary: "done" }]
          : ["wait_for_task_completions", {}],
    ),
  },
  manager: { id: "M", role: "manager" },
  team: [
    {
      id: "W1",
      role: "worker",
      tools: {
        hang: { description: "never returns", inputSchema: z.object({}), execute: () => new Promise(() => {}) },
      },
      modelConfig: {
        languageModel: model((p) =>
          p.includes("timed out") ? ["task_complete", { summary: "hang timed out" }] : ["hang", {}],
        ),
      },
    },
  ],
});
const result = await team.run();
console.log(`RESULT:complete=${result.complete}`);
