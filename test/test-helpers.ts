import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createOpenAI } from "@ai-sdk/openai";
import { ollama } from "ai-sdk-ollama";
import type { ModelConfig } from "../src/types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TEST_OUTPUT_DIR = path.join(__dirname, "test-output");

function ensureOutputDir() {
  if (!fs.existsSync(TEST_OUTPUT_DIR)) {
    fs.mkdirSync(TEST_OUTPUT_DIR, { recursive: true });
  }
}

function sanitizeFilename(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, "_").replace(/_+/g, "_").slice(0, 120);
}

export function createTestFileLogger(testName: string) {
  ensureOutputDir();
  const logFile = path.join(TEST_OUTPUT_DIR, `${sanitizeFilename(testName)}.log`);
  // Truncate the file at the start of each test run
  fs.writeFileSync(logFile, "");

  function write(level: string, message: string, ...args: any[]) {
    const timestamp = new Date().toISOString();
    const extra = args.length > 0 ? " " + args.map(a => {
      if (a instanceof Error) return `${a.name}: ${a.message}`;
      try { return typeof a === "string" ? a : JSON.stringify(a); }
      catch { return String(a); }
    }).join(" ") : "";
    fs.appendFileSync(logFile, `[${timestamp}] ${level}: ${message}${extra}\n`);
  }

  const logger = {
    // Errors also go to stderr so CI logs show the cause (e.g. an LLM API error), not just
    // the resulting assertion failure. Full detail stays in the per-test log file.
    error: (message: string, ...args: any[]) => {
      write("ERROR", message, ...args);
      const detail = args.find((a) => a instanceof Error) as Error | undefined;
      console.error(`[${testName}] ERROR: ${message}${detail ? ` ${detail.message}` : ""}`);
    },
    info: (message: string, ...args: any[]) => write("INFO", message, ...args),
    trace: (message: string, ...args: any[]) => write("TRACE", message, ...args),
  };

  function log(...args: any[]) {
    const parts = args.map(a => {
      try { return typeof a === "string" ? a : JSON.stringify(a); }
      catch { return String(a); }
    });
    write("LOG", parts.join(" "));
  }

  return { logger, log, logFile };
}

// ---------------------------------------------------------------------------
// Live-LLM model selection (env-configurable), mirroring @itaylor/agentic-loop
//
//   AI_BASE_URL + AI_MODEL [+ AI_API_KEY]  -> any OpenAI-compatible server (chat API)
//        e.g. AI_BASE_URL=http://127.0.0.1:8080/v1 AI_MODEL=qwen3.8-27b npm test
//   AI_REASONING_EFFORT (with AI_BASE_URL)  -> sent as `reasoning_effort`
//        default "low" to keep thinking models (e.g. qwen) fast in tests;
//        e.g. "none", "medium", "xhigh", or "default" to send nothing
//   OPENAI_API_KEY [+ OPENAI_TEST_MODEL]   -> OpenAI, default gpt-6-luna (CI)
//   otherwise                              -> local Ollama (OLLAMA_MODEL, default gpt-oss:20b-128k)
// ---------------------------------------------------------------------------

export function getTestModelConfig(): ModelConfig & { label: string } {
  const baseURL = process.env.AI_BASE_URL;
  if (baseURL) {
    const modelId = process.env.AI_MODEL;
    if (!modelId) throw new Error("AI_MODEL must be set when AI_BASE_URL is set");
    const provider = createOpenAI({
      baseURL,
      apiKey: process.env.AI_API_KEY || "not-needed",
      name: "openai-compatible",
    });
    const effort = process.env.AI_REASONING_EFFORT ?? "low";
    return {
      label: `${modelId} @ ${baseURL} (reasoning_effort=${effort})`,
      languageModel: provider.chat(modelId),
      ...(effort !== "default" && {
        languageModelSettings: {
          providerOptions: { openai: { reasoningEffort: effort } },
        },
      }),
    };
  }
  if (process.env.OPENAI_API_KEY) {
    const modelId = process.env.OPENAI_TEST_MODEL || "gpt-6-luna";
    return {
      label: `openai ${modelId}`,
      languageModel: createOpenAI({ apiKey: process.env.OPENAI_API_KEY })(modelId),
      languageModelSettings: {
        // store:false makes the Responses API provider send full prior items instead of
        // `item_reference`s to server-stored responses, so the loop never depends on
        // OpenAI-side state (references fail when responses aren't stored or have expired).
        // gpt-6-luna accepts none|low|medium|high|xhigh|max ("minimal" is not supported).
        providerOptions: { openai: { reasoningEffort: "low", store: false } },
      },
    };
  }
  const modelId = process.env.OLLAMA_MODEL || "gpt-oss:20b-128k";
  return { label: `ollama ${modelId}`, languageModel: ollama(modelId) };
}

/**
 * The same model config with `maxOutputTokens` capped, for agents asked to write
 * open-ended text (keeps runtime and cost bounded). Leave room for reasoning
 * tokens plus a tool call.
 */
export function withMaxOutputTokens(
  base: ModelConfig,
  maxOutputTokens: number,
): ModelConfig {
  return {
    ...base,
    languageModelSettings: { ...base.languageModelSettings, maxOutputTokens },
  };
}
