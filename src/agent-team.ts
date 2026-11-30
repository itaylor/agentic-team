// Agent team coordinator - manages a team of agents working toward a goal

import { AsyncLocalStorage } from "node:async_hooks";
import { runAgentSession } from "@itaylor/agentic-loop";
import type {
  AgentSession,
  SessionSuspendInfo,
  SessionCallbacks,
} from "@itaylor/agentic-loop";
import type { Tool } from "ai";
import { z } from "zod";
import type {
  AgentTeam,
  AgentTeamConfig,
  AgentTeamState,
  AgentRunResult,
  Task,
  TeamCallbacks,
  TeamMessage,
  TeamRunResult,
  TeamUsage,
  Message,
  Logger,
  UsageTotals,
  UsageInfo,
} from "./types.js";

const DEFAULT_MAX_AGENT_RUNS = 100;
const DEFAULT_MAX_CONSECUTIVE_FAILURES = 3;

/**
 * Default logger implementation
 */
const defaultLogger: Logger = {
  error: (message: string, ...args: any[]) => console.error(message, ...args),
  info: (message: string, ...args: any[]) => console.info(message, ...args),
  trace: (message: string, ...args: any[]) => console.debug(message, ...args),
};

/**
 * Generate a task ID
 */
function generateTaskId(existingTasks: Task[]): string {
  const maxId = existingTasks.reduce((max, task) => {
    const num = parseInt(task.id.replace("T-", ""), 10);
    return num > max ? num : max;
  }, 0);
  return `T-${String(maxId + 1).padStart(4, "0")}`;
}

/**
 * Generate a message ID
 */
function generateMessageId(existingMessages: TeamMessage[]): string {
  const maxId = existingMessages.reduce((max, msg) => {
    const num = parseInt(msg.id.replace("M-", ""), 10);
    return num > max ? num : max;
  }, 0);
  return `M-${String(maxId + 1).padStart(4, "0")}`;
}

// ---- Usage helpers ----------------------------------------------------------

const USAGE_KEYS = [
  "inputTokens",
  "outputTokens",
  "totalTokens",
  "cachedInputTokens",
  "cacheWriteInputTokens",
  "reasoningTokens",
  "llmCalls",
  "turns",
  "summarizations",
] as const satisfies ReadonlyArray<keyof UsageTotals>;

function emptyUsage(): UsageTotals {
  return {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    reasoningTokens: 0,
    llmCalls: 0,
    turns: 0,
    summarizations: 0,
  };
}

function addUsage(target: UsageTotals, delta: UsageTotals): void {
  for (const k of USAGE_KEYS) target[k] += delta[k] ?? 0;
}

function diffUsage(a: UsageTotals, b: UsageTotals): UsageTotals {
  const out = emptyUsage();
  for (const k of USAGE_KEYS) out[k] = (a[k] ?? 0) - (b[k] ?? 0);
  return out;
}

/** True if the history ends with the result of a wait_for_task_completions call. */
function historyEndsWithWait(history: Message[]): boolean {
  const last = history[history.length - 1];
  if (!last || last.role !== "tool" || !Array.isArray(last.content)) return false;
  return last.content.some(
    (part: any) => part?.toolName === "wait_for_task_completions",
  );
}

/** Bookkeeping for one live agent session. In memory only, never persisted. */
interface LiveEntry {
  session?: AgentSession;
  done: Promise<void>;
  /** Injected (or initial) user messages -> the team messages they carry, until confirmed in history */
  inFlight: Map<Message, TeamMessage[]>;
  /** Usage totals of this session already added to the team totals */
  lastUsage: UsageTotals;
}

/**
 * Create an agent team coordinator
 */
