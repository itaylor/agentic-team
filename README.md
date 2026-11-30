# @itaylor/agentic-team

A library for coordinating teams of AI agents working together toward a shared goal.

## Overview

`@itaylor/agentic-team` provides coordination primitives for managing a team of AI agents, where a manager agent delegates tasks to team members and coordinates their work. It builds on [@itaylor/agentic-loop](https://github.com/itaylor/agentic-loop) to provide multi-agent orchestration with task management, inter-agent communication, and automatic task queueing.

## Why does this exist?
It's my belief that the best Agentic Coding UI may not be the terminal or the IDE, but something else that we haven't seen yet. Whatever that other UI paradigm may be, there's a need to have an agent that oversees the work of other agents, and coordinates their work towards a shared goal.  This is an attempt to implement that pattern that is detached from any particular UI or specific sets of team rules that we may wish to enforce.

## Features

- **Task Management**: Assign tasks to agents, track completion, automatic queueing
- **Parallel Agents**: Run up to `maxConcurrency` agent sessions at once with an event-driven scheduler
- **Inter-Agent Communication**: Ask/tell messaging with automatic suspension/resumption; messages reach running agents immediately
- **Manager Delegation**: Manager agent coordinates team and delegates work
- **Built-in Coordination Tools**: Task assignment, status checking, messaging
- **Event-Based Persistence**: Serialized callbacks for all state changes (tasks, messages, completions, state snapshots)
- **Usage Reporting**: Per-agent and team-wide token usage, with a callback for budget enforcement
- **Resumable Sessions**: Full state can be persisted and restored across restarts
- **Failure Isolation**: Agents that keep failing are taken offline and the manager is told
- **Blocking Semantics**: Agents suspend when waiting for replies, resume when answered

## Installation

```bash
npm install @itaylor/agentic-team
```

Requires **AI SDK v7** and a provider that implements `LanguageModelV4`, e.g.:

```bash
npm install @ai-sdk/anthropic
# or @ai-sdk/openai, @ai-sdk/google, ai-sdk-ollama, etc. (AI SDK v7 versions)
```

Upgrading from 0.3.x? See [Migrating from 0.3 to 0.4](#migrating-from-03-to-04).

## Quick Example

```typescript
import { createAgentTeam } from '@itaylor/agentic-team';
import { anthropic } from '@ai-sdk/anthropic';

const team = createAgentTeam({
  teamId: 'project-001',
  goal: 'Implement user authentication feature',
  modelConfig: {
    languageModel: anthropic('claude-opus-4-5'),
  },
  manager: {
    id: 'Morgan#1',
    role: 'manager',
    // systemPrompt is optional — the library gives the manager the goal and workflow instructions
  },
  team: [
    { id: 'Bailey#1', role: 'backend_engineer' },
    { id: 'Alex#1', role: 'frontend_engineer' },
  ],
  maxConcurrency: 3, // manager + two workers may run at the same time (default 1)
  callbacks: {
    onTaskCreated: (task) => console.log('Task created:', task.id),
    onTaskCompleted: (task) => console.log('Task completed:', task.id),
    onGoalComplete: (summary) => console.log('Goal complete:', summary),
  },
});

// Run the team autonomously until the goal is complete (or input is needed)
const result = await team.run();

console.log('Goal complete:', result.complete);
console.log('Sessions launched:', result.iterations);
console.log('Tokens used:', result.usage.totalTokens);
```

## Core Concepts

### Manager and Team Members

- **Manager**: Special agent that assigns tasks and coordinates the team
- **Team Members**: Agents that execute tasks assigned by the manager
- Both run using the agentic-loop library with their own system prompts and tools
- **System prompts are optional** — the library provides sensible defaults. The manager automatically receives goal context and workflow instructions as its first message; workers receive their task brief and standard completion instructions.

### Tasks

Tasks have a lifecycle:
1. **queued**: Task is assigned but the agent is busy
2. **active**: Agent is currently working on this task
3. **completed**: Agent finished and called `task_complete`

Agents work on one task at a time. Additional tasks are queued automatically and activated when the agent's current session ends.

### Messages

Agents communicate via `ask` and `tell`:
- **ask**: Sends a question and suspends the agent until a reply arrives. Workers can only ask their manager; the manager can ask anyone (including external entities).
- **tell**: Sends a message or a reply to a question (`inReplyTo`; if omitted, a tell to someone with an unanswered question to the sender is treated as the reply).

When an agent calls `ask`, its session suspends (agentic-loop's suspension mechanism). When the reply arrives, the agent is launched again with the reply. A message sent to an agent that is **currently running** is delivered into its live session (agentic-loop's `session.inject()`) at the start of its next turn, so it doesn't have to finish and be relaunched first.

The manager is the sole gateway for external communication. When a worker needs information from an outside party, it asks the manager, who then decides whether to answer from its own knowledge or relay the question externally via `ask`. This keeps the manager fully informed and prevents workers from independently contacting external entities.

The manager can also suspend by calling `wait_for_task_completions()` after assigning work. It is launched again when something arrives for it (task completion notifications, questions from workers).

### Scheduling and concurrency

`run()` is an event-driven pool scheduler with `maxConcurrency` slots (default 1) and at most one session per agent:

- An agent is runnable when it is not blocked and has an active task or pending messages. The manager is runnable only when it has pending messages, on its first run, or after a session that ended with `max_turns` or `error`; it is not polled.
- Slots are filled as soon as something changes (a task is assigned, a message is sent, a session ends), so a worker starts on its task while the manager is still assigning the next one.
- `run()` returns when the goal is complete, `stop()` was called, `maxAgentRuns` sessions were launched, or nothing is running and nothing is runnable (for example, the manager is waiting on an external party).
- **If the goal completes while other agents are still running**, their sessions are stopped (in-flight LLM calls are aborted and their tools receive an aborted `abortSignal`) and their tasks stay `"active"`. When `run()` resolves, no agent session is running and all callbacks have finished. (With `maxConcurrency: 1` this can't happen: the manager only runs when nobody else does.) Tools with side effects should honor `abortSignal`.

With `maxConcurrency > 1`, your tools may be called concurrently by different agents, and `sessionCallbacksFactory` callbacks can run concurrently for different agents. Team callbacks are always serialized (see [Event Callbacks](#event-callbacks)).

### Failures

agentic-loop retries transient LLM errors itself. A session that still ends with `completionReason: "error"` counts as a failure for that agent; after `maxConsecutiveFailures` (default 3) in a row, the agent is taken offline for the rest of the run, the manager gets a message about it, and `assign_task` to it is refused. A manager that fails that often ends the run. Offline agents are listed in `result.parkedAgents` and get a fresh chance on the next `run()`.

### Built-in Tools

**Manager Tools:**
- `assign_task(assignee, title, brief)` - Create and assign a task
- `wait_for_task_completions()` - Wait for assigned tasks to complete (suspends)
- `check_team_status()` - See all agents and tasks
- `ask(to, question)` - Ask agent or external entity (suspends)
- `tell(to, message, inReplyTo?)` - Send message
- `task_complete(summary)` - Complete the overall goal (built-in from agentic-loop)

**Team Member Tools:**
- `get_task_brief()` - Re-read current task details
- `ask(question)` - Ask the manager a question (suspends; manager answers or escalates externally)
- `tell(to, message, inReplyTo?)` - Send message
- `task_complete(summary)` - Complete current task (built-in from agentic-loop)

## API

### `createAgentTeam(config)`

Creates a new agent team coordinator.

**Config:**
```typescript
{
  teamId: string;                    // Unique team identifier
  goal: string;                      // Overall goal the team is working toward
  modelConfig: ModelConfig;          // LLM configuration
  manager: ManagerConfig;            // Manager agent configuration
  team: TeamMember[];                // Team member configurations
  resumeFrom?: AgentTeamState;       // Resume from previous state (for crash recovery)
  callbacks?: TeamCallbacks;         // Event callbacks for persistence
  logger?: Logger;                   // Custom logger
  generateTaskId?: (tasks) => string;       // Custom task IDs (default T-0001, ...)
  generateMessageId?: (messages) => string; // Custom message IDs (default M-0001, ...)

  maxConcurrency?: number;           // Agent sessions running at once, manager included (default: 1)
  maxAgentRuns?: number;             // Max sessions launched per run() (default: 100)
  maxConsecutiveFailures?: number;   // Errored sessions in a row before an agent goes offline (default: 3)
  maxTurnsPerSession?: number;       // Turn budget per agent session (default: 50)
  maxTotalTurnsPerAgent?: number;    // Optional lifetime turn cap per agent
  tokenLimit?: number;               // Prompt size that triggers summarization
  sessionOptions?: {                 // Passed to every agentic-loop session
    llmTimeout?: number;             //   per-request timeout (ms)
    toolTimeout?: number;            //   per-tool-call timeout (ms)
    llmMaxRetries?: number;          //   retries for transient LLM errors (default 3)
    llmRetryBaseDelayMs?: number;
    llmRetryMaxDelayMs?: number;
    keepRecentTurns?: number;        //   turns kept verbatim when summarizing
    summaryChunkTokens?: number;
    promptCaching?: boolean;         //   Anthropic prompt caching
  };
  sessionCallbacksFactory?: (agentId) => SessionCallbacks; // Extra agentic-loop callbacks per session
}
```

`maxTurnsPerSession` is a per-session budget: each time an agent is (re)launched it gets a fresh budget, so a long-lived manager that is resumed many times is not cut off by the length of its history. Use `maxTotalTurnsPerAgent` for a lifetime cap (an agent that reaches it goes offline like a failing one). The cumulative count is kept in `AgentState.totalTurns`.

**ModelConfig:**
```typescript
{
  languageModel: LanguageModel;                   // Any AI SDK LanguageModelV4 instance
  languageModelSettings?: LanguageModelSettings;  // Applied to every agent LLM call
  summaryLanguageModel?: LanguageModel;           // Optional separate model for summarization
  summaryLanguageModelSettings?: LanguageModelSettings; // Settings for summary model only
}
```

When `summaryLanguageModel` is not set, summarization uses `languageModel` + `languageModelSettings`. When it is set, `summaryLanguageModelSettings` is fully independent — no fallback from the main settings.

```typescript
// Cheap fast model for summarization, expensive model for agent work
modelConfig: {
  languageModel: anthropic('claude-opus-4-5'),
  summaryLanguageModel: anthropic('claude-haiku-4-5'),
  summaryLanguageModelSettings: { temperature: 0 },
}
```

**TeamMember / ManagerConfig:**
```typescript
{
  id: string;           // Unique agent identifier (e.g. "Bailey#1")
  role: string;         // Role label (e.g. "backend_engineer")
  systemPrompt?: string; // Optional — library provides a default if omitted
  tools?: Record<string, Tool>; // Domain-specific tools (coordination tools added automatically)
  modelConfig?: ModelConfig;    // Optional — overrides the top-level modelConfig for this agent
}
```

If you want to give your agents code editing capabilities (read/write files, search, apply patches, etc.), consider using [agent-mcp](https://github.com/itaylor/agent-mcp) to supply tools via the MCP stdio protocol:

```typescript
import { Experimental_StdioMCPTransport } from "@ai-sdk/mcp/mcp-stdio";
import { createMCPClient } from "@ai-sdk/mcp";

const transport = new Experimental_StdioMCPTransport({
  command: "/path/to/agent-mcp",
  args: ["/path/to/your/repo"],
});
const mcpClient = await createMCPClient({ transport });
const mcpTools = await mcpClient.tools();

const team = createAgentTeam({
  // ...
  team: [
    {
      id: "Bailey#1",
      role: "backend_engineer",
      tools: mcpTools, // agent-mcp tools merged with built-in coordination tools
    },
  ],
});

await team.run();
await mcpClient.close();
```

**Returns:** `AgentTeam`

### `team.run()`

Run the team autonomously until the goal is complete, `stop()` is called, or nothing can make progress (typically: the manager is waiting for an external party such as BigBoss). Throws if a run is already in progress.

**Returns:** `Promise<TeamRunResult>`
```typescript
{
  complete: boolean;                                   // Goal complete
  blockedAgents: Array<{ agentId; messageId }>;        // See below
  iterations: number;                                  // Agent sessions launched in this run
  parkedAgents: string[];                              // Agents taken offline in this run
  usage: UsageTotals;                                  // Tokens used in this run (all agents)
  stopped: boolean;                                    // Ended because stop() was called
}
```

`blockedAgents`: if the manager is waiting on an external party, this contains only that entry: answer it with `deliverMessageReply()` and call `run()` again. Otherwise it lists agents still blocked on internal questions (useful to diagnose a stall). Workers keep working while the manager waits on an external party; `run()` returns only once they have nothing left to do.

### `team.stop()`

Stop the team: no new sessions are started, and running sessions are stopped — in-flight LLM requests are aborted and tools receive an aborted `abortSignal`. Resolves with the state once `run()` has finished (immediately when no run is in progress). The state can be persisted and used with `resumeFrom` later.

Called from inside a team callback (e.g. `onUsage` budget enforcement), `stop()` requests the stop and resolves immediately, because waiting there would deadlock; `run()` still resolves once everything has stopped. Use `void team.stop()` in callbacks.

### `team.deliverMessageReply(messageId, replyContent)`

Deliver a reply to an `ask` (usually one addressed to an external party), unblocking the asker.

- Safe to call while `run()` is in progress: the scheduler wakes up and the asker continues within the same run.
- Otherwise call `run()` again afterwards.
- **Returns:** `Promise<boolean>` — resolves to `true` once the resulting callbacks have run, `false` if `messageId` is not an ask.

### `team.getUsage()`

Cumulative token usage (across runs, and across restarts since it is stored in `AgentState.usage`).

**Returns:** `{ total: UsageTotals; byAgent: Record<string, UsageTotals> }` where `UsageTotals` is agentic-loop's `{ inputTokens, outputTokens, totalTokens, cachedInputTokens, cacheWriteInputTokens, reasoningTokens, llmCalls, turns, summarizations }`.

### `team.state`

The live `AgentTeamState` (tasks, messages, per-agent state and conversation history).

## Event Callbacks

All callbacks are optional and can be used for persistence, logging, or UI updates:

```typescript
{
  onTaskCreated: (task: Task) => void;
  onTaskActivated: (task: Task) => void;
  onTaskCompleted: (task: Task) => void;
  onMessageSent: (message: TeamMessage) => void;
  onMessageDelivered: (message: TeamMessage) => void;   // message is now in the recipient's history; or an ask was answered
  onAgentBlocked: (agentId: string, messageId: string) => void;
  onAgentUnblocked: (agentId: string) => void;
  onGoalComplete: (summary: string) => void;
  onStateChange: (state: AgentTeamState) => void;       // after each agent turn, session end, deliverMessageReply, end of run (coalesced)
  onUsage: (agentId: string, info: UsageInfo, usage: TeamUsage) => void; // after every LLM call
}
```

Callbacks may be async. They are **serialized**: all callbacks go through one queue, so no two callbacks ever run at the same time, even with concurrent agents, and they are observed in the order the events happened. Agents wait for the callbacks their actions triggered (e.g. `assign_task` returns after `onTaskCreated` has finished), so slow callbacks apply back-pressure. A callback that throws is logged and otherwise ignored.

### Budget enforcement

```typescript
const team = createAgentTeam({
  // ...
  callbacks: {
    onUsage: (agentId, info, usage) => {
      if (usage.total.totalTokens > 2_000_000) void team.stop();
    },
  },
});
```

## Persistence and Resumption

All state is in the `AgentTeamState` object (`team.state`, also returned by `stop()`), which can be serialized and restored:

```typescript
// Save state (e.g. from onStateChange)
await fs.writeFile('team-state.json', JSON.stringify({
  ...team.state,
  agentStates: Array.from(team.state.agentStates.entries()), // Map → array
}));

// Resume later (even after a server restart)
const loaded = JSON.parse(await fs.readFile('team-state.json', 'utf8'));
const team = createAgentTeam({
  ...config,
  resumeFrom: { ...loaded, agentStates: new Map(loaded.agentStates) },
});
await team.run();
```

### Delivery and crash safety

A message's `status` becomes `"delivered"` (and `onMessageDelivered` fires) only after:

1. the message is part of the recipient's `conversationHistory` in `state`, and
2. the recipient session's `onMessagesUpdate` callbacks from `sessionCallbacksFactory` for a history containing it have completed.

`onStateChange` is queued right after, and the session does not start its next LLM call until that queue has drained. So:

- If you persist the whole state from `onStateChange` (or `onMessageDelivered`), every message persisted as `"delivered"` is in the persisted history, and a message persisted as `"pending"` will be delivered on resume. A crash can lose at most the turns since the last snapshot. It never loses a message: one that was delivered in a lost turn is still `"pending"` in the snapshot and is delivered again after resume (so the agent may see it twice if that lost turn already had external side effects, such as tool calls).
- If you persist transcripts from `sessionCallbacksFactory`'s `onMessagesUpdate` and messages from `onMessageSent`/`onMessageDelivered`, the transcript is always written before the message is marked delivered.

A message sent to a running agent is queued in its session and is still `"pending"` until the session's next turn picks it up; if the session ends first (e.g. it suspended), the message stays `"pending"` and is delivered when the agent is next launched.

## Example: Full Workflow

```typescript
import { createAgentTeam } from '@itaylor/agentic-team';
import { anthropic } from '@ai-sdk/anthropic';

const team = createAgentTeam({
  teamId: 'feature-auth',
  goal: 'Implement user authentication with login and signup',
  modelConfig: { languageModel: anthropic('claude-opus-4-5') },
  manager: { id: 'Morgan#1', role: 'manager' },
  team: [
    { id: 'Bailey#1', role: 'backend_engineer' },
    { id: 'Alex#1', role: 'frontend_engineer' },
  ],
  maxConcurrency: 3,
});

const result = await team.run();

if (result.complete) {
  console.log('Goal complete!', team.state.goalSummary);
} else if (result.blockedAgents.length > 0) {
  console.log('Blocked on external input:', result.blockedAgents);
  // Answer via deliverMessageReply(), then call team.run() again
}
console.log('Usage:', team.getUsage().total);
```

## Handling External Communication

When the manager asks an external entity (like "BigBoss"), the other agents keep working; once nothing else can make progress, `team.run()` returns with the manager in `blockedAgents`:

```typescript
const result = await team.run();

if (!result.complete && result.blockedAgents.length > 0) {
  for (const blocked of result.blockedAgents) {
    const message = team.state.messages.find(m => m.id === blocked.messageId);
    if (message && message.to === 'BigBoss') {
      const humanAnswer = await promptHuman(message.content); // UI, CLI, ...
      await team.deliverMessageReply(blocked.messageId, humanAnswer);
    }
  }
  const resumedResult = await team.run();
}
```

You can also answer **while `run()` is in progress** (e.g. from `onAgentBlocked` or a UI event): `deliverMessageReply()` wakes the scheduler and the manager continues within the same run.

```typescript
const team = createAgentTeam({
  // ...
  callbacks: {
    onMessageSent: (m) => { if (m.to === 'BigBoss') ui.showQuestion(m); },
  },
});
ui.onAnswer((messageId, text) => team.deliverMessageReply(messageId, text));
await team.run();
```

## Migrating from 0.3 to 0.4

0.4 requires `@itaylor/agentic-loop@^0.5.1` and AI SDK v7. See the [CHANGELOG](./CHANGELOG.md) for the full list.

1. **Upgrade the AI SDK stack**: `ai@^7` and v4 providers (`@ai-sdk/openai@^4`, `@ai-sdk/anthropic@^4`, `ai-sdk-ollama@^4`, ...). If you set `languageModelSettings.maxRetries` or `timeout`, move them to `sessionOptions.llmMaxRetries` / `sessionOptions.llmTimeout`.
2. **`deliverMessageReply()` is async** and resolves to a boolean. `await` it if you inspect state or callback side effects right after calling it. The reply message is `"pending"` until it is in the asker's history.
3. **`blockedAgents`**: `run()` no longer returns the moment the manager asks an external party; workers keep working until nothing else can progress. Code that answers `blockedAgents` and calls `run()` again keeps working unchanged. If you want to answer sooner, call `deliverMessageReply()` during the run.
4. **`iterations`** now counts agent sessions launched; the old hard-coded limit of 100 iterations is `maxAgentRuns` (default 100).
5. **`run()` throws if already running.** Don't start a second `run()` before the first resolves.
6. **Completion reasons**: handle `"stopped"` (agentic-loop 0.5). `"error"` now really means an unrecoverable LLM error; errors are no longer fed into the conversation, and repeated errors take an agent offline (`maxConsecutiveFailures`).
7. **Callbacks are serialized**, and `onStateChange` now fires (frequently, coalesced). If you had wired `onStateChange` to something expensive assuming it never ran, review it.
8. **Turn limits**: `maxTurnsPerSession` is now a budget per session (agentic-loop's `maxTurns` is per run); add `maxTotalTurnsPerAgent` if you relied on a lifetime cap.
9. **Opt in to parallelism** with `maxConcurrency` (default 1). Make sure your tools are safe to call concurrently and honor `abortSignal`.
10. Saved 0.3 states load as-is; `AgentState.totalTurns` and `usage` are filled in as agents run.

## Development

```bash
npm run build      # clean + compile
npm run typecheck  # src and tests
npm test           # all tests: live LLM + deterministic mock-model tests
```

Live tests pick their model from the environment:

| Environment | Model |
| --- | --- |
| `AI_BASE_URL` + `AI_MODEL` (+ `AI_API_KEY`, `AI_REASONING_EFFORT`, default `low`) | Any OpenAI-compatible server (chat API) |
| `OPENAI_API_KEY` (+ `OPENAI_TEST_MODEL`, default `gpt-6-luna`) | OpenAI, `reasoningEffort: "low"`, `store: false` |
| otherwise (`OLLAMA_MODEL`, default `gpt-oss:20b-128k`) | Local Ollama |

```bash
AI_BASE_URL=http://127.0.0.1:8080/v1 AI_MODEL=qwen3.8-27b npm test
```

## License

MIT
