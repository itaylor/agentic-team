# Changelog

## 0.4.0

### Breaking changes

- **Requires `@itaylor/agentic-loop@^0.5.1` and AI SDK v7** (`ai@^7`). Models must implement
  `LanguageModelV4` (e.g. `@ai-sdk/openai@^4`, `@ai-sdk/anthropic@^4`, `ai-sdk-ollama@^4`).
  `ai` is now a direct dependency. `languageModelSettings.maxRetries` / `timeout` no longer exist
  (agentic-loop 0.5); use `sessionOptions.llmMaxRetries` / `sessionOptions.llmTimeout`.
- **New scheduler.** `run()` is now an event-driven pool scheduler (`maxConcurrency` slots, at most
  one session per agent) instead of a fixed iteration loop. With the default `maxConcurrency: 1`
  agents still run one at a time, but the order differs from 0.3.x:
  - the manager is only launched when it has something to react to (pending messages such as task
    completions or questions, its first run, or after a session that hit `max_turns`/`error`)
    instead of after every iteration;
  - a running agent receives new messages immediately via agentic-loop's `session.inject()`
    instead of only on its next launch.
- **`blockedAgents` semantics changed.** `run()` no longer returns as soon as the manager blocks on
  an external party: other agents keep working, and `run()` returns once nothing else can make
  progress. `blockedAgents` then contains the manager's external block (as before), or, if there is
  none, any agents still blocked on internal questions.
- **`iterations`** in the `run()` result is now the number of agent sessions launched during the
  run (bounded by `maxAgentRuns`, default 100, which replaces the hard-coded 100 iterations).
- **`deliverMessageReply()` returns `Promise<boolean>`** (was `void`): it resolves once the
  resulting callbacks (`onMessageSent`, `onMessageDelivered`, `onAgentUnblocked`, ...) have run, and
  resolves to `false` for an unknown message ID. The reply message is now `"pending"` until it is
  actually in the asker's conversation history (previously it was marked `"delivered"` immediately).
- **`run()` throws if a run is already in progress.**
- **`AgentRunResult.completionReason`** is agentic-loop's `CompletionReason`, which adds `"stopped"`.
- **Callbacks are serialized.** All team callbacks run one at a time through a single queue, in
  event order, also with concurrent agents. A callback that throws is logged instead of failing the
  tool call that triggered it.
- **Message formatting.** Messages delivered to an agent are rendered under a `# New Messages`
  heading (was `# Pending Messages`), and replies are labelled
  `Reply from <agent> to your question (message <id>)`. A relaunched manager with no new messages
  gets a short `# Status Update` with the task status.
- LLM errors are no longer fed into the conversation (agentic-loop 0.5): transient errors are retried
  and an unrecoverable one ends the session with `completionReason: "error"`.

### Added

- `maxConcurrency` (default 1): how many agent sessions (manager included) may run at once. With
  more than one, the manager is told it can assign independent tasks to run in parallel.
- `maxAgentRuns` (default 100): upper bound on sessions launched per `run()`.
- `maxConsecutiveFailures` (default 3): after this many consecutive sessions ending with
  `completionReason: "error"`, an agent is taken offline for the rest of the run and the manager is
  told; `assign_task` to it is refused. If the manager fails this often, the run ends. The run result
  lists `parkedAgents`.
- `maxTotalTurnsPerAgent`: optional lifetime turn cap per agent (agentic-loop `maxTotalTurns`).
  `maxTurnsPerSession` is now a per-session budget (agentic-loop 0.5 `maxTurns` is per run), so
  long-lived managers are not cut off by their history length. The cumulative turn count is
  persisted in `AgentState.totalTurns` and passed back as agentic-loop's `turnCount` on resume.
- Token usage: `AgentState.usage` (cumulative per agent, persisted with the state),
  `team.getUsage()` (`{ total, byAgent }`), `usage` in the `run()` result (this run only) and a
  `callbacks.onUsage(agentId, info, teamUsage)` callback after every LLM call, so consumers can
  enforce budgets (e.g. `void team.stop()` when over budget).
- `sessionOptions`: pass-through agentic-loop session options (`llmTimeout`, `toolTimeout`,
  `llmMaxRetries`, `llmRetryBaseDelayMs`, `llmRetryMaxDelayMs`, `keepRecentTurns`,
  `summaryChunkTokens`, `promptCaching`).
- `stop()` aborts in-flight LLM calls and tools (agentic-loop 0.5 stop/abort), resolves once `run()`
  has finished (immediately when not running), and is safe to call from inside a callback. The
  `run()` result has `stopped: true`.
- `deliverMessageReply()` is safe to call while `run()` is in progress: it wakes the scheduler and the
  asker continues within the same run.
- `team.state` exposes the live `AgentTeamState`.
- `onStateChange` is now actually called (it was declared but never invoked): after every agent turn,
  when a session ends, after `deliverMessageReply()` and at the end of `run()`, coalesced.
- New exported types: `TeamRunResult`, `TeamUsage`, `TeamSessionOptions`, and re-exports of
  `CompletionReason`, `UsageTotals`, `UsageInfo` from agentic-loop.

### Fixed

- `onStateChange` was never fired.
- Race conditions with concurrent agents: a reply that arrives before the asker's session has
  suspended is no longer lost (and the asker is not left blocked); a reply can no longer land in a
  live session's history before the question it answers; an `assign_task` to an agent whose session
  is still running is queued instead of activated, so that session's `task_complete` can't complete a
  task it never saw.
- Callbacks fired without being awaited (`onMessageDelivered` when delivering pending messages, the
  callbacks of `deliverMessageReply`).
- A message was marked `delivered` before it was in the agent's conversation history. See "Delivery
  and crash safety" in the README for the exact guarantee.
- If the goal completes while other agents are still running, they are stopped before `run()`
  resolves (their tasks stay `"active"`), so no agent keeps working after `run()` returns.
- When resuming a saved state, agents added to the team config since then get a state entry, and tasks
  queued for a free agent are activated.

### Internal

- TypeScript 7: `module`/`moduleResolution: "NodeNext"`, `types: ["node"]`; `tsconfig.test.json` and
  an `npm run typecheck` script that also covers the tests (run in CI).
- `npm run build` cleans `dist/` first and `prepack` rebuilds, so stale output can't be published.
  `CHANGELOG.md` is included in the package.
- All dependencies upgraded to latest (`ai` 7, `@ai-sdk/openai` 4, `ai-sdk-ollama` 4, `typescript` 7,
  `@types/node` 26, `tsx` 4.23, `zod` 4.6).
- `npm test` runs the whole suite: the live-LLM tests (now also covering concurrent execution) plus
  deterministic mock-model tests (`MockLanguageModelV4`). Live tests are configured like
  agentic-loop's: `AI_BASE_URL` + `AI_MODEL` (+ `AI_API_KEY`, `AI_REASONING_EFFORT`, default `low`)
  for any OpenAI-compatible server, `OPENAI_API_KEY` for OpenAI (`gpt-6-luna` by default, override
  with `OPENAI_TEST_MODEL`), otherwise local Ollama.
