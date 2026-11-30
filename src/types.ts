// Core types for the agentic-team library

import type { Tool } from "ai";
import type {
  Message,
  ModelConfig,
  Logger,
  SessionCallbacks,
  AgentSessionConfig,
  CompletionReason,
  UsageTotals,
  UsageInfo,
} from "@itaylor/agentic-loop";

// Re-export types from agentic-loop for convenience
export type {
  Message,
  ModelConfig,
  Logger,
  SessionCallbacks,
  CompletionReason,
  UsageTotals,
  UsageInfo,
};

/**
 * Configuration for a team member (agent)
 */
export interface TeamMember {
  /** Unique identifier for this agent (e.g., "Bailey#1") */
  id: string;
  /** Role label (e.g., "backend_engineer") - just a label, not enforced */
  role: string;
  /**
   * System prompt for this agent.
   * Defaults to a generic role-based prompt if not provided.
   */
  systemPrompt?: string;
  /** Domain-specific tools available to this agent (coordination tools added automatically) */
  tools?: Record<string, Tool>;
  /**
   * Optional model configuration override for this agent.
   * If provided, overrides the top-level modelConfig for this agent's sessions.
   */
  modelConfig?: ModelConfig;
}

/**
 * Configuration for the manager agent
 */
export interface ManagerConfig extends TeamMember {
  role: "manager";
}

/**
 * A task assigned to a team member
 */
export interface Task {
  /** Unique task identifier (e.g., "T-0001") */
  id: string;
  /** Short task title */
  title: string;
  /** Detailed task description/brief */
  brief: string;
  /** Agent assigned to this task */
  assignee: string;
  /** Who created/assigned this task */
  createdBy: string;
  /** Current task status */
  status: "queued" | "active" | "completed";
  /** When the task was created */
  createdAt: string;
  /** When the task was completed (if completed) */
  completedAt?: string;
  /** Completion summary from the agent (if completed) */
  completionSummary?: string;
}

/**
 * A message between team members or to/from external entities
 */
export interface TeamMessage {
  /** Unique message identifier (e.g., "M-0001") */
  id: string;
  /** Who sent the message */
  from: string;
  /** Who receives the message */
  to: string;
  /** Message type */
  type: "ask" | "tell";
  /** Message content */
  content: string;
  /** If this is a reply, the message ID being replied to */
  inReplyTo?: string;
  /**
   * Message status.
   * - `"pending"`: not yet part of the recipient's conversation history (for an
   *   ask to an external party: not answered yet).
   * - `"delivered"`: the message is in the recipient's `conversationHistory` in
   *   `state` (for an ask: it has been answered). See the README section
   *   "Delivery and crash safety" for the exact guarantee.
   */
  status: "pending" | "delivered";
  /** When the message was created */
  createdAt: string;
}

/**
 * State of an individual agent
 */
export interface AgentState {
  /** Agent identifier */
  id: string;
  /** Role label */
  role: string;
  /** Current status */
  status: "idle" | "working" | "blocked";
  /** Current task ID (if working) */
  currentTask?: string;
  /** Message ID the agent is blocked on (if blocked) */
  blockedOn?: string;
  /** Full conversation history for this agent */
  conversationHistory: Message[];
  /**
   * Cumulative number of LLM turns this agent has taken across all of its sessions.
   * Passed back to agentic-loop as `turnCount` when the agent is resumed, so that
   * `maxTotalTurnsPerAgent` is enforced correctly (also after summarization).
   */
  totalTurns?: number;
  /** Cumulative token usage of this agent across all sessions and runs */
  usage?: UsageTotals;
}

/**
 * Overall team state
 */
export interface AgentTeamState {
  /** All tasks */
  tasks: Task[];
  /** All messages */
  messages: TeamMessage[];
  /** State of each agent (keyed by agent ID) */
  agentStates: Map<string, AgentState>;
  /** Whether the overall goal has been completed */
  goalComplete: boolean;
  /** Goal completion summary (if complete) */
  goalSummary?: string;
}

/**
 * Token usage of the team: one entry per agent plus the sum over all agents.
 */
export interface TeamUsage {
  /** Sum over all agents */
  total: UsageTotals;
  /** Per-agent totals, keyed by agent ID */
  byAgent: Record<string, UsageTotals>;
}

/**
 * Event callbacks for team coordination.
 *
 * All callbacks are invoked through a single serialized queue: no two callbacks
 * ever run at the same time, even when several agents run concurrently, and they
 * are observed in the order the events happened. A callback that throws is logged
 * and does not affect the team.
 *
 * `team.stop()` called from inside a callback requests the stop and resolves
 * immediately (awaiting the full shutdown there would deadlock). Don't await
 * `team.run()` inside a callback.
 */