export function createAgentTeam(config: AgentTeamConfig): AgentTeam {
  const logger = config.logger || defaultLogger;
  const managerId = config.manager.id;

  // Initialize state
  const state: AgentTeamState = config.resumeFrom || {
    tasks: [],
    messages: [],
    agentStates: new Map(),
    goalComplete: false,
  };

  // Make sure every configured agent has a state entry (also when resuming a
  // state saved before a team member was added).
  for (const member of [config.manager, ...config.team]) {
    if (!state.agentStates.has(member.id)) {
      state.agentStates.set(member.id, {
        id: member.id,
        role: member.id === managerId ? "manager" : member.role,
        status: "idle",
        conversationHistory: [],
      });
    }
  }

  const nextMessageId = () =>
    config.generateMessageId
      ? config.generateMessageId(state.messages)
      : generateMessageId(state.messages);
  const nextTaskId = () =>
    config.generateTaskId
      ? config.generateTaskId(state.tasks)
      : generateTaskId(state.tasks);

  // ---- Callback serialization ------------------------------------------------
  // All consumer callbacks go through one promise chain so that, even with N
  // agent sessions running concurrently, consumers observe a total order and
  // never see two callbacks overlapping (e.g. read-modify-write persistence).
  // Callbacks run inside `callbackContext` so that stop()/deliverMessageReply()
  // called from a callback don't wait on the chain they are part of (deadlock).
  type CallbackName = keyof TeamCallbacks;
  const callbackContext = new AsyncLocalStorage<boolean>();
  const inCallback = () => callbackContext.getStore() === true;
  let callbackChain: Promise<void> = Promise.resolve();

  function enqueue(name: string, run: () => unknown): Promise<void> {
    callbackChain = callbackChain
      .then(() => callbackContext.run(true, run))
      .then(
        () => undefined,
        (err) => logger.error(`Callback ${name} threw:`, err),
      );
    return callbackChain;
  }

  function emit(name: CallbackName, ...args: any[]): Promise<void> {
    // Every emit follows a state mutation; let the scheduler re-scan.
    wake();
    const fn = config.callbacks?.[name] as
      | ((...a: any[]) => void | Promise<void>)
      | undefined;
    if (!fn) return callbackChain;
    return enqueue(name, () => fn(...args));
  }

  let stateChangeQueued = false;
  function emitStateChange(): Promise<void> {
    wake();
    const fn = config.callbacks?.onStateChange;
    if (!fn || stateChangeQueued) return callbackChain;
    stateChangeQueued = true;
    return enqueue("onStateChange", () => {
      stateChangeQueued = false;
      return fn(state);
    });
  }

  /** Await a callback promise unless we are inside a callback (would deadlock). */
  async function settle(p: Promise<unknown>): Promise<void> {
    if (!inCallback()) await p;
  }

  // ---- Scheduler state (in memory only; never persisted) ---------------------
  // Scheduler wake-up: any state change that could make an agent runnable calls
  // wake(); the run loop awaits the next wake or session completion. No timers.
  let wakeResolver: (() => void) | undefined;
  function wake(): void {
    const r = wakeResolver;
    wakeResolver = undefined;
    r?.();
  }

  /** agentId -> live session. At most one session per agent. */
  const running = new Map<string, LiveEntry>();
  /** IDs of messages handed to a session but not yet confirmed in its history */
  const inFlightIds = new Set<string>();
  /** Manager suspended via wait_for_task_completions (not a message block) */
  let managerWaiting = historyEndsWithWait(
    state.agentStates.get(managerId)!.conversationHistory,
  );
  /** Manager must run again (first run, nudge, or last session hit max_turns/error) */
  let managerNeedsRun = false;
  const consecutiveFailures = new Map<string, number>();
  const parked = new Set<string>();
  let shouldStop = false;
  let runActive = false;
  let runPromise: Promise<TeamRunResult> | undefined;
  let runAbort: AbortController | undefined;
  let runUsage = emptyUsage();

  // ---- Messaging ---------------------------------------------------------------

  function isAgent(id: string): boolean {
    return state.agentStates.has(id);
  }

  /** Pending messages for an agent that are not already on their way into a session */
  function pendingFor(agentId: string): TeamMessage[] {
    return state.messages.filter(
      (m) =>
        m.to === agentId && m.status === "pending" && !inFlightIds.has(m.id),
    );
  }

  function hasReply(askId: string): boolean {
    return state.messages.some(
      (m) => m.type === "tell" && m.inReplyTo === askId,
    );
  }

  function managerStatusText(live: boolean): string {
    const incomplete = state.tasks.filter(
      (t) => t.status === "active" || t.status === "queued",
    );
    const completed = state.tasks.filter((t) => t.status === "completed");
    const parts: string[] = [];
    if (incomplete.length > 0) {
      parts.push(`\n## Current Task Status`);
      parts.push(
        `Completed: ${completed.length}, Remaining: ${incomplete.length}`,
      );
      parts.push(
        `Remaining: ${incomplete
          .map(
            (t) =>
              `${t.id} "${t.title}" (${t.status}, ${t.assignee}${parked.has(t.assignee) ? " - OFFLINE" : ""})`,
          )
          .join(", ")}`,
      );
      parts.push(
        live
          ? `\nWhen you have finished what you are doing, call wait_for_task_completions to wait for the remaining tasks.`
          : `\nYou MUST call wait_for_task_completions now to continue waiting for the remaining tasks.`,
      );
    } else if (completed.length > 0) {
      parts.push(`\n## All Tasks Complete`);
      parts.push(`All ${completed.length} tasks are finished.`);
      parts.push(
        `\nReview the results above and call task_complete with a summary to finalize the goal.`,
      );
    }
    return parts.join("\n");
  }

  /** Render team messages as one user message for the recipient's conversation */
  function formatMessages(
    agentId: string,
    msgs: TeamMessage[],
    live: boolean,
  ): string {
    const parts: string[] = ["# New Messages"];
    for (const msg of msgs) {
      const ask = msg.inReplyTo
        ? state.messages.find((m) => m.id === msg.inReplyTo)
        : undefined;
      if (msg.type === "ask") {
        parts.push(
          `\nFrom ${msg.from} (message ${msg.id}):\n**Question:** ${msg.content}\nPlease reply using the tell tool with to="${msg.from}" and inReplyTo="${msg.id}".`,
        );
      } else if (ask && ask.type === "ask" && ask.from === agentId) {
        parts.push(
          `\nReply from ${msg.from} to your question (message ${ask.id}):\n${msg.content}`,
        );
      } else {
        parts.push(`\nFrom ${msg.from}:\n${msg.content}`);
      }
    }
    if (agentId === managerId) {
      const status = managerStatusText(live);
      if (status) parts.push(status);
    }
    return parts.join("\n");
  }

  /**
   * Deliver pending messages to a RUNNING agent via session.inject(). The
   * messages stay "pending" (but in flight) until the session reports a history
   * that contains them. Agents without a live session get their pending
   * messages when they are next launched (see runAgent).
   */
  function dispatch(agentId: string): void {
    const entry = running.get(agentId);
    if (!entry?.session || entry.session.done) return;
    const msgs = pendingFor(agentId);
    if (msgs.length === 0) return;
    const message: Message = {
      role: "user",
      content: formatMessages(agentId, msgs, true),
    };
    if (!entry.session.inject(message)) return;
    entry.inFlight.set(message, msgs);
    for (const m of msgs) inFlightIds.add(m.id);
    logger.info(
      `Injected ${msgs.length} message(s) into running agent ${agentId}: ${msgs.map((m) => m.id).join(", ")}`,
    );
  }

  /** Mark in-flight messages that are now part of `history` as delivered. */
  async function confirmDelivered(
    entry: LiveEntry,
    history: Message[],
  ): Promise<void> {
    for (const [message, msgs] of [...entry.inFlight]) {
      if (!history.includes(message)) continue;
      entry.inFlight.delete(message);
      for (const m of msgs) {
        inFlightIds.delete(m.id);
        m.status = "delivered";
        await emit("onMessageDelivered", m);
      }
    }
  }

  /** Return in-flight messages to plain "pending" so they are delivered on the next launch. */
  function revertMessages(agentId: string, entry: LiveEntry, message: Message): void {
    const msgs = entry.inFlight.get(message)!;
    entry.inFlight.delete(message);
    for (const m of msgs) inFlightIds.delete(m.id);
    logger.info(
      `Messages ${msgs.map((m) => m.id).join(", ")} not delivered to ${agentId} before its session ended; will deliver on next launch`,
    );
  }

  /**
   * After a session returns, every message it accepted is either in its history
   * (handled by confirmDelivered) or reported in result.undeliveredMessages
   * (agentic-loop's inject() contract). Undelivered ones go back to "pending".
   */
  function reconcileUndelivered(
    agentId: string,
    entry: LiveEntry,
    undelivered: Message[],
  ): void {
    for (const message of undelivered) {
      if (entry.inFlight.has(message)) revertMessages(agentId, entry, message);
    }
    if (entry.inFlight.size > 0) {
      const ids = [...entry.inFlight.values()].flat().map((m) => m.id);
      throw new Error(
        `Invariant violated: messages ${ids.join(", ")} accepted by ${agentId}'s session are neither in its history nor in undeliveredMessages`,
      );
    }
  }

  /** The session failed without returning a result: nothing it accepted was delivered. */
  function revertAllInFlight(agentId: string, entry: LiveEntry): void {
    for (const message of [...entry.inFlight.keys()]) revertMessages(agentId, entry, message);
  }

  /** Record a new message and deliver it to a running recipient. */
  async function postMessage(message: TeamMessage): Promise<void> {
    state.messages.push(message);
    const sent = emit("onMessageSent", message);
    dispatch(message.to);
    await sent;
  }

  function unblock(agentId: string, askId: string): Promise<void> | undefined {
    const s = state.agentStates.get(agentId);
    if (!s || s.blockedOn !== askId) return undefined;
    s.status = s.currentTask ? "working" : "idle";
    s.blockedOn = undefined;
    logger.info(`Agent ${agentId} unblocked (reply to ${askId})`);
    return emit("onAgentUnblocked", agentId);
  }

  /** Mark an ask as answered by `reply` and unblock the asker. */
  function answerAsk(ask: TeamMessage): void {
    if (ask.status === "pending") {
      ask.status = "delivered";
      emit("onMessageDelivered", ask);
    }
    unblock(ask.from, ask.id);
    wake();
  }

  // ---- Coordination tools ------------------------------------------------------

  function createCoordinationTools(agentId: string): Record<string, Tool> {
    const isManager = agentId === managerId;

    async function sendAsk(to: string, question: string) {
      const message: TeamMessage = {
        id: nextMessageId(),
        from: agentId,
        to,
        type: "ask",
        content: question,
        status: "pending",
        createdAt: new Date().toISOString(),
      };
      await postMessage(message);
      logger.info(
        `Agent ${agentId} asked ${to}: ${question.substring(0, 50)}...`,
      );
      return {
        __suspend__: true,
        reason: "waiting_for_reply",
        data: { messageId: message.id, to },
      };
    }

    const tools: Record<string, Tool> = {
      ask: isManager
        ? {
            description:
              "Ask an external entity or another team member a question. Your session will pause until they reply.",
            inputSchema: z.object({
              to: z
                .string()
                .describe(
                  "Who to ask (either an agent ID like 'Bailey#1' or the name of the external entity)",
                ),
              question: z.string().describe("Your question"),
            }),
            execute: async (args: { to: string; question: string }) => {
              if (args.to === agentId) {
                return { error: "You cannot ask yourself a question." };
              }
              if (parked.has(args.to)) {
                return {
                  error: `${args.to} is offline for the rest of this run and cannot answer.`,
                };
              }
              return sendAsk(args.to, args.question);
            },
          }
        : {
            description:
              "Ask your manager a question. Your session will pause until they reply. All questions must go through your manager — they will escalate to external parties if needed.",
            inputSchema: z.object({
              question: z.string().describe("Your question for the manager"),
            }),
            execute: async (args: { question: string }) =>
              sendAsk(managerId, args.question),
          },

      tell: {
        description:
          "Send a message to another team member or reply to a question.",
        inputSchema: z.object({
          to: z.string().describe("Who to send the message to"),
          message: z.string().describe("Your message"),
          inReplyTo: z
            .string()
            .optional()
            .describe("Message ID if replying to a question"),
        }),
        execute: async (args: {
          to: string;
          message: string;
          inReplyTo?: string;
        }) => {
          // Find the ask this is replying to: explicitly via inReplyTo, or the
          // oldest unanswered ask from the recipient to us (LLMs often omit
          // inReplyTo). This does NOT require the asker to be "blocked" yet:
          // with concurrency the reply can race ahead of the asker's onSuspend.
          let originalAsk: TeamMessage | undefined;
          if (args.inReplyTo) {
            originalAsk = state.messages.find(
              (m) => m.id === args.inReplyTo && m.type === "ask",
            );
          } else {
            originalAsk = state.messages.find(
              (m) =>
                m.type === "ask" &&
                m.from === args.to &&
                m.to === agentId &&
                !hasReply(m.id),
            );
            if (originalAsk) {
              logger.info(
                `Auto-matched tell from ${agentId} to ${args.to} as reply to ${originalAsk.id}`,
              );
            }
          }

          const message: TeamMessage = {
            id: nextMessageId(),
            from: agentId,
            to: args.to,
            type: "tell",
            content: args.message,
            status: "pending",
            createdAt: new Date().toISOString(),
            inReplyTo: originalAsk?.id ?? args.inReplyTo,
          };

          state.messages.push(message);
          const sent = emit("onMessageSent", message);
          if (originalAsk) answerAsk(originalAsk);
          // Running recipient: injected now. Otherwise it stays pending and is
          // delivered when the recipient is next launched.
          dispatch(message.to);
          await sent;
          await callbackChain;

          logger.info(
            `Agent ${agentId} told ${args.to}: ${args.message.substring(0, 50)}...`,
          );

          return {
            success: true,
            messageId: message.id,
          };
        },
      },

      get_task_brief: {
        description: "Get the detailed brief for your current task",
        inputSchema: z.object({}),
        execute: async () => {
          const agentState = state.agentStates.get(agentId);
          if (!agentState?.currentTask) {
            return { error: "You have no current task assigned" };
          }

          const task = state.tasks.find((t) => t.id === agentState.currentTask);
          if (!task) {
            return { error: "Task not found" };
          }

          return {
            taskId: task.id,
            title: task.title,
            brief: task.brief,
            status: task.status,
          };
        },
      },

      check_team_status: {
        description: "Check the status of all team members and their tasks",
        inputSchema: z.object({}),
        execute: async () => {
          const teamStatus = Array.from(state.agentStates.values()).map(
            (agent) => {
              const agentTasks = state.tasks.filter(
                (t) => t.assignee === agent.id,
              );
              return {
                agentId: agent.id,
                role: agent.role,
                status: agent.status,
                running: running.has(agent.id),
                offline: parked.has(agent.id),
                currentTask: agent.currentTask,
                blockedOn: agent.blockedOn,
                activeTasks: agentTasks.filter((t) => t.status === "active")
                  .length,
                queuedTasks: agentTasks.filter((t) => t.status === "queued")
                  .length,
                completedTasks: agentTasks.filter(
                  (t) => t.status === "completed",
                ).length,
              };
            },
          );

          return {
            teamSize: state.agentStates.size,
            agents: teamStatus,
            totalTasks: state.tasks.length,
            activeTasks: state.tasks.filter((t) => t.status === "active")
              .length,
            queuedTasks: state.tasks.filter((t) => t.status === "queued")
              .length,
            completedTasks: state.tasks.filter((t) => t.status === "completed")
              .length,
          };
        },
      },
    };

    // Manager-only tools
    if (isManager) {
      tools.assign_task = {
        description:
          "Assign a task to a team member. They will start working on it automatically if available.",
        inputSchema: z.object({
          assignee: z
            .string()
            .describe("Team member to assign to (e.g., 'Bailey#1')"),
          title: z.string().describe("Short task title"),
          brief: z
            .string()
            .describe(
              "Detailed task description with objectives and deliverables",
            ),
        }),
        execute: async (args: {
          assignee: string;
          title: string;
          brief: string;
        }) => {
          const assigneeState = state.agentStates.get(args.assignee);
          if (!assigneeState || args.assignee === managerId) {
            return {
              error: `Unknown team member: ${args.assignee}`,
            };
          }
          if (parked.has(args.assignee)) {
            return {
              error: `${args.assignee} is offline for the rest of this run (repeated failures). Assign the task to another team member.`,
            };
          }

          const taskId = nextTaskId();
          const task: Task = {
            id: taskId,
            title: args.title,
            brief: args.brief,
            assignee: args.assignee,
            createdBy: agentId,
            status: "queued",
            createdAt: new Date().toISOString(),
          };

          // Activate only if the assignee is free: no current task, no live
          // session (which could end with a task_complete meant for something
          // else and would complete a task it never saw), and not blocked.
          // Otherwise the task is activated when its current session ends.
          if (
            !assigneeState.currentTask &&
            !running.has(args.assignee) &&
            assigneeState.status !== "blocked"
          ) {
            task.status = "active";
            assigneeState.currentTask = taskId;
            assigneeState.status = "working";
          }

          state.tasks.push(task);
          const created = emit("onTaskCreated", task);
          if (task.status === "active") emit("onTaskActivated", task);
          // Let the scheduler start the assignee now, while the manager is
          // still mid-session.
          wake();
          await created;
          await callbackChain;

          logger.info(
            `Task ${taskId} assigned to ${args.assignee}: ${args.title}`,
          );

          return {
            success: true,
            taskId,
            status: task.status,
            message:
              task.status === "active"
                ? `Task ${taskId} assigned and activated`
                : `Task ${taskId} queued (agent is busy)`,
          };
        },
      };

      tools.wait_for_task_completions = {
        description:
          "Wait for assigned tasks to be completed. Call this after you've assigned all tasks and are waiting for your team to finish their work. Your session will pause until task completions arrive.",
        inputSchema: z.object({}),
        execute: async () => {
          const incompleteTasks = state.tasks.filter(
            (t) => t.status === "active" || t.status === "queued",
          );

          if (incompleteTasks.length === 0) {
            return {
              allComplete: true,
              message:
                "All tasks are complete. You can now call task_complete to finish your work.",
            };
          }

          const workable = incompleteTasks.filter(
            (t) => !parked.has(t.assignee),
          );
          if (workable.length === 0) {
            return {
              allComplete: false,
              message: `Nobody is working on the remaining tasks (${incompleteTasks.map((t) => t.id).join(", ")}): their assignees are offline. Reassign them to other team members, or finish the goal without them.`,
            };
          }

          logger.info(
            `Manager waiting for ${incompleteTasks.length} incomplete tasks`,
          );

          return {
            __suspend__: true,
            reason: "waiting_for_task_completions",
            data: {
              incompleteTasks: incompleteTasks.map((t) => t.id),
              count: incompleteTasks.length,
            },
          };
        },
      };
    }

    return tools;
  }

  // ---- Prompts -----------------------------------------------------------------

  function buildDefaultSystemPrompt(agentId: string): string {
    if (agentId === managerId) {
      return "You are a project manager coordinating a team of AI agents.";
    }
    const member = config.team.find((m) => m.id === agentId);
    return `You are a ${member?.role || "team member"} on a collaborative AI team.`;
  }

  /** First user message of an agent with an empty history. */
  function buildInitialMessage(agentId: string, pending: TeamMessage[]): string {
    const agentState = state.agentStates.get(agentId)!;
    const parts: string[] = [];

    if (agentId === managerId) {
      const teamList =
        config.team.length > 0
          ? config.team.map((m) => `- ${m.id} (${m.role})`).join("\n")
          : "(no team members — you may complete this goal yourself)";
      const concurrency = Math.max(1, Math.floor(config.maxConcurrency ?? 1));
      const parallelHint =
        concurrency > 1 && config.team.length > 1
          ? `\n- Up to ${concurrency} agents (including you) work at the same time. When the work splits into independent parts, assign them to different team members up front so they can work in parallel.`
          : "";

      parts.push(`# Goal\n${config.goal}`);
      parts.push(`\n# Your Role as Manager
You coordinate the team to achieve this goal by breaking it down into tasks and delegating to team members.

## Workflow
1. If the goal explicitly requires input from an external party before work can begin (e.g. "ask BigBoss for X"), gather that first using \`ask\`. Otherwise, proceed directly to assigning tasks — do not ask for clarification that isn't called for.
2. Break the goal into specific, actionable tasks and assign them using \`assign_task\`
3. After assigning initial work, call \`wait_for_task_completions\` to pause until those tasks complete
4. Review results and assign follow-up tasks if needed
5. When the goal is fully achieved, call \`task_complete\` with a comprehensive summary

## Task Assignment
- Only assign a task when you have all the information the agent needs to execute it. Do not assign tasks that depend on answers you haven't received yet.
- Write briefs that are complete and self-contained. The agent will only see the brief — not the overall goal, not your conversation history, not any external replies you have received. Include everything they need directly in the brief.
- Never instruct an agent to contact external parties or ask BigBoss for something. You are the sole external contact. If you need information from outside, get it yourself first, then include it in the brief.${parallelHint}

## Communication
- You are the sole point of contact for external entities. Team members cannot ask external parties directly — their questions always route to you.
- When a team member asks you a question, you MUST have the actual answer before replying. Either answer from your own knowledge, or use \`ask\` to get the answer from an external party first — your session will suspend until the reply arrives. Only then reply to the team member using \`tell\` with the real answer.
- NEVER reply to a team member with a placeholder, a promise to follow up, or a fallback suggestion. Wait until you have the answer, then reply with it.

## Completing the Goal
- Only call \`task_complete\` when the goal is genuinely and fully achieved — all required work is done and deliverables exist.
- Do not call \`task_complete\` merely because you have finished coordinating or assigning tasks. The goal is complete when the *results* are in hand, not when the plan is in motion.

## Your Team
${teamList}

Begin by analyzing the goal. If the goal explicitly requires external input before work can begin, gather it first using \`ask\`. Otherwise, assign tasks to your team immediately.`);
    } else {
      const task = agentState.currentTask
        ? state.tasks.find((t) => t.id === agentState.currentTask)
        : undefined;
      parts.push(
        `# Your Assignment\nYou are ${agentId}, a ${agentState.role}.`,
      );
      if (task) {
        parts.push(
          `\n## Task: ${task.title}\nTask ID: ${task.id}\n\n${task.brief}`,
        );
        parts.push(
          `\nWhen you complete your task, call \`task_complete\` with a summary of what you accomplished.\nIf you need clarification or help, use the \`ask\` tool — your question will go to your manager, who will answer it or escalate it externally.`,
        );
      } else {
        parts.push(
          `\nYou have no task right now. Handle the messages below, then call \`task_complete\` with a short summary.`,
        );
      }
    }

    if (pending.length > 0) {
      parts.push("\n" + formatMessages(agentId, pending, false));
    }
    return parts.join("\n");
  }

  // ---- Task / suspension bookkeeping --------------------------------------------

  async function handleTaskCompletion(
    agentId: string,
    finalOutput: string,
  ): Promise<void> {
    const agentState = state.agentStates.get(agentId)!;

    // Special case: manager completing their task = goal complete
    if (agentId === managerId) {
      state.goalComplete = true;
      state.goalSummary = finalOutput;
      await emit("onGoalComplete", finalOutput);
      logger.info(`Goal completed by manager: ${finalOutput}`);
      return;
    }

    const task = state.tasks.find((t) => t.id === agentState.currentTask);
    if (!task) {
      // Agent had no current task (e.g. was run to respond to messages).
      logger.info(
        `Agent ${agentId} called task_complete with no active task (likely finished responding to messages)`,
      );
      if (agentState.status !== "blocked") agentState.status = "idle";
      return;
    }

    task.status = "completed";
    task.completedAt = new Date().toISOString();
    task.completionSummary = finalOutput;
    agentState.currentTask = undefined;
    agentState.status = "idle";
    const completed = emit("onTaskCompleted", task);
    logger.info(`Task ${task.id} completed by ${agentId}`);

    // Notify task creator
    await postMessage({
      id: nextMessageId(),
      from: agentId,
      to: task.createdBy,
      type: "tell",
      content: `Task ${task.id} "${task.title}" completed:\n\n${task.completionSummary}`,
      status: "pending",
      createdAt: new Date().toISOString(),
    });
    await completed;
  }

  /** Activate the agent's next queued task if it is free. Only called while it has no live session. */
  async function activateQueuedTask(agentId: string): Promise<void> {
    const s = state.agentStates.get(agentId);
    if (!s || s.currentTask || agentId === managerId) return;
    const queued = state.tasks.find(
      (t) => t.assignee === agentId && t.status === "queued",
    );
    if (!queued) return;
    queued.status = "active";
    s.currentTask = queued.id;
    if (s.status !== "blocked") s.status = "working";
    if (s.conversationHistory.length > 0) {
      s.conversationHistory = [
        ...s.conversationHistory,
        {
          role: "user",
          content: `You have a new task assignment.\n\n# New Task: ${queued.title}\nTask ID: ${queued.id}\n\n${queued.brief}\n\nPlease work on this task and call task_complete when done.`,
        },
      ];
    }
    logger.info(`Task ${queued.id} activated for ${agentId}`);
    await emit("onTaskActivated", queued);
  }

  async function handleAgentSuspension(
    agentId: string,
    messageId: string,
  ): Promise<void> {
    const agentState = state.agentStates.get(agentId)!;

    // Race: the answer may have arrived while this session was still finishing
    // the turn that issued the ask. Don't block on an answered ask; the reply is
    // pending and is delivered on the next launch.
    if (hasReply(messageId)) {
      logger.info(
        `Agent ${agentId} suspended on ${messageId} but the reply already arrived`,
      );
      return;
    }

    agentState.status = "blocked";
    agentState.blockedOn = messageId;
    logger.info(`Agent ${agentId} blocked waiting for message ${messageId}`);
    await emit("onAgentBlocked", agentId, messageId);
  }

  // ---- Usage -------------------------------------------------------------------

  function recordUsage(agentId: string, delta: UsageTotals): void {
    const s = state.agentStates.get(agentId);
    if (!s) return;
    s.usage ??= emptyUsage();
    addUsage(s.usage, delta);
    addUsage(runUsage, delta);
  }

  function getUsage(): TeamUsage {
    const total = emptyUsage();
    const byAgent: Record<string, UsageTotals> = {};
    for (const [id, s] of state.agentStates) {
      const u = { ...emptyUsage(), ...(s.usage ?? {}) };
      byAgent[id] = u;
      addUsage(total, u);
    }
    return { total, byAgent };
  }

  // ---- Scheduler ---------------------------------------------------------------

  function getBlockedAgents(): Array<{ agentId: string; messageId: string }> {
    const blocked: Array<{ agentId: string; messageId: string }> = [];
    for (const [agentId, agentState] of state.agentStates) {
      if (agentState.status === "blocked" && agentState.blockedOn) {
        blocked.push({ agentId, messageId: agentState.blockedOn });
      }
    }
    return blocked;
  }

  /** Agents that could start a session right now, manager first. */
  function getRunnable(): string[] {
    const out: string[] = [];
    for (const [agentId, s] of state.agentStates) {
      if (running.has(agentId) || parked.has(agentId)) continue;
      if (s.status === "blocked") continue;
      if (agentId === managerId) {
        if (managerNeedsRun || pendingFor(agentId).length > 0)
          out.unshift(agentId);
        continue;
      }
      const task = s.currentTask
        ? state.tasks.find((t) => t.id === s.currentTask)
        : undefined;
      if ((task && task.status === "active") || pendingFor(agentId).length > 0) {
        out.push(agentId);
      }
    }
    return out;
  }

  async function parkAgent(agentId: string, reason: string): Promise<void> {
    parked.add(agentId);
    const s = state.agentStates.get(agentId)!;
    logger.error(`Taking ${agentId} offline for the rest of this run: ${reason}`);
    if (agentId === managerId) return; // nobody above the manager to tell
    await postMessage({
      id: nextMessageId(),
      from: agentId,
      to: managerId,
      type: "tell",
      content: `Agent ${agentId} has been taken offline for the rest of this run (${reason}). ${s.currentTask ? `Its task ${s.currentTask} was not completed; reassign the work to another team member or finish without it.` : ""}`.trim(),
      status: "pending",
      createdAt: new Date().toISOString(),
    });
  }

  /** Launch one session for agentId and keep the bookkeeping consistent. */
  function launch(agentId: string): void {
    const isManager = agentId === managerId;
    if (isManager) {
      managerNeedsRun = false;
      managerWaiting = false;
    }
    const entry: LiveEntry = {
      done: Promise.resolve(),
      inFlight: new Map(),
      lastUsage: emptyUsage(),
    };
    running.set(agentId, entry);
    entry.done = (async () => {
      let result: AgentRunResult;
      try {
        result = await runAgent(agentId, entry);
      } catch (error) {
        // runAgent already catches; this is belt-and-braces isolation.
        result = {
          agentId,
          finalOutput: "",
          completionReason: "error",
          error: error as Error,
        };
      }
      try {
        // All post-processing happens while the agent still counts as running,
        // so the scheduler can't relaunch it half-way through.
        await afterSession(agentId, result);
      } catch (error) {
        logger.error(`Error after session of ${agentId}:`, error);
      }
      running.delete(agentId);
      emitStateChange();
      wake();
    })();
  }

  async function afterSession(
    agentId: string,
    result: AgentRunResult,
  ): Promise<void> {
    const isManager = agentId === managerId;
    await activateQueuedTask(agentId);

    if (result.completionReason === "error" && !shouldStop) {
      const n = (consecutiveFailures.get(agentId) ?? 0) + 1;
      consecutiveFailures.set(agentId, n);
      const max = config.maxConsecutiveFailures ?? DEFAULT_MAX_CONSECUTIVE_FAILURES;
      logger.error(
        `Session of ${agentId} failed (${n}/${max}): ${result.error?.message ?? "unknown error"}`,
      );
      if (n >= max) {
        await parkAgent(
          agentId,
          `${n} consecutive failed sessions; last error: ${result.error?.message ?? "unknown"}`,
        );
      }
    } else if (result.completionReason !== "stopped") {
      consecutiveFailures.delete(agentId);
    }

    const cap = config.maxTotalTurnsPerAgent;
    const turns = state.agentStates.get(agentId)?.totalTurns ?? 0;
    if (
      cap != null &&
      turns >= cap &&
      !parked.has(agentId) &&
      result.completionReason === "max_turns"
    ) {
      await parkAgent(agentId, `reached its lifetime limit of ${cap} turns`);
    }

    if (isManager) {
      if (
        result.suspended &&
        result.suspendInfo?.reason === "waiting_for_task_completions"
      ) {
        managerWaiting = true;
      } else if (
        (result.completionReason === "max_turns" ||
          result.completionReason === "error") &&
        !shouldStop
      ) {
        managerNeedsRun = true;
      }
    }
  }

  async function runScheduler(): Promise<TeamRunResult> {
    shouldStop = false;
    parked.clear();
    consecutiveFailures.clear();
    runUsage = emptyUsage();
    runAbort = new AbortController();
    const maxConcurrency = Math.max(1, Math.floor(config.maxConcurrency ?? 1));
    const maxRuns = config.maxAgentRuns ?? DEFAULT_MAX_AGENT_RUNS;
    let launches = 0;
    let stallNudged = false;
    const parkedThisRun = () => [...parked];

    logger.info(
      `Starting team run (maxConcurrency=${maxConcurrency}) for goal: ${config.goal}`,
    );

    // Tasks queued for agents that are free (e.g. after a crash) become active.
    for (const agentId of state.agentStates.keys()) {
      await activateQueuedTask(agentId);
    }

    // The manager runs first on a fresh team, or whenever it isn't parked
    // waiting for task completions (e.g. it was stopped mid-session).
    const mgr = state.agentStates.get(managerId)!;
    if (mgr.status !== "blocked" && !state.goalComplete) {
      managerNeedsRun =
        mgr.conversationHistory.length === 0 || !managerWaiting;
    }

    while (!state.goalComplete && !shouldStop) {
      // Fill free slots.
      for (const agentId of getRunnable()) {
        if (running.size >= maxConcurrency || launches >= maxRuns) break;
        launches++;
        if (agentId !== managerId) stallNudged = false;
        logger.info(
          `Launching ${agentId} (${running.size + 1}/${maxConcurrency} running, launch ${launches})`,
        );
        launch(agentId);
      }

      if (running.size === 0) {
        if (launches >= maxRuns) {
          logger.info(`Reached max agent runs (${maxRuns})`);
          break;
        }
        // Quiescent. If the manager is free, give it one chance to act
        // (e.g. reassign work of an offline agent).
        if (
          !stallNudged &&
          mgr.status !== "blocked" &&
          !parked.has(managerId)
        ) {
          stallNudged = true;
          managerNeedsRun = true;
          logger.info("No runnable agents; giving the manager a chance to act");
          continue;
        }
        break; // nothing running, nothing runnable: done or blocked
      }

      // Sleep until a session finishes or state changes (assign/reply/etc).
      await new Promise<void>((resolve) => {
        wakeResolver = resolve;
        for (const entry of running.values()) entry.done.then(resolve);
      });
    }

    if (running.size > 0) {
      // Goal complete (or stop requested) while sessions are still running:
      // stop them so that nothing keeps working after run() resolves.
      if (!shouldStop) {
        logger.info(
          `Goal complete; stopping still-running agents: ${[...running.keys()].join(", ")}`,
        );
      }
      runAbort.abort();
      await Promise.all([...running.values()].map((e) => e.done));
    }

    if (shouldStop) logger.info("Team run stopped by request");
    emitStateChange();
    await settle(callbackChain);

    const blockedAgents = getBlockedAgents();
    const managerBlock = blockedAgents.find((b) => {
      if (b.agentId !== managerId) return false;
      const msg = state.messages.find((m) => m.id === b.messageId);
      return msg && !isAgent(msg.to);
    });

    logger.info(
      `Team run complete. Goal complete: ${state.goalComplete}, sessions launched: ${launches}`,
    );
    return {
      complete: state.goalComplete,
      blockedAgents: managerBlock ? [managerBlock] : blockedAgents,
      iterations: launches,
      parkedAgents: parkedThisRun(),
      usage: { ...runUsage },
      stopped: shouldStop,
    };
  }

  // ---- Running one agent session ------------------------------------------------

  async function runAgent(
    agentId: string,
    entry: LiveEntry,
  ): Promise<AgentRunResult> {
    const agentState = state.agentStates.get(agentId)!;
    const isManager = agentId === managerId;
    const agentConfig = isManager
      ? config.manager
      : config.team.find((m) => m.id === agentId);
    if (!agentConfig) {
      throw new Error(`Agent configuration not found for ${agentId}`);
    }

    const allTools = {
      ...createCoordinationTools(agentId),
      ...(agentConfig.tools || {}),
    };

    try {
      // Get any extra session callbacks from the factory (e.g. transcript management)
      const extraCallbacks: SessionCallbacks = config.sessionCallbacksFactory
        ? await config.sessionCallbacksFactory(agentId)
        : {};

      // From here to the session's creation everything is synchronous, so no
      // message can slip in between collecting pending messages and the session
      // being able to receive injections.
      const history: Message[] = [...agentState.conversationHistory];
      const pending = pendingFor(agentId);
      let opening: Message | undefined;
      if (history.length === 0) {
        opening = {
          role: "user",
          content: buildInitialMessage(agentId, pending),
        };
      } else if (pending.length > 0) {
        opening = {
          role: "user",
          content: formatMessages(agentId, pending, false),
        };
      } else if (isManager) {
        const status = managerStatusText(false);
        opening = {
          role: "user",
          content: `# Status Update\nNo new messages.${status ? "\n" + status : ""}`,
        };
      }
      if (opening) {
        history.push(opening);
        if (pending.length > 0) {
          // Delivered once the session reports a history containing it.
          entry.inFlight.set(opening, pending);
          for (const m of pending) inFlightIds.add(m.id);
        }
      }

      logger.info(`Running agent ${agentId}...`);

      const session = runAgentSession(
        agentConfig.modelConfig ?? config.modelConfig,
        {
          ...config.sessionOptions,
          sessionId: agentId,
          systemPrompt:
            agentConfig.systemPrompt || buildDefaultSystemPrompt(agentId),
          tools: allTools as Record<string, Tool>,
          messages: history,
          turnCount: agentState.totalTurns,
          maxTurns: config.maxTurnsPerSession,
          maxTotalTurns: config.maxTotalTurnsPerAgent,
          tokenLimit: config.tokenLimit,
          abortSignal: runAbort?.signal,
          logger,
          callbacks: {
            // Pass through all extra callbacks (transcript updates, etc.)
            ...extraCallbacks,
            onTurnStart: async (sessionId: string, turn: number) => {
              agentState.totalTurns = turn;
              await extraCallbacks.onTurnStart?.(sessionId, turn);
            },
            onSuspend: async (sessionId: string, info: SessionSuspendInfo) => {
              const messageId = info.data?.messageId;
              if (messageId) {
                await handleAgentSuspension(agentId, messageId);
              }
              await extraCallbacks.onSuspend?.(sessionId, info);
            },
            onMessagesUpdate: async (
              sessionId: string,
              messages: Message[],
            ) => {
              // Copy: the array belongs to the live session.
              agentState.conversationHistory = [...messages];
              await extraCallbacks.onMessagesUpdate?.(sessionId, messages);
              // Only now (history in state, consumer hook done) are injected
              // messages considered delivered.
              await confirmDelivered(entry, messages);
              await emitStateChange();
            },
            onUsage: async (sessionId: string, info: UsageInfo) => {
              recordUsage(agentId, diffUsage(info.totals, entry.lastUsage));
              entry.lastUsage = { ...info.totals };
              await emit("onUsage", agentId, info, getUsage());
              await extraCallbacks.onUsage?.(sessionId, info);
            },
          },
        },
      );
      entry.session = session;

      const result = await session;

      agentState.conversationHistory = [...result.messages];
      agentState.totalTurns = result.totalTurns;
      // Usage not reported via onUsage (e.g. calls without provider usage)
      recordUsage(agentId, diffUsage(result.usage, entry.lastUsage));
      entry.lastUsage = { ...result.usage };
      await confirmDelivered(entry, result.messages);
      reconcileUndelivered(agentId, entry, result.undeliveredMessages);

      const base = {
        agentId,
        finalOutput: result.finalOutput,
        totalTurns: result.totalTurns,
        usage: result.usage,
      };

      switch (result.completionReason) {
        case "suspended":
          return {
            ...base,
            suspended: true,
            suspendInfo: result.suspendInfo,
            completionReason: "suspended",
          };
        case "task_complete":
          await handleTaskCompletion(agentId, result.finalOutput);
          return { ...base, completed: true, completionReason: "task_complete" };
        case "error":
          return {
            ...base,
            completionReason: "error",
            ...(result.error ? { error: result.error } : {}),
          };
        default:
          // "max_turns" | "stopped"
          logger.info(
            `Agent ${agentId} session ended: ${result.completionReason}`,
          );
          return { ...base, completionReason: result.completionReason };
      }
    } catch (error) {
      revertAllInFlight(agentId, entry);
      logger.error(`Error running agent ${agentId}:`, error);
      return {
        agentId,
        finalOutput: "",
        completionReason: "error",
        error: error as Error,
      };
    }
  }

  // ---- Public API ----------------------------------------------------------------

  const team: AgentTeam = {
    teamId: config.teamId,

    get state() {
      return state;
    },

    async run(): Promise<TeamRunResult> {
      if (runActive) throw new Error("run() is already in progress");
      runActive = true;
      // The scheduler never runs in a callback context, even if run() was
      // started from inside a callback.
      const p = callbackContext.exit(() => runScheduler());
      runPromise = p;
      try {
        return await p;
      } finally {
        runActive = false;
        runPromise = undefined;
        runAbort = undefined;
      }
    },

    async stop(): Promise<AgentTeamState> {
      if (!runPromise) return state;
      logger.info("Stop requested");
      shouldStop = true;
      runAbort?.abort();
      wake();
      if (!inCallback()) await runPromise.catch(() => {});
      return state;
    },

    async deliverMessageReply(
      messageId: string,
      replyContent: string,
    ): Promise<boolean> {
      const originalMessage = state.messages.find((m) => m.id === messageId);
      if (!originalMessage || originalMessage.type !== "ask") {
        logger.error(
          `Cannot deliver reply - message ${messageId} not found or not an ask`,
        );
        return false;
      }
      const reply: TeamMessage = {
        id: nextMessageId(),
        from: originalMessage.to,
        to: originalMessage.from,
        type: "tell",
        content: replyContent,
        // Pending until it is in the asker's conversation history.
        status: "pending",
        inReplyTo: messageId,
        createdAt: new Date().toISOString(),
      };
      state.messages.push(reply);
      emit("onMessageSent", reply);
      answerAsk(originalMessage);
      // Safe to call while run() is in flight: a running asker gets the reply
      // injected; otherwise the scheduler is woken and relaunches it.
      dispatch(reply.to);
      emitStateChange();
      await settle(callbackChain);
      return true;
    },

    getUsage,
  };

  return team;
}