export interface TeamCallbacks {
  /** Called when a new task is created */
  onTaskCreated?: (task: Task) => void | Promise<void>;

  /** Called when a task is activated (moves from queued to active) */
  onTaskActivated?: (task: Task) => void | Promise<void>;

  /** Called when a task is completed */
  onTaskCompleted?: (task: Task) => void | Promise<void>;

  /** Called when a message is sent */
  onMessageSent?: (message: TeamMessage) => void | Promise<void>;

  /**
   * Called when a message is delivered into the recipient's conversation history,
   * and when an ask is answered.
   */
  onMessageDelivered?: (message: TeamMessage) => void | Promise<void>;

  /** Called when an agent becomes blocked waiting for a response */
  onAgentBlocked?: (agentId: string, messageId: string) => void | Promise<void>;

  /** Called when a blocked agent is unblocked */
  onAgentUnblocked?: (agentId: string) => void | Promise<void>;

  /** Called when the overall goal is completed */
  onGoalComplete?: (summary: string) => void | Promise<void>;

  /**
   * Called after the team state changed: after every agent turn (conversation
   * history update), when an agent session ends, after `deliverMessageReply`, and
   * at the end of `run()`. Bursts are coalesced (the state object is passed by
   * reference, so one call observes every change made before it runs).
   * Suitable for whole-state persistence.
   */
  onStateChange?: (state: AgentTeamState) => void | Promise<void>;

  /**
   * Called after every LLM call of any agent (agent turns and summarization calls)
   * with that call's usage and the updated cumulative team usage. Use it to
   * enforce a token or cost budget, e.g.
   * `if (usage.total.totalTokens > BUDGET) void team.stop()`.
   */
  onUsage?: (
    agentId: string,
    info: UsageInfo,
    usage: TeamUsage,
  ) => void | Promise<void>;
}

/**
 * Pass-through options for every agent session (see @itaylor/agentic-loop's
 * `AgentSessionConfig` for details).
 */
export type TeamSessionOptions = Pick<
  AgentSessionConfig,
  | "llmTimeout"
  | "toolTimeout"
  | "llmMaxRetries"
  | "llmRetryBaseDelayMs"
  | "llmRetryMaxDelayMs"
  | "keepRecentTurns"
  | "summaryChunkTokens"
  | "promptCaching"
>;

/**
 * Configuration for creating an agent team
 */
export interface AgentTeamConfig {
  /** Unique identifier for this team/project */
  teamId: string;

  /** The overall goal this team is working toward */
  goal: string;

  /** Model configuration for LLM calls */
  modelConfig: ModelConfig;

  /** The manager agent configuration */
  manager: ManagerConfig;

  /** Team member configurations */
  team: TeamMember[];

  /** Resume from previous state (optional) */
  resumeFrom?: AgentTeamState;

  /** Optional callback to generate task IDs (for continuous IDs across systems) */
  generateTaskId?: (existingTasks: Task[]) => string;

  /** Optional callback to generate message IDs (for continuous IDs across systems) */
  generateMessageId?: (existingMessages: TeamMessage[]) => string;

  /** Event callbacks for persistence and monitoring */
  callbacks?: TeamCallbacks;

  /** Logger implementation (defaults to console) */
  logger?: Logger;

  /**
   * Maximum turns for a single agent session (default: 50). This is a per-session
   * budget: every time an agent is (re)launched it gets a fresh budget, so a
   * long-lived manager that is resumed many times is not cut off by the length of
   * its history. Use `maxTotalTurnsPerAgent` for a lifetime cap.
   */
  maxTurnsPerSession?: number;

  /**
   * Optional lifetime cap on the number of turns any single agent may take,
   * across all of its sessions and runs (tracked in `AgentState.totalTurns`).
   * An agent that reaches it is taken offline for the rest of the run, like
   * after `maxConsecutiveFailures`. Default: unlimited.
   */
  maxTotalTurnsPerAgent?: number;

  /** Token limit for agent sessions (triggers summarization) */
  tokenLimit?: number;

  /**
   * Maximum number of agent sessions (manager included) running at the same time.
   * Default 1: agents run one at a time.
   */
  maxConcurrency?: number;

  /**
   * Upper bound on the number of agent sessions launched by a single `run()`
   * call (default 100). Replaces the hard-coded 100 iterations of 0.3.x.
   */
  maxAgentRuns?: number;

  /**
   * After this many consecutive sessions of one agent that ended with
   * `completionReason: "error"` (an LLM error that agentic-loop could not recover
   * from by retrying), the agent is taken offline for the rest of the run and the
   * manager is told (default 3). If the manager itself fails this often, the run
   * ends.
   */
  maxConsecutiveFailures?: number;

  /** Extra agentic-loop session options applied to every agent session */
  sessionOptions?: TeamSessionOptions;

  /**
   * Optional factory to create additional session callbacks for each agent run.
   * Called before each agent session starts. The returned callbacks are merged
   * with the team's internal callbacks (internal ones always run first).
   * Use this to wire in transcript management or other per-agent monitoring.
   * Note: these session-level callbacks are not serialized with the team
   * callbacks; with `maxConcurrency > 1` they can run concurrently for different
   * agents.
   */
  sessionCallbacksFactory?: (
    agentId: string,
  ) => Promise<SessionCallbacks> | SessionCallbacks;
}

/**
 * Information about work that needs to be done
 */
export interface WorkItem {
  /** Agent who should do the work */
  agentId: string;
  /** Task to work on */
  taskId: string;
  /** Task details */
  task: Task;
}

/**
 * Result of one agent session run by the team
 */
export interface AgentRunResult {
  /** Agent that was run */
  agentId: string;

  /** Whether the agent completed their task */
  completed?: boolean;

  /** Whether the agent is suspended (blocked) */
  suspended?: boolean;

  /** Suspension details (if suspended) */
  suspendInfo?: {
    reason: string;
    data?: any;
  };

  /** Final output/message from the agent */
  finalOutput: string;

  /** How the session ended */
  completionReason: CompletionReason;

  /** Cumulative turn count of the agent after this session */
  totalTurns?: number;

  /** Token usage of this session */
  usage?: UsageTotals;

  /** Error details (if error) */
  error?: Error;
}

/**
 * Result of `team.run()`
 */
export interface TeamRunResult {
  /** Whether the overall goal is complete */
  complete: boolean;

  /**
   * Agents waiting for a reply. If the manager is waiting on an external party
   * (anyone who is not a team member), this contains only that entry: answer it
   * with `deliverMessageReply()` and call `run()` again. Otherwise it lists any
   * agents still blocked on internal questions (useful for diagnosing a stall).
   *
   * Since 0.4.0 `run()` does not return as soon as the manager blocks on an
   * external party: workers keep working, and `run()` returns once nothing else
   * can make progress.
   */
  blockedAgents: Array<{ agentId: string; messageId: string }>;

  /** Number of agent sessions launched during this run */
  iterations: number;

  /** Agents taken offline during this run (repeated failures or turn cap) */
  parkedAgents: string[];

  /** Token usage of all agents during this run */
  usage: UsageTotals;

  /** Whether the run ended because `stop()` was called */
  stopped: boolean;
}

/**
 * The agent team coordinator
 */
export interface AgentTeam {
  /** Unique team identifier */
  readonly teamId: string;

  /** The live team state (the same object `stop()` resolves with) */
  readonly state: AgentTeamState;

  /**
   * Run the team autonomously until the goal is complete, `stop()` is called, or
   * nothing can make progress (e.g. the manager is waiting on an external party).
   *
   * - Up to `maxConcurrency` agent sessions run at once.
   * - If the goal completes while other agents are still running, those sessions
   *   are stopped (in-flight LLM calls are aborted, tools get an aborted
   *   `abortSignal`); their tasks stay `"active"`.
   * - When `run()` resolves, no agent session is running and all callbacks have
   *   finished.
   * - Throws if a run is already in progress.
   */
  run(): Promise<TeamRunResult>;

  /**
   * Stop the team: no new sessions are started and running sessions are stopped
   * (in-flight LLM calls are aborted and tools receive an aborted `abortSignal`).
   * Resolves with the state once `run()` has finished (immediately if not
   * running). The returned state can be used to resume the team later.
   * When called from inside a team callback it requests the stop and resolves
   * immediately (waiting there would deadlock).
   */
  stop(): Promise<AgentTeamState>;

  /**
   * Deliver a reply to an `ask` (typically one addressed to an external party),
   * unblocking the asker. Safe to call while `run()` is in progress: the asker is
   * woken up within the current run. Otherwise call `run()` again afterwards.
   * Resolves to `true` once the resulting callbacks have run, or to `false` if
   * `messageId` is not an ask.
   */
  deliverMessageReply(messageId: string, replyContent: string): Promise<boolean>;

  /** Cumulative token usage per agent and for the whole team */
  getUsage(): TeamUsage;
}
